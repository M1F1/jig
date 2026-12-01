import { describe, expect, test } from "bun:test";
import { type RunNumbers, type StateCell, benchReport, lensOf, parseSuite, renderBench } from "../../src/lab/bench.ts";
import type { Metrics } from "../../src/flow/metrics.ts";
import {
  DEFAULT_LENS, DEFAULT_OBJECTIVE, type Lens, Objective, type Scored, compare, isMetricName, missingMetrics, objectiveLine, objectiveReport, paretoFront, parseLens, rank, scoreOf, violates,
} from "../../src/lab/objective.ts";

const objective = (o: Record<string, unknown>) => Objective.parse(o);
const problems = (o: unknown) => Objective.safeParse(o).error?.issues.map((i) => `${i.path.join(".")}: ${i.message}`) ?? [];

const QUALITY = "verification.acceptance.tests_frac";
const FULL = {
  metric: QUALITY, goal: "max", worst: 0,
  constraints: { pass: { min: 1 }, cost_usd: { max: 1.5 } },
  tiebreak: [{ metric: "cost_usd", goal: "min" }, { metric: "ms", goal: "min" }],
};

describe("objective validation", () => {
  test("metric names", () => {
    expect(["pass", "cost_usd", "first_try", QUALITY, "swarm.build.q", "v.a-b.x_2"].every(isMetricName)).toBe(true);
    expect(["cost", "", "a.b", "a.b.C", "a.b.1x", "a.b.c.d", "a b.c.d", "pass "].some(isMetricName)).toBe(false);
  });
  test("a full objective, with defaults for the optional parts", () => {
    expect(objective(FULL)).toEqual(FULL as never);
    expect(objective({ metric: "pass", goal: "max" })).toEqual(DEFAULT_OBJECTIVE);
    expect(objective({ metric: QUALITY, goal: "max" }).worst).toBe(0);
    expect(objective({ metric: "ms", goal: "min", worst: 900000 }).worst).toBe(900000);
  });
  test("worst is required where 0 is not clearly the bottom", () => {
    [{ metric: "ms", goal: "min" }, { metric: "tokens", goal: "max" }, { metric: "pass", goal: "min" }, { metric: QUALITY, goal: "min" }].forEach((o) =>
      expect(problems(o).join()).toContain("worst: needs worst"),
    );
  });
  test("bad metric, goal, bounds and unknown keys are rejected", () => {
    const base = { metric: "pass", goal: "max" };
    expect(problems({ ...base, metric: "speed" }).join()).toContain("metric: not a metric");
    expect(problems({ ...base, goal: "up" })).not.toEqual([]);
    expect(problems({ ...base, constraints: { pass: {} } }).join()).toContain("needs min, max or both");
    expect(problems({ ...base, constraints: { pass: { min: 2, max: 1 } } }).join()).toContain("min is greater than max");
    expect(problems({ ...base, constraints: { pass: { min: 1, max: 1 } } })).toEqual([]);
    expect(problems({ ...base, constraints: { nope: { min: 1 } } })).not.toEqual([]);
    expect(problems({ ...base, constraints: { pass: { atleast: 1 } } })).not.toEqual([]);
    expect(problems({ ...base, tiebreak: [{ metric: "nope", goal: "min" }] })).not.toEqual([]);
    expect(problems({ ...base, weight: 1 })).not.toEqual([]);
    expect(problems({ ...base, worst: Number.NaN })).not.toEqual([]);
  });
  test("in a suite: for the whole suite, and per task, which replaces it", () => {
    const r = parseSuite({ version: 1, project: "p", objective: FULL, tasks: [{ id: "a", text: "x" }, { id: "b", text: "y", objective: { metric: "pass", goal: "max" } }] });
    expect(lensOf(r.suite!)).toEqual({ objective: objective(FULL), tasks: { b: DEFAULT_OBJECTIVE } });
    expect(lensOf({ tasks: [{ id: "a" }] })).toEqual(DEFAULT_LENS);
    expect(parseSuite({ version: 1, project: "p", tasks: [{ id: "a", text: "x", objective: { metric: "ms", goal: "min" } }] }).problems.join()).toContain("tasks.0.objective.worst");
  });
  test("an --objective file", () => {
    const r = parseLens({ objective: FULL, tasks: { a: { objective: { metric: "pass", goal: "max" } } } }, ["a"]);
    expect(r.lens).toEqual({ objective: objective(FULL), tasks: { a: DEFAULT_OBJECTIVE } });
    expect(parseLens({ objective: FULL }, []).lens?.tasks).toEqual({});
    expect(parseLens({ objective: FULL, tasks: { z: { objective: FULL } } }, ["a"]).problems).toEqual(["tasks.z: not a task of this benchmark"]);
    expect(parseLens({}, []).problems.join()).toContain("objective");
    expect(parseLens(null, []).problems.join()).toContain("(root)");
  });
  test("in one line", () => {
    expect(objectiveLine(objective(FULL))).toBe(`max ${QUALITY} (worst 0) s.t. pass ≥ 1, cost_usd ≤ 1.5; tiebreak cost_usd↓ ms↓`);
    expect(objectiveLine(DEFAULT_OBJECTIVE)).toBe("max pass (worst 0)");
    expect(objectiveLine(objective({ metric: "ms", goal: "min", worst: 5, tiebreak: [{ metric: "pass", goal: "max" }] }))).toBe("min ms (worst 5); tiebreak pass↑");
  });
});

