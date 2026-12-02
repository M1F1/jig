import { describe, expect, test } from "bun:test";
import type { LiveEvent } from "@jig/contracts/live.ts";
import { type DeliveryRun, type RunRecord, delivery, runRecord } from "../../src/flow/metrics.ts";
import { bootstrap, mean, median, quantile, seeded, wilson } from "../../src/flow/numbers.ts";
import { junitCounts, splitMetrics } from "../../src/flow/plugins.ts";

const start = (stage: string, visit = 1, harness = "fake"): LiveEvent => ({ e: "stage.start", stage, visit, harness });
type Extra = Partial<Extract<LiveEvent, { e: "gate" }>>;
const gate = (ts: number, round: number, status: string, extra: Extra = {}): LiveEvent => ({
  e: "gate", ts, stage: "s", visit: 1, round, slot: "v.tests", plugin: "command", visibility: "gate", status, findings: 0, ...extra,
});
const hidden = (ts: number, round: number, status: string, extra: Extra = {}) => gate(ts, round, status, { slot: "v.acceptance", visibility: "hidden", ...extra });
const turn = (stage: string, cost?: number, visit = 1): LiveEvent => ({ e: "turn", stage, visit, round: 1, ms: 1, stop: "end_turn", tokens_total: 5, ...(cost === undefined ? {} : { cost }) });
const end = (ts: number, rounds: number, status = "pass", extra: Partial<Extract<LiveEvent, { e: "stage.end" }>> = {}): LiveEvent => ({
  e: "stage.end", ts, stage: "s", visit: 1, status, next: "end", rounds, tokens: 10, ms: 5, files: 0, added: 0, deleted: 0, branch: "", ...extra,
});
const done = (status = "pass"): LiveEvent => ({ e: "run.end", run: "r", status, ms: 900, tokens: 70 });
const record = (events: LiveEvent[]) => runRecord(events)!;

describe("the metrics of a run", () => {
  const change = (path: string, added: number) => ({ path, status: "M", added, deleted: 0 });
  const events: LiveEvent[] = [
    start("s"),
    { e: "agent", stage: "s", visit: 1, update: { sessionUpdate: "tool_call", kind: "read" } },
    { e: "agent", stage: "s", visit: 1, update: { sessionUpdate: "tool_call", kind: "edit" } },
    { e: "steer", stage: "s", text: "from a person", via: "injected" },
    { e: "steer", stage: "s", text: "from an agent", via: "injected", from: "build/a" },
    turn("s", 0.2), turn("s", 0.5),
    gate(10, 1, "pass", { metrics: { size: 9 } }),
    hidden(11, 1, "pass", { metrics: { quality: 0.75 } }),
    end(20, 2, "pass", { files: 2, added: 7, deleted: 3, changes: [change("a", 4), change("b", 3)] }),
    start("r"), turn("r", 0.25),
    gate(30, 1, "pass", { stage: "r", metrics: { size: 4 } }),
    end(40, 1, "pass", { stage: "r", files: 1, added: 1, deleted: 0, changes: [change("a", 1)] }),
    done(),
  ];

  test("built-in metrics and the checks' metrics, from each check's last run", () => {
    expect(record(events)).toEqual({
      visible_passed: true,
      failed_gate: false,
      metrics: {
        pass: 1, tokens: 70, cost_usd: 0.75, ms: 900, rounds: 3, files: 2, lines: 11, tool_calls: 2, steers: 1,
        escaped: 0, first_try: 1, "v.tests.size": 4, "v.acceptance.quality": 0.75,
        protected_changed: 0, protected_deleted_lines: 0, checked_last: 0, denied: 0, edits: 1, // no final diff: reverted_edits unknown
        review_rejections: 0, review_comments: 0, resumed_visits: 0,
        lessons_pool: 0, lessons_shown: 0, history_calls: 0, context_calls: 0, stack_calls: 0,
      },
    });
  });
  test("the last run of a check without a metric removes the earlier value", () => {
    const m = record([start("s"), gate(1, 1, "fail", { metrics: { size: 9 } }), gate(2, 2, "error"), end(3, 2), done()]).metrics;
    expect(m["v.tests.size"]).toBeUndefined();
  });
  test("a cost is missing when no agent turn reported one, or not every stage did", () => {
    const cost = (...turns: LiveEvent[]) => record([start("s"), start("r"), ...turns, done()]).metrics.cost_usd;
    expect(cost(turn("s"))).toBeUndefined();
    expect(cost()).toBeUndefined();
    expect(cost(turn("s", 0.5), turn("r"))).toBeUndefined();
    expect(cost(turn("s", 0.5))).toBe(0.5); // a stage without a turn costs nothing
  });
  test("a swarm's merged diff counts once; its agents' rounds count", () => {
    const m = record([
      start("build", 1, "swarm"), start("build/a"), end(1, 2, "pass", { stage: "build/a", files: 1, added: 5, changes: [change("A", 5)] }),
      end(2, 0, "pass", { stage: "build", files: 1, added: 5 }), done(),
    ]).metrics;
    expect(m).toMatchObject({ rounds: 2, lines: 5, files: 1 });
  });
  test("a run that has not ended has no metrics", () => {
    expect(runRecord([start("s")])).toBeUndefined();
  });
});

