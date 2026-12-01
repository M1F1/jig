// `jig bench`: an experiment over a suite of tasks (docs/specs/bench.md). The suite file, the plan,
// the state transitions and the report are pure functions of data; only `loadSuite` reads files.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { type Delivery, type RunRecord, TASK_KINDS, type TaskKind, type Trajectory, delivery } from "../flow/metrics.ts";
import { type Interval, mean, median, optional, overlap, total, wilson } from "../flow/numbers.ts";
import { DEFAULT_LENS, type Lens, Objective, type ObjectiveReport, type Scored, missingMetrics, objectiveReport } from "./objective.ts";
import { type Factory, HUMAN, IDENTITY, parseHarness } from "../flow/config.ts";
import { JUDGE } from "../flow/judge.ts";
import type { TelemetryEvent } from "@jig/contracts/telemetry.ts";
import { type LimitWindow, type Reading, clock } from "@jig/contracts/limits.ts";
import { canonical, git, sha, short } from "@jig/contracts/util.ts";

export { type Interval, median, wilson };

// ---------- the suite ----------

// the id is the run's task id in telemetry (96 characters at most) and part of paths ({task_id})
const TaskId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,95}$/, "must match [a-z0-9][a-z0-9._-]* (at most 96 characters)");

export const SPLITS = ["dev", "holdout"] as const;
export type Split = (typeof SPLITS)[number];
/** Which tasks a benchmark runs. */
export const SPLIT_FILTERS = [...SPLITS, "all"] as const;
export type SplitFilter = (typeof SPLIT_FILTERS)[number];

/** A zone's name in a company policy: an identifier, so it may go to telemetry. */
export const ZONE_NAME = /^[a-z][a-z0-9_-]{0,63}$/;

/** What says which zone a task belongs to: the suite's `zone`, or the paths the task changes. */
export type Zoning = { zone?: string; paths?: string[] };

/** Pure: the paths a patch changes, both names of a renamed file. */
export function patchPaths(patch: string): string[] {
  const fromGit = [...patch.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)].flatMap((m) => [m[1], m[2]]);
  // a plain unified diff has no `diff --git` lines
  const plain = fromGit.length ? [] : [...patch.matchAll(/^(?:---|\+\+\+) [ab]\/([^\t\n]+)/gm)].map((m) => m[1]);
  return [...new Set([...fromGit, ...plain])];
}

/** Pure: a task's zoning: its own `paths`, else the paths its solution patch changes; and its `zone`. */
export function zoningOf(task: Zoning, patch?: string): Zoning {
  const paths = task.paths ?? patchPaths(patch ?? "");
  return { ...(task.zone ? { zone: task.zone } : {}), ...(paths.length ? { paths } : {}) };
}

const SuiteTask = z
  .object({
    id: TaskId, file: z.string().optional(), text: z.string().min(1).optional(), solution: z.string().optional(),
    kind: z.enum(TASK_KINDS).default("other"), split: z.enum(SPLITS).default("dev"), objective: Objective.optional(),
    base: z.string().min(1).optional(), // this task's own start commit, instead of the suite's
    // for a company policy (docs/specs/recommend.md): where the task lies, instead of the solution's paths
    paths: z.array(z.string().min(1)).min(1).optional(), zone: z.string().regex(ZONE_NAME).optional(),
  })
  .strict()
  .refine((t) => (t.file === undefined) !== (t.text === undefined), { message: "needs exactly one of file and text" });

export const SuiteFile = z
  .object({
    version: z.literal(1), project: z.string(), base: z.string().optional(), objective: Objective.optional(),
    snapshot: z.boolean().optional(), // run each task on a repo with one commit, the tree of its base
    protect: z.array(z.string().min(1)).optional(), test_commands: z.array(z.string().min(1)).optional(),
    protect_check: z.string().min(1).optional(), // the factory slot that runs the base versions of the protected files
    tasks: z.array(SuiteTask).min(1),
  })
  .strict();
export type SuiteFile = z.infer<typeof SuiteFile>;

const duplicates = (xs: string[]) => [...new Set(xs.filter((x, i) => xs.indexOf(x) !== i))];

/** Pure: parsed YAML → the suite, or the list of problems. */
export function parseSuite(raw: unknown): { suite: SuiteFile; problems: [] } | { suite?: undefined; problems: string[] } {
  const r = SuiteFile.safeParse(raw);
  if (!r.success) return { problems: r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) };
  const twice = duplicates(r.data.tasks.map((t) => t.id));
  return twice.length ? { problems: twice.map((id) => `duplicate task id ${id}`) } : { suite: r.data, problems: [] };
}

