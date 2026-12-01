import { describe, expect, test } from "bun:test";
import type { LiveEvent } from "@jig/contracts/live.ts";
import { agentModelsLine, mergeModels, modelCell, modelNote, modelOfUpdate, modelsLabel, modelsOf, runModels, tally, telemetryModels } from "@jig/contracts/models.ts";
import { renderStats, statsMarkdown, statsOf } from "@jig/contracts/stats.ts";
import { runSummary } from "@jig/contracts/summary.ts";
import { judgeModel } from "../../src/flow/judge.ts";
import { modelsOfStage } from "../../src/trace/report.ts";
import { render, emptyView, styles } from "../../src/cli/watch.ts";

const at = { stage: "implement", visit: 1 };
const start = (more: Partial<Extract<LiveEvent, { e: "stage.start" }>> = {}): LiveEvent => ({ e: "stage.start", ts: 1, ...at, harness: "claude", model: "sonnet", model_name: "Sonnet 5.5", ...more });
const said = (id: string, stage = at): LiveEvent => ({ e: "agent", ts: 2, ...stage, update: { sessionUpdate: "usage_update", used: 1, size: 2, _meta: { "_claude/model": id } } });

describe("modelOfUpdate and tally", () => {
  test("reads Claude's meta from usage updates only", () => {
    expect(modelOfUpdate({ sessionUpdate: "usage_update", _meta: { "_claude/model": "claude-sonnet-5-5" } })).toBe("claude-sonnet-5-5");
    expect(modelOfUpdate({ sessionUpdate: "usage_update" })).toBeUndefined();
    expect(modelOfUpdate({ sessionUpdate: "tool_call", _meta: { "_claude/model": "x" } })).toBeUndefined();
    expect(modelOfUpdate({ sessionUpdate: "usage_update", _meta: { "_claude/model": "has space" } })).toBeUndefined();
    expect(modelOfUpdate(undefined)).toBeUndefined();
  });
  test("counts per id in order of first use", () => {
    expect(["a", "b", "a"].reduce(tally, [] as { id: string; updates: number }[])).toEqual([{ id: "a", updates: 2 }, { id: "b", updates: 1 }]);
  });
});

describe("a run's models", () => {
  test("configured only: the configured model, marked", () => {
    const s = modelsOf([start()]);
    expect(runModels(s)).toEqual([{ id: "sonnet", configured: true }]);
    expect(modelsLabel(runModels(s))).toBe("configured:sonnet");
  });
  test("reported only: no configured model", () => {
    const s = modelsOf([start({ model: undefined, model_name: undefined }), said("claude-sonnet-5-5")]);
    expect(s.agents[0].configured).toBeUndefined();
    expect(runModels(s)).toEqual([{ id: "claude-sonnet-5-5" }]);
  });
  test("an alias resolving to an id is shown, not hidden", () => {
    const s = modelsOf([start(), said("claude-sonnet-5-5")]);
    expect(runModels(s)).toEqual([{ id: "claude-sonnet-5-5" }]);
    expect(agentModelsLine(s.agents[0])).toBe("claude-sonnet-5-5 (sonnet)");
  });
  test("two models in one visit, with their counts", () => {
    const s = modelsOf([start(), said("a"), said("b"), said("a")]);
    expect(s.agents[0].reported).toEqual([{ id: "a", updates: 2 }, { id: "b", updates: 1 }]);
    expect(agentModelsLine(s.agents[0])).toBe("a×2, b×1 (sonnet)");
  });
  test("a swarm: its agents count, the swarm row does not; one model once", () => {
    const x = { stage: "swarm/a", visit: 1 };
    const y = { stage: "swarm/b", visit: 1 };
    const s = modelsOf([
      start({ stage: "swarm", harness: "swarm", model: undefined }),
      start({ ...x }), said("m1", x), start({ ...y, model: "haiku" }),
    ]);
    expect(s.agents.map((a) => a.key)).toEqual(["swarm/a.1", "swarm/b.1"]);
    expect(runModels(s)).toEqual([{ id: "m1" }, { id: "haiku", configured: true }]);
  });
  test("a judge sample adds its model", () => {
    const s = modelsOf([
      start(), said("m1"),
      { e: "judge", ...at, slot: "verification.review", sample: 1, scores: {}, reasons: {}, model: "m2" },
      { e: "judge", ...at, slot: "verification.review", sample: 2, scores: {}, reasons: {}, model: "m1" },
      { e: "judge", ...at, slot: "verification.review", sample: 3, scores: {}, reasons: {}, model: "judgeconf", model_configured: true },
    ]);
    expect(runModels(s)).toEqual([{ id: "m1" }, { id: "m2" }, { id: "judgeconf", configured: true }]);
  });
  test("judgeModel: the most reported, else the configured one", () => {
    expect(judgeModel([{ id: "a", updates: 1 }, { id: "b", updates: 3 }], "x")).toEqual({ id: "b" });
    expect(judgeModel([], "fake-large")).toEqual({ id: "fake-large", configured: true });
    expect(judgeModel([], "bad id")).toBeUndefined();
    expect(judgeModel([], undefined)).toBeUndefined();
  });
});

