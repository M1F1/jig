// Numbers-only telemetry. Every record is validated before it is written: string fields
// accept only short identifiers (no spaces, no slashes), so code, paths, prompts and tool
// output cannot be recorded. Invalid records are dropped and counted, never written.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { JIG_HOME } from "./util.ts";

/** This machine's telemetry file. */
export const TELEMETRY = join(JIG_HOME, "telemetry.jsonl");

export const Id = z.string().regex(/^[A-Za-z0-9_.:@+\-[\]]{1,96}$/, "not an identifier");
const N = z.number().int().nonnegative();
const Counts = z.record(Id, N);
const Status = Id;

const base = {
  v: z.literal(1),
  ts: N,
  run: Id,
  variant: Id,
  fp: Id,
  topo: Id.optional(), // topology id: runs with the same topo are comparable across bindings
  task: Id,
  source: z.enum(["kernel", "proxy"]),
  stage: Id.optional(),
  harness: Id.optional(),
  visit: N.optional(), // n-th entry into the stage (graph loops); absent = 1
  agent: N.optional(), // a swarm agent: its index (1..n) within the swarm stage; absent = the stage itself
  agent_role: Id.optional(), // a swarm agent's role (a name from factory.yaml, never the orchestrator's text)
};

export const TelemetryEvent = z.discriminatedUnion("span", [
  z
    .object({
      ...base, span: z.literal("run.start"), stages_total: N,
      // the environment, as identifiers: env is a hash of the local env.json (tools, versions, system)
      os: Id.optional(), arch: Id.optional(), container: Id.optional(), jig_version: Id.optional(), env: Id.optional(),
      // a run under a company policy: its hash, the zone's name, the task's kind, whether the run used the
      // recommended setup, and whether someone overrode an enforced requirement (the reason stays local)
      policy: Id.optional(), zone: Id.optional(), kind: z.enum(["feature", "bug", "refactor", "other"]).optional(),
      followed: z.boolean().optional(), overridden: z.boolean().optional(),
    })
    .strict(),
  z
    .object({ ...base, span: z.literal("run.end"), status: Status, ms: N, tokens_total: N, stages_run: N.optional(), interventions: N.optional() })
    .strict(),
  z
    .object({
      ...base, span: z.literal("stage.start"), agent_version: Id.optional(), model: Id.optional(), billing: Id.optional(),
      session: z.enum(["fresh", "resumed", "fresh_fallback"]).optional(), // agent stages: whether the visit continued a session
    })
    .strict(),
  // a visit with lessons: how many runs the pool held, how many its prompt showed, and the history__* calls
  z.object({ ...base, span: z.literal("lessons"), mode: z.enum(["tools", "prompt"]), pool: N, shown: N, history_calls: N }).strict(),
  // a review's verdict and a handoff note: whether it approved and how much was said, never what
  z.object({ ...base, span: z.literal("verdict"), approve: z.boolean(), comments: N }).strict(),
  z.object({ ...base, span: z.literal("handoff"), bytes: N }).strict(),
  z
    .object({
      ...base,
      span: z.literal("stage.end"),
      status: Status,
      rounds: N,
      ms: N,
      tokens_total: N,
      files_changed: N,
      lines_added: N,
      lines_deleted: N,
      context: z.enum(["ok", "polluted", "unknown"]).optional(), // context guard verdict
      next: Id.optional(), // the stage the graph goes to next, or "end"
      interventions: N.optional(), // messages, pauses and stops from a person (their content is never recorded)
      models: z.array(Id).optional(), // the model ids the harness reported for this visit
      todos_total: N.optional(), // the items of the visit's last todo list, and how many were done: never their texts
      todos_done: N.optional(),
      subagents: N.optional(), // the agents the harness started inside the visit, their tokens, and the count per type
      subagent_tokens: N.optional(),
      subagent_types: Counts.optional(),
      stack_up_ms: N.optional(), // a stage with a stack: how long up took
      stack_ok: z.boolean().optional(), // and whether it came up
      agents: N.optional(), // a swarm stage: how many agents ran
      conflicts: N.optional(), // a swarm stage: agent branches that did not merge
      failed: N.optional(), // a swarm stage: agents that did not pass
    })
    .strict(),
  z
    .object({
      ...base,
      span: z.literal("turn"),
      round: N,
      ms: N,
      stop_reason: Status,
      tool_calls_by_kind: Counts,
      tool_calls_final: Counts,
      permissions: Counts,
      tokens_in: N.optional(),
      tokens_out: N.optional(),
      tokens_total: N.optional(),
      tokens_cached_read: N.optional(),
      context_used: N.optional(),
      context_start: N.optional(), // first context size reported in the turn: the guard's signal
      context_size: N.optional(),
      cost_micro_usd: N.optional(),
    })
    .strict(),
  z
    .object({
      ...base,
      span: z.literal("gate"),
      slot: Id,
      plugin: Id,
      role: z.enum(["block", "warn", "shadow"]),
      visibility: z.enum(["agent", "gate", "hidden"]),
      round: N,
      status: z.enum(["pass", "fail", "error", "identity"]),
      findings: N,
      ms: N,
    })
    .strict(),
  // what became of a run's change in the project's history, recorded later (docs/specs/outcomes.md):
  // numbers, booleans, enums and the run id only, so it has none of the other spans' identifiers
  z
    .object({
      v: base.v, ts: base.ts, run: base.run, source: base.source, span: z.literal("outcome"),
      landed: z.enum(["merged", "squashed", "abandoned", "pending"]), final: z.boolean(), horizon_days: z.number().nonnegative(),
      added: N.optional(), fixed_hand: N.optional(), fixed_jig: N.optional(), survival: z.number().min(0).max(1).optional(),
      reverted: z.boolean().optional(), ci: z.enum(["pass", "fail", "none", "unknown"]).optional(),
    })
    .strict(),
  z.object({ ...base, span: z.literal("harness_connected") }).strict(),
  z.object({ ...base, span: z.literal("tools_listed"), tools_exposed: N }).strict(),
  z
    .object({ ...base, span: z.literal("upstream"), server: Id, status: Status, ms: N, tools_total: N, tools_exposed: N })
    .strict(),
  z
    .object({
      ...base,
      span: z.literal("tool"),
      server: Id,
      tool: Id,
      status: z.enum(["ok", "error", "tool_error", "denied_not_exposed", "denied_budget", "denied_rule", "timeout"]),
      ms: N,
      bytes: N,
      findings: N.optional(),
    })
    .strict(),
]);
export type TelemetryEvent = z.infer<typeof TelemetryEvent>;

