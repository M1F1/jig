// What a benchmark optimizes (docs/specs/objectives.md): the schema of an objective, the score of a
// run, and the report that ranks variants by it. An objective is a lens over recorded metrics, so
// all of this is pure and a finished benchmark can be re-read under another one.
import { z } from "zod";
import { BUILT_IN_METRICS, type Metrics } from "../flow/metrics.ts";
import { type Interval, bootstrap, mean, median, optional, overlap, wilson } from "../flow/numbers.ts";
import { sha } from "@jig/contracts/util.ts";

// ---------- the schema ----------

const CHECK_METRIC = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[a-z][a-z0-9_]*$/;

/** Pure: a built-in metric, or `<slot>.<name>` of a check. */
export const isMetricName = (name: string) => (BUILT_IN_METRICS as readonly string[]).includes(name) || CHECK_METRIC.test(name);

const MetricName = z.string().refine(isMetricName, { message: `not a metric: one of ${BUILT_IN_METRICS.join(", ")}, or <group>.<slot>.<name>` });
const Goal = z.enum(["max", "min"]);
export type Goal = z.infer<typeof Goal>;

const Bound = z
  .object({ min: z.number().optional(), max: z.number().optional() })
  .strict()
  .refine((b) => b.min !== undefined || b.max !== undefined, { message: "needs min, max or both" })
  .refine((b) => b.min === undefined || b.max === undefined || b.min <= b.max, { message: "min is greater than max" });

/** Only where 0 is clearly the bottom: maximizing `pass` or a fraction. */
const zeroIsWorst = (metric: string, goal: Goal) => goal === "max" && (metric === "pass" || metric.endsWith("_frac"));

export const Objective = z
  .object({
    metric: MetricName,
    goal: Goal,
    worst: z.number().optional(), // the score of a run that breaks a constraint or lacks the metric
    constraints: z.record(MetricName, Bound).default({}),
    tiebreak: z.array(z.object({ metric: MetricName, goal: Goal }).strict()).default([]),
  })
  .strict()
  .refine((o) => o.worst !== undefined || zeroIsWorst(o.metric, o.goal), { message: "needs worst (it defaults to 0 only for goal max on pass or a *_frac metric)", path: ["worst"] })
  .transform((o) => ({ ...o, worst: o.worst ?? 0 }));
export type Objective = z.infer<typeof Objective>;

export const DEFAULT_OBJECTIVE: Objective = { metric: "pass", goal: "max", worst: 0, constraints: {}, tiebreak: [] };

/** The suite's objective, and the objectives of the tasks that replace it. */
export type Lens = { objective: Objective; tasks: Record<string, Objective> };
export const DEFAULT_LENS: Lens = { objective: DEFAULT_OBJECTIVE, tasks: {} };

const LensFile = z.object({ objective: Objective, tasks: z.record(z.string(), z.object({ objective: Objective }).strict()).default({}) }).strict();

/** Pure: parsed YAML of an `--objective` file → the lens, or the list of problems. */
export function parseLens(raw: unknown, tasks: string[]): { lens: Lens; problems: [] } | { lens?: undefined; problems: string[] } {
  const r = LensFile.safeParse(raw);
  if (!r.success) return { problems: r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) };
  const unknown = Object.keys(r.data.tasks).filter((t) => !tasks.includes(t));
  if (unknown.length) return { problems: unknown.map((t) => `tasks.${t}: not a task of this benchmark`) };
  return { lens: { objective: r.data.objective, tasks: Object.fromEntries(Object.entries(r.data.tasks).map(([id, t]) => [id, t.objective])) }, problems: [] };
}

// ---------- scores ----------

/** Pure: whether a run breaks a constraint. A metric it lacks cannot be shown to hold. */
export const violates = (o: Objective, m: Metrics) =>
  Object.entries(o.constraints).some(([name, b]) => {
    const v = m[name];
    return v === undefined || (b?.min !== undefined && v < b.min) || (b?.max !== undefined && v > b.max);
  });

/** Pure: the primary metric's value, or `worst` when the run breaks a constraint or lacks it. */
export const scoreOf = (o: Objective, m: Metrics) => (violates(o, m) ? o.worst : (m[o.metric] ?? o.worst));

// ---------- ranking ----------

/** Pure: negative when `a` is better than `b` in the goal's direction. An unknown value is never the best. */
export function compare(goal: Goal, a: number | undefined, b: number | undefined): number {
  if (a === undefined || b === undefined) return Number(a === undefined) - Number(b === undefined);
  return goal === "max" ? b - a : a - b;
}

