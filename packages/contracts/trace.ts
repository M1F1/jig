// The trace of a run's agents (docs/specs/live-usage.md): how live events become the steps a person
// reads, and what each level of detail shows. Pure, and free of imports from Node, so the browser UI
// runs the same code as the terminal.
import { type Limits, limitsOf, percent } from "./limits.ts";
import type { LiveEvent } from "./live.ts";
import { LEVELS, type Level, type Update, chunkText, lengthOf, listOf, recordOf } from "./trace-format.ts";

export * from "./trace-format.ts";

export const CATEGORIES = ["thoughts", "tools", "messages", "jig"] as const;
export type Category = (typeof CATEGORIES)[number];

export const NOT_KEPT = "full trace not kept (trace: keep to keep it)";

// ---------- steps ----------

type AgentEvent = Extract<LiveEvent, { e: "agent" }>;
const isEmptyObject = (v: unknown) => {
  const r = recordOf(v);
  return !!r && Object.keys(r).length === 0;
};

type Base = { key: string; stage?: string; visit?: number; ts?: number; condensed: boolean; events: LiveEvent[]; sub?: string; via?: "acp" };
/** One tool call, merged from all its updates by `toolCallId`. `inputSize` is the length of its raw input. */
export type ToolStep = Base & { type: "tool"; id: string; kind?: string; title?: string; status?: string; end?: number; input?: unknown; inputSize?: number; content?: unknown[]; output?: unknown };
/** A message or a thought of an agent, its chunks joined by `messageId`. `omitted` is the length of text not kept. */
export type TextStep = Base & { type: "message" | "thought"; id?: string; text: string; omitted: number };
export type PlanStep = Base & { type: "plan"; entries: { content: string; status: string }[] };
/** Anything jig itself wrote. */
export type JigStep = Base & { type: "jig"; event: LiveEvent };
/** What a harness says about its limits changed. */
export type LimitStep = Base & { type: "limit"; limits: Limits };
/** An agent update a person reads only as raw JSON (usage, modes, commands). */
export type OtherStep = Base & { type: "other" };
export type Step = ToolStep | TextStep | PlanStep | JigStep | LimitStep | OtherStep;

export type Trace = {
  steps: Step[];
  open: Record<string, number>; // the step of each tool call and message id, and the latest of each visit
  harness: Record<string, string>; // by visit
  limits: Record<string, string>; // what each harness last said, to show a change once
};
export const emptyTrace = (): Trace => ({ steps: [], open: {}, harness: {}, limits: {} });

const TEXT_TYPES: Record<string, "message" | "thought"> = { agent_message_chunk: "message", agent_thought_chunk: "thought" };
const DONE = new Set(["completed", "failed"]);
export const isDone = (s: ToolStep) => DONE.has(s.status ?? "");

/** Pure: the input of a call after one more update: later fields win. */
const mergeInput = (before: unknown, next: unknown) => {
  if (next === undefined) return before;
  const fields = recordOf(next);
  return fields ? { ...recordOf(before), ...fields } : next;
};

function mergeTool(step: ToolStep, u: Update, e: AgentEvent): ToolStep {
  const condensed = typeof u.omitted === "object";
  const size = condensed ? u.omitted?.rawInput : u.rawInput === undefined ? undefined : isEmptyObject(u.rawInput) ? 2 : lengthOf(u.rawInput);
  const next: ToolStep = {
    ...step,
    condensed: step.condensed || condensed,
    events: [...step.events, e],
    kind: u.kind ?? step.kind,
    title: u.title || step.title,
    status: u.status ?? step.status,
    input: mergeInput(step.input, condensed ? u.jig?.input : u.rawInput),
    inputSize: size === undefined ? step.inputSize : Math.max(size, step.inputSize ?? 0),
    content: Array.isArray(u.content) && u.content.length ? u.content : step.content,
    output: u.rawOutput ?? step.output,
  };
  return next.end === undefined && isDone(next) && e.ts !== undefined ? { ...next, end: e.ts } : next;
}

/** Pure: the trace with `step` at `index` (replaced, or appended), reachable by `keys`. */
const put = (t: Trace, index: number, step: Step, keys: string[]): [Trace, number] => {
  const steps = index === t.steps.length ? [...t.steps, step] : t.steps.map((x, i) => (i === index ? step : x));
  return [{ ...t, steps, open: { ...t.open, ...Object.fromEntries(keys.map((k) => [k, index])) } }, index];
};