describe("scores", () => {
  const o = objective({ metric: "ms", goal: "min", worst: 999, constraints: { pass: { min: 1 }, tokens: { max: 10 } } });
  test("the metric's value when every constraint holds, bounds included", () => {
    expect(scoreOf(o, { ms: 5, pass: 1, tokens: 10 })).toBe(5);
    expect(violates(o, { pass: 1, tokens: 10 })).toBe(false);
  });
  test("worst when a constraint breaks, or its metric or the primary one is missing", () => {
    expect(scoreOf(o, { ms: 5, pass: 0, tokens: 10 })).toBe(999);
    expect(scoreOf(o, { ms: 5, pass: 1, tokens: 11 })).toBe(999);
    expect(scoreOf(o, { ms: 5, pass: 1 })).toBe(999);
    expect(scoreOf(o, { pass: 1, tokens: 1 })).toBe(999);
  });
  test("an unknown value is never the best", () => {
    expect(compare("max", 1, 2)).toBeGreaterThan(0);
    expect(compare("min", 1, 2)).toBeLessThan(0);
    expect(compare("min", undefined, 2)).toBeGreaterThan(0);
    expect(compare("max", 2, undefined)).toBeLessThan(0);
    expect(compare("max", undefined, undefined)).toBe(0);
  });
});

const standing = (variant: string, mean: number, interval: [number, number], tiebreak: Metrics = {}) => ({ variant, runs: 5, mean, interval, tiebreak, violation_rate: 0 });
const places = (xs: ReturnType<typeof rank>) => xs.map((s) => [s.variant, s.rank, s.tied]);