describe("formatting", () => {
  test("modelCell", () => {
    expect(modelCell({ model: "sonnet", reported: [{ id: "claude-sonnet-5-5", updates: 1 }] })).toBe("claude-sonnet-5-5 (sonnet)");
    expect(modelCell({ model: "m", reported: [{ id: "m", updates: 1 }] })).toBe("m");
    expect(modelCell({ model: "sonnet", reported: [] })).toBe("sonnet");
    expect(modelCell({ reported: [] })).toBe("-");
  });
  test("stats text, Markdown and JSON carry both", () => {
    const stats = statsOf([start(), said("claude-sonnet-5-5")]);
    expect(renderStats(stats)).toContain("claude-sonnet-5-5 (sonnet)");
    expect(statsMarkdown(stats)).toContain("claude-sonnet-5-5 (sonnet)");
    expect(stats.stages[0]).toMatchObject({ model: "sonnet", reported: [{ id: "claude-sonnet-5-5", updates: 1 }] });
  });
  test("the run summary lists the models and the visit's reported ids", () => {
    const events: LiveEvent[] = [{ e: "run.start", ts: 0, run: "r", task: "t", variant: "base", topo: "t1", stages: [], project: "/p" }, start(), said("claude-sonnet-5-5")];
    const sm = runSummary("r", events);
    expect(sm.models).toEqual([{ id: "claude-sonnet-5-5" }]);
    expect(sm.stages[0]).toMatchObject({ model: "sonnet", reported: ["claude-sonnet-5-5"] });
  });
  test("telemetry: reported ids of stage.end, else the configured one of stage.start; merged", () => {
    expect(telemetryModels({ models: ["a"] }, { model: "x" })).toEqual([{ id: "a" }]);
    expect(telemetryModels({}, { model: "x" })).toEqual([{ id: "x", configured: true }]);
    expect(telemetryModels(undefined, undefined)).toEqual([]);
    expect(mergeModels([[{ id: "x", configured: true }], [{ id: "x" }, { id: "y", configured: true }]])).toEqual([{ id: "x" }, { id: "y", configured: true }]);
    const base = { v: 1, ts: 1, run: "r", variant: "v", fp: "f", topo: "t", task: "t", harness: "claude", stage: "implement", visit: 1 };
    const ev = [{ ...base, span: "stage.start", model: "sonnet" }] as never;
    expect(modelsOfStage(ev, { stage: "implement", visit: 1 })).toEqual([{ id: "sonnet", configured: true }]);
    expect(modelsOfStage(ev, { stage: "implement", visit: 1, models: ["claude-sonnet-5-5"] })).toEqual([{ id: "claude-sonnet-5-5" }]);
  });
  test("watch notes a model once per visit, when it is first reported", () => {
    const st = styles(false);
    const before = emptyView("steps");
    const [v1] = render(before, start(), st);
    const [v2, t2] = render(v1, said("claude-sonnet-5-5"), st);
    expect(t2).toContain("model claude-sonnet-5-5 (sonnet)");
    const [, t3] = render(v2, said("claude-sonnet-5-5"), st);
    expect(t3).not.toContain("model claude");
    expect(render(before, start(), st)[1]).toContain("· claude · sonnet");
  });
  test("modelNote: nothing without a model or an agent", () => {
    expect(modelNote(undefined, { sessionUpdate: "usage_update", _meta: { "_claude/model": "a" } })).toBeUndefined();
    expect(modelNote({ reported: [] }, { sessionUpdate: "usage_update" })).toBeUndefined();
    expect(modelNote({ reported: [] }, { sessionUpdate: "usage_update", _meta: { "_claude/model": "a" } })).toBe("model a");
  });
});
