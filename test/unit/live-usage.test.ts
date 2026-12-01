import { describe, expect, test } from "bun:test";
import { readingsIn } from "@jig/contracts/limit-readings.ts";
import { type Reading, age, claudeLimits, latestReadings, limitText, limitsOf, renderLimits } from "@jig/contracts/limits.ts";
import { type LiveEvent, parseInput } from "@jig/contracts/live.ts";
import { isExpired, parseMachine, traceMode } from "@jig/contracts/machine.ts";
import { contextCell, renderStats, sessionEnds, statsOf } from "@jig/contracts/stats.ts";
import { runSummary } from "@jig/contracts/summary.ts";
import { NOT_KEPT, type ToolStep, condense, cutLines, diffLines, goesToTrace, isSettled, mergeTrace, shows, stepsOf, toolEnd, toolInput, toolOutput } from "@jig/contracts/trace.ts";
import { barLine, emptyView, liveStatus, ofStage, render, renderTrace, setDetail, styles } from "../../src/cli/watch.ts";
import { resolveFactory } from "../../src/flow/config.ts";
import { HARNESSES } from "../../src/flow/harness.ts";
import { trajectory } from "../../src/flow/metrics.ts";
import { limitRejected, quotaStatus, replyOf, toEvents } from "../../src/flow/run.ts";
import { harnessesOf, limitMessage, limitStop } from "../../src/lab/bench.ts";

const at = { stage: "implement", visit: 1 };
const agent = (ts: number, update: Record<string, unknown>, n?: number): LiveEvent => ({ e: "agent", ts, ...at, update, ...(n === undefined ? {} : { n }) });
const usage = (ts: number, used: number, more: Record<string, unknown> = {}) => agent(ts, { sessionUpdate: "usage_update", used, size: 1_000_000, ...more });
const START: LiveEvent[] = [
  { e: "run.start", ts: 1000, run: "r1", task: "t", variant: "base", topo: "t1", stages: [{ id: "implement", harness: "claude" }], project: "/p" },
  { e: "stage.start", ts: 2000, ...at, harness: "claude" },
];
const END: LiveEvent = { e: "stage.end", ts: 9000, ...at, status: "pass", next: "end", rounds: 1, tokens: 10, ms: 6900, files: 0, added: 0, deleted: 0, branch: "b" };

const meta = (limit: unknown) => ({ _meta: { "_claude/rateLimit": limit } });
const RATE = {
  status: "allowed", rateLimitType: "five_hour", resetsAt: 2000,
  unifiedWindows: { five_hour: { utilization: 0.3, resetsAt: 2000, status: "allowed" }, seven_day: { utilization: 0.22, resetsAt: 500_000, status: "allowed" } },
};

describe("live figures of a running visit", () => {
  const events = [...START, usage(3000, 1000, { cost: { amount: 0.1, currency: "USD" } }), usage(4000, 281_000, { cost: { amount: 0.25, currency: "USD" } })];

  test("elapsed runs to the caller's now, and ends with the visit", () => {
    expect(statsOf(events, 7000).stages[0].elapsed).toBe(5000);
    expect(statsOf(events, 7000).elapsed).toBe(6000);
    expect(statsOf(events).stages[0].elapsed).toBeUndefined();
    expect(statsOf([...events, END], 100_000).stages[0].elapsed).toBe(7000);
  });

  test("context and cost come from the latest usage_update; another currency is not a cost", () => {
    expect(statsOf(events).stages[0]).toMatchObject({ context: { used: 281_000, size: 1_000_000 }, cost: 0.25 });
    const euro = statsOf([...events, usage(5000, 5, { cost: { amount: 9, currency: "EUR" } })]).stages[0];
    expect(euro).toMatchObject({ context: { used: 5 }, cost: 0.25 });
    expect(contextCell({ used: 281_000, size: 1_000_000 })).toBe("281k/1M");
    expect(contextCell({ used: 900 })).toBe("900");
  });

  test("tokens show … until a turn ends, never 0", () => {
    const running = renderStats(statsOf(events, 7000));
    expect(running).toContain("5.0s");
    expect(running).toContain("…");
    expect(running).toContain("context 281k/1M");
    expect(running).toContain("$0.2500");
    expect(runSummary("r1", events, undefined, 7000)).toMatchObject({ pending: true, ms: 6000, cost: 0.25 });
    const turned = renderStats(statsOf([...events, { e: "turn", ...at, round: 1, ms: 1, stop: "end_turn", tokens_total: 10 }], 7000));
    expect(turned).not.toContain("…");
  });

  test("a resumed visit that has said its cost stands for the session", () => {
    const resumed: LiveEvent[] = [
      ...events, END,
      { e: "stage.start", ts: 9100, stage: "implement", visit: 2, harness: "claude", session: "resumed" },
      { e: "agent", ts: 9200, stage: "implement", visit: 2, update: { sessionUpdate: "usage_update", used: 1, cost: { amount: 0.4, currency: "USD" } } },
    ];
    expect(sessionEnds(statsOf(resumed).stages).map((s) => s.key)).toEqual(["implement.2"]);
  });
});

