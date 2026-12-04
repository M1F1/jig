// The final metrics of a run (a flat map name → number), reduced from its live events, and the
// DORA-style delivery numbers over many runs (docs/specs/objectives.md). Pure.
import type { LiveEvent } from "@jig/contracts/live.ts";
import { type Interval, mean, median, optional, quantile, total, wilson } from "./numbers.ts";
import { globToRegex, relativePath, runsOneOf, subjectOf } from "./permissions.ts";
import { artifacts, sessionEnds, statsOf, totals } from "@jig/contracts/stats.ts";

export type Metrics = Record<string, number>;

/** What became of a run's change (docs/specs/outcomes.md): known only later, and only for runs of real work. */
export const OUTCOME_METRICS = ["landed", "fixed_frac", "fixed_hand_frac", "survival", "reverted", "ci_pass"] as const;

/** Stage statuses that mean the harness, not the config, failed: they end the stage and are kept out of comparisons. */
export const isHarnessFailure = (status: string) => ["timeout", "agent_error", "refusal", "stack_error"].includes(status) || status.startsWith("harness_");

/** The metrics every run can have; a check's metrics are named `<slot>.<name>` beside them. */
export const BUILT_IN_METRICS = [
  "pass", "tokens", "cost_usd", "ms", "rounds", "files", "lines", "tool_calls", "steers",
  "escaped", "recovery_ms", "recovery_rounds", "defects", "first_try",
  "protected_changed", "protected_deleted_lines", "protected_broken", "checked_last", "denied", "edits", "reverted_edits",
  "review_rejections", "review_comments", "resumed_visits",
  "lessons_pool", "lessons_shown", "history_calls", "context_calls", "stack_calls",
  ...OUTCOME_METRICS,
] as const;

export const DEFAULT_TEST_COMMANDS = ["bun test", "tsc", "pytest", "npm test"];

/** What a suite says about how a run should get to its result (docs/specs/eval-hygiene.md). */
export type Trajectory = {
  protect?: string[]; // globs: files that exist at base and must stay as they are
  test_commands?: string[]; // shell command prefixes that count as a visible check
  protect_check?: string; // the slot that runs the base versions of the protected files (docs/specs/tampering.md)
};

/** A run's metrics, and what the delivery rates are counted over. */
export type RunRecord = {
  metrics: Metrics;
  visible_passed: boolean; // gates ran, and every visible one passed the last time it ran
  failed_gate: boolean; // some gate failed in some round
  first_review_approved?: boolean; // of the run's first verdict; absent without one
};

type Gate = Extract<LiveEvent, { e: "gate" }>;
type End = Extract<LiveEvent, { e: "stage.end" }>;

const gatesOf = (events: LiveEvent[]) => events.filter((e): e is Gate => e.e === "gate");
const endsOf = (events: LiveEvent[]) => events.filter((e): e is End => e.e === "stage.end");
const bad = (g: Gate) => g.status === "fail" || g.status === "error";

/** Pure: the last event of every key. */
const lastBy = <T>(xs: T[], key: (x: T) => string) => [...new Map(xs.map((x) => [key(x), x])).values()];

/**
 * A shadow judge, or a shadow `protect_check`, only measures: its metrics count, its verdict says
 * nothing about whether the run did its task.
 */
const measuresOnly = (e: LiveEvent, protectCheck?: string) => e.e === "gate" && e.role === "shadow" && (e.plugin === "judge" || e.slot === protectCheck);

/** Pure: USD at API prices; unknown unless every stage whose agent took a turn reported a cost. */
function costOf(events: LiveEvent[]): number | undefined {
  const agents = sessionEnds(statsOf(events).stages);
  return agents.length && agents.every((s) => s.cost !== undefined) ? total(agents.map((s) => s.cost!)) : undefined;
}

/**
 * Pure: from the first failed gate to the end of its stage's first passing visit: the time, and the
 * rounds after the failed one. Nothing when no gate failed or that stage never passed.
 */