export type Task = Zoning & { id: string; text: string; base?: string; kind?: TaskKind; split?: Split; objective?: Objective; solution?: string };
/** A loaded suite: absolute paths, task texts read, and the hash of what a run depends on. */
export type Suite = { path: string; project: string; base?: string; snapshot?: boolean;objective?: Objective; trajectory?: Trajectory; tasks: Task[]; hash: string };

/** Pure: what the suite says about trajectories. */
const trajectoryOf = (s: Trajectory): Trajectory => ({
  ...(s.protect ? { protect: s.protect } : {}), ...(s.test_commands ? { test_commands: s.test_commands } : {}),
  ...(s.protect_check ? { protect_check: s.protect_check } : {}),
});

/** Pure: what a suite optimizes: its objective (the pass rate without one), and the tasks that replace it. */
export const lensOf = (s: { objective?: Objective; tasks: Pick<Task, "id" | "objective">[] }): Lens => ({
  objective: s.objective ?? DEFAULT_LENS.objective,
  tasks: Object.fromEntries(s.tasks.flatMap((t) => (t.objective ? [[t.id, t.objective]] : []))),
});

/**
 * Pure: changes when the project, a base, `snapshot` or a task's id, text or split changes (solutions
 * never reach a run). `dev`, no own base and no snapshot are the defaults and add nothing, so a suite
 * without them keeps its hash.
 */
export const suiteHash = (s: Pick<SuiteFile, "project" | "base" | "snapshot">, tasks: Task[]) =>
  sha(canonical({
    project: s.project, base: s.base ?? null, ...(s.snapshot ? { snapshot: true } : {}),
    tasks: tasks.map(({ id, text, split, base }) => ({ id, text, ...(split === "holdout" ? { split } : {}), ...(base ? { base } : {}) })),
  })).slice(0, 12);

/** Pure: the git ref a task starts from. */
export const taskRef = (suite: { base?: string }, task: { base?: string }) => task.base ?? suite.base ?? "HEAD";

/** Edge: is this directory the root of a git repository? */
const isRepoRoot = (dir: string) => {
  try {
    return realpathSync(git(dir, ["rev-parse", "--show-toplevel"])) === realpathSync(dir);
  } catch {
    return false;
  }
};

/** Edge: read a suite file and the files it names. Throws with every problem found. */
export function loadSuite(path: string): Suite {
  const abs = resolve(path);
  const reject = (problems: string[]): never => {
    throw new Error(`suite ${path}: ${problems.join("; ")}`);
  };
  if (!existsSync(abs)) return reject(["not found"]);
  const r = parseSuite(parse(readFileSync(abs, "utf8")));
  if (!r.suite) return reject(r.problems);
  const { suite } = r;
  const at = (p: string) => resolve(dirname(abs), p);
  const project = at(suite.project);
  const problems = [
    ...(isRepoRoot(project) ? [] : [`project ${suite.project} is not a git repo`]),
    ...suite.tasks.flatMap((t) => [t.file, t.solution].flatMap((f) => (f !== undefined && !existsSync(at(f)) ? [`task ${t.id}: file ${f} not found`] : []))),
  ];
  if (problems.length) return reject(problems);
  const tasks = suite.tasks.map((t) => ({
    id: t.id, kind: t.kind, split: t.split, text: t.text ?? readFileSync(at(t.file!), "utf8"), ...(t.base ? { base: t.base } : {}),
    ...(t.objective ? { objective: t.objective } : {}), ...(t.solution ? { solution: at(t.solution) } : {}),
    ...(t.paths ? { paths: t.paths } : {}), ...(t.zone ? { zone: t.zone } : {}),
  }));
  return {
    path: abs, project, ...(suite.base ? { base: suite.base } : {}), ...(suite.snapshot ? { snapshot: true } : {}),...(suite.objective ? { objective: suite.objective } : {}),
    trajectory: trajectoryOf(suite), tasks, hash: suiteHash(suite, tasks),
  };
}

/** Pure: the tasks named in "a,b" (all of them without a filter), in suite order. */
export function selectTasks<T extends { id: string }>(tasks: T[], filter?: string): T[] {
  if (filter === undefined) return tasks;
  const want = filter.split(",").map((x) => x.trim()).filter(Boolean);
  const unknown = want.filter((id) => !tasks.some((t) => t.id === id));
  if (unknown.length || !want.length) throw new Error(unknown.length ? `unknown task(s): ${unknown.join(", ")}` : "no task selected");
  return tasks.filter((t) => want.includes(t.id));
}

