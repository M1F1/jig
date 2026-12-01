import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { resolveFactory } from "../../src/flow/config.ts";
import { check } from "../../src/flow/graph.ts";
import {
  DIFF_LIMIT, JUDGE_HEADER, MIN_LABELS, type SampleResult, aggregate, calibration, cutDiff, judgeAllows, judgePrompt, judgedFrom, parseLabels, parseRubric,
  ranks, renderCalibration, scoreSchema, spearman, usageMetrics, validateScores, verdictLines,
} from "../../src/flow/judge.ts";
import { judgeLine, type LiveEvent } from "@jig/contracts/live.ts";
import { runRecord } from "../../src/flow/metrics.ts";
import { resolveCheck, runCheck } from "../../src/flow/plugins.ts";
import { judgeStage, proxyToolNames } from "../../src/flow/session.ts";
import { emptyView, render, styles } from "../../src/cli/watch.ts";
// @ts-expect-error the UI is plain JavaScript
import { feedLine } from "../../packages/ui/static/lib.js";

const RUBRIC = `# R

## Criteria
- scope: 5 only the task; 1 more.
  and a continuation line
- tests: 5 catches; 1 nothing.

## Notes
- not a criterion
`;
const problemsOf = (text: string) => parseRubric(text).problems.join("; ");
const criteria = (n: number) => `## Criteria\n${Array.from({ length: n }, (_, i) => `- c${i}: x`).join("\n")}`;

describe("rubric", () => {
  test("reads the criteria of its section only", () => {
    expect(parseRubric(RUBRIC).rubric?.criteria).toEqual([
      { name: "scope", description: "5 only the task; 1 more." },
      { name: "tests", description: "5 catches; 1 nothing." },
    ]);
    expect(parseRubric("## Criteria\n- **scope**: a\n- **tests:** b").rubric?.criteria.map((c) => c.name)).toEqual(["scope", "tests"]);
    expect(parseRubric(criteria(10)).rubric?.criteria).toHaveLength(10);
  });
  test("says what is wrong", () => {
    expect(problemsOf("# R\n- scope: x")).toBe("no `## Criteria` section");
    expect(problemsOf("## Criteria\n\n## Other\n- a: b")).toContain("has no criterion");
    expect(problemsOf("## Criteria\n- Scope: x")).toContain("bad criterion line");
    expect(problemsOf("## Criteria\n- 1st: x")).toContain("bad criterion line");
    expect(problemsOf("## Criteria\n- scope")).toContain("bad criterion line");
    expect(problemsOf("## Criteria\n- scope:")).toContain("bad criterion line");
    expect(problemsOf("## Criteria\n- a: x\n- a: y")).toBe("criterion a is listed twice");
    expect(problemsOf("## Criteria\n- score: x")).toContain("reserved");
    expect(problemsOf(criteria(11))).toBe("11 criteria, at most 10");
  });
});

describe("judge__score validation", () => {
  const names = ["scope", "tests"];
  const problems = (args: unknown) => validateScores(args, names).problems.join("; ");
  test("takes every criterion with its reason, and ignores the rest", () => {
    expect(validateScores({ scores: { scope: 5, tests: 1, extra: 9 }, reasons: { scope: "ok", tests: 3, extra: "x" } }, names).sample).toEqual({
      scores: { scope: 5, tests: 1 }, reasons: { scope: "ok" },
    });
    expect(validateScores({ scores: { scope: 2, tests: 2 } }, names).sample?.reasons).toEqual({});
  });
  test("names a missing criterion and a score outside 1..5", () => {
    expect(problems({ scores: { scope: 3 } })).toBe("missing score for tests");
    expect(problems({})).toBe("missing score for scope; missing score for tests");
    expect(problems(null)).toContain("missing score for scope");
    for (const bad of [0, 6, 2.5, "3", null]) expect(problems({ scores: { scope: bad, tests: 3 } })).toContain("score for scope must be a whole number from 1 to 5");
  });
  test("the schema requires every criterion", () => {
    expect(scoreSchema(names).properties.scores).toMatchObject({ required: names, properties: { scope: { minimum: 1, maximum: 5 } } });
  });
});