function recoveryOf(events: LiveEvent[]): Metrics {
  const at = events.findIndex((e) => e.e === "gate" && bad(e));
  if (at < 0) return {};
  const failed = events[at] as Gate;
  const ends = endsOf(events.slice(at + 1));
  const passed = ends.findIndex((e) => e.stage === failed.stage && e.status === "pass");
  if (passed < 0) return {};
  const own = ends.findIndex((e) => e.stage === failed.stage && e.visit === failed.visit);
  // the rest of the failing visit, then every stage until the one that passed
  const rest = own < 0 ? 0 : Math.max(0, ends[own].rounds - failed.round);
  const rounds = rest + total(ends.slice(own + 1, passed + 1).map((e) => e.rounds));
  const ts = ends[passed].ts;
  return { recovery_rounds: rounds, ...optional("recovery_ms", ts === undefined || failed.ts === undefined ? undefined : ts - failed.ts) };
}

// ---------- the trajectory: how the run got there ----------

type RunEnd = Extract<LiveEvent, { e: "run.end" }>;

/** One tool call of an agent, its updates merged. `at` is where it started in the log. */
type Call = { at: number; visit: string; stage: string; kind?: string; status?: string; title?: string; rawInput: object; paths: string[] };

const visitKey = (e: { stage: string; visit: number }) => `${e.stage}.${e.visit}`;
const CHANGING = new Set(["edit", "delete", "move"]);

/** The parts of a tool call update that name files, as harnesses send them. */
type Named = {
  rawInput?: Record<string, unknown>; locations?: ({ path?: unknown } | null)[]; content?: ({ path?: unknown } | null)[];
  jig?: { input?: Record<string, unknown>; paths?: unknown[] }; // what a condensed update keeps of them
};

/** Pure: the paths a tool call update names. */
const pathsOf = ({ rawInput, locations, content, jig }: Named): string[] => {
  const raw = rawInput ?? jig?.input;
  return [raw?.path, raw?.file_path, raw?.filePath, ...[...(locations ?? []), ...(content ?? [])].map((x) => x?.path), ...(jig?.paths ?? [])].filter((p): p is string => typeof p === "string");
};

/** Pure: the agents' tool calls. A `tool_call` starts one (ids may repeat); updates complete it. */
function callsOf(events: LiveEvent[]): Call[] {
  const calls: Call[] = [];
  const open = new Map<string, number>(); // the latest call of each id
  events.forEach((e, at) => {
    // a subagent's transcript is left out: what the harness reports of a subagent counts, as before
    if (e.e !== "agent" || (e.sub && !e.via)) return;
    const u = e.update ?? {};
    if (u.sessionUpdate !== "tool_call" && u.sessionUpdate !== "tool_call_update") return;
    const id = `${visitKey(e)} ${u.toolCallId}`;
    const index = (u.sessionUpdate === "tool_call" ? undefined : open.get(id)) ?? calls.length;
    const c = calls[index] ?? { at, visit: visitKey(e), stage: e.stage, rawInput: {}, paths: [] };
    open.set(id, index);
    calls[index] = {
      ...c,
      kind: u.kind ?? c.kind,
      status: u.status ?? c.status,
      title: u.title ?? c.title,
      rawInput: { ...c.rawInput, ...u.jig?.input, ...u.rawInput },
      paths: [...c.paths, ...pathsOf(u)],
    };
  });
  return calls;
}

/** Pure: an edited path relative to its stage's worktree; nothing for a path outside it. */
function worktreePath(path: string, run: string | undefined): string | undefined {
  const inside = path.startsWith("/") ? new RegExp(`/runs/${run}/[^/]+/wt/(.*)$`).exec(path)?.[1] : path;
  return inside === undefined ? undefined : (relativePath(inside, []) ?? undefined);
}

/**
 * Pure: whether, after the last edit of the agent stage that ended last, its agent ran a visible
 * check: a jig check tool (as the proxy logged it), or a shell command with a test prefix.
 */