const byTiebreaks = (o: Objective, a: Metrics, b: Metrics) => o.tiebreak.reduce((d, t) => d || compare(t.goal, a[t.metric], b[t.metric]), 0);

export type Standing = {
  variant: string; runs: number;
  mean?: number; interval?: Interval; violation_rate?: number;
  tiebreak: Metrics; // medians
  tied: boolean; // its interval overlaps the leader's
  rank?: number; // 1 = best; equal variants share the average rank
};
export type TaskStanding = { task: string; objective: string; variants: Standing[]; all_tied: boolean };
export type OverallStanding = { variant: string; mean_rank?: number; leads: number };
export type ParetoPoint = { variant: string; score: number; tiebreak?: number };
export type Pareto = { metrics: string[]; tasks: number; points: ParetoPoint[]; front: string[] };
export type ObjectiveReport = { objective: string; tasks: TaskStanding[]; ranked_tasks: number; overall: OverallStanding[]; pareto: Pareto };

/**
 * Pure: a task's variants, best first, with ranks. Variants tied with the leader are ordered by the
 * tie-breaks; the others by their mean score, then the tie-breaks. Variants without runs come last.
 */
export function rank(o: Objective, standings: Omit<Standing, "tied" | "rank">[]): Standing[] {
  const ran = standings.filter((s) => s.mean !== undefined);
  const best = [...ran].sort((a, b) => compare(o.goal, a.mean, b.mean))[0]?.mean;
  const leaders = ran.filter((s) => s.mean === best);
  const near = ran.map((s) => leaders.some((l) => l !== s && overlap(l.interval!, s.interval!)));
  // a leader is tied only when somebody else is near it
  const anyNear = ran.some((s, i) => near[i] && s.mean !== best) || leaders.length > 1;
  const marked = ran.map((s, i): Standing => ({ ...s, tied: anyNear && (near[i] || s.mean === best) }));
  const order = (a: Standing, b: Standing) => {
    if (a.tied !== b.tied) return a.tied ? -1 : 1;
    const d = byTiebreaks(o, a.tiebreak, b.tiebreak);
    return a.tied ? d : compare(o.goal, a.mean, b.mean) || d;
  };
  const sorted = [...marked].sort(order);
  const ranked = sorted.map((s) => {
    const same = sorted.flatMap((x, i) => (order(x, s) === 0 ? [i + 1] : []));
    return { ...s, rank: (same[0] + same[same.length - 1]) / 2 };
  });
  return [...ranked, ...standings.filter((s) => s.mean === undefined).map((s) => ({ ...s, tied: false }))];
}

/** Pure: the points no other point dominates: at least as good on both axes and better on one. */
export function paretoFront(points: ParetoPoint[], goals: [score: Goal, tiebreak?: Goal]): string[] {
  const [first, second] = goals;
  const axes = (a: ParetoPoint, b: ParetoPoint) => [compare(first, a.score, b.score), second ? compare(second, a.tiebreak, b.tiebreak) : 0];
  const dominates = (a: ParetoPoint, b: ParetoPoint) => {
    const d = axes(a, b);
    return d.every((x) => x <= 0) && d.some((x) => x < 0);
  };
  return points.filter((p) => !points.some((q) => dominates(q, p))).map((p) => p.variant);
}

// ---------- the report ----------

const number = (x: number) => String(Number(x.toPrecision(6)));
const arrow = (g: Goal) => (g === "max" ? "↑" : "↓");

/** Pure: an objective in one line. */
export function objectiveLine(o: Objective): string {
  const constraints = Object.entries(o.constraints).flatMap(([name, b]) => [
    ...(b?.min === undefined ? [] : [`${name} ≥ ${number(b.min)}`]),
    ...(b?.max === undefined ? [] : [`${name} ≤ ${number(b.max)}`]),
  ]);
  const tiebreak = o.tiebreak.map((t) => `${t.metric}${arrow(t.goal)}`);
  return `${o.goal} ${o.metric} (worst ${number(o.worst)})${constraints.length ? ` s.t. ${constraints.join(", ")}` : ""}${tiebreak.length ? `; tiebreak ${tiebreak.join(" ")}` : ""}`;
}

export type Scored = { task: string; variant: string; metrics: Metrics };