describe("ranking a task", () => {
  const cheap = objective({ metric: "pass", goal: "max", tiebreak: [{ metric: "cost_usd", goal: "min" }] });
  test("clear intervals: by the mean, nobody tied", () => {
    const r = rank(DEFAULT_OBJECTIVE, [standing("a", 0.1, [0, 0.2]), standing("b", 0.9, [0.8, 1]), standing("c", 0.5, [0.4, 0.6])]);
    expect(places(r)).toEqual([["b", 1, false], ["c", 2, false], ["a", 3, false]]);
  });
  test("goal min turns it around", () => {
    const o = objective({ metric: "ms", goal: "min", worst: 100 });
    expect(places(rank(o, [standing("a", 50, [40, 60]), standing("b", 10, [5, 15])]))).toEqual([["b", 1, false], ["a", 2, false]]);
  });
  test("variants that overlap the leader are tied, and the tie-breaks order them", () => {
    const r = rank(cheap, [
      standing("a", 0.9, [0.6, 1], { cost_usd: 3 }), standing("b", 0.8, [0.5, 0.95], { cost_usd: 1 }), standing("c", 0.1, [0, 0.3], { cost_usd: 0.1 }),
    ]);
    expect(places(r)).toEqual([["b", 1, true], ["a", 2, true], ["c", 3, false]]);
  });
  test("tied without a tie-break to tell them apart share the average rank", () => {
    const r = rank(DEFAULT_OBJECTIVE, [standing("a", 0.9, [0.6, 1]), standing("b", 0.8, [0.5, 0.95]), standing("c", 0.1, [0, 0.3])]);
    expect(places(r)).toEqual([["a", 1.5, true], ["b", 1.5, true], ["c", 3, false]]);
  });
  test("equal means are tied even with intervals of no width; a missing tie-break ranks last", () => {
    expect(places(rank(DEFAULT_OBJECTIVE, [standing("a", 1, [1, 1]), standing("b", 1, [1, 1])]))).toEqual([["a", 1.5, true], ["b", 1.5, true]]);
    expect(places(rank(cheap, [standing("a", 1, [1, 1]), standing("b", 1, [1, 1], { cost_usd: 9 })]))).toEqual([["b", 1, true], ["a", 2, true]]);
  });
  test("below the tied group: by the mean, equal ones sharing a rank", () => {
    const r = rank(DEFAULT_OBJECTIVE, [standing("a", 0.2, [0.1, 0.3]), standing("b", 0.9, [0.8, 1]), standing("c", 0.2, [0.1, 0.3])]);
    expect(places(r)).toEqual([["b", 1, false], ["a", 2.5, false], ["c", 2.5, false]]);
  });
  test("a variant without runs has no rank and comes last", () => {
    const r = rank(DEFAULT_OBJECTIVE, [{ variant: "none", runs: 0, tiebreak: {} }, standing("a", 1, [0.5, 1])]);
    expect(places(r)).toEqual([["a", 1, false], ["none", undefined, false]]);
  });
});

describe("pareto front", () => {
  const p = (variant: string, score: number, tiebreak?: number) => ({ variant, score, ...(tiebreak === undefined ? {} : { tiebreak }) });
  test("the variants no other beats on both", () => {
    const points = [p("best", 0.9, 5), p("cheap", 0.5, 1), p("bad", 0.5, 6), p("worse", 0.4, 1), p("same", 0.9, 5)];
    expect(paretoFront(points, ["max", "min"])).toEqual(["best", "cheap", "same"]);
  });
  test("one axis without a tie-break; an unknown tie-break is the worst", () => {
    expect(paretoFront([p("a", 1), p("b", 2)], ["min"])).toEqual(["a"]);
    expect(paretoFront([p("a", 1), p("b", 1, 3)], ["max", "min"])).toEqual(["b"]);
    expect(paretoFront([p("a", 2), p("b", 1, 3)], ["max", "min"])).toEqual(["a", "b"]);
    expect(paretoFront([], ["max"])).toEqual([]);
  });
});

const runs = (task: string, variant: string, ...metrics: Metrics[]): Scored[] => metrics.map((m) => ({ task, variant, metrics: m }));

