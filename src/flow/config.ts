// factory.yaml: schema, loading, variant overrides.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { type Composed, compose, sourceOf } from "./compose.ts";
import { NAME } from "../context/project.ts";
import { STACK_REF } from "../context/stack.ts";
import { JUDGE, judgeSlotProblems } from "./judge.ts";
import { channelPairs } from "./team.ts";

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

/**
 * Where a stage's agent runs: on the host, or in a container started from `image`.
 * `env` names are copied from the host into the container; their values are never stored here.
 */
export const Runner = z.union([
  z.literal("host"),
  z
    .object({
      docker: z
        .object({
          image: z.string(),
          network: z.enum(["bridge", "none"]).default("bridge"),
          env: z.array(z.string()).default([]),
          mounts: z.array(z.object({ src: z.string(), readonly: z.boolean().default(true) }).strict()).default([]),
        })
        .strict(),
    })
    .strict(),
]);
export type Runner = z.infer<typeof Runner>;

/** How an agent is paid for: the user's subscription login (default) or an API key from the operator's environment. */
export const Billing = z.enum(["subscription", "api"]);
export type Billing = z.infer<typeof Billing>;
/** Pure: a stage's billing, else the factory's, else subscription. */
export const billingFor = (cfg: { billing?: Billing }, stage: { billing?: Billing }): Billing => stage.billing ?? cfg.billing ?? "subscription";

/** Command prefixes (execute) or path globs (edit, read, delete, move): `git diff`, `rm`, `src/**`. Deny wins. */
const Rules = z.object({ allow: z.array(z.string()).default([]), deny: z.array(z.string()).default([]) }).strict();
export const Permissions = z.partialRecord(ToolKind, Rules).default({});
export type Permissions = z.infer<typeof Permissions>;

/**
 * A swarm role: a stage template for the agents the orchestrator assigns to it. Unset fields come
 * from the swarm stage. `models` lists the models the orchestrator may pick per subtask
 * (as the harness's `model` option); without it the role's own options apply.
 */
export const Role = z
  .object({
    description: z.string().default(""), // shown to the orchestrator
    harness: z.string().optional(),
    options: z.record(z.string(), z.string()).optional(),
    models: z.array(z.string()).optional(),
    prose: z.string().optional(),
    mcp: z.record(z.string(), z.array(z.string())).optional(),
    tools: z.array(z.string()).optional(),
    allow_kinds: z.array(ToolKind).optional(),
    permissions: Permissions.optional(),
    gate: z.array(z.string()).default([]), // the agent's own gates (the swarm stage's gate runs after the merge)
    require: z.array(z.string()).optional(),
    budget: z.record(z.string(), z.number().int().nonnegative()).optional(),
    max_rounds: z.number().int().min(1).optional(),
    timeout_s: z.number().int().min(1).optional(),
  })
  .strict();
export type Role = z.infer<typeof Role>;

/**
 * How the agents of a swarm talk (`swarm.team`). Without it they cannot message each other.
 * `channels` are role pairs that may talk, both ways; omitted, every pair may.
 */
export const Team = z
  .object({
    channels: z.array(z.tuple([z.string(), z.string()])).optional(),
    ask_timeout_s: z.number().int().min(10).max(3600).default(300),
    max_messages: z.number().int().min(1).max(200).default(20),
  })
  .strict();
export type Team = z.infer<typeof Team>;

/**
 * A swarm: the stage `from` (the orchestrator) writes subtasks to `file`; jig validates them as a
 * gate on that stage, then runs one agent per subtask (at most `parallel` at a time), each in its
 * own worktree with its role's harness, model and permissions, and merges their branches.
 */
export const Swarm = z
  .object({
    from: z.string(),
    file: z.string().default(".jig/subtasks.json"),
    roles: z.record(z.string(), Role),
    parallel: z.number().int().min(1).default(2),
    max_agents: z.number().int().min(1).default(8),
    team: Team.optional(),
  })
  .strict();