const known = (runs: Pick<Scored, "metrics">[], name: string) => runs.flatMap((r) => (r.metrics[name] === undefined ? [] : [r.metrics[name]]));

/** Pure: one variant over some runs. Pass rates get a Wilson interval, other scores a seeded bootstrap. */
export function standing(o: Objective, variant: string, runs: Pick<Scored, "metrics">[], seed: number): Omit<Standing, "tied" | "rank"> {
  const scores = runs.map((r) => scoreOf(o, r.metrics));
  const tiebreak = Object.fromEntries(
    o.tiebreak.flatMap((t) => {
      const m = median(known(runs, t.metric));
      return m === undefined ? [] : [[t.metric, m]];
    }),
  );
  if (!runs.length) return { variant, runs: 0, tiebreak };
  const binary = o.metric === "pass" && scores.every((s) => s === 0 || s === 1);
  return {
    variant, runs: runs.length, tiebreak,
    mean: mean(scores)!,
    interval: binary ? wilson(scores.filter((s) => s === 1).length, scores.length) : bootstrap(scores, seed)!,
    violation_rate: runs.filter((r) => violates(o, r.metrics)).length / runs.length,
  };
}

/**
 * Pure: the front over the mean score and the first tie-break metric, on the tasks under the suite
 * objective. Only tasks every variant ran count, each with the same weight.
 */
function paretoOf(o: Objective, runs: Scored[], tasks: string[], variants: string[]): Pareto {
  const of = (task: string, variant: string) => runs.filter((r) => r.task === task && r.variant === variant);
  const shared = tasks.filter((t) => variants.every((v) => of(t, v).length));
  const second = o.tiebreak[0];
  const points = shared.length
    ? variants.map((variant): ParetoPoint => {
        const score = mean(shared.map((t) => mean(of(t, variant).map((r) => scoreOf(o, r.metrics)))!))!;
        const means = second ? shared.map((t) => mean(known(of(t, variant), second.metric))) : [];
        // a mean over only some of the tasks would not be comparable
        const tiebreak = means.length && means.every((m) => m !== undefined) ? mean(means as number[]) : undefined;
        return { variant, score, ...optional("tiebreak", tiebreak) };
      })
    : [];
  return { metrics: [o.metric, ...(second ? [second.metric] : [])], tasks: shared.length, points, front: paretoFront(points, [o.goal, second?.goal]) };
}

/**
 * Pure: the variants ranked under the lens. Raw scores are never averaged across tasks with
 * different objectives: across tasks, only ranks are. `id` (the bench id) seeds the bootstrap.
 */
export function objectiveReport(runs: Scored[], lens: Lens, order: { variants: string[]; tasks: string[]; id?: string }): ObjectiveReport {
  const seed = Number.parseInt(sha(order.id ?? "").slice(0, 8), 16);
  const tasks = order.tasks.map((task): TaskStanding => {
    const o = lens.tasks[task] ?? lens.objective;
    const variants = rank(o, order.variants.map((v) => standing(o, v, runs.filter((r) => r.task === task && r.variant === v), seed)));
    return { task, objective: objectiveLine(o), variants, all_tied: variants.length > 1 && variants.every((v) => v.tied) };
  });
  // a rank among fewer variants says less: only tasks every variant ran count overall
  const complete = tasks.filter((t) => t.variants.every((v) => v.rank !== undefined));
  const overall = order.variants.map((variant): OverallStanding => {
    const ranks = complete.map((t) => t.variants.find((v) => v.variant === variant)!.rank!);
    return { variant, ...optional("mean_rank", mean(ranks)), leads: ranks.filter((r) => r === 1).length };
  });
  const suiteTasks = order.tasks.filter((t) => !lens.tasks[t]);
  return { objective: objectiveLine(lens.objective), tasks, ranked_tasks: complete.length, overall, pareto: paretoOf(lens.objective, runs, suiteTasks, order.variants) };
}

/** Pure: notes on metrics the lens names that no run under it has (a misspelled slot, usually). */
export function missingMetrics(runs: Scored[], lens: Lens): string[] {
  const named = runs.flatMap((r) => {
    const o = lens.tasks[r.task] ?? lens.objective;
    return [o.metric, ...Object.keys(o.constraints), ...o.tiebreak.map((t) => t.metric)];
  });
  return [...new Set(named)].filter((name) => !runs.some((r) => r.metrics[name] !== undefined)).map((name) => `warning: no counted run has the metric ${name}`);
}
