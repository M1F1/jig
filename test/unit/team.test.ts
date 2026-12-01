import { describe, expect, test } from "bun:test";
import { resolveFactory, topology } from "../../src/flow/config.ts";
import { type LiveEvent, messageLine, parseInput } from "@jig/contracts/live.ts";
import { statsOf, toolsLine } from "@jig/contracts/stats.ts";
import { type Team, answerRule, askOutcome, channelOpen, channelPairs, deliveryText, messageRule, nextMessageId, reachable, teamState, unread, waitChain } from "../../src/flow/team.ts";
import { emptyView, render, styles } from "../../src/cli/watch.ts";
import { SW, raw } from "../support/swarm.ts";

const roles = { "build/api": "coder", "build/ui": "coder", "build/docs": "writer" };
const team: Team = { channels: [["coder", "coder"], ["coder", "writer"]], ask_timeout_s: 300, max_messages: 2 };
const msg = (stage: string, to: string, kind: "tell" | "ask" | "answer", id: number, extra: Record<string, unknown> = {}, ts = 1000): LiveEvent =>
  ({ e: "message", src: "proxy", ts, stage, visit: 1, to, kind, id, text: `t${id}`, ...extra }) as LiveEvent;

describe("messageRule", () => {
  test("a message along a channel is allowed, both ways", () => {
    expect(messageRule(team, roles, "build/api", "build/docs")).toEqual({ ok: true });
    expect(messageRule(team, roles, "build/docs", "build/api")).toEqual({ ok: true });
    expect(messageRule(team, roles, "build/api", "build/ui")).toEqual({ ok: true }); // [coder, coder]
  });
  test("not to oneself, not to an unknown agent, not outside the channels", () => {
    expect(messageRule(team, roles, "build/api", "build/api")).toMatchObject({ ok: false, reason: expect.stringContaining("yourself") });
    expect(messageRule(team, roles, "build/api", "build/nobody")).toMatchObject({ ok: false, reason: expect.stringContaining("unknown agent") });
    const writers = { ...roles, "build/docs2": "writer" };
    expect(messageRule(team, writers, "build/docs", "build/docs2")).toMatchObject({ ok: false, reason: expect.stringContaining("no channel") });
  });
  test("without channels every pair may talk", () => {
    expect(messageRule({ ...team, channels: undefined }, { a: "x", b: "y" }, "a", "b")).toEqual({ ok: true });
  });
  test("at most max_messages per agent, answers included", () => {
    const sent = { "build/api": 2 };
    expect(messageRule(team, roles, "build/api", "build/ui", { sent, waits: {} })).toMatchObject({ ok: false, reason: expect.stringContaining("2 messages") });
    expect(messageRule(team, roles, "build/ui", "build/api", { sent, waits: {} })).toEqual({ ok: true });
  });
  test("an ask that would wait on itself is rejected, with how to get out", () => {
    const waits = { "build/ui": "build/api" };
    expect(messageRule(team, roles, "build/api", "build/ui", { sent: {}, waits }, "ask")).toEqual({ ok: false, reason: "build/ui is waiting for your answer; answer it with team__answer" });
    expect(messageRule(team, roles, "build/api", "build/ui", { sent: {}, waits }, "tell")).toEqual({ ok: true });
    expect(messageRule(team, roles, "build/api", "build/ui", { sent: {}, waits }, "answer")).toEqual({ ok: true });
    // through a third agent
    const chain = { "build/ui": "build/docs", "build/docs": "build/api" };
    expect(messageRule(team, roles, "build/api", "build/ui", { sent: {}, waits: chain }, "ask")).toMatchObject({ ok: false, reason: expect.stringContaining("cycle") });
  });
  test("reachable: open channels only, never oneself", () => {
    expect(reachable({ ...team, channels: [["coder", "writer"]] }, roles, "build/api")).toEqual(["build/docs"]);
    expect(reachable(team, roles, "build/api")).toEqual(["build/ui", "build/docs"]);
  });
});

