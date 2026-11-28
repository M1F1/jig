// factory.yaml: schema, loading, variant overrides.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

export const ToolKind = z.enum(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"]);
export type ToolKind = z.infer<typeof ToolKind>;

export const SlotRef = z
  .object({
    plugin: z.string(),
    params: z.record(z.string(), z.unknown()).default({}),
    role: z.enum(["block", "warn", "shadow"]).optional(),
    visibility: z.enum(["agent", "gate", "hidden"]).optional(),
    renderer: z.enum(["raw", "top_n", "summary"]).optional(),
  })
  .strict();
export type SlotRef = z.infer<typeof SlotRef>;

const McpServer = z
  .object({
    command: z.string(),
    args: z.array(z.string()).default([]),
    // values: literal, "ref:env:NAME" or "ref:keychain:<service>/<account>"
    env: z.record(z.string(), z.string()).default({}),
  })
  .strict();

/** Command prefixes (execute) or path globs (edit, read, delete, move): `git diff`, `rm`, `src/**`. Deny wins. */
const Rules = z.object({ allow: z.array(z.string()).default([]), deny: z.array(z.string()).default([]) }).strict();
export const Permissions = z.partialRecord(ToolKind, Rules).default({});
export type Permissions = z.infer<typeof Permissions>;

/** Where to go after a stage: a stage id or "end", per stage status (pass, fail_gate, ..., fail = any failure, default). */
const Next = z.union([z.string(), z.record(z.string(), z.string())]);

export const Stage = z
  .object({
    harness: z.string(), // adapter id, optionally pinned: "claude@0.113.0"
    options: z.record(z.string(), z.string()).default({}), // harness-native ACP config options (model, effort, ...)
    prose: z.string().optional(), // file with stage rules, relative to factory.yaml
    prompt: z.string(), // {task} is replaced with the task text
    mcp: z.record(z.string(), z.array(z.string())).default({}), // upstream server -> allowed tools
    tools: z.array(z.string()).default([]), // toolsets (factory-level `toolsets:`), merged into mcp
    allow_kinds: z.array(ToolKind).default(["read", "search"]),
    permissions: Permissions, // refines allow_kinds per command / path
    gate: z.array(z.string()).default([]), // slot paths, e.g. deterministic.types
    require: z.array(z.string()).default([]), // proxy tools that must be called, e.g. tracker__get_issue
    budget: z.record(z.string(), z.number().int().nonnegative()).default({}), // proxy tool -> max calls
    max_rounds: z.number().int().min(1).default(1),
    next: Next.optional(), // default: the next stage in declaration order on pass, end otherwise
    max_visits: z.number().int().min(1).default(1), // how many times edges may enter this stage
    timeout_s: z.number().int().min(1).default(600),
  })
  .strict();
export type Stage = z.infer<typeof Stage>;

export const Factory = z
  .object({
    version: z.literal(1),
    skeleton: z.string().default("sdlc@1"),
    plugin_dirs: z.array(z.string()).default([]),
    slots: z.record(z.string(), z.record(z.string(), SlotRef)).default({}),
    mcp: z.record(z.string(), McpServer).default({}),
    toolsets: z.record(z.string(), z.record(z.string(), z.array(z.string()))).default({}),
    start: z.string().optional(), // first stage; default: the first one declared
    workflow: z.record(z.string(), Stage),
    context_guard: z
      .object({ enabled: z.boolean().default(true), tolerance: z.number().positive().default(0.15), min_samples: z.number().int().min(1).default(3) })
      .strict()
      .default({ enabled: true, tolerance: 0.15, min_samples: 3 }),
    experiments: z
      .record(
        z.string(),
        z.object({
          variants: z.record(z.string(), z.record(z.string(), z.unknown())),
          repeats: z.number().int().min(1).default(1),
        }),
      )
      .default({}),
  })
  .strict();
export type Factory = z.infer<typeof Factory>;

export type Loaded = { cfg: Factory; dir: string; path: string; variant: string };

/** Immutable set of a dotted path, e.g. "workflow.implement.harness". */
const setIn = (obj: Record<string, unknown>, [k, ...rest]: string[], value: unknown): Record<string, unknown> => ({
  ...obj,
  [k]: rest.length ? setIn((typeof obj[k] === "object" && obj[k] !== null ? obj[k] : {}) as Record<string, unknown>, rest, value) : value,
});

type RawExperiments = Record<string, { variants?: Record<string, Record<string, unknown>> }>;

const variantOverrides = (raw: Record<string, unknown>, variant: string): Record<string, unknown> => {
  if (variant === "base") return {};
  const [exp, name] = variant.split("/");
  const o = (raw.experiments as RawExperiments | undefined)?.[exp]?.variants?.[name];
  if (!o) throw new Error(`unknown variant ${variant}`);
  return o;
};

/** Pure: parsed YAML + variant → validated config, or the list of problems. */
export function resolveFactory(raw: Record<string, unknown>, variant = "base"): { cfg: Factory; problems: string[] } | { cfg?: undefined; problems: string[] } {
  try {
    const merged = Object.entries(variantOverrides(raw, variant)).reduce((o, [k, v]) => setIn(o, k.split("."), v), raw);
    const parsed = Factory.safeParse(merged);
    if (!parsed.success) return { problems: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) };
    const cfg = withToolsets(parsed.data);
    return { cfg, problems: validate(cfg) };
  } catch (e) {
    return { problems: [(e as Error).message] };
  }
}

