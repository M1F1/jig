import { describe, expect, test } from "bun:test";
import { OUTCOME_METRICS } from "../../src/flow/metrics.ts";
import { Objective, isMetricName } from "../../src/lab/objective.ts";
import {
  type Mainline, type Outcome, type OutcomeRow, DAY_MS, attribute, bySetup, ciConclusion, classify, fixedLines, githubRepo, isFinal, isReverted,
  landingOf, linesOf, oldRunBase, outcomeMetrics, parseBlame, renderOutcomes, runNamed, settingsOf, spanOf, stepAuthor, surviving, taskLine, through,
} from "../../src/trace/outcome.ts";
import { type Candidate, type EvidenceRun, MIXED_SOURCES, parsePolicy, policyHash, profile, recommend, renderRecommendation } from "../../src/lab/policy.ts";
import { TelemetryEvent } from "@jig/contracts/telemetry.ts";

const at = (sha: string, day: number): Mainline => ({ sha, at: day * DAY_MS });
// newest first, as git log gives it
const line = [at("later", 5), at("next", 3), at("merge", 2), at("base", 0)];

describe("landing", () => {
  test("a merge commit is where a merged run landed: the first on the first-parent line that contains it", () => {
    expect(landingOf(line, new Set(["tip", "merge", "next", "later"]))).toEqual(at("merge", 2));
  });

  test("after a fast-forward the commit itself is the landing", () => {
    expect(landingOf(line, new Set(["next", "later"]))).toEqual(at("next", 3));
    expect(landingOf(line, new Set(["elsewhere"]))).toBeUndefined();
  });

  test("the steps after a landing end with the last commit made in time, oldest first", () => {
    expect(through(line, "merge", 4 * DAY_MS)).toEqual([at("next", 3)]);
    expect(through(line, "merge", 5 * DAY_MS)).toEqual([at("next", 3), at("later", 5)]);
    expect(through(line, "merge", 2 * DAY_MS)).toEqual([]);
    expect(through(line, "unknown", 9 * DAY_MS)).toEqual([]);
    // a commit with an older date below a newer one is still a step on the way
    expect(through([at("b", 2), at("a", 8), at("l", 1)], "l", 3 * DAY_MS)).toEqual([at("a", 8), at("b", 2)]);
  });

  test("merged, squashed, abandoned and pending", () => {
    const facts = { ended: 0, now: 15 * DAY_MS, horizon: 14 };
    expect(classify({ ...facts, merged: at("m", 1), squashed: at("s", 2) })).toEqual({ landed: "merged", at: at("m", 1) });
    expect(classify({ ...facts, squashed: at("s", 2) })).toEqual({ landed: "squashed", at: at("s", 2) });
    expect(classify(facts)).toEqual({ landed: "abandoned" });
    expect(classify({ ...facts, now: 14 * DAY_MS })).toEqual({ landed: "pending" });
  });

  test("final once the horizon has passed, or abandoned", () => {
    expect(isFinal("abandoned", undefined, 14, 0)).toBe(true);
    expect(isFinal("pending", undefined, 14, 99 * DAY_MS)).toBe(false);
    expect(isFinal("merged", DAY_MS, 14, 15 * DAY_MS - 1)).toBe(false);
    expect(isFinal("squashed", DAY_MS, 14, 15 * DAY_MS)).toBe(true);
  });
});

describe("commits", () => {
  const own = new Set(["a1"]);

  test("attribution: the run, another jig run, a person", () => {
    expect(attribute({ sha: "a1", author: "jig", subject: "jig: implement (rabc)" }, own)).toBe("run");
    expect(attribute({ sha: "b2", author: "jig", subject: "jig: merge build/a (rxyz9)" }, own)).toBe("jig");
    expect(attribute({ sha: "c3", author: "Ann", subject: "jig: implement (rxyz9)" }, own)).toBe("hand");
    expect(attribute({ sha: "d4", author: "jig", subject: "Dogfood log (rules)" }, own)).toBe("hand");
    expect(runNamed("revert jig: implement (rabc)")).toBeUndefined();
  });

  test("a step is a person's before jig's, and nobody's without a commit", () => {
    expect(stepAuthor(["run", "jig", "hand"])).toBe("hand");
    expect(stepAuthor(["run", "jig"])).toBe("jig");
    expect(stepAuthor(["run"])).toBe("run");
    expect(stepAuthor([])).toBeUndefined();
  });

  test("an old run starts at the parent of the oldest commit that names it", () => {
    const log = [
      { subject: "jig: review (rabc)", parents: ["c2"] },
      { subject: "by the agent", parents: ["c1"] },
      { subject: "jig: implement (rabc)", parents: ["start"] },
      { subject: "jig: implement (rold1)", parents: ["root"] },
    ];
    expect(oldRunBase(log, "rabc")).toBe("start");
    expect(oldRunBase(log, "rnone")).toBeUndefined();
  });
});

