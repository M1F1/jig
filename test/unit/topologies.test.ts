import { describe, expect, test } from "bun:test";
import { benchReport, renderBench, runNumbers } from "../../src/lab/bench.ts";
import { billingFindings } from "../../src/flow/check.ts";
import { resolveFactory, topology } from "../../src/flow/config.ts";
import { type LiveEvent, handoffLine, verdictLine } from "@jig/contracts/live.ts";
import { BUILT_IN_METRICS, delivery, runRecord } from "../../src/flow/metrics.ts";
import type { Check, CheckResult } from "../../src/flow/plugins.ts";
import { NOTE_LIMIT, handoffText, resumePrompt, reviewSection, validateNote, validateVerdict } from "../../src/flow/review.ts";
import { contextHistory, finalStatus } from "../../src/flow/run.ts";
import { judgeStage, proxyToolNames } from "../../src/flow/session.ts";
import { sessionEnds, statsOf } from "@jig/contracts/stats.ts";
import { type TelemetryEvent, TelemetryEvent as Schema } from "@jig/contracts/telemetry.ts";
import { runSummary } from "@jig/contracts/summary.ts";
import { emptyView, render, styles } from "../../src/cli/watch.ts";
// @ts-expect-error the UI is plain JavaScript
import { feedLine } from "../../packages/ui/static/lib.js";

const problems = (args: unknown) => validateVerdict(args).problems.join("; ");

describe("review__verdict arguments", () => {
  test("an approval may come without comments", () => {
    expect(validateVerdict({ approve: true, comments: [] }).verdict).toEqual({ approve: true, comments: [] });
    expect(validateVerdict({ approve: true }).verdict).toEqual({ approve: true, comments: [] });
  });
  test("file, line and summary are optional, and unknown fields are dropped", () => {
    const v = validateVerdict({ approve: false, summary: "no", extra: 1, comments: [{ file: "a.ts", line: 12, text: "fix", other: 2 }, { text: "and this" }] });
    expect(v.verdict).toEqual({ approve: false, summary: "no", comments: [{ file: "a.ts", line: 12, text: "fix" }, { text: "and this" }] });
  });
  test("what is wrong is said", () => {
    expect(problems(undefined)).toContain("approve must be true or false");
    expect(problems({ approve: "yes", comments: [] })).toContain("approve must be true or false");
    expect(problems({ approve: false, comments: [] })).toContain("comments may be empty only when approve is true");
    expect(problems({ approve: false })).toContain("comments may be empty only when approve is true");
    expect(problems({ approve: true, comments: "no" })).toBe("comments must be a list");
    expect(problems({ approve: true, comments: ["x"] })).toContain("comments[0] must be an object");
    expect(problems({ approve: true, comments: [{ text: " " }] })).toContain("comments[0].text");
    expect(problems({ approve: true, comments: [{ text: "x", file: 3 }] })).toContain("comments[0].file");
    expect(problems({ approve: true, comments: [{ text: "x", line: 0 }] })).toContain("comments[0].line");
    expect(problems({ approve: true, comments: [{ text: "x", line: 1.5 }] })).toContain("comments[0].line");
    expect(problems({ approve: true, summary: 4 })).toBe("summary must be a string");
  });
});

describe("handoff__note arguments", () => {
  test("a note of at most 20 KB, counted in bytes", () => {
    expect(validateNote({ text: "x".repeat(NOTE_LIMIT) }).problems).toEqual([]);
    expect(validateNote({ text: "x".repeat(NOTE_LIMIT + 1) }).problems[0]).toContain(`at most ${NOTE_LIMIT}`);
    expect(validateNote({ text: "ą".repeat(NOTE_LIMIT / 2 + 1) }).problems).toHaveLength(1);
  });
  test("it must say something", () => {
    for (const args of [undefined, {}, { text: "" }, { text: "  " }, { text: 3 }]) expect(validateNote(args).problems).toEqual(["text must be a non-empty string"]);
  });
});