/** Load factory.yaml; `variant` is "<experiment>/<variant>" or "base". */
export function loadFactory(path: string, variant = "base"): Loaded {
  const abs = resolve(path);
  const r = resolveFactory(parse(readFileSync(abs, "utf8")) as Record<string, unknown>, variant);
  if (!r.cfg || r.problems.length) throw new Error(r.problems.join("; "));
  return { cfg: r.cfg, dir: dirname(abs), path: abs, variant };
}

/** A stage with `harness: identity` is a node that does nothing: it passes and hands the commit on unchanged. */
export const IDENTITY = "identity";
export const isIdentityStage = (st: Pick<Stage, "harness">) => parseHarness(st.harness).id === IDENTITY;

/**
 * A stage with `harness: human` asks a person: it shows the previous stage's changes and waits for
 * approve (status pass) or reject (status fail_human); the note or reason goes to the next stage.
 * Swapping it for `identity` (no approval) keeps the topology, so both can be compared.
 */
export const HUMAN = "human";
export const isHumanStage = (st: Pick<Stage, "harness">) => parseHarness(st.harness).id === HUMAN;

/**
 * Pure: the factory's topology id. Two configs with the same topology (stage ids and order, edges,
 * visit limits, gate slots, required tools, slot names) are comparable, whatever is bound to the
 * nodes and slots: harnesses, models, plugins (identity included), prompts, prose, permissions.
 * The fingerprint (fp) identifies the full config; topo identifies the experiment's shape.
 */
export function topology(cfg: Factory): string {
  const ids = Object.keys(cfg.workflow);
  const shape = {
    start: cfg.start ?? ids[0],
    stages: ids.map((id) => {
      const st = cfg.workflow[id];
      // fail_human counts only where it is routed explicitly: existing topology ids stay the same,
      // and a human stage swapped for identity keeps its edges
      const statuses = [...STAGE_STATUSES.filter((s) => s !== "fail" && s !== "fail_human"), ...(routes(st, "fail_human") ? ["fail_human"] : []), "fail"];
      const edges = Object.fromEntries(statuses.map((status) => [status, nextStage(cfg, id, status)]));
      return { id, edges, max_visits: st.max_visits, gate: [...st.gate].sort(), require: [...st.require].sort() };
    }),
    slots: Object.entries(cfg.slots).flatMap(([g, s]) => Object.keys(s).map((n) => `${g}.${n}`)).sort(),
  };
  return `t${createHash("sha256").update(JSON.stringify(shape)).digest("hex").slice(0, 11)}`;
}

/** Pure: merge each stage's toolsets into its mcp allowlist. */
const withToolsets = (cfg: Factory): Factory => ({
  ...cfg,
  workflow: Object.fromEntries(
    Object.entries(cfg.workflow).map(([id, st]) => [
      id,
      {
        ...st,
        mcp: st.tools
          .flatMap((t) => Object.entries(cfg.toolsets[t] ?? {}))
          .reduce((m, [server, tools]) => ({ ...m, [server]: [...new Set([...(m[server] ?? []), ...tools])] }), st.mcp),
      },
    ]),
  ),
});

export const STAGE_STATUSES = ["pass", "fail_gate", "fail_hidden", "fail_require", "gate_error", "fail_human", "fail"] as const;

const routes = (st: Stage, status: string) => typeof st.next === "object" && st.next !== null && status in st.next;

/** Pure: everything that can be wrong in a config without touching the machine. */
export function validate(cfg: Factory): string[] {
  const ids = Object.keys(cfg.workflow);
  const target = (from: string, to: string) => (to === "end" || ids.includes(to) ? [] : [`stage ${from}: next ${to} is not a stage (or "end")`]);
  return [
    ...(cfg.start && !ids.includes(cfg.start) ? [`start ${cfg.start} is not a stage`] : []),
    ...Object.entries(cfg.workflow).flatMap(([id, st]) => [
      ...st.gate.filter((g) => !slotRef(cfg, g)).map((g) => `stage ${id}: gate ${g} is not a slot in slots:`),
      ...(isHumanStage(st) && (st.gate.length || Object.keys(st.mcp).length || st.tools.length || st.require.length)
        ? [`stage ${id}: a human stage has no gate, mcp, tools or require`]
        : []),
      ...st.tools.filter((t) => !cfg.toolsets[t]).map((t) => `stage ${id}: toolset ${t} is not defined in toolsets:`),
      ...Object.keys(st.mcp).filter((m) => !cfg.mcp[m]).map((m) => `stage ${id}: mcp server ${m} is not defined in mcp:`),
      ...(typeof st.next === "string" ? target(id, st.next) : Object.entries(st.next ?? {}).flatMap(([k, to]) => [
        ...((STAGE_STATUSES as readonly string[]).includes(k) || k === "default" ? [] : [`stage ${id}: next has unknown status ${k}`]),
        ...target(id, to),
      ])),
    ]),
  ];
}

/** Pure: the stage to run after `id` finished with `status`, or "end". */
export function nextStage(cfg: Factory, id: string, status: string): string {
  const ids = Object.keys(cfg.workflow);
  const n = cfg.workflow[id].next;
  const linear = status === "pass" ? (ids[ids.indexOf(id) + 1] ?? "end") : "end";
  if (n === undefined) return linear;
  if (typeof n === "string") return status === "pass" ? n : "end";
  return n[status] ?? (status !== "pass" ? n.fail : undefined) ?? n.default ?? linear;
}

export function slotRef(cfg: Factory, slotPath: string): SlotRef | undefined {
  const [group, name] = slotPath.split(".");
  return cfg.slots[group]?.[name];
}

export const parseHarness = (h: string) => {
  const [id, pin] = h.split("@");
  return { id, pin };
};
