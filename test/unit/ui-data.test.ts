import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { resolveFactory } from "../../src/flow/config.ts";
import type { LiveEvent } from "@jig/contracts/live.ts";
import { compareRuns, graphLayout, timelineOf } from "../../packages/ui/src/ui-data.ts";
import { type RunSummary, factoryName, runSummary, taskIdOf } from "@jig/contracts/summary.ts";
import { describe as graphOf } from "../../src/flow/graph.ts";

const at = { stage: "implement", visit: 1 };
const EVENTS: LiveEvent[] = [
  { e: "run.start", ts: 1000, run: "r1", task: "add a flag", variant: "exp/a", topo: "t1", stages: [{ id: "implement", harness: "claude" }], project: "/p" },
  { e: "stage.start", ts: 1100, ...at, harness: "claude", model: "sonnet", billing: "api" },
  { e: "agent", ts: 1200, ...at, update: { sessionUpdate: "tool_call", toolCallId: "a", kind: "read", title: "read a.ts" } },
  { e: "tool", ts: 1300, src: "proxy", ...at, server: "check", tool: "types", status: "ok", ms: 30, bytes: 4, findings: 1, calls: 1 },
  { e: "turn", ts: 1500, ...at, round: 1, ms: 400, stop: "end_turn", tokens_in: 80, tokens_out: 20, tokens_total: 100, cost: 0.5 },
  { e: "gate", ts: 1600, ...at, round: 1, slot: "q.types", plugin: "tsc", visibility: "agent", status: "pass", findings: 0 },
  { e: "stage.end", ts: 2000, ...at, status: "pass", next: "end", rounds: 1, tokens: 100, ms: 900, files: 1, added: 4, deleted: 1, branch: "b", changes: [{ path: "a.ts", status: "M", added: 4, deleted: 1 }] },
  { e: "run.end", ts: 2100, run: "r1", status: "pass", ms: 1100, tokens: 100 },
];

describe("runSummary", () => {
  test("a finished run", () => {
    const s = runSummary("r1", EVENTS, { fp: "fp1", topo: "t1", factory: "/x/proj/factory.yaml" });
    expect(s).toMatchObject({
      id: "r1", start: 1000, status: "pass", live: false, task: "add a flag", task_id: taskIdOf("add a flag"), factory: "proj", topo: "t1", fp: "fp1", variant: "exp/a",
      cost: 0.5, ms: 1100, rounds: 1, files: 1, added: 4, deleted: 1, gates: { pass: 1, fail: 0 }, tools: 2, messages: 0,
      tokens: { total: 100, in: 80, out: 20, cached: 0 },
      stages: [{ key: "implement.1", harness: "claude", model: "sonnet", billing: "api", status: "pass" }],
    });
  });
  test("a run without run.end is live; no events is empty", () => {
    expect(runSummary("r", EVENTS.slice(0, 4))).toMatchObject({ status: "running", live: true });
    expect(runSummary("r", [])).toMatchObject({ status: "empty", live: false, fp: "-" });
  });
  test("factory names", () => {
    expect(factoryName("/a/b/factory.yaml")).toBe("b");
    expect(factoryName("/a/b/demo.yml")).toBe("demo");
    expect(factoryName(undefined)).toBe("-");
  });
});

const sum = (over: Partial<RunSummary>): RunSummary => ({ ...runSummary("r1", EVENTS), ...over });
describe("compareRuns", () => {
  const a = sum({ id: "a", cost: 1, ms: 100 });
  const b = sum({ id: "b", cost: 2, ms: 100, variant: "exp/b" });
  const { rows, sameTask } = compareRuns([a, b]);
  const row = (k: string) => rows.find((r) => r.key === k)!;
  test("marks differing rows and the best value", () => {
    expect(row("variant")).toMatchObject({ differs: true, best: [] });
    expect(row("cost")).toMatchObject({ differs: true, best: [0] });
    expect(row("ms")).toMatchObject({ differs: false, best: [] });
    expect(sameTask).toBe(true);
  });
  test("ties share the best mark; different tasks are flagged", () => {
    expect(compareRuns([a, sum({ cost: 1 }), sum({ cost: 3 })]).rows.find((r) => r.key === "cost")!.best).toEqual([0, 1]);
    expect(compareRuns([a, sum({ task_id: "t-other" })]).sameTask).toBe(false);
  });
  test("an unknown value is never the best: a harness that reports no cost does not win on cost", () => {
    const none = sum({ id: "n", cost: undefined });
    expect(compareRuns([none, a, b]).rows.find((r) => r.key === "cost")!.best).toEqual([1]);
    expect(runSummary("r1", EVENTS.map((e) => (e.e === "turn" ? { ...e, cost: undefined } : e))).cost).toBeUndefined();
  });
});