const ok = (scores: Record<string, number>, usage: { tokens?: number; cost?: number } = {}): SampleResult => ({ turned: true, ...usage, sample: { scores, reasons: {} } });
const failed = (usage: { tokens?: number; turned?: boolean } = {}): SampleResult => ({ turned: true, ...usage, error: "timeout" });

describe("aggregation", () => {
  const names = ["scope", "tests"];
  test("means mapped to 0..1, their mean as the score, and the largest range as the spread", () => {
    const v = aggregate([ok({ scope: 5, tests: 1 }), ok({ scope: 3, tests: 2 }), failed()], names);
    expect(v).toEqual({ status: "pass", metrics: { scope: 0.75, tests: 0.125, score: 0.4375, spread: 0.5, samples_ok: 2 } });
  });
  test("pass_at: below it fails, at it passes", () => {
    const samples = [ok({ scope: 3, tests: 3 })];
    expect(aggregate(samples, names, 0.5).status).toBe("pass");
    expect(aggregate(samples, names, 0.51).status).toBe("fail");
    expect(aggregate(samples, names).metrics.spread).toBe(0);
  });
  test("no sample succeeded: an error", () => {
    expect(aggregate([failed({ tokens: 3 })], names, 0)).toEqual({ status: "error", metrics: { samples_ok: 0, judge_tokens: 3 } });
    expect(aggregate([], names).status).toBe("error");
  });
  test("tokens and cost are sums, and unknown unless every session that took a turn reported them", () => {
    expect(usageMetrics([ok({}, { tokens: 10, cost: 0.5 }), ok({}, { tokens: 5, cost: 0.25 }), failed({ turned: false })])).toEqual({ judge_tokens: 15, judge_cost_usd: 0.75 });
    expect(usageMetrics([ok({}, { tokens: 10 }), failed()])).toEqual({});
    expect(usageMetrics([])).toEqual({});
  });
  test("the lines give scores and errors", () => {
    const samples = [ok({ scope: 3, tests: 3 }), failed()];
    expect(verdictLines(aggregate(samples, names, 0.6), samples, names, 0.6)).toEqual(["score 0.5 (pass at 0.6)", "scope 0.5", "tests 0.5", "sample 2: timeout"]);
    expect(verdictLines(aggregate([failed()], names), [failed()], names)).toEqual(["no sample of the judge succeeded", "sample 1: timeout"]);
  });
  test("property: every metric is in 0..1 and the score lies between the criteria", () => {
    const sample = fc.record({ a: fc.integer({ min: 1, max: 5 }), b: fc.integer({ min: 1, max: 5 }), c: fc.integer({ min: 1, max: 5 }) });
    fc.assert(
      fc.property(fc.array(sample, { minLength: 1, maxLength: 5 }), (xs) => {
        const { samples_ok, ...m } = aggregate(xs.map((x) => ok(x)), ["a", "b", "c"]).metrics;
        expect(samples_ok).toBe(xs.length);
        for (const v of Object.values(m)) expect(v >= 0 && v <= 1).toBe(true);
        expect(m.score).toBeGreaterThanOrEqual(Math.min(m.a, m.b, m.c) - 1e-9);
        expect(m.score).toBeLessThanOrEqual(Math.max(m.a, m.b, m.c) + 1e-9);
      }),
    );
  });
});

