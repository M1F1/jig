import { describe, expect, test } from "bun:test";
import { type LiveEvent, parseInput } from "@jig/contracts/live.ts";
import { renderStats, statsOf } from "@jig/contracts/stats.ts";
import {
  type SubagentRecord, type Subagents, finishSubagents, foundMeta, metaAgentId, noSubagents, onAcpUpdate, parseMeta, readSubagent,
  renderSubagents, shortModel, subConversation, subagentCallOf, subagentCalls, subagentEndLine, subagentNews, subagentRecords,
  subagentStartLine, subagentSummary, subagentTree, subagentsOf, updatesOfLine,
} from "@jig/contracts/subagents.ts";
import { stepsOf } from "@jig/contracts/trace.ts";
import { emptyTranscript, readTranscript, transcriptUsage, withSubagents } from "@jig/contracts/usage.ts";
import { emptyView, render, renderSubagentTrace, renderTrace, styles } from "../../src/cli/watch.ts";

const bytes = (s: string) => new TextEncoder().encode(s);
const usage = { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 };
const line = (id: string, content: unknown[] = [], type = "assistant") => `${JSON.stringify({ type, message: { id, model: "claude-haiku-5-5", content, usage } })}\n`;
const use = (id: string) => ({ type: "tool_use", id, name: "Agent", input: { description: "go deeper" } });
const acp = (toolCallId: string, more: object = {}) => ({ sessionUpdate: "tool_call", toolCallId, title: "Find the tests", rawInput: { subagent_type: "Explore", description: "Find the tests" }, _meta: { claudeCode: { toolName: "Agent" } }, ...more });
const record: SubagentRecord = { id: "t1", type: "Explore", description: "Find the tests", model: "claude-haiku-5-5", depth: 1, status: "done", ms: 42_000, in: 100_000, out: 20_000, cache_read: 0, cache_write: 0, calls: 3 };

describe("subagent files", () => {
  test("meta.json: known fields, unknown ignored, missing left out, garbage nothing", () => {
    expect(parseMeta('{"agentType":"Explore","toolUseId":"toolu_1","spawnDepth":1,"finished":true,"x":9}')).toEqual({ agentType: "Explore", toolUseId: "toolu_1", spawnDepth: 1, finished: true });
    expect(parseMeta("{}")).toEqual({});
    expect(parseMeta('{"agentType":')).toBeUndefined();
    expect(metaAgentId("agent-ab12.meta.json")).toBe("ab12");
    expect(metaAgentId("agent-ab12.jsonl")).toBeUndefined();
  });

  test("transcript lines become ACP updates", () => {
    const said = updatesOfLine(line("m1", [{ type: "thinking", thinking: "hm" }, { type: "text", text: "hi" }, { type: "tool_use", id: "u1", name: "Read", input: { file_path: "/a" } }]));
    expect(said.map((u) => u.sessionUpdate)).toEqual(["agent_thought_chunk", "agent_message_chunk", "tool_call"]);
    expect(said[2]).toMatchObject({ toolCallId: "u1", title: "Read /a", kind: "read", rawInput: { file_path: "/a" } });
    const result = updatesOfLine(line("m2", [{ type: "tool_result", tool_use_id: "u1", is_error: true, content: [{ type: "text", text: "no" }] }], "user"));
    expect(result).toEqual([{ sessionUpdate: "tool_call_update", toolCallId: "u1", status: "failed", content: [{ type: "content", content: { type: "text", text: "no" } }] }]);
    expect(updatesOfLine("not json")).toEqual([]);
  });

  test("a partial last line waits for its rest", () => {
    const whole = line("m1", [{ type: "text", text: "hi" }]);
    const s = foundMeta(noSubagents(), "a", { toolUseId: "t1" }, 0);
    const [half, none] = readSubagent(s, "t1", bytes(whole.slice(0, 20)), 1);
    expect(none).toEqual([]);
    const [full, updates] = readSubagent(half, "t1", bytes(whole.slice(20)), 2);
    expect(updates).toHaveLength(1);
    expect(subagentRecords(full)[0]).toMatchObject({ in: 1, out: 2, cache_read: 3, cache_write: 4, calls: 1, model: "claude-haiku-5-5" });
  });

  test("the totals add the subagents, each message id once", () => {
    const main = readTranscript(emptyTranscript(), bytes(line("m1") + line("m1")));
    const [s] = readSubagent(foundMeta(noSubagents(), "a", { toolUseId: "t1" }, 0), "t1", bytes(line("s1") + line("s1") + line("m1")), 0);
    expect(transcriptUsage(withSubagents(main, subagentCalls(s)))).toMatchObject({ in: 2, out: 4, calls: 1, subagent_calls: 1 });
  });
});