describe("lines", () => {
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  const porcelain = [
    `${A} 1 1 2`, "author jig", "filename f.ts", "\tone",
    `${A} 2 3`, "filename f.ts", "\t",
    `${B} 7 2 1`, "author Ann", `previous ${A} f.ts`, "filename old name.ts", "\tfilename fake",
    "",
  ].join("\n");

  test("blame records, whatever the lines hold", () => {
    expect(parseBlame(porcelain)).toEqual([
      { commit: A, file: "f.ts", line: 1 },
      { commit: A, file: "f.ts", line: 2 },
      { commit: B, file: "old name.ts", line: 7 },
    ]);
  });

  test("a line moved within its file keeps its identity", () => {
    const own = new Set([A]);
    const before = linesOf([{ commit: A, file: "f", line: 1 }, { commit: A, file: "f", line: 2 }, { commit: B, file: "f", line: 3 }], own);
    const after = linesOf([{ commit: A, file: "f", line: 2 }, { commit: B, file: "f", line: 9 }, { commit: A, file: "f", line: 1 }], own);
    expect(before).toHaveLength(2);
    expect(surviving(new Set(before), new Set(after))).toBe(2);
  });

  const added = new Set(["1", "2", "3", "4"]);
  const set = (...x: string[]) => new Set(x);

  test("an edited or deleted line is fixed by whoever made it go", () => {
    expect(fixedLines(added, added, [{ by: "hand", lines: set("1", "2", "3") }, { by: "jig", lines: set("1") }])).toEqual({ hand: 1, jig: 2 });
  });

  test("a deleted file loses all its lines", () => {
    expect(fixedLines(added, added, [{ by: "hand", lines: set() }])).toEqual({ hand: 4, jig: 0 });
  });

  test("the run's own commits and merges alone fix nothing; a line that came back is not gone", () => {
    expect(fixedLines(added, added, [{ by: "run", lines: set() }])).toEqual({ hand: 0, jig: 0 });
    expect(fixedLines(added, added, [{ by: undefined, lines: set() }])).toEqual({ hand: 0, jig: 0 });
    expect(fixedLines(added, added, [{ by: "hand", lines: set() }, { by: "jig", lines: added }])).toEqual({ hand: 0, jig: 0 });
    expect(fixedLines(added, added, [])).toEqual({ hand: 0, jig: 0 });
  });

  test("a line already gone at the landing, or not added by the run, is not counted as fixed", () => {
    expect(fixedLines(added, set("1", "other"), [{ by: "hand", lines: set() }])).toEqual({ hand: 1, jig: 0 });
    expect(surviving(added, set("1", "other"))).toBe(1);
  });
});

describe("reverts and CI", () => {
  const commit = "0123456789abcdef0123456789abcdef01234567";

  test("a revert of a commit, or of the merge that landed it", () => {
    expect(isReverted([`Revert "x"\n\nThis reverts commit ${commit}.`], [commit])).toBe(true);
    expect(isReverted([`Revert "Merge"\n\nThis reverts commit ${commit.slice(0, 10)}, reversing\nchanges made to f00.`], ["aaa", commit])).toBe(true);
    expect(isReverted([`This reverts commit ${"f".repeat(40)}.`, `mentions ${commit}`], [commit])).toBe(false);
  });

  test("the conclusion of the check runs", () => {
    const runs = (...conclusions: (string | null)[]) => ({ check_runs: conclusions.map((c) => ({ status: c === null ? "in_progress" : "completed", conclusion: c })) });
    expect(ciConclusion(runs("success", "skipped", "neutral"))).toBe("pass");
    expect(ciConclusion(runs("success", "failure"))).toBe("fail");
    expect(ciConclusion(runs(null, "timed_out"))).toBe("fail");
    expect(ciConclusion(runs("success", null))).toBe("unknown");
    expect(ciConclusion(runs())).toBe("none");
    expect(ciConclusion({ total_count: 200, ...runs("success") })).toBe("unknown");
    expect(ciConclusion({ message: "Not Found" })).toBe("unknown");
    expect(ciConclusion(undefined)).toBe("unknown");
  });

  test("a GitHub remote", () => {
    for (const url of ["git@github.com:o/r.git", "https://github.com/o/r", "ssh://git@github.com/o/r.git\n", "https://x@github.com/o/r/"]) expect(githubRepo(url)).toBe("o/r");
    for (const url of ["https://gitlab.com/o/r", "https://github.com.evil.com/o/r", "https://evil.com/github.com/o/r", "/local/path"]) expect(githubRepo(url)).toBeUndefined();
  });
});