export type Ctx = { run: string; variant: string; fp: string; topo?: string; task: string; stage?: string; harness?: string; visit?: number; agent?: number; agent_role?: string };

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** What a stage of a running workflow records, under its run's context. */
export type EventBody = DistributiveOmit<Exclude<TelemetryEvent, { span: "outcome" }>, keyof Ctx | "v" | "ts" | "source">;
export type OutcomeFields = Omit<Extract<TelemetryEvent, { span: "outcome" }>, "v" | "ts" | "run" | "source" | "span">;

export type Sink = { emit: (ctx: Ctx, body: EventBody) => void; outcome: (run: string, fields: OutcomeFields) => void; rejected: () => number };

/** Validate-then-append sink. Rejected records are counted, never written and never echoed. */
export function createSink(file: string, source: "kernel" | "proxy"): Sink {
  mkdirSync(dirname(file), { recursive: true });
  let rejected = 0;
  const write = (record: object) => {
    const parsed = TelemetryEvent.safeParse({ v: 1, ts: Date.now(), source, ...record });
    if (parsed.success) return appendFileSync(file, `${JSON.stringify(parsed.data)}\n`);
    rejected++;
    process.stderr.write(`jig: telemetry record rejected (${parsed.error.issues.map((i) => i.path.join(".")).join(", ")})\n`);
  };
  return {
    emit: (ctx, body) => write({ ...ctx, ...body }),
    outcome: (run, fields) => write({ ...fields, run, span: "outcome" }),
    rejected: () => rejected,
  };
}

export function readEvents(file: string): TelemetryEvent[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as TelemetryEvent);
}