function addAgent(t: Trace, e: AgentEvent): [Trace, number] {
  const u: Update = e.update ?? {};
  // a subagent's conversation never joins the stage's own, nor its two sources each other
  const visit = `${e.stage}.${e.visit}${e.sub ? `~${e.sub}${e.via ? `~${e.via}` : ""}` : ""}`;
  const at = t.steps.length;
  const condensed = typeof u.omitted === "object";
  const base = { key: `${visit}/${at}`, stage: e.stage, visit: e.visit, ...(e.sub ? { sub: e.sub } : {}), ...(e.via ? { via: e.via } : {}),...(e.ts !== undefined ? { ts: e.ts } : {}) };
  const latest = `${visit}/latest`;

  if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
    const key = `${visit}/tool/${u.toolCallId}`;
    const index = t.open[key];
    const found = index === undefined ? undefined : (t.steps[index] as ToolStep);
    // an id may be used again: a new `tool_call` after the call ended starts another one
    if (found && !(u.sessionUpdate === "tool_call" && isDone(found))) return put(t, index, mergeTool(found, u, e), []);
    return put(t, at, mergeTool({ ...base, type: "tool", id: String(u.toolCallId), condensed, events: [] }, u, e), [key, latest]);
  }

  const type = Object.hasOwn(TEXT_TYPES, u.sessionUpdate ?? "") ? TEXT_TYPES[u.sessionUpdate ?? ""] : undefined;
  if (type) {
    const key = u.messageId === undefined ? undefined : `${visit}/${type}/${u.messageId}`;
    // without ids, chunks that follow one another are one text
    const index = key === undefined ? t.open[latest] : t.open[key];
    const found = index === undefined ? undefined : t.steps[index];
    const same = found && (found.type === "message" || found.type === "thought") && found.type === type && found.id === u.messageId ? found : undefined;
    const text = chunkText(u) ?? "";
    const omitted = u.omitted?.text ?? 0;
    if (same) return put(t, index, { ...same, text: same.text + text, omitted: same.omitted + omitted, condensed: same.condensed || condensed, events: [...same.events, e] }, [latest]);
    return put(t, at, { ...base, type, ...(u.messageId === undefined ? {} : { id: u.messageId }), text, omitted, condensed, events: [e] }, [...(key ? [key] : []), latest]);
  }

  if (u.sessionUpdate === "plan") {
    const entries = listOf(u.entries).map((x) => ({ content: String(x.content ?? ""), status: String(x.status ?? "") }));
    return put(t, at, { ...base, type: "plan", entries, condensed, events: [e] }, [latest]);
  }

  const harness = t.harness[visit];
  const limits = harness === undefined ? undefined : limitsOf(harness, u);
  if (harness !== undefined && limits) {
    const said = JSON.stringify([limits.status, limits.windows.map((w) => [w.name, percent(w.utilization)])]);
    if (t.limits[harness] !== said) return put({ ...t, limits: { ...t.limits, [harness]: said } }, at, { ...base, type: "limit", limits, condensed, events: [e] }, []);
  }
  return put(t, at, { ...base, type: "other", condensed, events: [e] }, []);
}

/** Pure: one more event in the trace; the second value is the index of the step it started or changed. */
export function addEvent(t: Trace, e: LiveEvent): [Trace, number] {
  if (e.e === "agent") return addAgent(t, e);
  const stage = "stage" in e && typeof e.stage === "string" ? e.stage : undefined;
  const visit = "visit" in e && typeof e.visit === "number" ? e.visit : undefined;
  const harness = e.e === "stage.start" ? { ...t.harness, [`${e.stage}.${e.visit}`]: e.harness } : t.harness;
  const at = t.steps.length;
  const step: JigStep = { key: `jig/${at}`, type: "jig", event: e, condensed: false, events: [e], ...(stage ? { stage } : {}), ...(visit !== undefined ? { visit } : {}), ...(e.ts !== undefined ? { ts: e.ts } : {}) };
  // a prompt of jig ends the text that was streaming in its visit
  const open = e.e === "prompt" ? Object.fromEntries(Object.entries(t.open).filter(([k]) => k !== `${stage}.${visit}/latest`)) : t.open;
  return put({ ...t, harness, open }, at, step, []);
}

export const stepsOf = (events: LiveEvent[]): Step[] => events.reduce((t, e) => addEvent(t, e)[0], emptyTrace()).steps;

const STATUS_EVENTS = new Set(["run.start", "run.end", "stage.start", "stage.end", "swarm.start", "swarm.end", "gate", "judge", "verdict", "handoff", "steer", "message", "waiting", "answer"]);