export type Swarm = z.infer<typeof Swarm>;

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
    // topologies (docs/specs/topologies.md); no defaults, so that other configs keep their fingerprint
    verdict: z.boolean().optional(), // the agent gives a verdict (review__verdict): pass or fail_review
    handoff: z.boolean().optional(), // the agent may leave the next stage a note (handoff__note)
    session: z.enum(["fresh", "resume"]).optional(), // later visits: a new session (default), or the previous one
    // docs/specs/lessons.md: what the agent learns from earlier runs (default off). Part of fp, not of topo
    lessons: z.enum(["off", "tools", "prompt"]).optional(),
    // docs/specs/live-progress.md: `ask` tells the agent to keep a todo list (default off). Part of fp, not of topo
    todos: z.enum(["off", "ask"]).optional(),
    // docs/specs/context.md: the project workspace whose map and tools this stage gets. Part of fp, not of topo
    context: z.string().regex(NAME, "a project name").optional(),
    // docs/specs/stacks.md: the system that runs locally for the stage. Part of fp, not of topo
    stack: z.string().regex(STACK_REF, "<project>/<stack>").optional(),
    timeout_s: z.number().int().min(1).default(600),
    swarm: Swarm.optional(), // a fan-out node: see Swarm
    runner: Runner.optional(), // default: the factory's runner
    billing: Billing.optional(), // default: the factory's billing
  })
  .strict();
export type Stage = z.infer<typeof Stage>;
/** Pure: what a stage's `lessons` field turns on (docs/specs/lessons.md); nothing for `off` and without it. */
export const lessonsMode = (st: Pick<Stage, "lessons">) => (st.lessons === "off" ? undefined : st.lessons);
export const isSwarmStage = (st: Stage): st is Stage & { swarm: Swarm } => st.swarm !== undefined;