describe("delivery metrics of a run", () => {
  test("a clean pass", () => {
    const r = record([start("s"), gate(1, 1, "pass"), hidden(2, 1, "pass"), end(3, 1), done()]);
    expect(r).toMatchObject({ visible_passed: true, failed_gate: false, metrics: { escaped: 0, first_try: 1 } });
    expect(r.metrics.recovery_ms).toBeUndefined();
    expect(r.metrics.recovery_rounds).toBeUndefined();
    expect(r.metrics.defects).toBeUndefined();
  });
  test("a pass after a failed gate", () => {
    const r = record([start("s"), gate(100, 1, "fail"), gate(200, 2, "fail"), gate(300, 3, "pass"), end(450, 3), done()]);
    expect(r).toMatchObject({ visible_passed: true, failed_gate: true, metrics: { escaped: 0, first_try: 0, recovery_ms: 350, recovery_rounds: 2 } });
  });
  test("recovery across visits counts the rounds of the stages between", () => {
    const r = record([
      start("s"), gate(100, 1, "fail"), end(150, 2, "fail_gate"),
      start("fix"), end(200, 4, "pass", { stage: "fix" }),
      start("s", 2), gate(300, 1, "pass", { visit: 2 }), end(400, 1, "pass", { visit: 2 }), done(),
    ]);
    expect(r.metrics).toMatchObject({ recovery_ms: 300, recovery_rounds: 6 }); // 1 left of visit 1, 4 of fix, 1 of visit 2
    expect(r.visible_passed).toBe(true);
  });
  test("another stage passing is not a recovery", () => {
    const r = record([start("s"), gate(100, 1, "fail"), end(150, 1, "fail_gate"), end(200, 1, "pass", { stage: "fix" }), done()]);
    expect(r.metrics.recovery_ms).toBeUndefined();
  });
  test("an escape: the visible gates passed, a hidden check failed; its failed tests are defects", () => {
    const r = record([
      start("s"), gate(1, 1, "pass"),
      hidden(2, 1, "fail", { metrics: { tests_total: 10, tests_passed: 7 } }),
      hidden(3, 1, "fail", { slot: "v.more", metrics: { tests_total: 2, tests_passed: 1 } }),
      end(4, 1, "fail_hidden"), done("fail_hidden"),
    ]);
    expect(r).toMatchObject({ visible_passed: true, failed_gate: true, metrics: { pass: 0, escaped: 1, defects: 4, first_try: 0 } });
    expect(r.metrics.recovery_ms).toBeUndefined();
  });
  test("visible JUnit checks are no defects; a hidden check that could not run is no escape", () => {
    const r = record([start("s"), gate(1, 1, "pass", { metrics: { tests_total: 3, tests_passed: 1 } }), hidden(2, 1, "error"), end(3, 1, "fail_hidden"), done("fail_hidden")]);
    expect(r.metrics.escaped).toBe(0);
    expect(r.metrics.defects).toBeUndefined();
  });
  test("a run that never recovered", () => {
    const r = record([start("s"), gate(100, 1, "fail"), gate(200, 2, "fail"), hidden(210, 2, "fail"), end(300, 2, "fail_gate"), done("fail_gate")]);
    expect(r).toMatchObject({ visible_passed: false, failed_gate: true, metrics: { escaped: 0, first_try: 0 } });
    expect(r.metrics.recovery_rounds).toBeUndefined();
  });
  test("without any gate run, the visible gates did not pass", () => {
    expect(record([start("s"), end(1, 1, "agent_error"), done("agent_error")])).toMatchObject({ visible_passed: false, metrics: { first_try: 0 } });
  });
});

