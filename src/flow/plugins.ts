// Plugin manifests and the check runner. A check's output (compiler errors etc.) goes only
// to the agent as feedback; telemetry gets the counts.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { type Factory, type SlotRef, slotRef } from "./config.ts";
import { JUDGE, JudgeParams, judgeSlotProblems } from "./judge.ts";
import { binDirs, expand, expandArgs, satisfies, sha, which } from "@jig/contracts/util.ts";
import { JIG_ROOT } from "./root.ts";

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
    run: z.object({
      cmd: z.array(z.string()),
      // placeholders: {cwd} the stage worktree, {out} a scratch dir outside it (reports), {base} the commit the run
      // started from, {params.x}, {plugin_dir}, {factory_dir}, {task_id}
      env: z.record(z.string(), z.string()).default({}),
      timeout_ms: z.number().int().default(120_000),
    }),
    output: z.discriminatedUnion("format", [
      z.object({ format: z.enum(["tsc", "lines", "exit-code"]) }).strict(),
      z.object({ format: z.literal("regex"), pattern: z.string() }).strict(), // one finding per matching output line
      z.object({ format: z.literal("junit"), file: z.string() }).strict(), // one finding per failed/errored testcase
    ]),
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

/** Edge: a hash of everything in a plugin's directory (manifest and scripts): part of the fingerprint. */
export const pluginHash = (dir: string) =>
  sha(
    readdirSync(dir, { recursive: true })
      .map(String)
      .filter((f) => !/(^|\/)(node_modules|__pycache__|\.venv)(\/|$)/.test(f) && statSync(join(dir, f)).isFile())
      .sort()
      .map((f) => `${f}\0${sha(readFileSync(join(dir, f), "utf8"))}`)
      .join("\n"),
  ).slice(0, 12);

const readPlugin = (dir: string): Plugin | null => {
  const f = join(dir, "plugin.yaml");
  if (!existsSync(f)) return null;
  return { manifest: Manifest.parse(parse(readFileSync(f, "utf8"))), dir, hash: pluginHash(dir) };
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
  cmd: string[]; // unexpanded: {cwd}, {out} and {base} are filled in at run time
  env: Record<string, string>;
  output: Manifest["output"];
  timeout_ms: number;
  pluginDir: string;
  pluginHash?: string; // at load time; a check whose plugin changed since then does not run
  params: Record<string, unknown>;
  requires: Manifest["requires"];
  /** The built-in `judge` kind: it needs a session, not a command (judge-run.ts). */
  judge?: { params: JudgeParams; rubric: string }; // rubric: its absolute path
};

/** The task id slot params get outside a run (`jig check`, `jig plan`). */
export const CHECK_TASK_ID = "t-check";

