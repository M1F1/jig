import { describe, expect, test } from "bun:test";
import { type LiveEvent, parseInput } from "@jig/contracts/live.ts";
import { renderStats, statsOf } from "@jig/contracts/stats.ts";
import { runSummary } from "@jig/contracts/summary.ts";
import { TODO_CUT, changedTodos, renderTodos, todoLists, todoRatio, todosOfUpdate } from "@jig/contracts/todos.ts";
import { type Transcript, drifted, emptyEstimate, emptyTranscript, encodeCwd, estimateUpdate, estimateUsage, readTranscript, transcriptUsage, usageLine, usageSince, worthSaying } from "@jig/contracts/usage.ts";
import fc from "fast-check";
import { emptyView, liveStatus, render, renderTrace, styles } from "../../src/cli/watch.ts";
import { resolveFactory, topology } from "../../src/flow/config.ts";
import { fingerprint } from "../../src/flow/fingerprint.ts";
import { claudeTranscripts } from "../../src/flow/harness.ts";

const line = (id: string, out: number, extra: object = {}) =>
  JSON.stringify({ type: "assistant", ...extra, message: { id, model: "m", content: [{ type: "text", text: "zażółć" }], usage: { input_tokens: 1, output_tokens: out, cache_read_input_tokens: 10, cache_creation_input_tokens: 100 } } });
const bytes = (s: string) => new TextEncoder().encode(s);
const read = (s: string, t: Transcript = emptyTranscript()) => readTranscript(t, bytes(s));

describe("the transcript", () => {
  test("lines of one message are one call and the last wins; sidechain calls are counted apart", () => {
    const t = read([line("a", 2), line("a", 5), line("b", 1, { isSidechain: true }), '{"type":"user","message":{}}', '{"type":"assistant","message":{"id":"c"}}', "not json", ""].join("\n"));
    expect(transcriptUsage(t)).toEqual({ in: 2, out: 6, cache_read: 20, cache_write: 200, calls: 1, subagent_calls: 1, exact: true });
    expect(JSON.stringify([...t.calls])).not.toContain("zażółć");
  });

  test("a line caught mid-write counts once it is whole", () => {
    const whole = `${line("a", 2)}\n`;
    const half = read(whole.slice(0, 20));
    expect(transcriptUsage(half).calls).toBe(0);
    expect(transcriptUsage(read(whole.slice(20), half)).calls).toBe(1);
  });

  test("the totals do not depend on how the bytes are split into reads", () => {
    const all = bytes([line("a", 2), line("b", 3), line("a", 7), line("c", 1, { isSidechain: true }), ""].join("\n"));
    fc.assert(
      fc.property(fc.array(fc.nat(all.length), { maxLength: 8 }), (cuts) => {
        const at = [0, ...cuts.sort((a, b) => a - b), all.length];
        const t = at.slice(1).reduce((acc, end, i) => readTranscript(acc, all.subarray(at[i], end)), emptyTranscript());
        expect(transcriptUsage(t)).toEqual(transcriptUsage(readTranscript(emptyTranscript(), all)));
      }),
    );
  });

  test("where it is", () => {
    expect(encodeCwd("/a/.jig/b_c")).toBe("-a--jig-b_c");
    expect(claudeTranscripts({ CLAUDE_CONFIG_DIR: "/cfg" }, ["/a/b_c"], "s-1")).toEqual(["/cfg/projects/-a-b_c/s-1.jsonl", "/cfg/projects/-a-b-c/s-1.jsonl"]);
    expect(claudeTranscripts({}, ["/a"], "s")[0]).toEndWith("/.claude/projects/-a/s.jsonl");
    expect(claudeTranscripts({}, ["/a"], "../x")).toEqual([]);
  });
});

