import { describe, expect, test } from "bun:test";
import { modelOf } from "../../src/flow/harness.ts";
import type { LiveEvent } from "@jig/contracts/live.ts";
import { renderStats, statsOf } from "@jig/contracts/stats.ts";
import { TelemetryEvent } from "@jig/contracts/telemetry.ts";

const opt = (currentValue?: string) => ({ id: "model", currentValue, options: [{ value: "a", name: "Model A" }, { value: "b" }] });

describe("modelOf", () => {
  test("id and display name", () => expect(modelOf([opt("a")])).toEqual({ id: "a", name: "Model A" }));
  test("a value without a name", () => expect(modelOf([opt("b")])).toEqual({ id: "b" }));
  test("a value not in the list", () => expect(modelOf([opt("zzz")])).toEqual({ id: "zzz" }));
  test("grouped options", () => expect(modelOf([{ id: "model", currentValue: "g", options: [{ value: "", options: [{ value: "g", name: "G" }] }] }])).toEqual({ id: "g", name: "G" }));
  test("no model option", () => expect(modelOf([{ id: "mode", currentValue: "x" }])).toBeUndefined());
  test("no current value", () => expect(modelOf([opt(undefined)])).toBeUndefined());
  test("no options at all", () => expect(modelOf([])).toBeUndefined());
});

describe("model in stats and telemetry", () => {
  const events: LiveEvent[] = [
    { e: "stage.start", stage: "build", visit: 1, harness: "claude", model: "sonnet-5-5", model_name: "Sonnet 5.5" },
    { e: "stage.start", stage: "plan", visit: 1, harness: "opencode" },
  ];
  test("stats carry the model per stage and show it", () => {
    const s = statsOf(events);
    expect(s.stages.map((x) => x.model)).toEqual(["sonnet-5-5", undefined]);
    expect(s.stages[0].model_name).toBe("Sonnet 5.5");
    expect(renderStats(s)).toContain("sonnet-5-5");
  });
  test("telemetry accepts a model id, rejects free text", () => {
    const base = { v: 1, ts: 1, run: "r", variant: "v", fp: "f", task: "t", source: "kernel", span: "stage.start" };
    expect(TelemetryEvent.safeParse({ ...base, model: "sonnet-5-5" }).success).toBe(true);
    expect(TelemetryEvent.safeParse({ ...base, model: "Sonnet 5.5 (fast)" }).success).toBe(false);
  });
});