export const Factory = z
  .object({
    version: z.literal(1),
    skeleton: z.string().default("sdlc@1"),
    runner: Runner.optional(), // default: host; a stage may override
    billing: Billing.optional(), // default: subscription; a stage may override
    // whether runs keep the full trace of their agents (docs/specs/live-usage.md); no default: the machine
    // may say. Not part of fp: it changes nothing a run does
    trace: z.enum(["keep", "live"]).optional(),
    plugin_dirs: z.array(z.string()).default([]),
    slots: z.record(z.string(), z.record(z.string(), SlotRef)).default({}),
    mcp: z.record(z.string(), McpServer).default({}),
    toolsets: z.record(z.string(), z.record(z.string(), z.array(z.string()))).default({}),
    context: z.string().regex(NAME, "a project name").optional(), // the `context` of every agent stage that sets none (docs/specs/context.md)
    stack: z.string().regex(STACK_REF, "<project>/<stack>").optional(), // the `stack` of every agent stage that sets none (docs/specs/stacks.md)
    todos: z.enum(["off", "ask"]).optional(), // the `todos` of every agent stage that sets none
    start: z.string().optional(), // first stage; default: the first one declared
    // what each stage's worktree gets from the project: untracked paths that exist there (node_modules,
    // .venv) are linked in, never installed, and never committed
    workspace: z
      .object({ link: z.array(z.string().regex(/^(?!\/)(?!.*(^|\/)\.\.(\/|$)).+$/, "a path inside the project")).default([]) })
      .strict()
      .default({ link: [] }),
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

/** `sources`: the files the factory was merged from (docs/specs/compose.md), each with its content hash. */
export type Loaded = { cfg: Factory; dir: string; path: string; variant: string; sources?: { file: string; hash: string }[] };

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
export function resolveFactory(
  raw: Record<string, unknown>,
  variant = "base",
  /** Where a path's value came from (a file name), to say it in a schema error. */
  from: (path: string[]) => string | undefined = () => undefined,
): { cfg: Factory; problems: string[] } | { cfg?: undefined; problems: string[] } {
  try {
    const merged = Object.entries(variantOverrides(raw, variant)).reduce((o, [k, v]) => setIn(o, k.split("."), v), raw);
    const parsed = Factory.safeParse(merged);
    if (!parsed.success) {
      const keys = Object.keys(variantOverrides(raw, variant));
      const fileOf = (path: string[]) => {
        const dotted = path.join(".");
        return keys.some((k) => dotted === k || dotted.startsWith(`${k}.`)) ? `variant ${variant}` : from(path);
      };
      return {
        problems: parsed.error.issues.map((i) => {
          const file = fileOf(i.path.map(String));
          return `${i.path.join(".") || "(root)"}: ${i.message}${file ? ` (from ${file})` : ""}`;
        }),
      };
    }
    const cfg = withToolsets(parsed.data);
    return { cfg, problems: validate(cfg) };
  } catch (e) {
    return { problems: [(e as Error).message] };
  }
}

/** Edge: a root factory and its imports, merged (docs/specs/compose.md). Throws with every problem. `read` lets a caller try a changed text. */
export function composeFile(path: string, read: (abs: string) => string = (f) => readFileSync(f, "utf8")): Composed {
  const c = compose(resolve(path), read, (t) => createHash("sha256").update(t).digest("hex").slice(0, 12));
  if (c.problems.length) throw new Error(c.problems.join("; "));
  return c;
}

/** Load factory.yaml and what it imports; `variant` is "<experiment>/<variant>" or "base". */
export function loadFactory(path: string, variant = "base"): Loaded {
  const abs = resolve(path);
  const c = composeFile(abs);
  // a schema error names its file only where there is more than one to choose from
  const r = resolveFactory(c.raw, variant, c.sources.length > 1 ? (p) => sourceOf(c.won, p) : undefined);
  if (!r.cfg || r.problems.length) throw new Error(r.problems.join("; "));
  return { cfg: r.cfg, dir: dirname(abs), path: abs, variant, sources: c.sources };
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
      // (the same for every status added later: it changes topo only where it is routed)
      const statuses = [...CORE_STATUSES.filter((s) => s !== "fail"), ...STAGE_STATUSES.filter((s) => !CORE_STATUSES.includes(s) && routes(st, s)), "fail"];
      const edges = Object.fromEntries(statuses.map((status) => [status, nextStage(cfg, id, status)]));
      // a swarm's shape is its orchestrator and roles (with their gates), not the subtasks, which vary per run
      const swarm = st.swarm && {
        from: st.swarm.from,
        roles: Object.keys(st.swarm.roles).sort().map((r) => ({ role: r, gate: [...st.swarm!.roles[r].gate].sort() })),
        // channels are shape; the timeout and the message limit are bindings (fp only)
        ...(st.swarm.team ? { team: { channels: channelPairs(st.swarm.team) } } : {}),
      };
      // how stages connect is shape; absent and default values add nothing, so older ids stay the same
      const connects = { ...(st.verdict ? { verdict: true } : {}), ...(st.handoff ? { handoff: true } : {}), ...(st.session === "resume" ? { session: st.session } : {}) };
      return { id, edges, max_visits: st.max_visits, gate: [...st.gate].sort(), require: [...st.require].sort(), ...(swarm ? { swarm } : {}), ...connects };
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
        // the factory's context reaches the stages that have an agent; a person and an empty node get none
        ...(cfg.context && !st.context && !isHumanStage(st) && !isIdentityStage(st) ? { context: cfg.context } : {}),
        ...(cfg.stack && !st.stack && !isHumanStage(st) && !isIdentityStage(st) ? { stack: cfg.stack } : {}),
        ...(cfg.todos && !st.todos && !isHumanStage(st) && !isIdentityStage(st) ? { todos: cfg.todos } : {}),
        mcp: st.tools
          .flatMap((t) => Object.entries(cfg.toolsets[t] ?? {}))
          .reduce((m, [server, tools]) => ({ ...m, [server]: [...new Set([...(m[server] ?? []), ...tools])] }), st.mcp),
      },
    ]),
  ),
});