describe("the judge session", () => {
  test("the prompt has the rubric, the task and the diff, cut with a note", () => {
    const p = judgePrompt("RUBRIC", "TASK", "DIFF");
    expect(p.startsWith(JUDGE_HEADER)).toBe(true);
    expect(p).toContain("## Rubric\nRUBRIC\n\n## Task\nTASK\n\n## Diff\nDIFF\n\n## Instruction");
    expect(p).toContain("`judge__score` once");
    expect(judgePrompt("r", "t", "  ")).toContain("(the change is empty)");
    expect(cutDiff("x".repeat(DIFF_LIMIT))).toHaveLength(DIFF_LIMIT);
    const cut = cutDiff("é".repeat(6), 5);
    expect(cut.startsWith("éé\n\n[the diff is cut here: 12 bytes, the first 5 shown")).toBe(true);
  });
  test("it may read, search and score; nothing that changes", () => {
    for (const kind of ["read", "search", "think"]) expect(judgeAllows({ kind })).toBe(true);
    for (const kind of ["edit", "delete", "move", "execute", "fetch", "other"]) expect(judgeAllows({ kind })).toBe(false);
    expect(judgeAllows({ kind: "other", title: "mcp__jig__judge__score" } as never)).toBe(true);
    expect(judgeAllows({ title: "judge__score" } as never)).toBe(true);
    expect(judgeAllows({ kind: "edit", title: "write judge__score" } as never)).toBe(false);
    expect(judgeAllows(undefined)).toBe(false);
  });
  test("its stage reads and searches only, on the judged stage's runner; its one tool is judge__score", () => {
    const params = { harness: "claude", options: { model: "opus" }, billing: "api" as const, rubric: "r.md", samples: 1, timeout_s: 7 };
    const runner = { docker: { image: "i", network: "none" as const, env: [], mounts: [] } };
    expect(judgeStage(params, { runner })).toMatchObject({ harness: "claude", options: { model: "opus" }, billing: "api", allow_kinds: ["read", "search"], mcp: {}, gate: [], timeout_s: 7, runner });
    expect(judgeStage(params, {}).runner).toBeUndefined();
    expect(proxyToolNames({ gates: [], agentTools: [], hidden: [] }, [], undefined, { criteria: [], out: "o" })).toEqual(["judge__score"]);
  });
});

const raw = (slot: Record<string, unknown> = {}, params: Record<string, unknown> = {}) => ({
  version: 1,
  slots: { v: { review: { plugin: "judge", params: { harness: "fake", rubric: "{factory_dir}/rubric.md", ...params }, ...slot } } },
  workflow: { implement: { harness: "fake", prompt: "{task}", gate: ["v.review"] } },
});

describe("the judge slot", () => {
  test("defaults: hidden, shadow, one sample, subscription; the rubric is found from the factory", () => {
    const cfg = resolveFactory(raw()).cfg!;
    const c = resolveCheck(cfg, new Map(), "v.review", "/f");
    expect(c).toMatchObject({ plugin: "judge", role: "shadow", visibility: "hidden", judge: { rubric: "/f/rubric.md", params: { samples: 1, billing: "subscription", timeout_s: 300 } } });
    expect(resolveCheck(resolveFactory(raw({}, { rubric: "r/{task_id}.md" })).cfg!, new Map(), "v.review", "/f", "t1").judge!.rubric).toBe("/f/r/t1.md");
    expect(runCheck(c, "/nowhere")).toMatchObject({ status: "error" });
  });
  test("visibility agent, bad samples and unknown params are rejected", () => {
    const problems = (r: Record<string, unknown>) => resolveFactory(r).problems.join("; ");
    expect(problems(raw({ visibility: "gate", role: "block" }))).toBe("");
    expect(problems(raw({ visibility: "agent" }))).toContain("slot v.review: a judge cannot be visible to the agent");
    for (const samples of [0, 6, 1.5]) expect(problems(raw({}, { samples }))).toContain("slot v.review: params.samples");
    expect(problems(raw({}, { pass_at: 2 }))).toContain("params.pass_at");
    expect(problems(raw({}, { model: "x" }))).toContain("slot v.review: params.");
    expect(problems(raw({}, { rubric: undefined }))).toContain("params.rubric");
  });
  test("jig graph knows the built-in kind", () => {
    expect(check(JSON.stringify(raw()), new Set()).problems).toEqual([]);
  });
});

describe("a judge in a run's metrics", () => {
  const gate = (role: string, status: string): LiveEvent => ({
    e: "gate", stage: "implement", visit: 1, round: 1, slot: "v.review", plugin: "judge", visibility: "hidden", role, status, findings: 0, metrics: { score: 0.25 },
  });
  const events = (g: LiveEvent): LiveEvent[] => [
    g,
    { e: "stage.end", stage: "implement", visit: 1, status: "pass", next: "end", rounds: 1, tokens: 1, ms: 1, files: 0, added: 0, deleted: 0, branch: "" },
    { e: "run.end", run: "r1", status: "pass", ms: 1, tokens: 1 },
  ];
  test("a shadow judge only measures: its failure is no failed gate and no escaped defect", () => {
    for (const status of ["fail", "error"]) {
      const r = runRecord(events(gate("shadow", status)))!;
      expect(r.failed_gate).toBe(false);
      expect(r.metrics).toMatchObject({ "v.review.score": 0.25, first_try: 1, escaped: 0 });
    }
  });
  test("a blocking judge counts like any hidden check", () => {
    const r = runRecord(events(gate("block", "fail")))!;
    expect(r.failed_gate).toBe(true);
    expect(r.metrics.first_try).toBe(0);
  });
  test("a sample is one line in jig watch; jig ui adds the reasons", () => {
    const e: LiveEvent = { e: "judge", stage: "i", visit: 1, slot: "v.review", sample: 2, scores: { scope: 4, tests: 2 }, reasons: { tests: "thin" } };
    expect(judgeLine(e as Extract<LiveEvent, { e: "judge" }>)).toBe("judge v.review #2: scope 4 · tests 2");
    expect(render(emptyView(), e, styles(false))[1]).toBe("  ⚖ judge v.review #2: scope 4 · tests 2\n");
    expect(feedLine(e)).toMatchObject({ stage: "i", text: "⚖ judge v.review #2: scope 4 · tests 2", detail: "tests: thin" });
  });
});