export function resolveCheck(cfg: Factory, plugins: Map<string, Plugin>, slotPath: string, factoryDir: string, taskId = CHECK_TASK_ID): Check {
  const ref = slotRef(cfg, slotPath) as SlotRef;
  if (ref.plugin === "identity")
    return {
      slot: slotPath, plugin: "identity", role: ref.role ?? "block", visibility: ref.visibility ?? "gate",
      renderer: "summary", cmd: [], env: {}, output: { format: "exit-code" }, timeout_ms: 0, pluginDir: "", params: {}, requires: [],
    };
  if (ref.plugin === JUDGE) {
    const problems = judgeSlotProblems(slotPath, ref);
    if (problems.length) throw new Error(problems.join("; "));
    const params = JudgeParams.parse(ref.params);
    const rubric = resolve(factoryDir, params.rubric.replaceAll("{factory_dir}", () => factoryDir).replaceAll("{task_id}", () => taskId));
    return {
      slot: slotPath, plugin: JUDGE, role: ref.role ?? "shadow", visibility: ref.visibility ?? "hidden", renderer: ref.renderer ?? "top_n",
      cmd: [], env: {}, output: { format: "exit-code" }, timeout_ms: params.timeout_s * 1000, pluginDir: "", params: ref.params, requires: [], judge: { params, rubric },
    };
  }
  const p = plugins.get(ref.plugin);
  if (!p) throw new Error(`slot ${slotPath}: plugin ${ref.plugin} not found`);
  const m = p.manifest;
  const defaults = Object.fromEntries(Object.entries(m.params).map(([k, v]) => [k, v.default]));
  const params = { ...defaults, ...ref.params };
  const vars = { plugin_dir: p.dir, factory_dir: factoryDir, task_id: taskId, params };
  // a param's value may itself name them: "{factory_dir}/hidden/{task_id}"
  const fill = (s: string) => s.replaceAll("{factory_dir}", () => factoryDir).replaceAll("{task_id}", () => taskId);
  return {
    slot: slotPath,
    plugin: m.id,
    role: ref.role ?? m.defaults.role,
    visibility: ref.visibility ?? m.defaults.visibility,
    renderer: ref.renderer ?? m.defaults.renderer,
    // plugin_dir, factory_dir and task_id are known now; cwd, out and base only when the check runs
    cmd: expandArgs(m.run.cmd, vars).map(fill),
    env: Object.fromEntries(Object.entries(m.run.env).map(([k, v]) => [k, fill(expand(v, vars))])),
    output: m.output,
    timeout_ms: m.run.timeout_ms,
    pluginDir: p.dir,
    pluginHash: p.hash,
    params,
    requires: m.requires,
  };
}

const unxml = (s: string) =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const attr = (tag: string, name: string) => unxml(new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? "");

const TESTCASE = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;

/** Pure: failed or errored test cases of a JUnit XML report, as "<classname>::<name>: <message>". */
export function junitFailures(xml: string): string[] {
  return [...xml.matchAll(TESTCASE)].flatMap(([, attrs, body]) => {
    const bad = body && /<(failure|error)\b([^>]*)/.exec(body);
    if (!bad) return [];
    const msg = attr(bad[2], "message").split("\n")[0].slice(0, 200);
    return [`${[attr(attrs, "classname"), attr(attrs, "name")].filter(Boolean).join("::")}: ${bad[1]}${msg ? `: ${msg}` : ""}`];
  });
}

/** Pure: the test counts of a JUnit XML report: every testcase passed unless it has a failure or an error. */
export function junitCounts(xml: string): Record<string, number> {
  const total = [...xml.matchAll(TESTCASE)].length;
  const passed = total - junitFailures(xml).length;
  return { tests_total: total, tests_passed: passed, tests_frac: total ? passed / total : 0 };
}

