// Plugin manifests and the check runner. A check's output (compiler errors etc.) goes only
// to the agent as feedback; telemetry gets the counts.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { type Factory, type SlotRef, slotRef } from "./config.ts";
import { JIG_ROOT, binDirs, expandArgs, satisfies, sha, which } from "./util.ts";

export const Manifest = z
  .object({
    id: z.string(),
    version: z.union([z.string(), z.number()]).transform(String),
    kind: z.literal("check"),
    description: z.string().optional(),
    determinism: z.enum(["deterministic", "stochastic"]).default("deterministic"),
    requires: z
      .array(z.object({ bin: z.string(), version: z.string().optional(), hint: z.string().optional() }))
      .default([]),
    run: z.object({ cmd: z.array(z.string()), timeout_ms: z.number().int().default(120_000) }),
    output: z.object({ format: z.enum(["tsc", "lines", "exit-code"]) }),
    emits: z.array(z.string()).default(["findings"]),
    defaults: z
      .object({
        role: z.enum(["block", "warn", "shadow"]).default("block"),
        visibility: z.enum(["agent", "gate", "hidden"]).default("gate"),
        renderer: z.enum(["raw", "top_n", "summary"]).default("top_n"),
      })
      .default({ role: "block", visibility: "gate", renderer: "top_n" }),
    params: z.record(z.string(), z.object({ type: z.string(), default: z.unknown().optional() })).default({}),
  })
  .strict();
export type Manifest = z.infer<typeof Manifest>;

export type Plugin = { manifest: Manifest; dir: string; hash: string };

const readPlugin = (dir: string): Plugin | null => {
  const f = join(dir, "plugin.yaml");
  if (!existsSync(f)) return null;
  const text = readFileSync(f, "utf8");
  return { manifest: Manifest.parse(parse(text)), dir, hash: sha(text).slice(0, 12) };
};

export const loadPlugins = (cfg: Factory, factoryDir: string): Map<string, Plugin> =>
  new Map(
    [join(JIG_ROOT, "plugins"), ...cfg.plugin_dirs.map((d) => resolve(factoryDir, d))]
      .filter(existsSync)
      .flatMap((d) => readdirSync(d).map((name) => readPlugin(join(d, name))))
      .filter((p): p is Plugin => p !== null)
      .map((p) => [p.manifest.id, p] as const),
  );

/** A slot bound to a plugin with the effective role/visibility/renderer. */
export type Check = {
  slot: string;
  plugin: string; // plugin id or "identity"
  role: "block" | "warn" | "shadow";
  visibility: "agent" | "gate" | "hidden";
  renderer: "raw" | "top_n" | "summary";
  cmd: string[]; // unexpanded: {cwd} is filled in at run time
  format: Manifest["output"]["format"];
  timeout_ms: number;
  pluginDir: string;
  params: Record<string, unknown>;
  requires: Manifest["requires"];
};

export function resolveCheck(cfg: Factory, plugins: Map<string, Plugin>, slotPath: string, factoryDir: string): Check {
  const ref = slotRef(cfg, slotPath) as SlotRef;
  if (ref.plugin === "identity")
    return {
      slot: slotPath, plugin: "identity", role: ref.role ?? "block", visibility: ref.visibility ?? "gate",
      renderer: "summary", cmd: [], format: "exit-code", timeout_ms: 0, pluginDir: "", params: {}, requires: [],
    };
  const p = plugins.get(ref.plugin);
  if (!p) throw new Error(`slot ${slotPath}: plugin ${ref.plugin} not found`);
  const m = p.manifest;
  const defaults = Object.fromEntries(Object.entries(m.params).map(([k, v]) => [k, v.default]));
  const params = { ...defaults, ...ref.params };
  return {
    slot: slotPath,
    plugin: m.id,
    role: ref.role ?? m.defaults.role,
    visibility: ref.visibility ?? m.defaults.visibility,
    renderer: ref.renderer ?? m.defaults.renderer,
    // plugin_dir and factory_dir are known now; cwd is known only per stage
    cmd: expandArgs(m.run.cmd, { plugin_dir: p.dir, factory_dir: factoryDir, params }).map((a) =>
      a.replaceAll("{factory_dir}", factoryDir),
    ),
    format: m.output.format,
    timeout_ms: m.run.timeout_ms,
    pluginDir: p.dir,
    params,
    requires: m.requires,
  };
}

const parseFindings = (format: Check["format"], stdout: string, output: string, code: number | null): string[] =>
  format === "tsc"
    ? output.split("\n").filter((l) => /error TS\d+/.test(l))
    : format === "lines"
      ? stdout.split("\n").filter((l) => l.trim())
      : code === 0
        ? []
        : [output.trim() || `exit code ${code}`];

export type CheckResult = { status: "pass" | "fail" | "error" | "identity"; findings: number; ms: number; lines: string[]; output: string };

export function runCheck(c: Check, cwd: string, extraBinDirs: string[] = []): CheckResult {
  if (c.plugin === "identity") return { status: "identity", findings: 0, ms: 0, lines: [], output: "" };
  const t0 = Date.now();
  const [bin, ...args] = c.cmd.map((a) => a.replaceAll("{cwd}", cwd));
  const exe = which(bin, [...binDirs(cwd), ...extraBinDirs]);
  if (!exe) return { status: "error", findings: 0, ms: 0, lines: [], output: `${bin}: not found` };
  const r = spawnSync(exe, args, { cwd, encoding: "utf8", timeout: c.timeout_ms });
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const ms = Date.now() - t0;
  if (r.error) return { status: "error", findings: 0, ms, lines: [], output: String(r.error.message) };
  const lines = parseFindings(c.format, r.stdout ?? "", output, r.status);
  const failed = r.status !== 0 || lines.length > 0;
  return { status: failed ? "fail" : "pass", findings: failed ? Math.max(lines.length, 1) : 0, ms, lines, output };
}

/** Feedback text for the agent. This is content: it never goes to telemetry. */
export function render(c: Check, r: CheckResult): string {
  const head = `The ${c.slot} check (${c.plugin}) failed with ${r.findings} finding(s).`;
  if (c.renderer === "summary") return head;
  if (c.renderer === "raw") return `${head}\n${r.output.slice(0, 4000)}`;
  const top = r.lines.slice(0, 10).join("\n");
  return `${head}\n${top}${r.lines.length > 10 ? `\n... and ${r.lines.length - 10} more` : ""}`;
}

/** Does the machine have what the check needs? Returns problems with install hints. */
export const checkRequires = (c: Check, extraBinDirs: string[]): string[] =>
  c.requires.flatMap((req) => {
    const hint = req.hint ? ` (install: ${req.hint})` : "";
    const exe = which(req.bin, extraBinDirs);
    if (!exe) return [`${req.bin} not found${hint}`];
    if (!req.version) return [];
    const r = spawnSync(exe, ["--version"], { encoding: "utf8", timeout: 20_000 });
    const v = `${r.stdout}${r.stderr}`;
    return satisfies(v, req.version) ? [] : [`${req.bin} ${v.trim().split("\n")[0]} does not satisfy ${req.version}${hint}`];
  });
