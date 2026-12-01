import { describe, expect, test } from "bun:test";
import { lineCounts, parseInput, reduceState } from "@jig/contracts/live.ts";


describe("input: the same commands in every adapter", () => {
  test("plain text is a message, ! interrupts, slash commands", () => {
    expect(parseInput("use fixed discounts")).toEqual({ c: "steer", text: "use fixed discounts" });
    expect(parseInput("!no, only fixed")).toEqual({ c: "interrupt", text: "no, only fixed" });
    expect(parseInput("!")).toEqual({ c: "pause" });
    expect(parseInput("/interrupt stop that")).toEqual({ c: "interrupt", text: "stop that" });
    expect(parseInput("/approve")).toEqual({ c: "approve" });
    expect(parseInput("/approve ship it, but log more")).toEqual({ c: "approve", text: "ship it, but log more" });
    expect(parseInput("/reject the plan skips coupons")).toEqual({ c: "reject", text: "the plan skips coupons" });
    expect(parseInput("/stop")).toEqual({ c: "stop" });
    expect(parseInput("/nope")).toMatchObject({ c: "error" });
  });
  test("line counts for a diff summary", () => {
    expect(lineCounts(null, "a\nb\n")).toEqual({ added: 2, deleted: 0 });
    expect(lineCounts("a\nb", "a\nc\nd")).toEqual({ added: 2, deleted: 1 });
  });
});

// ---------- the kernel with a scripted agent ----------


describe("state", () => {
  test("state for /status", () => {
    const s = [
      { e: "run.start", run: "r1", task: "t", variant: "base", topo: "t1", stages: [{ id: "plan", harness: "x" }, { id: "approve", harness: "human" }], project: "/p" },
      { e: "stage.start", stage: "plan", visit: 1, harness: "x" },
      { e: "stage.end", stage: "plan", visit: 1, status: "pass", next: "approve", rounds: 1, tokens: 1, ms: 1, files: 1, added: 1, deleted: 0, branch: "b" },
      { e: "stage.start", stage: "approve", visit: 1, harness: "human" },
      { e: "waiting", stage: "approve", for: "approval" },
    ].reduce(reduceState as never, { stages: {} });
    expect(s).toMatchObject({ run: "r1", stage: "approve", waiting: "approval", stages: { plan: "pass", approve: "running" } });
  });
});