describe("the estimate and drift", () => {
  test("contexts at changes, and streamed characters by four", () => {
    const e = [
      { sessionUpdate: "usage_update", used: 100 },
      { sessionUpdate: "usage_update", used: 100 },
      { sessionUpdate: "usage_update", used: 300 },
      { sessionUpdate: "agent_message_chunk", content: { text: "12345678" } },
      { sessionUpdate: "agent_thought_chunk", content: { text: "1234" } },
      { sessionUpdate: "tool_call", toolCallId: "t", rawInput: {} },
      { sessionUpdate: "tool_call_update", toolCallId: "t", rawInput: { a: "bc" } },
      { sessionUpdate: "tool_call_update", toolCallId: "t", rawInput: { a: "bc" } },
    ].reduce(estimateUpdate, emptyEstimate());
    expect(estimateUsage(e)).toEqual({ in: 400, out: 6, cache_read: 0, cache_write: 0, calls: 2, exact: false });
  });

  test("drift is more than 2%", () => {
    expect(drifted(102, 100)).toBe(false);
    expect(drifted(103, 100)).toBe(true);
    expect(drifted(5, 0)).toBe(false);
    const u = { in: 5, out: 4, cache_read: 3, cache_write: 2, calls: 2, exact: true };
    expect(usageSince(u, u)).toMatchObject({ in: 0, out: 0, cache_read: 0, cache_write: 0, calls: 0 });
    expect(usageSince(u, undefined)).toEqual(u);
  });

  test("the line, and when it is worth saying", () => {
    expect(usageLine({ in: 2000, out: 41_000, cache_read: 1_190_000, cache_write: 7000, calls: 37, exact: true })).toBe("tokens 1.24M (in 2k / out 41k / cached 1.19M) · 37 calls");
    expect(usageLine({ in: 950, out: 50, cache_read: 0, cache_write: 0, calls: 1, exact: false })).toBe("tokens ≈1k (in+cached 950 / out 50) · 1 call");
    expect(worthSaying(undefined, 0, 1)).toBe(true);
    expect(worthSaying({ ts: 0, total: 100 }, 1000, 105)).toBe(false);
    expect(worthSaying({ ts: 0, total: 100 }, 1000, 106)).toBe(true);
    expect(worthSaying({ ts: 0, total: 100 }, 30_000, 100)).toBe(true);
  });
});

describe("todo lists", () => {
  test("a plan update, cut at 200 characters", () => {
    const r = todosOfUpdate({ sessionUpdate: "plan", entries: [{ content: "x".repeat(300), priority: "high", status: "in_progress" }, { content: "b", status: "odd" }] });
    expect(r?.from).toBe("plan");
    expect(r?.items[0].text).toHaveLength(TODO_CUT);
    expect(r?.items[1]).toEqual({ text: "b", status: "pending" });
  });

  test("a known todo tool with a list in its input", () => {
    expect(todosOfUpdate({ sessionUpdate: "tool_call", title: "TodoWrite", rawInput: { todos: [{ content: "a", status: "completed" }] } })?.items).toEqual([{ text: "a", status: "completed" }]);
    expect(todosOfUpdate({ sessionUpdate: "tool_call_update", title: "update_plan", rawInput: { plan: [{ step: "a" }] } })?.items).toEqual([{ text: "a", status: "pending" }]);
    expect(todosOfUpdate({ sessionUpdate: "tool_call", title: "Edit", rawInput: { todos: [] } })).toBeUndefined();
    expect(todosOfUpdate({ sessionUpdate: "tool_call", title: "TodoWrite", rawInput: {} })).toBeUndefined();
  });

  test("changes, completion times and the text", () => {
    const a = { text: "a", status: "in_progress" as const };
    const done = { text: "a", status: "completed" as const };
    expect(changedTodos([a], [done, { text: "b", status: "pending" }])).toHaveLength(2);
    expect(changedTodos([a], [a])).toEqual([]);
    const lists = todoLists([{ e: "todos", stage: "s", visit: 1, ts: 1, items: [a] }, { e: "todos", stage: "s", visit: 1, ts: 2, items: [done] }, { e: "todos", stage: "s", visit: 1, ts: 3, items: [done] }]);
    expect(lists).toEqual([{ key: "s.1", stage: "s", visit: 1, items: [done], completed: [{ text: "a", ts: 2 }] }]);
    expect(todoRatio(lists[0].items)).toBe("1/1");
    expect(renderTodos(lists)).toBe("s.1  todo 1/1\n  ✓ a\n");
    expect(renderTodos([])).toBe("no todo list\n");
    expect(parseInput("/todos")).toEqual({ c: "todos" });
  });
});