describe("the delivery section", () => {
  const rec = (visible: boolean, failed: boolean, metrics: Record<string, number>): RunRecord => ({ visible_passed: visible, failed_gate: failed, metrics });
  const run = (over: Partial<DeliveryRun>): DeliveryRun => ({ kind: "other", passed: true, ms: 600_000, tokens: 250_000, cost: 0.5, ...over });
  const runs = [
    run({ kind: "feature", ms: 600_000, record: rec(true, false, { pass: 1, escaped: 0, first_try: 1 }) }),
    run({ kind: "bug", ms: 1_200_000, record: rec(true, true, { pass: 1, escaped: 0, first_try: 0, recovery_ms: 1000, recovery_rounds: 1 }) }),
    run({ kind: "bug", passed: false, record: rec(true, true, { pass: 0, escaped: 1, first_try: 0, defects: 3 }) }),
    run({ passed: false, ms: 1_200_000, record: rec(false, true, { pass: 0, escaped: 0, first_try: 0, recovery_ms: 3000, recovery_rounds: 3, defects: 1 }) }),
  ];
  const d = delivery("a", runs);

  test("speed and throughput", () => {
    expect(d).toMatchObject({
      variant: "a", runs: 4, passed: 2, passed_by_kind: { feature: 1, bug: 1, refactor: 0, other: 0 },
      lead_time_median_ms: 900_000, lead_time_p90_ms: 1_140_000, passed_per_agent_hour: 2, passed_per_mtok: 2, passed_per_usd: 1,
    });
  });
  test("change failure rate over the runs whose visible gates passed", () => {
    expect(d).toMatchObject({ visible_passed: 3, escaped: 1, change_failure_rate: 1 / 3, change_failure_interval: wilson(1, 3) });
  });
  test("recovery, defects and first time right", () => {
    expect(d).toMatchObject({ failed_gate_runs: 3, recovered: 1, recovery_rate: 1 / 3, recovery_median_ms: 2000, recovery_median_rounds: 2, defects_mean: 2, first_try: 0.25 });
  });
  test("what is unknown stays unknown", () => {
    expect(delivery("a", [run({ cost: undefined }), run({})]).passed_per_usd).toBeUndefined();
    expect(delivery("a", [])).toEqual({
      variant: "a", runs: 0, passed: 0, passed_by_kind: { feature: 0, bug: 0, refactor: 0, other: 0 }, visible_passed: 0, escaped: 0, failed_gate_runs: 0, recovered: 0,
      tampered_runs: 0, protect_checked_runs: 0, reviewed_runs: 0, first_approvals: 0,
    });
  });
});

describe("JUnit counts", () => {
  test("every testcase, minus the failed and the errored", () => {
    const xml = `<testsuites><testsuite><testcase name="a"/><testcase name="b"><failure/></testcase>
      <testcase name="c"><error message="x"/></testcase><testcase name="d"><skipped/></testcase></testsuite></testsuites>`;
    expect(junitCounts(xml)).toEqual({ tests_total: 4, tests_passed: 2, tests_frac: 0.5 });
  });
  test("no testcase: the fraction is 0", () => {
    expect(junitCounts("<testsuites/>")).toEqual({ tests_total: 0, tests_passed: 0, tests_frac: 0 });
  });
});

describe("JIG_METRIC lines", () => {
  test("good lines set metrics and leave the output; the last one wins", () => {
    const r = splitMetrics("a\nJIG_METRIC quality 0.75\r\nJIG_METRIC ms_2 -1.5e3\nb\nJIG_METRIC quality 1\nJIG_METRIC\tn  .5  \n");
    expect(r.metrics).toEqual({ quality: 1, ms_2: -1500, n: 0.5 });
    expect(r.rest).toBe("a\nb\n");
  });
  test("bad names, bad numbers and look-alikes stay ordinary output", () => {
    const lines = [
      "JIG_METRIC Quality 1", "JIG_METRIC 1x 1", "JIG_METRIC a-b 1", "JIG_METRIC a.b 1", "JIG_METRIC q NaN", "JIG_METRIC q Infinity", "JIG_METRIC q 1e999",
      "JIG_METRIC q 0x10", "JIG_METRIC q 1,5", "JIG_METRIC q", "JIG_METRIC q 1 2", " JIG_METRIC q 1", "x JIG_METRIC q 1", "JIG_METRICS q 1", "jig_metric q 1", "JIG_METRICq 1",
    ];
    expect(splitMetrics(lines.join("\n"))).toEqual({ metrics: {}, rest: lines.join("\n") });
  });
});

describe("quantiles and the bootstrap", () => {
  test("quantiles interpolate", () => {
    expect(quantile([], 0.9)).toBeUndefined();
    expect(quantile([5], 0.9)).toBe(5);
    expect(quantile([10, 0], 0.9)).toBe(9);
    expect(median([4, 1, 2, 10])).toBe(3);
    expect(mean([])).toBeUndefined();
  });
  test("the same seed gives the same interval, around the mean", () => {
    const xs = [0.1, 0.4, 0.5, 0.9, 1];
    const [low, high] = bootstrap(xs, 7)!;
    expect(bootstrap(xs, 7)).toEqual([low, high]);
    expect(bootstrap(xs, 8)).not.toEqual([low, high]);
    expect(low).toBeLessThan(0.58);
    expect(low).toBeGreaterThan(0.1);
    expect(high).toBeGreaterThan(0.58);
    expect(high).toBeLessThan(1);
    expect(bootstrap([2, 2, 2], 1)).toEqual([2, 2]);
    expect(bootstrap([], 1)).toBeUndefined();
  });
  test("the generator stays in [0, 1) and moves", () => {
    const next = seeded(1);
    const xs = Array.from({ length: 1000 }, next);
    expect(xs.every((x) => x >= 0 && x < 1)).toBe(true);
    expect(new Set(xs).size).toBeGreaterThan(990);
    expect(mean(xs)!).toBeCloseTo(0.5, 1);
  });
});