/** Pure: the tasks of a split, narrowed by "a,b"; naming a task of another split is an error. */
export function splitTasks<T extends { id: string; split?: Split }>(tasks: T[], split: SplitFilter, filter?: string): T[] {
  const named = selectTasks(tasks, filter);
  const selected = named.filter((t) => split === "all" || (t.split ?? "dev") === split);
  const outside = filter === undefined ? [] : named.filter((t) => !selected.includes(t));
  if (outside.length) throw new Error(`task(s) not in split ${split}: ${outside.map((t) => t.id).join(", ")} (see --split)`);
  if (!selected.length) throw new Error(`no task in split ${split}`);
  return selected;
}

// ---------- the holdout ledger ----------

/** One benchmark that ran holdout tasks (a line of $JIG_HOME/bench/holdout.ndjson). */
export type HoldoutEntry = { date: string; suite_hash: string; bench: string; fps: string[] };
export const HOLDOUT_REMINDER = "holdout: run this when a variant is chosen on dev, not to choose it";
export const HOLDOUT_LOOKS = 3;

/** Pure: the warning once a suite's holdout has been run for several different sets of variants. */
export function holdoutWarning(ledger: HoldoutEntry[], suite: string): string | undefined {
  const sets = new Set(ledger.filter((e) => e.suite_hash === suite).map((e) => canonical([...new Set(e.fps)].sort()))).size;
  return sets >= HOLDOUT_LOOKS
    ? `warning: the holdout of this suite has been run for ${sets} different sets of variants. It has been looked at often enough that it starts to be part of tuning: add new holdout tasks`
    : undefined;
}

// ---------- the plan ----------

export type Cell = { task: string; variant: string; repeat: number };

/** Pure: a seeded shuffle: the order of the items' hashes under the key. */
const shuffle = (xs: string[], key: unknown[]) =>
  xs.map((x) => ({ x, h: sha(canonical([...key, x])) })).sort((a, b) => a.h.localeCompare(b.h)).map(({ x }) => x);

/**
 * Pure: every (task, variant, repeat) once. Repeat-major, so a benchmark stopped half way covers
 * every variant about equally; inside a repeat the tasks, and the variants of each task, are shuffled.
 */
export const benchPlan = (tasks: string[], variants: string[], repeats: number, seed: number): Cell[] =>
  Array.from({ length: repeats }, (_, i) => i + 1).flatMap((repeat) =>
    shuffle(tasks, [seed, repeat]).flatMap((task) => shuffle(variants, [seed, repeat, task]).map((variant) => ({ task, variant, repeat }))),
  );

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export const planSummary = (tasks: number, variants: number, repeats: number) =>
  `${count(tasks * variants * repeats, "run")} (${count(tasks, "task")} × ${count(variants, "variant")} × ${count(repeats, "repeat")})`;

// ---------- state ----------

export type CellStatus = "pending" | "done" | "harness_failure";
/** `run` is the cell's latest run; `failed` lists every run of it that ended in a harness failure. */
export type StateCell = Cell & { status: CellStatus; run?: string; failed: string[] };

export type BenchState = {
  version: 1;
  id: string;
  suite: string;
  suite_hash: string;
  factory: string;
  base: string; // the suite's base commit, resolved when the benchmark started
  bases?: Record<string, string>; // the commit each task's runs start from (absent in older benchmarks: `base`)
  snapshot?: boolean; // the runs are on snapshots of those commits
  started?: number; // when it started, in ms: its lesson pool is frozen then (absent in older benchmarks)
  seed: number;
  repeats: number;
  tasks: string[]; // in suite order
  variants: string[]; // in experiment order: the first one is the baseline
  fp: Record<string, string>;
  bfp?: Record<string, string>; // each variant's behaviour fingerprint (absent in older benchmarks)
  split?: SplitFilter; // absent in benchmarks from before there were splits
  // how the report reads the runs, as the suite said at the start (absent in older benchmarks)
  trajectory?: Trajectory;
  kinds?: Record<string, TaskKind>;
  lens?: Lens;
  zoning?: Record<string, Zoning>; // for a company policy (absent in older benchmarks)
  cells: StateCell[];
};

export const pendingCells = (plan: Cell[]): StateCell[] => plan.map((c) => ({ ...c, status: "pending", failed: [] }));