const at = { stage: "implement", visit: 1 };
const start: LiveEvent[] = [
  { e: "run.start", ts: 0, run: "r1", task: "t", variant: "base", topo: "t", stages: [], project: "/p" },
  { e: "stage.start", ts: 0, ...at, harness: "claude" },
];
const usage: LiveEvent = { e: "usage", ts: 1, ...at, in: 1000, out: 200, cache_read: 300, cache_write: 0, calls: 3, exact: false };
const todos: LiveEvent = { e: "todos", ts: 2, ...at, items: [{ text: "Write the parser", status: "completed" }, { text: "Add the lint", status: "in_progress" }] };
const turn: LiveEvent = { e: "turn", ts: 3, ...at, round: 1, ms: 1, stop: "end_turn", tokens_in: 8, tokens_out: 2, tokens_total: 10 };

describe("stats, watch and the summary", () => {
  test("the live reading stands until the visit's totals arrive", () => {
    const live = statsOf([...start, usage, todos]);
    expect(renderStats(live)).toContain("≈1.5k (1.0k in / 200 out / 300 cached) live");
    expect(renderStats(live)).toContain("todo 1/2");
    const summary = runSummary("r1", [...start, usage, todos]);
    expect(summary).toMatchObject({ tokens: { total: 1500 }, estimated: true, stages: [{ todo: { done: 1, total: 2 } }] });
    expect(summary.pending).toBeUndefined();
    const ended = statsOf([...start, usage, turn]);
    expect(ended.stages[0].live).toBeUndefined();
    expect(renderStats(ended)).not.toContain("live");
    expect(runSummary("r1", [...start, usage, turn]).tokens.total).toBe(10);
  });

  test("watch prints the tokens, the changed items and the run line", () => {
    const st = styles(false);
    const said = (level: "status" | "steps") =>
      [...start, usage, todos].reduce(
        (acc, e) => {
          const [view, more] = render(acc.view, e, st);
          return { view, text: acc.text + more };
        },
        { view: emptyView(level), text: "" },
      );
    const { view, text } = said("steps");
    expect(text).toContain("tokens ≈1.5k");
    expect(text).toContain("✓ Write the parser");
    expect(text).toContain("▶ Add the lint");
    expect(text).toContain("todo 1/2");
    expect(said("status").text).not.toContain("Write the parser");
    expect(liveStatus(view, [], 5)).toContain("tokens ≈1.5k · todo 1/2");
    expect(renderTrace([...start, usage, todos], "steps", st)).not.toContain("tokens ≈");
  });
});

describe("todos: ask", () => {
  const raw = (extra: object) => ({ version: 1, workflow: { implement: { harness: "claude", prompt: "{task}", ...extra } } });
  const loaded = (r: Record<string, unknown>) =>({ cfg: resolveFactory(r).cfg!, dir: ".", path: "f.yaml", variant: "base" });

  test("is part of the fingerprint, not of the topology, and absent by default", () => {
    const off = loaded(raw({}));
    const ask = loaded(raw({ todos: "ask" }));
    expect(off.cfg.workflow.implement.todos).toBeUndefined();
    expect(fingerprint(ask, new Map())).not.toBe(fingerprint(off, new Map()));
    expect(topology(ask.cfg)).toBe(topology(off.cfg));
  });

  test("the factory's reaches the stages that set none", () => {
    expect(resolveFactory({ ...raw({}), todos: "ask" }).cfg!.workflow.implement.todos).toBe("ask");
    expect(resolveFactory({ ...raw({ todos: "off" }), todos: "ask" }).cfg!.workflow.implement.todos).toBe("off");
  });
});