describe("objectiveReport", () => {
  const lens: Lens = {
    objective: objective({ metric: QUALITY, goal: "max", constraints: { cost_usd: { max: 2 } }, tiebreak: [{ metric: "cost_usd", goal: "min" }] }),
    tasks: { t3: objective({ metric: "ms", goal: "min", worst: 1000 }) },
  };
  const m = (q: number, cost: number, ms = 10): Metrics => ({ [QUALITY]: q, cost_usd: cost, ms });
  const data = [
    ...runs("t1", "a", m(1, 1), m(1, 3)), ...runs("t1", "b", m(0.2, 0.5), m(0.2, 0.5)),
    ...runs("t2", "a", m(0.1, 1)), ...runs("t2", "b", m(0.8, 0.5)),
    ...runs("t3", "a", m(0, 1, 30)), ...runs("t3", "b", m(0, 1, 40)),
    ...runs("t4", "a", m(1, 1)),
  ];
  const r = objectiveReport(data, lens, { variants: ["a", "b"], tasks: ["t1", "t2", "t3", "t4"], id: "b-1" });
  const of = (task: string, variant: string) => r.tasks.find((t) => t.task === task)!.variants.find((v) => v.variant === variant)!;

  test("per task and variant: mean score, violation rate, tie-break medians", () => {
    expect(of("t1", "a")).toMatchObject({ runs: 2, mean: 0.5, violation_rate: 0.5, tiebreak: { cost_usd: 2 } });
    expect(of("t1", "b")).toMatchObject({ mean: 0.2, violation_rate: 0, tiebreak: { cost_usd: 0.5 } });
    expect(of("t1", "a").interval).toEqual([0, 1]);
    expect(of("t4", "b")).toEqual({ variant: "b", runs: 0, tiebreak: {}, tied: false });
  });
  test("a task with its own objective is ranked by it", () => {
    expect(r.tasks[2].objective).toBe("min ms (worst 1000)");
    expect(r.tasks[2].variants.map((v) => [v.variant, v.mean])).toEqual([["a", 30], ["b", 40]]);
  });
  test("overall: mean ranks over the tasks every variant ran, and the tasks led alone", () => {
    // t1: overlapping, b is cheaper; t2: b clearly; t3: a clearly
    expect(r.ranked_tasks).toBe(3);
    expect(r.overall).toEqual([{ variant: "a", mean_rank: 5 / 3, leads: 1 }, { variant: "b", mean_rank: 4 / 3, leads: 2 }]);
  });
  test("the Pareto front: tasks of the suite objective that every variant ran, each with the same weight", () => {
    expect(r.pareto.metrics).toEqual([QUALITY, "cost_usd"]);
    expect(r.pareto.tasks).toBe(2);
    expect(r.pareto.points.map((p) => [p.variant, p.score, p.tiebreak])).toEqual([["a", 0.3, 1.5], ["b", 0.5, 0.5]]);
    expect(r.pareto.front).toEqual(["b"]);
  });
  test("a task where all variants tie says so", () => {
    const tie = objectiveReport([...runs("t", "a", { pass: 1 }, { pass: 0 }), ...runs("t", "b", { pass: 1 }, { pass: 1 })], DEFAULT_LENS, { variants: ["a", "b"], tasks: ["t"] });
    expect(tie.tasks[0].all_tied).toBe(true);
    expect(tie.overall.map((v) => [v.mean_rank, v.leads])).toEqual([[1.5, 0], [1.5, 0]]);
    expect(r.tasks[1].all_tied).toBe(false);
  });
  test("pass rates get a Wilson interval; a worst outside 0 and 1 gets the bootstrap", () => {
    const one = (o: Lens["objective"], ...m: Metrics[]) => objectiveReport(runs("t", "a", ...m), { objective: o, tasks: {} }, { variants: ["a"], tasks: ["t"] }).tasks[0];
    const wilsonOf = one(DEFAULT_OBJECTIVE, { pass: 1 }, { pass: 1 }).variants[0].interval!;
    expect(wilsonOf[0]).toBeCloseTo(0.3424, 3);
    expect(wilsonOf[1]).toBe(1);
    expect(one(objective({ metric: "pass", goal: "max", worst: -1, constraints: { ms: { max: 1 } } }), { pass: 1, ms: 5 }).variants[0].interval).toEqual([-1, -1]);
    expect(one(DEFAULT_OBJECTIVE, { pass: 1 }).all_tied).toBe(false); // a variant alone ties with nobody
  });
  test("nothing run", () => {
    const empty = objectiveReport([], DEFAULT_LENS, { variants: ["a", "b"], tasks: ["t"] });
    expect(empty.ranked_tasks).toBe(0);
    expect(empty.overall).toEqual([{ variant: "a", leads: 0 }, { variant: "b", leads: 0 }]);
    expect(empty.pareto).toMatchObject({ tasks: 0, points: [], front: [] });
  });
  test("metrics no run has are named", () => {
    expect(missingMetrics(data, lens)).toEqual([]);
    expect(missingMetrics(runs("t3", "a", { pass: 1 }), lens)).toEqual(["warning: no counted run has the metric ms"]);
  });
});