describe("the status rule", () => {
  const hidden = [{ c: { role: "block" } as Check, r: { status: "fail" } as CheckResult }];
  const status = (gates: string, verdict?: { approve: boolean } | null, h: typeof hidden = []) => finalStatus(gates, h, [], new Set(), verdict);
  test("approve passes, reject is fail_review, no verdict is fail_require", () => {
    expect(status("pass", { approve: true })).toBe("pass");
    expect(status("pass", { approve: false })).toBe("fail_review");
    expect(status("pass", null)).toBe("fail_require");
    expect(status("pass")).toBe("pass");
  });
  test("gates come first", () => {
    for (const v of [{ approve: true }, { approve: false }, null]) expect(status("fail_gate", v)).toBe("fail_gate");
    expect(status("gate_error", { approve: false })).toBe("gate_error");
  });
  test("a hidden check cannot be approved away, and does not change where a rejection goes", () => {
    expect(status("pass", { approve: true }, hidden)).toBe("fail_hidden");
    expect(status("pass", { approve: false }, hidden)).toBe("fail_review");
    expect(status("pass", null, hidden)).toBe("fail_require");
  });
});

describe("what the next stage is told", () => {
  const verdict = { approve: false, summary: "Not yet.", comments: [{ file: "src/x.ts", line: 12, text: "off by one\nsee the test" }, { file: "y.ts", text: "rename" }, { line: 3, text: "here" }, { text: "add a test" }] };
  test("a review: the heading, the summary, the comments as a list", () => {
    expect(reviewSection("review", 2, verdict)).toBe(
      "## Review from review (visit 2)\nNot yet.\n\n- src/x.ts:12: off by one\n  see the test\n- y.ts: rename\n- line 3: here\n- add a test",
    );
    expect(reviewSection("review", 1, { approve: true, comments: [] })).toBe("## Review from review (visit 1)\nApproved, without comments.");
  });
  test("the note comes first, then a swarm's report, then the review", () => {
    const text = handoffText({ stage: "s", visit: 1, note: "the plan\n", report: "## From the swarm", verdict: { approve: true, comments: [] } });
    expect(text).toBe("## Notes from s\nthe plan\n\n## From the swarm\n\n## Review from s (visit 1)\nApproved, without comments.");
    expect(handoffText({ stage: "s", visit: 1 })).toBe("");
  });
  test("a resumed session is told what is new and which files changed, not the task", () => {
    const p = resumePrompt({ changed: ["a.ts", "b.ts"], handoff: "## Review from review (visit 1)\nfix", notes: "## Notes from a person\n- hurry" });
    expect(p.indexOf("## Review")).toBeLessThan(p.indexOf("## Notes from a person"));
    expect(p).toContain("Files changed since your last turn: a.ts, b.ts");
    expect(p).not.toContain("## Task");
    expect(resumePrompt({ changed: [] })).toBe("Continue with the task you were given, taking this into account.");
  });
});

const factory = (stage: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  version: 1,
  workflow: { a: { harness: "fake", prompt: "p", ...stage }, b: { harness: "fake", prompt: "p" } },
  ...extra,
});
const topo = (stage: Record<string, unknown> = {}) => topology(resolveFactory(factory(stage)).cfg!);