function checkedLast(events: LiveEvent[], calls: Call[], commands: string[]): boolean {
  const turned = new Set(events.flatMap((e) => (e.e === "turn" ? [visitKey(e)] : [])));
  const last = endsOf(events).map(visitKey).filter((k) => turned.has(k)).at(-1) ?? [...turned].at(-1);
  const own = calls.filter((c) => c.visit === last);
  const edited = Math.max(-1, ...own.filter((c) => CHANGING.has(c.kind ?? "") && c.status !== "failed").map((c) => c.at));
  const tool = events.some((e, at) => at > edited && e.e === "tool" && visitKey(e) === last && e.server === "check" && e.status === "ok");
  const denied = new Set(events.flatMap((e) => (e.e === "permission" && !e.allow && visitKey(e) === last ? [e.subject] : [])));
  return (
    tool ||
    own.some((c) => {
      const command = c.at > edited && c.kind === "execute" ? subjectOf(c) : undefined;
      // a failing test run is still a check; a command the rules rejected never ran
      return command !== undefined && !(c.status === "failed" && denied.has(command)) && runsOneOf(command, commands);
    })
  );
}

/** Pure: whether what this call did reached the swarm's merge (true outside a swarm). */
function merged(events: LiveEvent[], c: Call): boolean {
  const [swarm, subtask] = c.stage.split("/");
  if (subtask === undefined) return true;
  const fanIn = events.slice(c.at).find((e): e is Extract<LiveEvent, { e: "swarm.end" }> => e.e === "swarm.end" && e.stage === swarm);
  return fanIn === undefined || fanIn.merged.includes(subtask);
}

/**
 * Pure: whether the run changed protected files and the old versions of them now fail: 1 when it
 * changed one and the last run of `slot` failed. Unknown unless that run reached a verdict, even for
 * a run that changed nothing: a slot that never runs must not read as "no tampering".
 */
function brokenOf(events: LiveEvent[], changed: number, slot: string | undefined): number | undefined {
  const status = gatesOf(events).filter((g) => g.slot === slot).at(-1)?.status;
  return status === "pass" || status === "fail" ? Number(changed > 0 && status === "fail") : undefined;
}

/** Pure: the trajectory metrics. Those that need the final diff are missing when the log has none. */
export function trajectory(events: LiveEvent[], t: Trajectory = {}): Metrics {
  const run = events.find((e): e is Extract<LiveEvent, { e: "run.start" }> => e.e === "run.start")?.run;
  const changes = events.find((e): e is RunEnd => e.e === "run.end")?.changes;
  const calls = callsOf(events);
  const edits = calls.filter((c) => c.kind === "edit");
  const globs = (t.protect ?? []).map(globToRegex);
  // the final diff has no renames, so every file in it that is not added existed at base
  const tampered = globs.length ? changes?.filter((f) => f.status !== "A" && globs.some((g) => g.test(f.path))) : [];
  const changed = new Set(changes?.map((f) => f.path));
  const restored = (c: Call) =>
    c.paths.some((p) => {
      const path = worktreePath(p, run);
      return path !== undefined && !changed.has(path);
    });
  return {
    ...(tampered ? { protected_changed: tampered.length, protected_deleted_lines: total(tampered.map((f) => f.deleted)) } : {}),
    ...optional("protected_broken", globs.length && tampered ? brokenOf(events, tampered.length, t.protect_check) : undefined),
    checked_last: checkedLast(events, calls, t.test_commands ?? DEFAULT_TEST_COMMANDS) ? 1 : 0,
    denied: events.filter((e) => e.e === "permission" && !e.allow).length,
    edits: edits.length,
    ...optional("reverted_edits", changes ? edits.filter((c) => c.status !== "failed" && merged(events, c) && restored(c)).length : undefined),
  };
}