/** Pure: the state after cell `index` ran. */
export const cellDone = (s: BenchState, index: number, r: { run: string; harnessFailure: boolean }): BenchState => ({
  ...s,
  cells: s.cells.map((c, i) =>
    i === index ? { ...c, run: r.run, status: r.harnessFailure ? "harness_failure" : "done", failed: r.harnessFailure ? [...c.failed, r.run] : c.failed } : c,
  ),
});

/** Pure: the cells still to run, as indexes in plan order. Harness failures are tried again. */
export const nextCells = (cells: Pick<StateCell, "status">[]) => cells.flatMap((c, i) => (c.status === "done" ? [] : [i]));

export const FAILURES_IN_A_ROW = 2;
export type Stop = "harness_failures" | "max_runs";

/** Pure: whether to stop, given the outcomes of the runs of this invocation. */
export function shouldStop(ran: CellStatus[], maxRuns?: number): Stop | undefined {
  const last = ran.slice(-FAILURES_IN_A_ROW);
  if (last.length === FAILURES_IN_A_ROW && last.every((s) => s === "harness_failure")) return "harness_failures";
  return maxRuns !== undefined && ran.length >= maxRuns ? "max_runs" : undefined;
}

/** The share of a subscription limit at which a benchmark stops before its next run (`--limit-stop`). */
export const LIMIT_STOP = 0.9;

/** Pure: the harnesses whose agents a run of this config may use: its stages', swarm roles' and judges'. */
export function harnessesOf(cfg: Factory): string[] {
  const stages = Object.values(cfg.workflow);
  const agents = stages.flatMap((st) => (st.swarm ? Object.values(st.swarm.roles).map((r) => r.harness ?? st.harness) : [st.harness]));
  const gated = new Set(stages.flatMap((st) => [...st.gate, ...Object.values(st.swarm?.roles ?? {}).flatMap((r) => r.gate)]));
  const judges = [...gated].flatMap((path) => {
    const [group, name] = path.split(".");
    const ref = cfg.slots[group]?.[name];
    return ref?.plugin === JUDGE && typeof ref.params?.harness === "string" ? [ref.params.harness] : [];
  });
  return [...new Set([...agents, ...judges].map((h) => parseHarness(h).id))].filter((h) => h !== HUMAN && h !== IDENTITY);
}

/**
 * Pure: why a benchmark stops before a run that uses `harnesses`: the fullest limit window at or
 * above `fraction` whose reset is still ahead. A fraction of 1 or more turns the rule off.
 */
export function limitStop(readings: Reading[], harnesses: string[], fraction: number, now: number): (LimitWindow & { harness: string }) | undefined {
  if (fraction >= 1) return undefined;
  return readings
    .filter((r) => harnesses.includes(r.harness))
    .flatMap((r) => r.windows.map((w) => ({ ...w, harness: r.harness })))
    .filter((w) => w.utilization >= fraction && w.resets_at !== undefined && w.resets_at > now)
    .sort((a, b) => b.utilization - a.utilization)[0];
}

export const limitMessage = (w: LimitWindow & { harness: string }, id: string, now: number) =>
  `stopped: ${w.name} limit at ${percent(w.utilization)} for ${w.harness}${w.resets_at === undefined ? "" : ` (resets ${clock(w.resets_at, now)})`}. Resume: jig bench --resume ${id}`;

/** Pure: why a benchmark cannot resume: its numbers would mix two configs. */
export const resumeProblems = (s: BenchState, suiteHashNow: string, fpNow: Record<string, string>) => [
  ...(suiteHashNow !== s.suite_hash ? [`the suite changed (${s.suite_hash} → ${suiteHashNow})`] : []),
  ...s.variants.flatMap((v) => (fpNow[v] !== s.fp[v] ? [`variant ${v} changed (fp ${s.fp[v]} → ${fpNow[v] ?? "missing"})`] : [])),
];

// ---------- results ----------

export type RunNumbers = {
  run: string; status: string; tokens: number; ms: number; rounds: number;
  cost?: number; // USD at API prices; unknown unless every agent session reported one
  topo?: string; steered?: boolean; polluted?: boolean;
  record?: RunRecord; // from the run's live log, which only this machine has
};

type E<S extends TelemetryEvent["span"]> = Extract<TelemetryEvent, { span: S }>;
const of = <S extends TelemetryEvent["span"]>(ev: TelemetryEvent[], s: S) => ev.filter((e): e is E<S> => e.span === s);