describe("channels", () => {
  test("pairs are sorted and unique, whatever the order", () => {
    expect(channelPairs({ channels: [["writer", "coder"], ["coder", "writer"], ["coder", "coder"]] })).toEqual([["coder", "coder"], ["coder", "writer"]]);
    expect(channelPairs({})).toBe("all");
    expect(channelOpen({ channels: [["a", "b"]] }, "b", "a")).toBe(true);
    expect(channelOpen({ channels: [["a", "b"]] }, "a", "a")).toBe(false);
  });
});

describe("team state from the log", () => {
  test("counts messages per sender and finds who waits for whom", () => {
    const events = [msg("build/api", "build/ui", "ask", 1), msg("build/ui", "build/api", "tell", 2)];
    const s = teamState(events, 2000, 300_000);
    expect(s.sent).toEqual({ "build/api": 1, "build/ui": 1 });
    expect(s.waits).toEqual({ "build/api": "build/ui" });
  });
  test("an answer, a timeout, or the end of either agent ends the wait", () => {
    const ask = msg("build/api", "build/ui", "ask", 1);
    expect(teamState([ask, msg("build/ui", "build/api", "answer", 2, { reply_to: 1 })], 2000, 300_000).waits).toEqual({});
    expect(teamState([ask], 1000 + 10_000, 10_000).waits).toEqual({});
    expect(teamState([ask, { e: "stage.end", stage: "build/ui" } as LiveEvent], 2000, 300_000).waits).toEqual({});
    expect(teamState([ask, { e: "stage.end", stage: "build/api" } as LiveEvent], 2000, 300_000).waits).toEqual({});
  });
  test("waitChain stops at a loop", () => {
    expect(waitChain({ a: "b", b: "c" }, "a")).toEqual(["b", "c"]);
    expect(waitChain({ a: "b", b: "a" }, "a")).toEqual(["b", "a"]);
  });
  test("ask outcome, answer rule, inbox and ids", () => {
    const ask = msg("build/api", "build/ui", "ask", 3);
    expect(askOutcome([ask], 3, "build/ui")).toBeNull();
    expect(askOutcome([ask, msg("build/ui", "build/api", "answer", 4, { reply_to: 3, text: "yes" })], 3, "build/ui")).toEqual({ answer: "yes" });
    expect(askOutcome([ask, { e: "stage.end", stage: "build/ui" } as LiveEvent], 3, "build/ui")).toEqual({ finished: "build/ui has finished without answering" });
    expect(answerRule([ask], "build/ui", 3)).toMatchObject({ ok: true });
    expect(answerRule([ask], "build/docs", 3)).toMatchObject({ ok: false, reason: expect.stringContaining("not sent to you") });
    expect(answerRule([ask], "build/ui", 9)).toMatchObject({ ok: false, reason: expect.stringContaining("no ask #9") });
    expect(answerRule([ask, msg("build/ui", "build/api", "answer", 4, { reply_to: 3 })], "build/ui", 3)).toMatchObject({ ok: false, reason: expect.stringContaining("already") });
    expect(unread([ask, msg("build/ui", "build/api", "answer", 4, { reply_to: 3 })], "build/ui", [])).toHaveLength(1);
    expect(unread([ask], "build/ui", [3])).toEqual([]);
    expect(nextMessageId([])).toBe(1);
    expect(nextMessageId([ask, { e: "stage.end", stage: "x" } as LiveEvent])).toBe(4);
  });
  test("what the recipient is told", () => {
    expect(deliveryText({ stage: "build/api", kind: "tell", id: 1, text: "hello" })).toBe("Message from build/api\nhello");
    expect(deliveryText({ stage: "build/api", kind: "ask", id: 3, text: "why?" })).toBe("Message from build/api (ask #3; answer with team__answer({id: 3, text}))\nwhy?");
  });
});