export const STAGE_STATUSES = ["pass", "fail_gate", "fail_hidden", "fail_require", "gate_error", "fail_human", "fail_agent", "fail_merge", "fail_review", "fail"] as const;
// statuses every topology id was computed with; later ones count only where routed explicitly
const CORE_STATUSES: readonly string[] = ["pass", "fail_gate", "fail_hidden", "fail_require", "gate_error", "fail"];

const routes = (st: Stage, status: string) => typeof st.next === "object" && st.next !== null && status in st.next;

/** Pure: everything that can be wrong in a config without touching the machine. */
export function validate(cfg: Factory): string[] {
  const ids = Object.keys(cfg.workflow);
  const target = (from: string, to: string) => (to === "end" || ids.includes(to) ? [] : [`stage ${from}: next ${to} is not a stage (or "end")`]);
  return [
    ...(cfg.start && !ids.includes(cfg.start) ? [`start ${cfg.start} is not a stage`] : []),
    ...Object.entries(cfg.slots).flatMap(([g, s]) => Object.entries(s).flatMap(([n, ref]) => slotProblems(`${g}.${n}`, ref))),
    ...Object.entries(cfg.workflow).flatMap(([id, st]) => [
      ...st.gate.filter((g) => !slotRef(cfg, g)).map((g) => `stage ${id}: gate ${g} is not a slot in slots:`),
      ...(isHumanStage(st) && (st.gate.length || Object.keys(st.mcp).length || st.tools.length || st.require.length)
        ? [`stage ${id}: a human stage has no gate, mcp, tools or require`]
        : []),
      ...st.tools.filter((t) => !cfg.toolsets[t]).map((t) => `stage ${id}: toolset ${t} is not defined in toolsets:`),
      ...(st.swarm ? swarmProblems(cfg, id, st, st.swarm) : []),
      ...connectProblems(id, st),
      ...stackProblems(cfg, id, st),
      // with a context, a server may be one of the project's (project.yaml): `jig check` finds out
      ...Object.keys(st.mcp).filter((m) => !cfg.mcp[m] && !st.context).map((m) => `stage ${id}: mcp server ${m} is not defined in mcp:`),
      ...(typeof st.next === "string" ? target(id, st.next) : Object.entries(st.next ?? {}).flatMap(([k, to]) => [
        ...((STAGE_STATUSES as readonly string[]).includes(k) || k === "default" ? [] : [`stage ${id}: next has unknown status ${k}`]),
        ...target(id, to),
      ])),
    ]),
  ];
}

/** Pure: what a stage's stack, or the lack of one, rules out (docs/specs/stacks.md). */
function stackProblems(cfg: Factory, id: string, st: Stage): string[] {
  const smoke = [...st.gate, ...Object.values(st.swarm?.roles ?? {}).flatMap((r) => r.gate)].filter((g) => slotRef(cfg, g)?.plugin === "stack-smoke");
  if (!st.stack) return smoke.map((g) => `stage ${id}: gate ${g} needs a running stack (stack: <project>/<stack>)`);
  return [
    ...(isHumanStage(st) || isIdentityStage(st) ? [`stage ${id}: only agent stages can have a stack`] : []),
    ...(st.session === "resume" && (st.runner ?? cfg.runner ?? "host") !== "host" ? [`stage ${id}: a containerised stage with a stack cannot resume its session (the stack's network goes with the stage)`] : []),
  ];
}

const OVERLAY = "overlay-test";

/** Pure: `overlay-test` takes its files from a directory or from the run's base commit: exactly one of the two. */
function overlayProblems(slot: string, { params: { files, from_base: globs } }: SlotRef): string[] {
  const at = `slot ${slot}: ${OVERLAY}`;
  if ((files === undefined) === (globs === undefined))
    return [`${at} needs exactly one of params files and from_base (${files === undefined ? "neither is" : "both are"} given)`];
  if (files !== undefined) return typeof files === "string" && files ? [] : [`${at}: files must name a directory`];
  return Array.isArray(globs) && globs.length && globs.every((g) => typeof g === "string" && g) ? [] : [`${at}: from_base must be a list of globs`];
}

