// jig as an ACP agent, driven like an editor would: a child process, JSON-RPC over stdio.
import { describe, expect, test } from "bun:test";
import { emptyMap, planUpdate, toUpdates } from "../../src/cli/acp.ts";


describe("events → editor updates (pure)", () => {
  test("tool call ids are unique per stage visit; the agent's plan nests under its stage", () => {
    let [m] = toUpdates(emptyMap(), { e: "run.start", run: "r1", task: "t", variant: "base", topo: "t1", stages: [{ id: "plan", harness: "x" }, { id: "implement", harness: "y" }], project: "/p" });
    [m] = toUpdates(m, { e: "stage.start", stage: "implement", visit: 2, harness: "y" });
    const [, tc] = toUpdates(m, { e: "agent", stage: "implement", visit: 2, update: { sessionUpdate: "tool_call", toolCallId: "t1", kind: "edit" } });
    expect(tc).toEqual([{ sessionUpdate: "tool_call", toolCallId: "implement.2/t1", kind: "edit" }]);
    const [m2, pl] = toUpdates(m, { e: "agent", stage: "implement", visit: 2, update: { sessionUpdate: "plan", entries: [{ content: "write tests", priority: "low", status: "pending" }] } });
    expect(pl).toEqual([planUpdate(m2)]);
    expect((pl[0] as { entries: { content: string; status: string }[] }).entries.map((x) => `${x.content}:${x.status}`)).toEqual(["plan:pending", "implement:in_progress", "↳ write tests:pending"]);
    expect(toUpdates(m, { e: "agent", stage: "implement", visit: 2, update: { sessionUpdate: "available_commands_update" } })[1]).toEqual([]);
  });
});