describe("config: team", () => {
  const sw = (team?: Record<string, unknown>) => raw({}, { ...SW({ coder: {}, writer: {} }), ...(team ? { team } : {}) });
  const topo = (team?: Record<string, unknown>) => {
    const r = resolveFactory(sw(team));
    if (!r.cfg) throw new Error(r.problems.join("; "));
    return topology(r.cfg);
  };
  test("defaults, and what is rejected", () => {
    const r = resolveFactory(sw({ channels: [["coder", "writer"]] }));
    expect(r.cfg?.workflow.build.swarm?.team).toEqual({ channels: [["coder", "writer"]], ask_timeout_s: 300, max_messages: 20 });
    expect(resolveFactory(sw({ channels: [["coder", "ghost"]] })).problems.join()).toContain("role ghost is not a role of the swarm");
    expect(resolveFactory(sw({ ask_timeout_s: 9 })).problems.length).toBeGreaterThan(0);
    expect(resolveFactory(sw({ ask_timeout_s: 3601 })).problems.length).toBeGreaterThan(0);
    expect(resolveFactory(sw({ max_messages: 0 })).problems.length).toBeGreaterThan(0);
    expect(resolveFactory(sw({ max_messages: 201 })).problems.length).toBeGreaterThan(0);
  });
  test("topology: team on or off, and the channels, are shape; timeout and limit are bindings", () => {
    expect(topo({})).not.toBe(topo());
    expect(topo({ channels: [["coder", "writer"]] })).not.toBe(topo({}));
    expect(topo({ channels: [["coder", "writer"]] })).not.toBe(topo({ channels: [["coder", "coder"]] }));
    expect(topo({ channels: [["coder", "writer"]], ask_timeout_s: 30, max_messages: 5 })).toBe(topo({ channels: [["coder", "writer"]] }));
    expect(topo({ channels: [["writer", "coder"]] })).toBe(topo({ channels: [["coder", "writer"]] }));
  });
});

describe("stats, parseInput and watch", () => {
  const at = { stage: "build/a", visit: 1 };
  const events: LiveEvent[] = [
    { e: "stage.start", ...at, harness: "fake" },
    { e: "stage.start", stage: "build/b", visit: 1, harness: "fake" },
    msg("build/a", "build/b", "ask", 1),
    msg("build/b", "build/a", "answer", 2, { reply_to: 1 }),
    msg("build/a", "build/b", "ask", 3),
    { e: "tool", src: "proxy", ...at, server: "team", tool: "ask", status: "timeout", ms: 10_000, bytes: 20, calls: 2 },
  ];
  test("reducing message events into stats", () => {
    const s = statsOf(events);
    expect(s.stages[0].team).toEqual({ sent: 2, received: 1, asks: 2, answered: 0, timed_out: 1 });
    expect(s.stages[1].team).toEqual({ sent: 1, received: 2, asks: 0, answered: 1, timed_out: 0 });
    expect(toolsLine(s.stages[0])).toContain("messages: 2 sent, 1 received, 2 ask(s), 0 answered, 1 timed out");
    expect(toolsLine(statsOf([events[0]]).stages[0])).not.toContain("messages");
  });
  test("a person can address one agent of a swarm by its full id", () => {
    expect(parseInput("@build/api use the new type")).toEqual({ c: "steer", text: "@build/api use the new type" });
  });
  test("the watch shows who talks to whom", () => {
    const e = msg("build/api", "build/ui", "ask", 3, { text: "what is the id type?\nsecond line" });
    expect(messageLine(e as Extract<LiveEvent, { e: "message" }>)).toBe("build/api → build/ui  ask #3: what is the id type?");
    expect(render(emptyView(), e, styles(false))[1]).toBe("  ✉ build/api → build/ui  ask #3: what is the id type?\n");
    expect(messageLine(msg("build/ui", "build/api", "answer", 4, { reply_to: 3, text: "string" }) as Extract<LiveEvent, { e: "message" }>)).toBe("build/ui → build/api  answer #4 (to #3): string");
  });
});