const outcome: Outcome = {
  run: "r1", landed: "merged", target: "main", horizon: 14, fix_window: 2, evaluated_at: 20 * DAY_MS, final: true,
  landed_at: DAY_MS, commit: "abc", added: 10, fixed_hand: 3, fixed_jig: 1, survival: 0.6, reverted: false, ci: "pass",
};

describe("metrics, telemetry and settings", () => {
  test("a landed run has every metric", () => {
    expect(outcomeMetrics(outcome)).toEqual({ landed: 1, fixed_frac: 0.4, fixed_hand_frac: 0.3, survival: 0.6, reverted: 0, ci_pass: 1 });
    expect(outcomeMetrics({ ...outcome, landed: "squashed", ci: "fail", reverted: true })).toMatchObject({ landed: 1, ci_pass: 0, reverted: 1 });
    expect(OUTCOME_METRICS.every(isMetricName)).toBe(true);
  });

  test("metrics are missing where they do not apply", () => {
    expect(outcomeMetrics({ ...outcome, landed: "pending" })).toEqual({});
    expect(outcomeMetrics({ ...outcome, landed: "abandoned" })).toEqual({ landed: 0 });
    const empty: Outcome = { ...outcome, added: 0, fixed_hand: undefined, fixed_jig: undefined, survival: undefined, ci: "none" };
    expect(outcomeMetrics(empty)).toEqual({ landed: 1, reverted: 0 });
  });

  test("no fixed share before the window has passed", () => {
    expect(outcomeMetrics({ ...outcome, evaluated_at: 2 * DAY_MS, survival: undefined, ci: "unknown" })).toEqual({ landed: 1, reverted: 0 });
  });

  test("the telemetry span has numbers and enums only", () => {
    const span = { v: 1, ts: 1, run: "r1", source: "kernel", span: "outcome", ...spanOf(outcome) };
    expect(TelemetryEvent.parse(span)).toEqual(span as never);
    expect(Object.keys(spanOf(outcome)).sort()).toEqual(["added", "ci", "final", "fixed_hand", "fixed_jig", "horizon_days", "landed", "reverted", "survival"]);
    expect(spanOf({ ...outcome, landed: "pending", added: undefined, fixed_hand: undefined, fixed_jig: undefined, survival: undefined, reverted: undefined, ci: undefined })).toEqual({
      landed: "pending", final: true, horizon_days: 14,
    });
    expect(TelemetryEvent.safeParse({ ...span, commit: "abc" }).success).toBe(false);
  });

  test("settings: flags, then the policy, then the defaults", () => {
    expect(settingsOf({})).toEqual({ horizon: 14, fix_window: 2, ci: "none" });
    const policy = { target: "trunk", horizon_days: 7, fix_window_days: 1, ci: "gh" as const };
    expect(settingsOf({}, policy)).toEqual({ target: "trunk", horizon: 7, fix_window: 1, ci: "gh" });
    expect(settingsOf({ target: "x", horizon: 3, fix_window: 4, ci: "none" }, policy)).toEqual({ target: "x", horizon: 3, fix_window: 4, ci: "none" });
  });

  test("a policy may set them, without changing the hash of one that does not", () => {
    const zones = { all: {} };
    const plain = parsePolicy({ version: 1, zones }).policy!;
    const set = parsePolicy({ version: 1, zones, outcomes: { ci: "gh", horizon_days: 7 } }).policy!;
    expect("outcomes" in plain).toBe(false);
    expect(set.outcomes).toEqual({ ci: "gh", horizon_days: 7 });
    expect(policyHash(set)).not.toBe(policyHash(plain));
    expect(parsePolicy({ version: 1, zones, outcomes: { horizon: 7 } }).problems).not.toEqual([]);
  });
});