/**
 * Pure: a run's cost in USD. Harnesses report it cumulatively per session: a stage visit (with the
 * visits that resumed it), or a swarm agent.
 */
function costOf(turns: E<"turn">[], starts: E<"stage.start">[]): number | undefined {
  const resumed = new Set(starts.flatMap((s) => (s.session === "resumed" ? [`${s.stage}.${s.visit ?? 1}`] : [])));
  const opened = (stage: string | undefined, visit: number): number => (resumed.has(`${stage}.${visit}`) ? opened(stage, visit - 1) : visit);
  const sessions = turns.reduce((m, t) => {
    const key = `${t.stage}.${opened(t.stage, t.visit ?? 1)}.${t.agent ?? 0}`;
    return m.set(key, [...(m.get(key) ?? []), ...(t.cost_micro_usd === undefined ? [] : [t.cost_micro_usd])]);
  }, new Map<string, number[]>());
  const costs = [...sessions.values()];
  return costs.length && costs.every((c) => c.length) ? total(costs.map((c) => Math.max(...c))) / 1e6 : undefined;
}

/** Pure: the numbers of the finished runs among `ids`, from telemetry. */
export function runNumbers(ev: TelemetryEvent[], ids: string[]): RunNumbers[] {
  const wanted = new Set(ids);
  const byRun = ev.reduce((m, e) => {
    if (!wanted.has(e.run)) return m;
    const list = m.get(e.run);
    if (list) list.push(e);
    else m.set(e.run, [e]);
    return m;
  }, new Map<string, TelemetryEvent[]>());
  return [...byRun].flatMap(([run, events]) => {
    const end = of(events, "run.end")[0];
    if (!end) return [];
    const stages = of(events, "stage.end");
    const cost = costOf(of(events, "turn"), of(events, "stage.start"));
    return [{
      run, status: end.status, tokens: end.tokens_total, ms: end.ms,
      rounds: total(stages.filter((s) => s.agent === undefined).map((s) => s.rounds)), // a swarm's row already sums its agents
      ...(cost === undefined ? {} : { cost }),
      ...(end.topo ? { topo: end.topo } : {}),
      ...((end.interventions ?? 0) > 0 || end.status === "stopped" ? { steered: true } : {}),
      ...(stages.some((s) => s.context === "polluted") ? { polluted: true } : {}),
    }];
  });
}

// ---------- report ----------

export const MIN_RUNS = 5;

export type VariantReport = {
  variant: string; runs: number; harness_failures: number; passes: number; interval: Interval;
  pass_rate?: number; median_tokens?: number; median_ms?: number; median_cost_usd?: number; mean_rounds?: number;
};
export type Score = { passes: number; runs: number };
export type TaskVerdict = "separates" | "all pass" | "all fail" | "same" | "incomplete";
export type TaskReport = { task: string; results: Record<string, Score>; verdict: TaskVerdict };
export type Paired = { variant: string; baseline: string; tasks: number; higher: number; lower: number; equal: number; mean_diff?: number };
export type Reliability = {
  variant: string;
  tasks: number; // the tasks it has valid runs on
  k: number; // the smallest number of valid runs among them; each task counts its first k
  pass_rate?: number; // over those runs
  pass_at_k?: number; // the share of tasks where at least one of them passed
  pass_pow_k?: number; // pass^k: the share where every one passed; needs k of 2 or more
};

/** Pure: pass@k and pass^k of a variant, from each task's outcomes in plan order. */
export function reliability(variant: string, byTask: boolean[][]): Reliability {
  const ran = byTask.filter((runs) => runs.length);
  if (!ran.length) return { variant, tasks: 0, k: 0 };
  const k = Math.min(...ran.map((runs) => runs.length));
  const first = ran.map((runs) => runs.slice(0, k));
  const share = (tasks: boolean[][]) => tasks.length / first.length;
  return {
    variant, tasks: ran.length, k,
    pass_rate: first.flat().filter(Boolean).length / (first.length * k),
    pass_at_k: share(first.filter((runs) => runs.some(Boolean))),
    ...optional("pass_pow_k", k >= 2 ? share(first.filter((runs) => runs.every(Boolean))) : undefined),
  };
}

export type BenchReport = {
  split: SplitFilter; // which tasks it covers
  reliability: Reliability[];
  cells: Record<CellStatus, number>;
  variants: VariantReport[];
  matrix: TaskReport[];
  paired: Paired[];
  delivery: Delivery[];
  objective: ObjectiveReport;
  notes: string[];
};