describe("calibration", () => {
  const graded = (n: number, f: (i: number) => number) => Array.from({ length: n }, (_, i) => ({ run: `r${i}`, scores: { scope: f(i) } }));
  test("ranks share the average of ties", () => {
    expect(ranks([10, 30, 20, 20])).toEqual([1, 4, 2.5, 2.5]);
  });
  test("Spearman: 1, -1, ties, and undefined without variation", () => {
    expect(spearman([1, 2, 3], [2, 4, 5])).toBeCloseTo(1);
    expect(spearman([1, 2, 3], [5, 3, 1])).toBeCloseTo(-1);
    expect(spearman([1, 2, 2, 3], [1, 2, 3, 4])).toBeCloseTo(0.9486833);
    expect(spearman([3, 3, 3], [1, 2, 3])).toBeUndefined();
    expect(spearman([1], [1])).toBeUndefined();
  });
  test("mean absolute error, correlation and the runs 2 or more apart", () => {
    const person = graded(MIN_LABELS, (i) => (i % 4) + 1);
    const judge = graded(MIN_LABELS, (i) => (i === 0 ? 3 : (i % 4) + 1.5));
    const [r] = calibration(judge, person);
    expect(r).toMatchObject({ criterion: "scope", runs: 8, too_few: false, mae: (2 + 7 * 0.5) / 8, disagreements: [{ run: "r0", judge: 3, person: 1 }] });
    expect(r.spearman).toBeGreaterThan(0.5);
    expect(renderCalibration([r])).toContain("scope: 8 labelled run(s)\n  mean absolute error 0.69 (1..5 scale), Spearman 0.");
    expect(renderCalibration([r])).toContain("differs: r0  judge 3, person 1");
    expect(renderCalibration(calibration(graded(8, () => 3), person))).toContain("Spearman - (no variation)");
  });
  test("too few labels, counted per criterion over the runs the judge graded", () => {
    const rows = calibration(graded(7, () => 3), [...graded(9, () => 5), { run: "r0x", scores: { style: 2 } as never }]);
    expect(rows).toMatchObject([{ criterion: "scope", runs: 7, too_few: true }, { criterion: "style", runs: 0, too_few: true, disagreements: [] }]);
    expect(rows[0].mae).toBeUndefined();
    expect(rows[0].disagreements).toHaveLength(7);
    expect(renderCalibration(rows)).toContain("too few labels (8 needed)");
  });
  test("judge grades come back to the 1..5 scale, without the judge's own metrics", () => {
    expect(judgedFrom("r", { "v.review.scope": 0.75, "v.review.score": 1, "v.review.spread": 0, "v.review.samples_ok": 1, "v.other.tests": 1, pass: 1 }, "v.review")).toEqual({
      run: "r", scores: { scope: 4 },
    });
  });
  test("the labels file", () => {
    expect(parseLabels([{ run: "r1", scores: { scope: 4 } }]).labels).toHaveLength(1);
    expect(parseLabels([{ run: "r1", scores: { scope: 6 } }]).problems.join()).toContain("0.scores.scope");
    expect(parseLabels([]).problems).toHaveLength(1);
    expect(parseLabels([{ run: "r1", scores: {} }, { run: "r1", scores: {} }]).problems).toEqual(["run r1 is labelled twice"]);
  });
});