describe("benchReport under an objective", () => {
  const made = (variant: string, i: number, quality: number): { cell: StateCell; numbers: RunNumbers } => {
    const run = `${variant}${i}`;
    return {
      cell: { variant, task: "t1", repeat: i, status: "done", run, failed: [] },
      numbers: { run, status: "pass", tokens: 100, ms: 2000, rounds: 1, record: { visible_passed: true, failed_gate: false, metrics: { pass: 1, ms: 2000, [QUALITY]: quality } } },
    };
  };
  const xs = [made("a", 1, 0.25), made("b", 1, 0.75)];
  const report = (lens?: Lens) => benchReport(xs.map((x) => x.cell), xs.map((x) => x.numbers), { variants: ["a", "b"], tasks: ["t1"], kinds: { t1: "bug" }, lens });

  test("ranks by the lens; another lens ranks the same runs again", () => {
    const quality = report({ objective: objective({ metric: QUALITY, goal: "max" }), tasks: {} });
    expect(quality.objective.tasks[0].variants.map((v) => [v.variant, v.mean, v.rank])).toEqual([["b", 0.75, 1], ["a", 0.25, 2]]);
    const lowest = report({ objective: objective({ metric: QUALITY, goal: "min", worst: 1 }), tasks: {} });
    expect(lowest.objective.tasks[0].variants.map((v) => v.variant)).toEqual(["a", "b"]);
    expect(report().objective.objective).toBe("max pass (worst 0)");
  });
  test("the delivery section counts the kinds of the tasks", () => {
    expect(report().delivery.map((d) => [d.variant, d.passed_by_kind.bug, d.passed_by_kind.other])).toEqual([["a", 1, 0], ["b", 1, 0]]);
  });
  test("as text: the objective first, then delivery and the ranking", () => {
    const text = renderBench(report({ objective: objective({ metric: QUALITY, goal: "max" }), tasks: {} }));
    expect(text.split("\n")[0]).toBe(`objective: max ${QUALITY} (worst 0)`);
    expect(text).toMatch(/measure\s+a\s+b/);
    expect(text).toMatch(/bugs fixed\s+1\s+1/);
    expect(text).toMatch(/change failure rate\s+0% \(0\/1, 0%–79%\)/);
    expect(text).toMatch(/1\s+b\s+1\s+0\.75\s+0\.75–0\.75\s+0%/);
    expect(text).toContain("overall, over the 1 task every variant ran");
    expect(text).toContain(`Pareto front (${QUALITY}; means over 1 task): b`);
  });
  test("a run without a live log keeps the metrics telemetry has, with a note", () => {
    const bare = benchReport(xs.map((x) => x.cell), xs.map(({ numbers: { record: _, ...n } }) => ({ ...n, cost: 0.5 })), {
      variants: ["a", "b"], tasks: ["t1"], lens: { objective: objective({ metric: "cost_usd", goal: "min", worst: 9 }), tasks: {} },
    });
    expect(bare.objective.tasks[0].variants[0].mean).toBe(0.5);
    expect(bare.notes).toContain("2 counted run(s) have no live log: their gates, files and check metrics are unknown");
    expect(bare.delivery[0]).toMatchObject({ runs: 1, visible_passed: 0 });
  });
});