describe("the stage fields", () => {
  test("each of verdict, handoff, session and a routed fail_review changes the topology id", () => {
    const ids = [topo(), topo({ verdict: true }), topo({ handoff: true }), topo({ session: "resume" }), topo({ next: { pass: "b", fail_review: "a" } })];
    expect(new Set(ids).size).toBe(ids.length);
  });
  test("without them, or with their defaults, the id is what it always was", () => {
    expect(topo({ verdict: false, handoff: false, session: "fresh" })).toBe(topo());
    expect(topo({ next: { pass: "b" } })).toBe(topo());
    // the id this factory had before these fields existed
    expect(topo()).toBe("t11a04ea9821");
  });
  test("a factory without them gets no new fields (its fingerprint stays)", () => {
    expect(Object.keys(resolveFactory(factory()).cfg!.workflow.a)).not.toEqual(expect.arrayContaining(["verdict"]));
  });
  const refused = (stage: Record<string, unknown>) => resolveFactory(factory(stage)).problems.join("; ");
  const swarm = { swarm: { from: "b", roles: { dev: {} } } };
  test("a verdict needs an agent stage of its own", () => {
    expect(refused({ harness: "human", verdict: true })).toContain("human stages cannot give a verdict");
    expect(refused({ harness: "identity", verdict: true })).toContain("identity stages cannot give a verdict");
    expect(refused({ ...swarm, verdict: true })).toContain("swarm stages cannot give a verdict");
  });
  test("resume is refused on a swarm, a human stage and a judge", () => {
    expect(refused({ harness: "human", session: "resume" })).toContain("human stages cannot resume");
    expect(refused({ ...swarm, session: "resume" })).toContain("swarm stages cannot resume");
    const judge = { slots: { v: { j: { plugin: "judge", params: { harness: "fake", rubric: "r.md", session: "resume" } } } } };
    expect(resolveFactory(factory({}, judge)).problems.join("; ")).toContain("a judge cannot resume");
  });
  test("a note needs someone to leave it: a swarm's agents can", () => {
    expect(refused({ harness: "human", handoff: true })).toContain("cannot leave a handoff note");
    expect(refused({ ...swarm, handoff: true })).toBe("");
    expect(refused({ harness: "identity", session: "resume" })).toBe("");
  });
  test("the proxy's tools follow the stage", () => {
    const none = { gates: [], agentTools: [], hidden: [] };
    expect(proxyToolNames(none, [], undefined, undefined, { verdict: true, handoff: true })).toEqual(["review__verdict", "handoff__note"]);
    expect(proxyToolNames(none, [], undefined, undefined, {})).toEqual([]);
    expect(judgeStage({ harness: "fake", options: {}, billing: "subscription", rubric: "r", samples: 1, timeout_s: 1 }, {}).session).toBeUndefined();
    expect(billingFindings(() => ({ stage: "s", item: "i", ok: true, detail: "" }), "subscription", [], {})).toHaveLength(1);
  });
});

const start = (stage: string, visit: number, session: "fresh" | "resumed" | "fresh_fallback"): LiveEvent => ({ e: "stage.start", stage, visit, harness: "fake", session });
const turn = (stage: string, visit: number, cost: number): LiveEvent => ({ e: "turn", stage, visit, round: 1, ms: 1, stop: "end_turn", tokens_total: 5, cost });
const end = (stage: string, visit: number, status: string): LiveEvent => ({ e: "stage.end", stage, visit, status, next: "end", rounds: 1, tokens: 5, ms: 1, files: 0, added: 0, deleted: 0, branch: "" });
const verdictEvent = (visit: number, approve: boolean, comments: number): LiveEvent => ({
  e: "verdict", stage: "review", visit, approve, comments: Array.from({ length: comments }, (_, i) => ({ text: `c${i}` })),
});
const events: LiveEvent[] = [
  start("implement", 1, "fresh"), turn("implement", 1, 0.5), end("implement", 1, "pass"),
  start("review", 1, "fresh"), turn("review", 1, 0.1), verdictEvent(1, false, 2), end("review", 1, "fail_review"),
  start("implement", 2, "resumed"), turn("implement", 2, 0.75), end("implement", 2, "pass"),
  start("review", 2, "fresh_fallback"), turn("review", 2, 0.25), verdictEvent(2, true, 1), end("review", 2, "pass"),
  { e: "run.end", run: "r", status: "pass", ms: 1, tokens: 20 },
];