describe("following subagents", () => {
  test("a call and its files are one subagent, linked by toolUseId; the call's end ends it", () => {
    let s = onAcpUpdate(noSubagents(), acp("t1"), 1000);
    s = foundMeta(s, "a", { toolUseId: "t1", agentType: "Explore", model: "claude-haiku-5-5" }, 1500);
    expect(subagentRecords(s)).toMatchObject([{ id: "t1", tool_call: "t1", type: "Explore", description: "Find the tests", status: "running", depth: 1 }]);
    s = onAcpUpdate(s, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" }, 3000);
    expect(subagentRecords(s)[0]).toMatchObject({ status: "done", ms: 2000 });
  });

  test("a child's call is in its parent's transcript, whichever is read first", () => {
    const child = (s: Subagents) => foundMeta(s, "b", { toolUseId: "t2" }, 0);
    const parent = (s: Subagents) => readSubagent(foundMeta(s, "a", { toolUseId: "t1" }, 0), "t1", bytes(line("s1", [use("t2")])), 0)[0];
    for (const s of [child(parent(noSubagents())), parent(child(noSubagents()))]) {
      expect(subagentRecords(s).find((r) => r.id === "t2")).toMatchObject({ parent: "t1", depth: 2 });
      expect(subagentTree(subagentRecords(s))).toMatchObject([{ id: "t1", children: [{ id: "t2", children: [] }] }]);
    }
  });

  test("without files: the call alone, its type from its input, its parent from the harness", () => {
    let s = onAcpUpdate(noSubagents(), acp("t1"), 0);
    s = onAcpUpdate(s, acp("t2", { _meta: { claudeCode: { toolName: "Task", parentToolUseId: "t1" } } }), 0);
    s = finishSubagents(onAcpUpdate(s, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "failed" }, 5), 10);
    expect(subagentRecords(s)).toMatchObject([{ id: "t1", status: "failed", ms: 5 }, { id: "t2", parent: "t1", depth: 2, status: "failed" }]);
    expect(subagentCallOf({ sessionUpdate: "tool_call", toolCallId: "x", title: "TaskCreate" })).toBeUndefined();
    expect(subagentCallOf({ sessionUpdate: "tool_call", toolCallId: "x", title: "task" })).toEqual({ id: "x" });
  });

  test("a record is written when it changes, its tokens only when due", () => {
    expect(subagentNews(undefined, record, false)).toBe(true);
    expect(subagentNews(record, { ...record, out: 1 }, false)).toBe(false);
    expect(subagentNews(record, { ...record, out: 1 }, true)).toBe(true);
    expect(subagentNews(record, { ...record, status: "failed" }, false)).toBe(true);
    expect(subagentNews(record, record, true)).toBe(false);
  });
});

describe("formatting and readers", () => {
  const at = { stage: "implement", visit: 1 };
  const said = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  const events: LiveEvent[] = [
    { e: "stage.start", ts: 0, ...at, harness: "claude" },
    { e: "subagent", ts: 1, ...at, ...record, status: "running", ms: undefined },
    { e: "agent", ts: 2, ...at, sub: "t1", update: said("from the file") },
    { e: "agent", ts: 2, ...at, sub: "t1", via: "acp", update: { sessionUpdate: "tool_call", toolCallId: "z", title: "from acp" } },
    { e: "subagent", ts: 3, ...at, ...record },
  ];

  test("lines, summary, tree", () => {
    expect(subagentStartLine(record)).toBe('⤷ Explore "Find the tests" (haiku)');
    expect(subagentEndLine(record)).toBe("⤶ Explore done 42s 120k tokens");
    expect(shortModel("fake-small")).toBe("fake-small");
    expect(subagentSummary([record, { ...record, id: "t2", type: "my type/x" }])).toEqual({ count: 2, tokens: 240_000, types: { Explore: 1, my_type_x: 1 } });
    expect(renderSubagents(subagentsOf(events))).toBe('implement.1  1 subagent · 120k tokens · Explore ×1\n  Explore "Find the tests" (haiku)  done 42s 120k tokens  [t1]\n');
    expect(renderSubagents([])).toBe("no subagents\n");
    expect(parseInput("/subagents")).toEqual({ c: "subagents" });
  });

  test("a subagent's updates stay out of the stage's own", () => {
    expect(subagentsOf(events)).toMatchObject([{ key: "implement.1", started: 1, ended: 3, status: "done" }]);
    expect(subConversation(events, "t1")).toHaveLength(1);
    expect(stepsOf(events).filter((s) => s.type === "tool" || s.type === "message").map((s) => s.sub)).toEqual(["t1", "t1"]);
    const stats = statsOf(events);
    expect(stats.stages[0].kinds).toEqual({});
    expect(renderStats(stats)).toContain("1 subagent · 120k tokens");
    const st = styles(false);
    const trace = renderTrace(events, "steps", st);
    expect(trace).not.toContain("from the file");
    expect(trace).toContain('⤷ Explore "Find the tests" (haiku)');
    expect(trace).toContain("⤶ Explore done 42s 120k tokens");
    expect(renderSubagentTrace(events, "t1", "steps", st)).toContain("from the file");
    expect(renderSubagentTrace(events, "nope", "steps", st)).toContain("no subagent nope");
    const printed = events.reduce(({ view, text }, e) => {
      const [next, more] = render(view, e, st);
      return { view: next, text: text + more };
    }, { view: emptyView("status"), text: "" }).text;
    expect(printed).not.toContain("⤷");
  });
});