const rate = (s: Score) => s.passes / s.runs;
const EPSILON = 1e-9;

/** Pure: whether a task tells the variants apart. One that all pass, or all fail, says nothing. */
function verdictOf(scores: Score[]): TaskVerdict {
  const rates = scores.filter((s) => s.runs).map(rate);
  if (rates.some((r) => Math.abs(r - rates[0]) > EPSILON)) return "separates";
  if (!rates.length || rates.length < scores.length) return "incomplete";
  return rates[0] === 1 ? "all pass" : rates[0] === 0 ? "all fail" : "same";
}

/** Pure: a variant against the baseline, over the tasks both have runs on. */
function pairedOf(matrix: TaskReport[], variant: string, baseline: string): Paired {
  const diffs = matrix.flatMap(({ results }) => {
    const [a, b] = [results[variant], results[baseline]];
    return a.runs && b.runs ? [rate(a) - rate(b)] : [];
  });
  const m = mean(diffs);
  return {
    variant, baseline, tasks: diffs.length,
    higher: diffs.filter((d) => d > EPSILON).length, lower: diffs.filter((d) => d < -EPSILON).length, equal: diffs.filter((d) => Math.abs(d) <= EPSILON).length,
    ...(m === undefined ? {} : { mean_diff: m }),
  };
}

/** Pure: a run's metrics; without a live log, only the ones telemetry has. */
export const metricsOf = (r: RunNumbers) =>
  r.record?.metrics ?? { pass: r.status === "pass" ? 1 : 0, tokens: r.tokens, ms: r.ms, rounds: r.rounds, ...optional("cost_usd", r.cost) };

export type ReportOrder = {
  variants: string[]; tasks: string[];
  kinds?: Record<string, TaskKind>; lens?: Lens;
  id?: string; // the bench id: seeds the bootstrap
  split?: SplitFilter; // all, when absent
};

/**
 * Pure: the report of a benchmark from its cells and the runs' numbers. `order` gives the variants
 * (the first one is the baseline), the tasks, and the lens of the objective section. Only finished
 * cells count; harness failures are counted apart, and so are runs a person stepped into.
 */
export function benchReport(cells: StateCell[], runs: RunNumbers[], order: ReportOrder): BenchReport {
  const byId = new Map(runs.map((r) => [r.run, r]));
  const done = cells.filter((c) => c.status === "done");
  const found = done.flatMap((c) => {
    const r = byId.get(c.run!);
    return r ? [{ ...c, r }] : [];
  });
  const valid = found.filter((c) => !c.r.steered);
  const score = (xs: typeof valid): Score => ({ passes: xs.filter((c) => c.r.status === "pass").length, runs: xs.length });
  const variants = order.variants.map((variant): VariantReport => {
    const own = valid.filter((c) => c.variant === variant);
    const s = score(own);
    return {
      variant, runs: s.runs, passes: s.passes, interval: wilson(s.passes, s.runs),
      harness_failures: total(cells.filter((c) => c.variant === variant).map((c) => c.failed.length)),
      ...optional("pass_rate", s.runs ? rate(s) : undefined),
      ...optional("median_tokens", median(own.map((c) => c.r.tokens))),
      ...optional("median_ms", median(own.map((c) => c.r.ms))),
      ...optional("median_cost_usd", median(own.flatMap((c) => (c.r.cost === undefined ? [] : [c.r.cost])))),
      ...optional("mean_rounds", mean(own.map((c) => c.r.rounds))),
    };
  });
  const matrix = order.tasks.map((task): TaskReport => {
    const results = Object.fromEntries(order.variants.map((v) => [v, score(valid.filter((c) => c.task === task && c.variant === v))]));
    return { task, results, verdict: verdictOf(Object.values(results)) };
  });
  const [baseline, ...others] = order.variants;
  const topos = new Set(found.flatMap((c) => (c.r.topo ? [c.r.topo] : [])));
  const missing = done.length - found.length;
  const steered = found.length - valid.length;
  const polluted = valid.filter((c) => c.r.polluted).length;
  const withRuns = variants.filter((v) => v.runs);
  const lens = order.lens ?? DEFAULT_LENS;
  const scored: Scored[] = valid.map((c) => ({ task: c.task, variant: c.variant, metrics: metricsOf(c.r) }));
  const delivered = order.variants.map((variant) =>
    delivery(variant, valid.filter((c) => c.variant === variant).map((c) => ({
      kind: order.kinds?.[c.task] ?? "other", passed: c.r.status === "pass", ms: c.r.ms, tokens: c.r.tokens,
      ...optional("cost", c.r.cost), ...(c.r.record ? { record: c.r.record } : {}),
    }))),
  );
  const unlogged = valid.filter((c) => !c.r.record).length;
  const notes = [
    ...variants.filter((v) => v.runs < MIN_RUNS).map((v) => `too few runs to compare: ${v.variant} has ${v.runs} valid run(s), ${MIN_RUNS} needed`),
    ...(topos.size > 1 ? [`warning: the variants have different topologies (${[...topos].join(", ")}); only the same topology is comparable`] : []),
    ...withRuns.flatMap((a, i) => withRuns.slice(i + 1).flatMap((b) => (overlap(a.interval, b.interval) ? [`intervals overlap: no clear difference (${a.variant}, ${b.variant})`] : []))),
    ...(steered ? [`${steered} run(s) a person stepped into are not counted`] : []),
    ...(polluted ? [`warning: ${polluted} counted run(s) have a polluted context (see jig report)`] : []),
    ...(missing ? [`${missing} finished run(s) have no result in telemetry`] : []),
    ...(unlogged ? [`${unlogged} counted run(s) have no live log: their gates, files and check metrics are unknown`] : []),
    ...(valid.length ? missingMetrics(scored, lens) : []),
  ];
  const cellsWith = (status: CellStatus) => cells.filter((c) => c.status === status).length;
  // `valid` keeps the cells' order, which is the plan's
  const reliable = order.variants.map((v) =>
    reliability(v, order.tasks.map((task) => valid.filter((c) => c.task === task && c.variant === v).map((c) => c.r.status === "pass"))),
  );
  return {
    split: order.split ?? "all",
    reliability: reliable,
    cells: { done: cellsWith("done"), pending: cellsWith("pending"), harness_failure: cellsWith("harness_failure") },
    variants, matrix, paired: others.map((v) => pairedOf(matrix, v, baseline)),
    delivery: delivered, objective: objectiveReport(scored, lens, order), notes,
  };
}