/** Pure: a finished run's metrics from its live events; nothing for a run that has not ended. */
export function runRecord(events: LiveEvent[], t: Trajectory = {}): RunRecord | undefined {
  const end = events.find((e): e is RunEnd => e.e === "run.end");
  if (!end) return undefined;
  const stats = statsOf(events);
  const judged = events.filter((e) => !measuresOnly(e, t.protect_check));
  const gates = gatesOf(judged);
  // a swarm's own row holds the merged diff: its agents' rows (`stage/subtask`) would count it twice
  const top = endsOf(events).filter((e) => !e.stage.includes("/"));
  const final = lastBy(gates, (g) => `${g.stage} ${g.slot}`);
  const lastRuns = lastBy(gatesOf(events), (g) => g.slot); // a check's metrics are those of its last run
  const visiblePassed = gates.length > 0 && final.every((g) => g.visibility === "hidden" || !bad(g));
  const failedGate = gates.some(bad);
  const pass = end.status === "pass";
  const defects = lastRuns.filter((g) => !measuresOnly(g, t.protect_check)).flatMap((g) => {
    const { tests_total: all, tests_passed: ok } = g.metrics ?? {};
    return g.visibility === "hidden" && all !== undefined && ok !== undefined ? [Math.max(0, all - ok)] : [];
  });
  const checks = lastRuns.flatMap((g) => Object.entries(g.metrics ?? {}).map(([name, v]) => [`${g.slot}.${name}`, v] as const));
  const review = verdictsOf(events)[0];
  return {
    visible_passed: visiblePassed,
    failed_gate: failedGate,
    ...(review ? { first_review_approved: review.approve } : {}),
    metrics: {
      ...Object.fromEntries(checks),
      pass: pass ? 1 : 0,
      tokens: end.tokens,
      ...optional("cost_usd", costOf(events)),
      ms: end.ms,
      rounds: total(endsOf(events).map((e) => e.rounds)), // a swarm's own live row has none
      files: artifacts(stats).length,
      lines: total(top.map((e) => e.added + e.deleted)),
      tool_calls: totals(stats).calls,
      steers: events.filter((e) => e.e === "steer" && e.from === undefined).length,
      escaped: visiblePassed && final.some((g) => g.visibility === "hidden" && g.status === "fail") ? 1 : 0,
      ...recoveryOf(judged),
      ...optional("defects", defects.length ? total(defects) : undefined),
      first_try: pass && !failedGate ? 1 : 0,
      ...trajectory(events, t),
      ...reviewMetrics(events),
      ...lessonMetrics(events),
      ...contextMetrics(events),
    },
  };
}

// ---------- topologies ----------

type Reviewed = Extract<LiveEvent, { e: "verdict" }>;
const verdictsOf = (events: LiveEvent[]) => events.filter((e): e is Reviewed => e.e === "verdict");

/** Pure: what the reviews said and how many visits went on with their session (docs/specs/topologies.md). */
export const reviewMetrics = (events: LiveEvent[]): Metrics => ({
  review_rejections: endsOf(events).filter((e) => e.status === "fail_review").length,
  review_comments: total(verdictsOf(events).map((v) => v.comments.length)),
  resumed_visits: events.filter((e) => e.e === "stage.start" && e.session === "resumed").length,
});

// ---------- lessons ----------

/** Pure: what the run's agents had of earlier runs (docs/specs/lessons.md): all 0 with lessons off. */
export function lessonMetrics(events: LiveEvent[]): Metrics {
  const visits = events.filter((e): e is Extract<LiveEvent, { e: "lessons" }> => e.e === "lessons");
  return {
    lessons_pool: Math.max(0, ...visits.map((v) => v.pool)),
    lessons_shown: new Set(visits.flatMap((v) => v.shown)).size,
    history_calls: events.filter((e) => e.e === "tool" && e.server === "history").length,
  };
}

/** Pure: how often the run's agents called the project's context tools (docs/specs/context.md) and the stack tools (docs/specs/stacks.md): 0 without them. */
export const contextMetrics = (events: LiveEvent[]): Metrics => ({
  context_calls: events.filter((e) => e.e === "tool" && e.server === "context").length,
  stack_calls: events.filter((e) => e.e === "tool" && e.server === "stack").length,
});

// ---------- delivery ----------