describe("subscription limits", () => {
  test("Claude's meta: the windows, with resets in ms", () => {
    expect(claudeLimits({ sessionUpdate: "usage_update", ...meta(RATE) })).toEqual({
      status: "allowed",
      windows: [{ name: "five_hour", utilization: 0.3, resets_at: 2_000_000 }, { name: "seven_day", utilization: 0.22, resets_at: 500_000_000 }],
    });
  });

  test("a missing or partial meta", () => {
    const of = (limit: unknown) => claudeLimits({ sessionUpdate: "usage_update", ...meta(limit) });
    expect(claudeLimits({ sessionUpdate: "usage_update", used: 1 })).toBeUndefined();
    expect(claudeLimits(undefined)).toBeUndefined();
    expect(claudeLimits({ sessionUpdate: "plan", ...meta(RATE) })).toBeUndefined();
    expect(of({})).toBeUndefined();
    expect(of({ status: "rejected", rateLimitType: "five_hour" })).toEqual({ status: "rejected", windows: [] });
    expect(of({ rateLimitType: "five_hour", utilization: 0.5 })).toEqual({ windows: [{ name: "five_hour", utilization: 0.5 }] });
    expect(of({ unifiedWindows: { five_hour: { resetsAt: 1 }, "no name": { utilization: 1 } }, status: "allowed" })).toEqual({ status: "allowed", windows: [] });
  });

  test("other harnesses report none", () => {
    expect(limitsOf("opencode", { sessionUpdate: "usage_update", ...meta(RATE) })).toBeUndefined();
    expect(limitsOf("constructor", {})).toBeUndefined();
    expect(HARNESSES.codex.limitsOf).toBeUndefined();
    expect(HARNESSES.claude.limitsOf).toBe(claudeLimits);
  });

  test("the latest reading per harness, across runs", () => {
    const run = (ts: number, utilization: number) => readingsIn([...START, usage(ts, 1, meta({ unifiedWindows: { five_hour: { utilization } } }))]);
    const other: Reading = { harness: "fake", ts: 1, windows: [] };
    const latest = latestReadings([...run(5000, 0.5), ...run(4000, 0.9), other]);
    expect(latest.map((r) => `${r.harness} ${r.ts} ${r.windows[0]?.utilization}`)).toEqual(["claude 5000 0.5", "fake 1 undefined"]);
  });

  test("what a person reads", () => {
    const now = new Date(2026, 0, 1, 12, 0).getTime();
    const limits = { status: "allowed", windows: [{ name: "five_hour", utilization: 0.3, resets_at: new Date(2026, 0, 1, 16, 30).getTime() }, { name: "seven_day", utilization: 0.22, resets_at: now + 5 * 86_400_000 }] };
    expect(limitText(limits, now)).toBe("limit 5h 30% (resets 16:30) · 7d 22%");
    expect(limitText({ status: "rejected", windows: [] }, now)).toBe("limit rejected");
    expect(renderLimits([{ ...limits, harness: "claude", ts: now - 120_000 }], now)).toContain("claude  allowed  (read 2 min ago)\n  five_hour  30%  resets 16:30");
    expect(renderLimits([], now)).toContain("no limit reading yet");
    expect(age(5000)).toBe("5s ago");
  });
});