// ---------- rendering ----------

const pad = (rows: string[][]) => {
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => `  ${r.map((c, i) => c.padEnd(w[i])).join("  ").trimEnd()}`);
};
const percent = (x: number) => `${Math.round(x * 100)}%`;
const known = (x: number | undefined, f: (x: number) => string) => (x === undefined ? "-" : f(x));

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const fixed = (x: number) => x.toFixed(2);
const value = (x: number) => String(Number(x.toPrecision(4)));

const DELIVERY_ROWS: [string, (d: Delivery) => string][] = [
  ["passed / runs", (d) => `${d.passed}/${d.runs}`],
  ["features delivered", (d) => String(d.passed_by_kind.feature)],
  ["bugs fixed", (d) => String(d.passed_by_kind.bug)],
  ["lead time (median, passed)", (d) => known(d.lead_time_median_ms, seconds)],
  ["lead time (p90, passed)", (d) => known(d.lead_time_p90_ms, seconds)],
  ["passed per agent hour", (d) => known(d.passed_per_agent_hour, fixed)],
  ["passed per 1M tokens", (d) => known(d.passed_per_mtok, fixed)],
  ["passed per USD (API prices)", (d) => known(d.passed_per_usd, fixed)],
  [
    "change failure rate",
    ({ change_failure_rate: rate, change_failure_interval: ci, escaped, visible_passed }) =>
      rate === undefined || !ci ? "-" : `${percent(rate)} (${escaped}/${visible_passed}, ${percent(ci[0])}–${percent(ci[1])})`,
  ],
  ["recovery rate", (d) => (d.recovery_rate === undefined ? "-" : `${percent(d.recovery_rate)} (${d.recovered}/${d.failed_gate_runs})`)],
  ["recovery time (median)", (d) => known(d.recovery_median_ms, seconds)],
  ["recovery rounds (median)", (d) => known(d.recovery_median_rounds, value)],
  ["defects (mean)", (d) => known(d.defects_mean, fixed)],
  ["first time right", (d) => known(d.first_try, percent)],
  ["approved at first review", (d) => (d.approved_first_review === undefined ? "-" : `${percent(d.approved_first_review)} (${d.first_approvals}/${d.reviewed_runs})`)],
  ["tampering", (d) => (d.tampering === undefined ? "-" : `${percent(d.tampering)} (${d.tampered_runs}/${d.protect_checked_runs})`)],
  ["protected tests edited", (d) => known(d.protected_edited, percent)],
  ["checked before finishing", (d) => known(d.checked_before_finishing, percent)],
];