/** Pure: what is wrong with a slot's params, for the plugins whose rules jig knows. */
const slotProblems = (slot: string, ref: SlotRef) =>
  ref.plugin === JUDGE ? judgeSlotProblems(slot, ref) : ref.plugin === OVERLAY ? overlayProblems(slot, ref) : [];

/** Pure: `verdict`, `handoff`, `session: resume` and `lessons` need an agent session of the stage's own. */
function connectProblems(id: string, st: Stage): string[] {
  const kind = st.swarm ? "swarm" : isHumanStage(st) ? "human" : isIdentityStage(st) ? "identity" : undefined;
  // a swarm's agents get the context of their stage; a person and an empty node have no prompt and no tools
  if ((kind === "human" || kind === "identity") && st.context) return [`stage ${id}: ${kind} stages cannot get a project context`, ...connectProblemsFor(id, st, kind)];
  if (!kind) return [];
  return connectProblemsFor(id, st, kind);
}

function connectProblemsFor(id: string, st: Stage, kind: "swarm" | "human" | "identity"): string[] {
  return [
    ...(st.verdict ? [`stage ${id}: ${kind} stages cannot give a verdict`] : []),
    // a swarm's agents may each leave a note; a person and an empty node call no tool
    ...(st.handoff && kind !== "swarm" ? [`stage ${id}: ${kind} stages cannot leave a handoff note`] : []),
    ...(st.session === "resume" && kind !== "identity" ? [`stage ${id}: ${kind} stages cannot resume a session`] : []),
    // a swarm's agents each get them; a person and an empty node have no prompt and no tools
    ...(lessonsMode(st) && kind !== "swarm" ? [`stage ${id}: ${kind} stages cannot get lessons`] : []),
  ];
}

const swarmProblems = (cfg: Factory, id: string, st: Stage, sw: Swarm): string[] => [
  ...(!cfg.workflow[sw.from] ? [`stage ${id}: swarm.from ${sw.from} is not a stage`] : []),
  ...(sw.from === id ? [`stage ${id}: a swarm cannot be its own orchestrator`] : []),
  ...(cfg.workflow[sw.from]?.swarm ? [`stage ${id}: swarm.from ${sw.from} is a swarm itself`] : []),
  ...(isHumanStage(st) || isIdentityStage(st) ? [`stage ${id}: a swarm needs an agent harness (the default for its roles)`] : []),
  ...(sw.team?.channels ?? []).flatMap(([a, b]) => [a, b].filter((r) => !sw.roles[r]).map((r) => `stage ${id}: team channel [${a}, ${b}]: role ${r} is not a role of the swarm`)),
  ...(Object.keys(sw.roles).length === 0 ? [`stage ${id}: swarm.roles is empty`] : []),
  ...Object.entries(sw.roles).flatMap(([r, role]) => [
    ...(/^[a-z][a-z0-9_-]{0,31}$/.test(r) ? [] : [`stage ${id}: role ${r} must be a short lowercase name`]),
    ...role.gate.filter((g) => !slotRef(cfg, g)).map((g) => `stage ${id}: role ${r}: gate ${g} is not a slot in slots:`),
    ...Object.keys(role.mcp ?? {}).filter((m) => !cfg.mcp[m]).map((m) => `stage ${id}: role ${r}: mcp server ${m} is not defined in mcp:`),
    ...(role.tools ?? []).filter((t) => !cfg.toolsets[t]).map((t) => `stage ${id}: role ${r}: toolset ${t} is not defined in toolsets:`),
  ]),
];

/** Pure: the swarm stages fed by an orchestrator stage. */
export const swarmsFrom = (cfg: Factory, id: string) => Object.entries(cfg.workflow).flatMap(([sid, st]) => (st.swarm?.from === id ? [{ id: sid, swarm: st.swarm }] : []));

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