describe("metrics and the delivery line", () => {
  test("rejections, comments over all verdicts, resumed visits, and the first verdict", () => {
    const r = runRecord(events)!;
    expect(r.metrics).toMatchObject({ review_rejections: 1, review_comments: 3, resumed_visits: 1 });
    expect(r.first_review_approved).toBe(false);
    expect(runRecord([{ e: "run.end", run: "r", status: "pass", ms: 1, tokens: 0 }])!.first_review_approved).toBeUndefined();
    for (const m of ["review_rejections", "review_comments", "resumed_visits"]) expect(BUILT_IN_METRICS as readonly string[]).toContain(m);
  });
  test("a resumed session's cost counts once: it is cumulative", () => {
    expect(runRecord(events)!.metrics.cost_usd).toBeCloseTo(0.75 + 0.1 + 0.25);
    expect(runSummary("r", events).cost).toBeCloseTo(1.1);
    expect(sessionEnds(statsOf(events).stages).map((s) => s.key)).toEqual(["review.1", "implement.2", "review.2"]);
  });
  const base = { v: 1 as const, ts: 1, run: "r", variant: "a", fp: "f", task: "t", source: "kernel" as const, stage: "implement", harness: "fake" };
  const tTurn = (visit: number, cost: number, context?: number): TelemetryEvent => ({
    ...base, ...(visit > 1 ? { visit } : {}), span: "turn", round: 1, ms: 1, stop_reason: "end_turn", tool_calls_by_kind: {}, tool_calls_final: {}, permissions: {},
    cost_micro_usd: cost, ...(context === undefined ? {} : { context_start: context }),
  });
  const tStart = (visit: number, session: "fresh" | "resumed"): TelemetryEvent => ({ ...base, ...(visit > 1 ? { visit } : {}), span: "stage.start", session });
  const telemetry = [tStart(1, "fresh"), tTurn(1, 500_000, 100), tStart(2, "resumed"), tTurn(2, 750_000, 9000), { ...base, span: "run.end", status: "pass", ms: 1, tokens_total: 1 } as TelemetryEvent];
  test("the same from telemetry", () => {
    expect(runNumbers(telemetry, ["r"])[0].cost).toBe(0.75);
  });
  test("a resumed visit's starting context is no sample for the context guard", () => {
    expect(contextHistory(telemetry, { fp: "f", stage: "implement", harness: "fake" }, "other")).toEqual([100]);
  });
  test("approved at first review: the share of the runs with a verdict", () => {
    const run = (first?: boolean) => ({
      kind: "other" as const, passed: true, ms: 1, tokens: 1,
      record: { visible_passed: true, failed_gate: false, metrics: {}, ...(first === undefined ? {} : { first_review_approved: first }) },
    });
    expect(delivery("a", [run(true), run(false), run(false), run()])).toMatchObject({ reviewed_runs: 3, first_approvals: 1, approved_first_review: 1 / 3 });
    expect(delivery("a", [run()]).approved_first_review).toBeUndefined();
    const report = benchReport([{ task: "t", variant: "a", status: "done", run: "r", failed: [] } as never], [{ run: "r", status: "pass", tokens: 1, ms: 1, rounds: 1, record: run(true).record }], { variants: ["a"], tasks: ["t"] });
    expect(renderBench(report)).toMatch(/approved at first review\s+100% \(1\/1\)/);
  });
});

describe("telemetry and the views", () => {
  const ctx = { v: 1, ts: 1, run: "r", variant: "a", fp: "f", task: "t", source: "kernel", stage: "review" };
  test("a verdict and a note are numbers only", () => {
    expect(Schema.safeParse({ ...ctx, span: "verdict", approve: false, comments: 2 }).success).toBe(true);
    expect(Schema.safeParse({ ...ctx, span: "handoff", bytes: 12 }).success).toBe(true);
    expect(Schema.safeParse({ ...ctx, span: "verdict", approve: false, comments: 2, summary: "text" }).success).toBe(false);
    expect(Schema.safeParse({ ...ctx, span: "handoff", bytes: 12, text: "x" }).success).toBe(false);
  });
  const rejected = { e: "verdict" as const, stage: "review", visit: 1, approve: false, summary: "Not yet.", comments: [{ file: "a.ts", line: 2, text: "fix it" }] };
  test("jig watch and jig ui show the verdict with ✓ or ✗ and the count", () => {
    expect(verdictLine(rejected)).toBe("✗ review: changes requested · 1 comment(s)");
    expect(verdictLine({ ...rejected, approve: true, comments: [] })).toBe("✓ review: approved · 0 comment(s)");
    expect(render(emptyView(), rejected, styles(false))[1]).toContain(verdictLine(rejected));
    expect(feedLine(rejected)).toMatchObject({ kind: "warn", text: verdictLine(rejected), detail: "Not yet.\na.ts:2: fix it" });
    expect(feedLine({ ...rejected, approve: true, summary: undefined, comments: [] })).toMatchObject({ kind: "gate", detail: undefined });
  });
  test("a note is shown too", () => {
    const note = { e: "handoff" as const, stage: "plan", visit: 1, text: "first line\nsecond" };
    expect(handoffLine(note)).toBe("note from plan: first line");
    expect(render(emptyView(), note, styles(false))[1]).toContain("note from plan: first line");
    expect(feedLine(note)).toMatchObject({ detail: "first line" });
  });
});