describe("harness quota failures", () => {
  const reply = (text: string) => HARNESSES.claude.replyStatus?.(text);
  test("the reply that says a limit was hit", () => {
    expect(reply("You've hit your 5-hour limit · resets 3:40pm")).toBe("harness_quota");
    expect(reply("Working on it.\nYou’ve hit your weekly limit · resets Dec 5, 9am (Europe/Warsaw)\n")).toBe("harness_quota");
    expect(reply("Internal error: You've hit your session limit · resets 1am")).toBe("harness_quota");
    expect(reply("The message \"You've hit your 5-hour limit · resets 3:40pm\" is matched now.")).toBeUndefined();
    expect(reply("Done.")).toBeUndefined();
  });

  test("messages of the reply are read apart", () => {
    const chunk = (messageId: string, text: string) => toEvents({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
    expect(replyOf([...chunk("a", "Do"), ...chunk("a", "ne."), ...chunk("b", "Bye")])).toBe("Done.\nBye");
  });

  test("a failed visit under a rejected limit is the harness's failure", () => {
    expect(limitRejected([{ t: "limit", status: "rejected" }])).toBe(true);
    expect(limitRejected([{ t: "limit", status: "rejected" }, { t: "limit", status: "allowed" }])).toBe(false);
    expect(quotaStatus("agent_error", true)).toBe("harness_quota");
    expect(quotaStatus("fail_gate", true)).toBe("harness_quota");
    expect(quotaStatus("pass", true)).toBe("pass");
    expect(quotaStatus("stopped", true)).toBe("stopped");
    expect(quotaStatus("fail_gate", false)).toBe("fail_gate");
  });
});

describe("a benchmark stops before the limit", () => {
  const now = 1_000_000;
  const reading = (utilization: number, resets_at = now + 1000): Reading => ({ harness: "claude", ts: 1, windows: [{ name: "five_hour", utilization, resets_at }] });
  const stop = (r: Reading, fraction = 0.9, harnesses = ["claude"]) => limitStop([r], harnesses, fraction, now);

  test("at and above the fraction, not below", () => {
    expect(stop(reading(0.89))).toBeUndefined();
    expect(stop(reading(0.9))).toMatchObject({ name: "five_hour", harness: "claude" });
    expect(stop(reading(0.95))).toBeDefined();
  });
  test("not after the reset, not for another harness, not when turned off", () => {
    expect(stop(reading(0.95, now))).toBeUndefined();
    expect(stop(reading(0.95), 0.9, ["codex"])).toBeUndefined();
    expect(stop(reading(1.2), 1)).toBeUndefined();
  });
  test("the message", () => {
    const w = stop(reading(0.92))!;
    expect(limitMessage(w, "b-1", now)).toMatch(/^stopped: five_hour limit at 92% for claude \(resets \d\d:\d\d\)\. Resume: jig bench --resume b-1$/);
  });
  test("the harnesses of a config: stages, roles and judges", () => {
    const r = resolveFactory({
      version: 1,
      slots: { v: { review: { plugin: "judge", params: { harness: "codex", rubric: "r.md" } } } },
      workflow: {
        analyze: { harness: "claude@0.113.0", prompt: "p", gate: ["v.review"] },
        build: { harness: "opencode", prompt: "p", swarm: { from: "analyze", roles: { dev: { harness: "cursor" }, other: {} } } },
        ok: { harness: "human", prompt: "p" },
      },
    });
    expect(harnessesOf(r.cfg!).sort()).toEqual(["claude", "codex", "cursor", "opencode"]);
  });
});

describe("the two files and the steps", () => {
  const call = (n: number, ts: number, update: Record<string, unknown>) => agent(ts, { toolCallId: "c", ...update }, n);
  // as Claude Code sends a command: a generic title first, the real one and the input later
  const FULL = [
    call(1, 100, { sessionUpdate: "tool_call", title: "Terminal", kind: "execute", status: "pending", rawInput: {} }),
    call(2, 200, { sessionUpdate: "tool_call_update", title: "bun test", rawInput: { command: "bun test", description: "SECRET why" } }),
    call(3, 1300, { sessionUpdate: "tool_call_update", status: "completed", rawOutput: "SECRET out", content: [{ type: "content", content: { type: "text", text: "SECRET out" } }] }),
    agent(1400, { sessionUpdate: "agent_message_chunk", messageId: "m", content: { type: "text", text: "SECRET " } }, 4),
    agent(1500, { sessionUpdate: "agent_message_chunk", messageId: "m", content: { type: "text", text: "done" } }, 5),
  ];
  const CONDENSED = FULL.map((e) => (e.e === "agent" ? { ...e, update: condense(e.update) } : e));

  test("the condensed update keeps what it is, lengths, and the command", () => {
    expect((CONDENSED[1] as { update: unknown }).update).toEqual({
      sessionUpdate: "tool_call_update", toolCallId: "c", title: "bun test",
      omitted: { rawInput: JSON.stringify({ command: "bun test", description: "SECRET why" }).length },
      jig: { input: { command: "bun test" } },
    });
    expect(JSON.stringify(CONDENSED)).not.toContain("SECRET");
    expect(goesToTrace(FULL[0])).toBe(true);
    expect(goesToTrace(usage(1, 1))).toBe(false);
  });

  test("merging gives the full events back, and leaves what the trace lacks", () => {
    expect(mergeTrace(CONDENSED, FULL)).toEqual(FULL);
    expect(mergeTrace(CONDENSED, FULL.slice(0, 1)).slice(1)).toEqual(CONDENSED.slice(1));
  });

  test("a call is one step with its latest title, input, output and time; chunks are one message", () => {
    const [tool, message] = stepsOf(FULL);
    expect(tool).toMatchObject({ type: "tool", title: "bun test", status: "completed", ts: 100, end: 1300 });
    expect(toolEnd(tool as ToolStep)).toBe("done 1.2s");
    expect(toolInput(tool as ToolStep)).toBe("$ bun test\ndescription: SECRET why");
    expect(toolOutput(tool as ToolStep)).toBe("SECRET out");
    expect(message).toMatchObject({ type: "message", text: "SECRET done" });
    expect(isSettled(stepsOf(FULL.slice(0, 1))[0] as ToolStep)).toBe(false);
    expect(isSettled(stepsOf(FULL.slice(0, 2))[0] as ToolStep)).toBe(true);
    expect(isSettled(stepsOf(CONDENSED.slice(0, 1))[0] as ToolStep)).toBe(false);
  });

  test("chunks without ids join while nothing comes between; a used id starts a new call", () => {
    const chunk = (text: string) => agent(1, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
    const tool = agent(2, { sessionUpdate: "tool_call", toolCallId: "t", status: "completed" });
    expect(stepsOf([chunk("a"), chunk("b"), tool, chunk("c"), tool]).map((s) => (s.type === "thought" ? s.text : s.type))).toEqual(["ab", "tool", "c", "tool"]);
  });

  test("each level shows more", () => {
    const steps = stepsOf([...START, ...FULL, agent(1600, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hm" } }), usage(1700, 1, meta(RATE)), usage(1800, 2, meta(RATE))]);
    const at = (level: "status" | "steps" | "full" | "raw") => steps.filter((s) => shows(level, s)).map((s) => s.type);
    expect(at("status")).toEqual(["jig", "jig", "limit"]);
    expect(at("steps")).toEqual(["jig", "jig", "tool", "message", "limit"]);
    expect(at("full")).toEqual(["jig", "jig", "tool", "message", "thought", "limit"]);
    expect(at("raw")).toHaveLength(7); // the unchanged limit is an update like any other
  });

  test("an edit is a diff", () => {
    expect(diffLines("a\nb\nc\n", "a\nB\nc\n")).toEqual(["  a", "- b", "+ B", "  c"]);
    expect(diffLines("", "x")).toEqual(["+ x"]);
    expect(cutLines("1\n2\n3\n", 2)).toEqual({ lines: ["1", "2"], more: 1 });
  });

  test("metrics read a condensed log as they read the full one", () => {
    const run = (calls: LiveEvent[]): LiveEvent[] => [...START, ...calls, { e: "turn", ...at, round: 1, ms: 1, stop: "end_turn" }, END];
    const edit = agent(50, { sessionUpdate: "tool_call", toolCallId: "e", kind: "edit", status: "completed", locations: [{ path: "a.ts" }], rawInput: { file_path: "a.ts", new_string: "x" } }, 6);
    const full = run([edit, ...FULL]);
    const condensed = full.map((e) => (e.e === "agent" ? { ...e, update: condense(e.update) } : e));
    expect(trajectory(condensed)).toEqual(trajectory(full));
    expect(trajectory(condensed).checked_last).toBe(1);
  });
});

describe("jig watch at a level", () => {
  const plain = styles(false);
  const feed = (events: LiveEvent[], level: "status" | "steps" | "full" | "raw" = "steps") =>
    events.reduce<[ReturnType<typeof emptyView>, string]>(([v, text], e) => {
      const [next, said] = render(v, e, plain);
      return [next, text + said];
    }, [emptyView(level), ""]);
  const call = (ts: number, update: Record<string, unknown>) => agent(ts, { toolCallId: "c", ...update });
  const RUN = [
    ...START,
    call(100, { sessionUpdate: "tool_call", title: "Terminal", kind: "execute", status: "pending", rawInput: {} }),
    call(200, { sessionUpdate: "tool_call_update", title: "ls -a", rawInput: { command: "ls -a" } }),
  ];
  const DONE = call(1300, { sessionUpdate: "tool_call_update", status: "completed", rawOutput: Array.from({ length: 25 }, (_, i) => `line ${i}`).join("\n") });

  test("steps: a call shows its real title, then how it ended", () => {
    const text = feed([...RUN, DONE])[1];
    expect(text).not.toContain("Terminal");
    expect(text).toContain("  $ ls -a\n  └ done 1.2s\n");
    expect(text).not.toContain("line 0");
  });

  test("full: the input, and the output cut at 20 lines with the way to all of it", () => {
    const text = feed([...RUN, DONE], "full")[1];
    expect(text).toContain("│ $ ls -a");
    expect(text).toContain("│ line 19");
    expect(text).not.toContain("line 20");
    expect(text).toContain("5 more line(s) (jig trace show r1 --detail raw shows all)");
  });

  test("status leaves agents out; raw prints every event", () => {
    expect(feed([...RUN, DONE], "status")[1]).not.toContain("ls -a");
    expect(feed([...RUN, DONE], "raw")[1].trim().split("\n").map((l) => JSON.parse(l))).toEqual([...RUN, DONE]);
  });

  test("a higher level reprints the step in progress, a lower one nothing", () => {
    const [view] = feed(RUN);
    expect(setDetail(view, "status", plain)[1]).toBe("");
    const [full, text] = setDetail(view, "full", plain);
    expect(text).toContain("$ ls -a\n    │ $ ls -a\n");
    expect(render(full, DONE, plain)[1]).toContain("└ done 1.2s");
    expect(setDetail(feed([...RUN, DONE])[0], "full", plain)[1]).toBe("");
  });

  test("/detail is the viewer's command", () => {
    expect(parseInput("/detail full")).toEqual({ c: "detail", level: "full" });
    expect(parseInput("/detail all")).toMatchObject({ c: "error" });
  });

  test("a condensed log says once that the full trace was not kept", () => {
    const condensed = [...RUN, DONE].map((e) => (e.e === "agent" ? { ...e, update: condense(e.update) } : e));
    for (const text of [feed(condensed)[1], renderTrace(condensed, "full", plain)]) {
      expect(text.split(NOT_KEPT)).toHaveLength(2);
      expect(text).toContain("ls -a");
    }
  });

  test("trace show prints each step once", () => {
    const text = renderTrace([...RUN, DONE, END], "steps", plain);
    expect(text).toContain("$ ls -a  done 1.2s\n");
    expect(text.split("ls -a")).toHaveLength(2);
    expect(text).toContain("implement: pass");
  });

  test("one stage's events", () => {
    expect([...RUN, END].filter((e) => ofStage(e, "plan")).map((e) => e.e)).toEqual(["run.start"]);
    expect(ofStage({ e: "handoff", stage: "build/api", visit: 1, text: "" }, "build")).toBe(true);
  });

  test("the status line", () => {
    const [view] = feed([...START, usage(3000, 281_000, { cost: { amount: 1.234, currency: "USD" }, ...meta({ unifiedWindows: { five_hour: { utilization: 0.3 } } }) })]);
    expect(liveStatus(view, [], 136_000)).toBe("implement 2m14s · context 281k/1M · $1.23 · limit 5h 30%");
    expect(barLine("abcdef", "", 5)).toBe("abc…");
    expect(barLine("status", "typed", 9)).toBe(" › typed");
  });
});

describe("keeping the trace", () => {
  test("the flag wins, then the factory, then the machine; the default is live", () => {
    expect(traceMode()).toBe("live");
    expect(traceMode(undefined, undefined, "keep")).toBe("keep");
    expect(traceMode(undefined, "live", "keep")).toBe("live");
    expect(traceMode("keep", "live", "live")).toBe("keep");
  });

  test("the machine's file", () => {
    expect(parseMachine(null)).toEqual({ config: {}, problems: [] });
    expect(parseMachine({ trace: "keep", trace_keep_days: 7, other: 1 })).toEqual({ config: { trace: "keep", trace_keep_days: 7 }, problems: [] });
    expect(parseMachine({ trace: "yes", trace_keep_days: 0 }).problems).toHaveLength(2);
    expect(parseMachine([1]).problems).toHaveLength(1);
    expect(isExpired(0, 1, 86_400_001)).toBe(true);
    expect(isExpired(0, 1, 86_400_000)).toBe(false);
  });

  test("a factory's trace setting is checked", () => {
    const raw = (trace: string) => ({ version: 1, trace, workflow: { a: { harness: "fake", prompt: "p" } } });
    expect(resolveFactory(raw("keep")).cfg?.trace).toBe("keep");
    expect(resolveFactory(raw("always")).problems.join()).toContain("trace");
  });
});