/** Pure: the lowest level that shows a step. */
export function levelOf(step: Step): Level {
  switch (step.type) {
    case "tool":
    case "message":
    case "plan":
      return "steps";
    case "thought":
      return "full";
    case "limit":
      return "status";
    case "other":
      return "raw";
    default: {
      const e = step.event;
      if (STATUS_EVENTS.has(e.e)) return "status";
      if (e.e === "permission") return e.allow ? "raw" : "steps";
      if (e.e === "usage.drift") return "raw";
      if (e.e === "upstream") return e.status === "ok" ? "raw" : "steps";
      return "steps";
    }
  }
}

export const atLeast = (level: Level, needed: Level) => LEVELS.indexOf(level) >= LEVELS.indexOf(needed);
export const shows = (level: Level, step: Step) => atLeast(level, levelOf(step));

/** Pure: which filter a step belongs to. */
export function categoryOf(step: Step): Category {
  if (step.type === "thought") return "thoughts";
  if (step.type === "tool") return "tools";
  if (step.type === "message" || step.type === "plan") return "messages";
  if (step.type === "jig" && (step.event.e === "tool" || step.event.e === "permission")) return "tools";
  return "jig";
}

// ---------- what a tool call says ----------

export const toolTitle = (s: ToolStep) => s.title || s.kind || "tool";

/**
 * Pure: is the title the one to show? Claude Code announces a call with a generic title and an empty
 * input, and sends both in a later update.
 */
export const isSettled = (s: ToolStep) => isDone(s) || s.inputSize !== 2 || !!s.content?.length;

const secondsOf = (ms: number) => (ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`);

/** Pure: `done 1.2s`, `failed 1.2s`, or nothing while the call runs. */
export function toolEnd(s: ToolStep): string {
  if (!isDone(s)) return "";
  const time = s.end !== undefined && s.ts !== undefined ? ` ${secondsOf(s.end - s.ts)}` : "";
  return `${s.status === "failed" ? "failed" : "done"}${time}`;
}

const linesOf = (text: string) => (text === "" ? [] : text.replace(/\n$/, "").split("\n"));

/** Pure: an edit as a diff: the lines that differ between the common start and end, removed then added. */
export function diffLines(oldText: string, newText: string): string[] {
  const a = linesOf(oldText);
  const b = linesOf(newText);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const context = (xs: string[]) => xs.map((l) => `  ${l}`);
  return [
    ...context(a.slice(Math.max(0, head - 2), head)),
    ...a.slice(head, a.length - tail).map((l) => `- ${l}`),
    ...b.slice(head, b.length - tail).map((l) => `+ ${l}`),
    ...context(a.slice(a.length - tail, a.length - tail + 2)),
  ];
}

const asText = (v: unknown) => (typeof v === "string" ? v : (JSON.stringify(v, null, 2) ?? ""));
const diffsOf = (s: ToolStep) => listOf(s.content).filter((c) => c.type === "diff");

/** Pure: a call's input: an edit as a diff, a command as typed, anything else as its fields. */
export function toolInput(s: ToolStep): string {
  if (s.condensed) return "";
  const diffs = diffsOf(s);
  if (diffs.length) return diffs.flatMap((d) => [String(d.path ?? ""), ...diffLines(String(d.oldText ?? ""), String(d.newText ?? ""))]).join("\n");
  if (s.input === undefined || isEmptyObject(s.input)) return "";
  const fields = recordOf(s.input);
  if (!fields) return asText(s.input);
  return Object.entries(fields)
    .map(([k, v]) => (k === "command" || k === "cmd" ? `$ ${Array.isArray(v) ? v.join(" ") : v}` : `${k}: ${asText(v)}`))
    .join("\n");
}

/** Pure: a call's output: the text it answered with, else its raw output. */
export function toolOutput(s: ToolStep): string {
  if (s.condensed) return "";
  const texts = listOf(s.content).flatMap((c) => (c.type === "content" ? (chunkText(c) ?? []) : []));
  if (texts.length) return texts.join("\n");
  const blocks = listOf(s.output).flatMap((c) => (typeof c.text === "string" ? [c.text as string] : []));
  if (blocks.length) return blocks.join("\n");
  return s.output === undefined ? "" : asText(s.output);
}

/** Pure: the first `max` lines of a text, and how many more there are. */
export function cutLines(text: string, max: number): { lines: string[]; more: number } {
  const all = linesOf(text);
  return { lines: all.slice(0, max), more: Math.max(0, all.length - max) };
}