const cfgOf = (n: number, next: (i: number) => unknown) => {
  const workflow = Object.fromEntries(Array.from({ length: n }, (_, i) => [`s${i}`, { harness: "fake", prompt: "x", ...(next(i) === undefined ? {} : { next: next(i) }) }]));
  const r = resolveFactory({ version: 1, workflow });
  if (!r.cfg) throw new Error(r.problems.join("; "));
  return r.cfg;
};

describe("graphLayout", () => {
  test("a linear flow: one row, an arrow between neighbours, then end", () => {
    const g = graphLayout(graphOf(cfgOf(3, () => undefined)));
    expect(g.nodes.map((n) => n.id)).toEqual(["s0", "s1", "s2", "end"]);
    expect(g.edges.filter((e) => e.status === "pass").map((e) => `${e.from}>${e.to}`)).toEqual(["s0>s1", "s1>s2", "s2>end"]);
  });
  test("swarm agents nest inside their stage", () => {
    const g = graphLayout(graphOf(cfgOf(2, () => undefined)), { s1: ["s1/a", "s1/b"] });
    const n = g.nodes.find((x) => x.id === "s1")!;
    expect(n.children).toHaveLength(2);
    expect(n.children.every((c) => c.x >= n.x && c.x + c.w <= n.x + n.w && c.y >= n.y && c.y + c.h <= n.y + n.h)).toBe(true);
  });
  test("property: every stage has a node, every edge an arrow to a node, nodes never overlap", () => {
    const shape = fc.integer({ min: 1, max: 6 }).chain((n) => fc.tuple(fc.constant(n), fc.array(fc.option(fc.integer({ min: 0, max: n - 1 }), { nil: undefined }), { minLength: n, maxLength: n })));
    fc.assert(
      fc.property(shape, ([n, targets]) => {
        const cfg = cfgOf(n, (i) => (targets[i] === undefined ? undefined : { fail_gate: `s${targets[i]}` }));
        const g = graphLayout(graphOf(cfg));
        const noOverlap = g.nodes.every((a, i) => g.nodes.slice(i + 1).every((b) => a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y));
        const ids = Object.keys(cfg.workflow);
        const arrows = g.edges.every((e) => e.points.length >= 2 && g.nodes.some((x) => x.id === e.to) && g.nodes.some((x) => x.id === e.from));
        return ids.every((id) => g.nodes.some((x) => x.id === id)) && g.edges.length >= n && arrows && noOverlap;
      }),
    );
  });
});

describe("timelineOf", () => {
  test("lanes, marks and message arrows, relative to the first event", () => {
    const t = timelineOf([
      ...EVENTS.slice(0, 7),
      { e: "stage.start", ts: 1150, stage: "build/b", visit: 1, harness: "claude" },
      { e: "message", ts: 1700, src: "proxy", stage: "implement", visit: 1, to: "build/b", kind: "ask", id: 1, text: "hi" },
    ]);
    expect(t.lanes.map((l) => [l.key, l.start, l.end])).toEqual([["implement.1", 100, 1000], ["build/b.1", 150, undefined]]);
    expect(t.marks.map((m) => [m.kind, m.t, m.ok])).toEqual([["tool", 200, true], ["tool", 300, false], ["turn", 500, true], ["gate", 600, true]]);
    expect(t.arrows).toEqual([{ from: "implement.1", to: "build/b.1", t: 700, kind: "ask", id: 1, text: "hi" }]);
    expect(t.t1).toBe(1000);
  });
  test("no events", () => {
    expect(timelineOf([])).toEqual({ t1: 1, lanes: [], marks: [], arrows: [] });
  });
});

test("property: compareRuns marks a row as differing exactly when its values differ", () => {
  const run = fc.record({ cost: fc.integer({ min: 0, max: 3 }), variant: fc.constantFrom("a", "b"), ms: fc.integer({ min: 0, max: 2 }) });
  fc.assert(
    fc.property(fc.array(run, { minLength: 2, maxLength: 6 }), (xs) => {
      const { rows } = compareRuns(xs.map((x) => sum(x)));
      return rows.every((r) => r.differs === (new Set(r.values).size > 1) && (r.best.length === 0 || r.differs));
    }),
  );
});