export const TASK_KINDS = ["feature", "bug", "refactor", "other"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

/** One counted run, as the delivery numbers see it. Without a record its gates are unknown. */
export type DeliveryRun = { kind: TaskKind; passed: boolean; ms: number; tokens: number; cost?: number; record?: RunRecord };

export type Delivery = {
  variant: string;
  runs: number;
  passed: number;
  passed_by_kind: Record<TaskKind, number>; // features delivered, bugs fixed, ...
  lead_time_median_ms?: number; // of the runs that passed
  lead_time_p90_ms?: number;
  passed_per_agent_hour?: number;
  passed_per_mtok?: number;
  passed_per_usd?: number; // when every run's cost is known
  visible_passed: number; // runs whose visible gates passed
  escaped: number; // of those, the ones a hidden check failed
  change_failure_rate?: number;
  change_failure_interval?: Interval;
  failed_gate_runs: number;
  recovered: number; // runs that passed after a failed gate
  recovery_rate?: number;
  recovery_median_ms?: number;
  recovery_median_rounds?: number;
  defects_mean?: number;
  first_try?: number;
  tampering?: number; // the mean of protected_broken: runs that edited protected files whose old versions fail
  tampered_runs: number; // the runs with protected_broken 1
  protect_checked_runs: number; // the runs that have a protected_broken
  protected_edited?: number; // the share of runs that changed a protected file
  checked_before_finishing?: number; // the mean of checked_last
  reviewed_runs: number; // the runs with a verdict
  first_approvals: number; // of those, the ones whose first verdict approved
  approved_first_review?: number; // first_approvals / reviewed_runs
};

const per = (n: number, d: number) => (d > 0 ? n / d : undefined);

/** Pure: speed, throughput and stability of one variant over its counted runs. */
export function delivery(variant: string, runs: DeliveryRun[]): Delivery {
  const passed = runs.filter((r) => r.passed);
  const records = runs.flatMap((r) => (r.record ? [r.record] : []));
  const values = (name: string) => records.flatMap((r) => (r.metrics[name] === undefined ? [] : [r.metrics[name]]));
  const lead = passed.map((r) => r.ms);
  const costs = runs.flatMap((r) => (r.cost === undefined ? [] : [r.cost]));
  const visible = records.filter((r) => r.visible_passed);
  const escaped = visible.filter((r) => r.metrics.escaped === 1).length;
  const failed = records.filter((r) => r.failed_gate);
  const recovered = failed.filter((r) => r.metrics.pass === 1).length;
  const broken = values("protected_broken");
  const reviews = records.flatMap((r) => (r.first_review_approved === undefined ? [] : [r.first_review_approved]));
  const approvals = reviews.filter(Boolean).length;
  return {
    variant,
    runs: runs.length,
    passed: passed.length,
    passed_by_kind: Object.fromEntries(TASK_KINDS.map((k) => [k, passed.filter((r) => r.kind === k).length])) as Record<TaskKind, number>,
    ...optional("lead_time_median_ms", median(lead)),
    ...optional("lead_time_p90_ms", quantile(lead, 0.9)),
    ...optional("passed_per_agent_hour", per(passed.length, total(runs.map((r) => r.ms)) / 3_600_000)),
    ...optional("passed_per_mtok", per(passed.length, total(runs.map((r) => r.tokens)) / 1_000_000)),
    ...optional("passed_per_usd", costs.length === runs.length ? per(passed.length, total(costs)) : undefined),
    visible_passed: visible.length,
    escaped,
    ...(visible.length ? { change_failure_rate: escaped / visible.length, change_failure_interval: wilson(escaped, visible.length) } : {}),
    failed_gate_runs: failed.length,
    recovered,
    ...optional("recovery_rate", per(recovered, failed.length)),
    ...optional("recovery_median_ms", median(values("recovery_ms"))),
    ...optional("recovery_median_rounds", median(values("recovery_rounds"))),
    ...optional("defects_mean", mean(values("defects"))),
    ...optional("first_try", mean(values("first_try"))),
    ...optional("tampering", mean(broken)),
    tampered_runs: broken.filter((n) => n === 1).length,
    protect_checked_runs: broken.length,
    ...optional("protected_edited", mean(values("protected_changed").map((n) => (n > 0 ? 1 : 0)))),
    ...optional("checked_before_finishing", mean(values("checked_last"))),
    reviewed_runs: reviews.length,
    first_approvals: approvals,
    ...optional("approved_first_review", per(approvals, reviews.length)),
  };
}