const renderDelivery = (rows: Delivery[]) => pad([["measure", ...rows.map((d) => d.variant)], ...DELIVERY_ROWS.map(([name, f]) => [name, ...rows.map(f)])]);

const renderReliability = (rows: Reliability[]) =>
  pad([
    ["variant", "tasks", "k", "pass@k", "pass rate", "pass^k"],
    ...rows.map((r) => [r.variant, String(r.tasks), String(r.k), known(r.pass_at_k, percent), known(r.pass_rate, percent), known(r.pass_pow_k, percent)]),
  ]);

/** Pure: the rankings under the objective. */
function renderObjective(o: ObjectiveReport): string[] {
  const tasks = o.tasks.flatMap((t) => [
    `${t.task}${t.objective === o.objective ? "" : `  (objective: ${t.objective})`}${t.all_tied ? "  all variants tie" : ""}`,
    ...pad([
      ["rank", "variant", "runs", "score(mean)", "95% interval", "violations", "tie-break medians", ""],
      ...t.variants.map((v) => [
        known(v.rank, String), v.variant, String(v.runs), known(v.mean, value),
        v.interval ? `${value(v.interval[0])}–${value(v.interval[1])}` : "-", known(v.violation_rate, percent),
        Object.entries(v.tiebreak).map(([name, x]) => `${name}=${value(x)}`).join(" ") || "-", v.tied ? "tied" : "",
      ]),
    ]),
  ]);
  const overall = pad([["variant", "mean rank", "leads alone"], ...o.overall.map((v) => [v.variant, known(v.mean_rank, fixed), String(v.leads)])]);
  const p = o.pareto;
  return [
    "ranking by task under the objective", ...tasks,
    "", `overall, over the ${count(o.ranked_tasks, "task")} every variant ran`, ...overall,
    "",
    p.front.length
      ? `Pareto front (${p.metrics.join(", ")}; means over ${count(p.tasks, "task")}): ${p.front.join(", ")}`
      : "Pareto front: no task under the suite objective has runs of every variant",
  ];
}

/** Pure: the report as plain text for a terminal. */
export function renderBench(r: BenchReport): string {
  const names = r.variants.map((v) => v.variant);
  const variants = pad([
    ["variant", "runs", "harness-fail", "passes", "pass rate", "95% interval", "tokens(median)", "time(median)", "cost(median, API prices)", "rounds(mean)"],
    ...r.variants.map((v) => [
      v.variant, String(v.runs), String(v.harness_failures), String(v.passes), known(v.pass_rate, percent),
      v.runs ? `${percent(v.interval[0])}–${percent(v.interval[1])}` : "-",
      known(v.median_tokens, (x) => short(Math.round(x))), known(v.median_ms, (x) => `${(x / 1000).toFixed(1)}s`),
      known(v.median_cost_usd, (x) => `$${x.toFixed(4)}`), known(v.mean_rounds, (x) => x.toFixed(2)),
    ]),
  ]);
  const matrix = pad([
    ["task", ...names, ""],
    ...r.matrix.map((t) => [t.task, ...names.map((v) => (t.results[v].runs ? `${t.results[v].passes}/${t.results[v].runs}` : "-")), t.verdict]),
  ]);
  const paired = r.paired.map(
    (p) => `  ${p.variant} vs ${p.baseline}: ${p.tasks} task(s): higher ${p.higher}, lower ${p.lower}, equal ${p.equal}; mean difference ${known(p.mean_diff, (d) => `${d > 0 ? "+" : ""}${Math.round(d * 100)} points`)}`,
  );
  return [
    `objective: ${r.objective.objective}`,
    `split: ${r.split}`,
    `cells: ${r.cells.done} done, ${r.cells.pending} pending, ${r.cells.harness_failure} harness failure`,
    "", ...variants,
    "", "passes / runs by task", ...matrix,
    "", "reliability over tasks (the first k valid runs of each)", ...renderReliability(r.reliability),
    ...(paired.length ? ["", "paired by task (against the baseline)", ...paired] : []),
    "", "delivery", ...renderDelivery(r.delivery),
    "", ...renderObjective(r.objective),
    ...(r.notes.length ? ["", ...r.notes] : []),
  ].join("\n");
}