describe("the report", () => {
  const row = (o: Partial<Outcome>, variant = "base"): OutcomeRow => ({
    started: 0, task: `${"x".repeat(60)}\nsecond line`, factory: "f.yaml", variant, topo: "t", outcome: { ...outcome, ...o },
  });

  test("the first line of a task, cut", () => {
    expect(taskLine("a task\nmore")).toBe("a task");
    expect(taskLine("y".repeat(60))).toBe("y".repeat(40));
  });

  test("per setup: runs, landed share over decided runs, medians", () => {
    const rows = [row({}), row({ landed: "abandoned" }), row({ landed: "pending" }), row({}, "other")];
    expect(bySetup(rows)).toEqual([
      { factory: "f.yaml", variant: "base", topo: "t", runs: 3, landed_share: 0.5, fixed_median: 0.4, survival_median: 0.6 },
      { factory: "f.yaml", variant: "other", topo: "t", runs: 1, landed_share: 1, fixed_median: 0.4, survival_median: 0.6 },
    ]);
  });

  test("the table", () => {
    const text = renderOutcomes([row({}), row({ run: "r2", survival: undefined, final: false })]);
    expect(text).toContain("1970-01-01");
    expect(text).toContain("3/1");
    expect(text).toContain("60%");
    expect(text).toMatch(/r2 .* pending /);
    expect(text).not.toContain("second line");
    expect(renderOutcomes([])).toContain("no run");
  });
});

describe("organic evidence", () => {
  const policyOf = (metric: string) => parsePolicy({ version: 1, zones: { all: { min_runs: 1, objective: { metric, goal: "max", worst: 0 } } } }).policy!;
  const run = (source: "organic" | undefined, metrics: Record<string, number>): EvidenceRun => ({ ...(source ? { source } : {}), zone: "all", kind: "feature", task: "t", metrics });
  const candidate = (variant: string, runs: EvidenceRun[]): Candidate => ({
    factory: "f", variant, fp: variant, bfp: variant, topo: "t", stale: 0, runs,
    cfg: { workflow: { s: { harness: "fake", gate: [] } }, slots: {} } as never,
  });
  const advise = (metric: string, candidates: Candidate[]) => recommend(policyOf(metric), { zone: "all", kind: "feature" }, candidates, 1);
  const text = (r: ReturnType<typeof advise>) => renderRecommendation(profile("a task", policyOf("pass"), { files: [] }), r);

  test("a setup with organic runs only is observational, and mixed sources are noted", () => {
    const r = advise("pass", [candidate("real", [run("organic", { pass: 1 })]), candidate("both", [run(undefined, { pass: 0 }), run("organic", { pass: 0 })])]);
    expect(r.ranked.map((x) => [x.variant, x.sources, x.observational])).toEqual([
      ["real", { bench: 0, organic: 1 }, true],
      ["both", { bench: 1, organic: 1 }, undefined],
    ]);
    expect(r.notes).toContain(MIXED_SOURCES);
    expect(text(r)).toContain("f real (observational)");
    expect(text(r)).toContain("bench 1 · organic 1");
    expect(text(r)).toContain("not a measured effect");
  });

  test("benchmarks alone get neither", () => {
    const r = advise("pass", [candidate("a", [run(undefined, { pass: 1 })])]);
    expect(r.notes).not.toContain(MIXED_SOURCES);
    expect(text(r)).not.toContain("observational");
  });

  test("an outcome objective counts only the runs that have the metric", () => {
    const r = advise("survival", [
      candidate("known", [run("organic", { survival: 0.5 }), run("organic", {})]),
      candidate("bench", [run(undefined, { pass: 1 })]),
    ]);
    expect(r.recommended).toMatchObject({ variant: "known", runs: 1, score: 0.5 });
    expect(r.unproven).toMatchObject([{ variant: "bench", unscored: 1 }]);
    expect(r.notes).toContain("f known: 1 run(s) without survival are not evidence for this objective");
    expect(text(r)).toContain("none of its 1 run(s) has the objective's outcome metrics");
  });

  test("zones take outcome metrics in objectives", () => {
    expect(Objective.safeParse({ metric: "landed", goal: "max", worst: 0, constraints: { reverted: { max: 0 } } }).success).toBe(true);
  });
});