const METRIC_LINE = /^JIG_METRIC[ \t]+([a-z][a-z0-9_]*)[ \t]+([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)[ \t\r]*$/;

/**
 * Pure: the `JIG_METRIC <name> <number>` lines of a check's stdout, and the stdout without them (they
 * are not findings). The last line of a name wins; a line with a bad name or number stays ordinary output.
 */
export function splitMetrics(stdout: string): { metrics: Record<string, number>; rest: string } {
  const lines = stdout.split("\n").map((line) => {
    const m = METRIC_LINE.exec(line);
    return { line, metric: m && Number.isFinite(Number(m[2])) ? ([m[1], Number(m[2])] as const) : undefined };
  });
  return {
    metrics: Object.fromEntries(lines.flatMap((l) => (l.metric ? [l.metric] : []))),
    rest: lines.flatMap((l) => (l.metric ? [] : [l.line])).join("\n"),
  };
}

/** Pure: finding lines from a check's output. */
export function parseFindings(o: Manifest["output"], stdout: string, output: string, code: number | null, report?: string): string[] {
  switch (o.format) {
    case "tsc":
      return output.split("\n").filter((l) => /error TS\d+/.test(l));
    case "lines":
      return stdout.split("\n").filter((l) => l.trim());
    case "regex": {
      const re = new RegExp(o.pattern);
      return output.split("\n").filter((l) => re.test(l));
    }
    case "junit":
      return report === undefined ? [] : junitFailures(report);
    case "exit-code":
      return code === 0 ? [] : [output.trim() || `exit code ${code}`];
  }
}

export type CheckResult = {
  status: "pass" | "fail" | "error" | "identity"; findings: number; ms: number; lines: string[]; output: string;
  metrics: Record<string, number>; // from `JIG_METRIC` lines and, with a JUnit report, its test counts
};

/** Pure: the result of a check that did not run its command to a verdict. */
const noVerdict = (status: "error" | "identity", ms: number, output: string): CheckResult => ({ status, findings: 0, ms, lines: [], output, metrics: {} });

/** Edge: run a check in `cwd`. `base` is the commit the run started from; without it `{base}` stays as written. */
export function runCheck(c: Check, cwd: string, extraBinDirs: string[] = [], base?: string): CheckResult {
  if (c.plugin === "identity") return noVerdict("identity", 0, "");
  if (c.judge) return noVerdict("error", 0, `${c.slot}: a judge runs only inside a run`);
  // the gate's own code must not change under it (an agent can reach a plugin's files)
  if (c.pluginHash && c.pluginDir && pluginHash(c.pluginDir) !== c.pluginHash)
    return noVerdict("error", 0, `plugin ${c.plugin} changed during the run (${c.pluginDir})`);
  const t0 = Date.now();
  // reports and caches go to a scratch dir, never into the worktree (it is committed as the handoff)
  const out = mkdtempSync(join(tmpdir(), "jig-check-"));
  const fill = (a: string) => a.replaceAll("{cwd}", cwd).replaceAll("{out}", out).replaceAll("{base}", base ?? "{base}");
  try {
    const [bin, ...args] = c.cmd.map(fill);
    const exe = which(bin, [...binDirs(cwd), ...extraBinDirs]);
    if (!exe) return noVerdict("error", 0, `${bin}: not found`);
    const env = { ...process.env, PYTHONDONTWRITEBYTECODE: "1", ...Object.fromEntries(Object.entries(c.env).map(([k, v]) => [k, fill(v)])) };
    const r = spawnSync(exe, args, { cwd, env, encoding: "utf8", timeout: c.timeout_ms });
    const { metrics, rest: stdout } = splitMetrics(r.stdout ?? "");
    const output = `${stdout}${r.stderr ?? ""}`;
    const ms = Date.now() - t0;
    if (r.error) return noVerdict("error", ms, String(r.error.message));
    const reportFile = c.output.format === "junit" ? fill(c.output.file) : undefined;
    const report = reportFile && existsSync(reportFile) ? readFileSync(reportFile, "utf8") : undefined;
    // a junit check that produced no report did not run its tests: an error, not a pass
    if (c.output.format === "junit" && report === undefined && r.status !== 0) return noVerdict("error", ms, output);
    const lines = parseFindings(c.output, stdout, output, r.status, report);
    const failed = r.status !== 0 || lines.length > 0;
    // the report's counts win over printed lines: the code under test can print anything
    const counted = report === undefined ? metrics : { ...metrics, ...junitCounts(report) };
    return { status: failed ? "fail" : "pass", findings: failed ? Math.max(lines.length, 1) : 0, ms, lines, output, metrics: counted };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

/** Feedback text for the agent. This is content: it never goes to telemetry. */
export function render(c: Check, r: CheckResult): string {
  const head = `The ${c.slot} check (${c.plugin}) failed with ${r.findings} finding(s).`;
  if (c.renderer === "summary") return head;
  // the smoke feedback is bounded by its plugin and holds the services' logs after the command's output
  if (c.renderer === "raw") return `${head}\n${r.output.slice(0, c.plugin === "stack-smoke" ? 32_000 : 4000)}`;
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
