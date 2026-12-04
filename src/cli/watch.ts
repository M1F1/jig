// Terminal adapter: `jig watch` renders a run's live events, and the line you type goes back as a
// command (the same parser as in the editor adapter). Rendering is a pure reduction:
// (state, event) → (state, text). `jig trace show` prints a run's steps with the same functions.
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { latestLimits } from "@jig/contracts/limit-readings.ts";
import { type Reading, latestReadings, limitText, limitsOf } from "@jig/contracts/limits.ts";
import { modelNote } from "@jig/contracts/models.ts";
import { COMMANDS, type Command, type LiveEvent, type LiveState, followRun, handoffLine, judgeLine, messageLine, parseInput, reduceState, statusLine, verdictLine } from "@jig/contracts/live.ts";
import { type RunStats, contextCell, emptyStats, isEstimate, k, reduceStats, renderStats, secs, sessionEnds, toolsLine, totals, withClock } from "@jig/contracts/stats.ts";
import { type Level, NOT_KEPT, type PlanStep, type Step, type TextStep, type ToolStep, type Trace, addEvent, atLeast, cutLines, emptyTrace, isDone, isSettled, shows, stepsOf, toolEnd, toolInput, toolOutput, toolTitle } from "@jig/contracts/trace.ts";
import { type Subagent, addSubagent, renderSubagents, subConversation, subagentCount, subagentEndLine, subagentStartLine, subagentsOf } from "@jig/contracts/subagents.ts";
import { changedTodos, renderTodos, todoLine, todoLists, todoRatio } from "@jig/contracts/todos.ts";
import { tokenAmount, usageLine, usageTotal, worthSaying } from "@jig/contracts/usage.ts";

type Style = { dim: (s: string) => string; bold: (s: string) => string; red: (s: string) => string; green: (s: string) => string; yellow: (s: string) => string; cyan: (s: string) => string };
const ansi = (code: string) => (s: string) => `\x1b[${code}m${s}\x1b[0m`;
export const styles = (color: boolean): Style =>
  color
    ? { dim: ansi("2"), bold: ansi("1"), red: ansi("31"), green: ansi("32"), yellow: ansi("33"), cyan: ansi("36") }
    : { dim: (s) => s, bold: (s) => s, red: (s) => s, green: (s) => s, yellow: (s) => s, cyan: (s) => s };

/** What has been printed of a tool call. */
type Shown = { head?: boolean; input?: boolean; end?: boolean; title?: string };

export type View = {
  live: LiveState; stats: RunStats; inText: boolean; jigTools: string[];
  said: Record<string, { ts: number; total: number }>; // by visit: the last tokens line
  level: Level;
  trace: Trace;
  shown: Record<string, Shown>; // by step
  textKey?: string; // the step whose text is streaming
  lastKey?: string; // the step the last printed lines belong to
  noted: boolean; // said that the full trace was not kept
  readings: Reading[]; // the limits this run has reported
  subagents: Subagent[];
  announced: string[]; // the subagents whose start line was printed
  swarm?: string; // a swarm is running: lines are labelled with the agent they come from
  focus?: string; // the stage the last printed line came from
};
export const emptyView = (level: Level = "steps"): View => ({ live: { stages: {} }, stats: emptyStats(), inText: false, said: {}, jigTools: [], level, trace: emptyTrace(), shown: {}, noted: false, readings: [], subagents: [], announced: [] });

/** The lines of a call's input and output a terminal shows. */
export const CUT = 20;

const ICON: Record<string, string> = { read: "▸", search: "⌕", edit: "✎", delete: "✗", move: "↦", execute: "$", fetch: "⇣", think: "…", other: "•" };
const first = (s: string, n: number) => {
  const line = s.trim().split("\n")[0] ?? "";
  return line.length > n ? `${line.slice(0, n - 1)}…` : line;
};
const bytes = (n: number) => (n >= 1024 ? `${(n / 1024).toFixed(1)}kB` : `${n}B`);

// ---------- a step as text ----------

const block = (text: string, run: string | undefined, st: Style) => {
  const { lines, more } = cutLines(text, CUT);
  const rest = more ? [`… ${more} more line(s) (jig trace show ${run ?? "<run>"} --detail raw shows all)`] : [];
  return [...lines, ...rest].map((l) => st.dim(`    │ ${l}`)).join("\n");
};
const part = (text: string, run: string | undefined, st: Style) => (text ? `${block(text, run, st)}\n` : "");

const endText = (s: ToolStep, st: Style) => (isDone(s) ? (s.status === "failed" ? st.red(`✗ ${toolEnd(s)}`) : st.dim(toolEnd(s))) : "");
/** One line, however long the command is: `full` shows it whole, as the call's input. */
const name = (s: ToolStep) => first(toolTitle(s), 120);
const headLine = (s: ToolStep, st: Style) => `  ${ICON[s.kind ?? "other"] ?? "•"} ${name(s)}${isDone(s) ? `  ${endText(s, st)}` : ""}\n`;

const notKept = (s: TextStep) => (s.type === "thought" ? `(thought, ${s.omitted} chars, not kept)` : `(message, ${s.omitted} chars, not kept)`);
const planText = (s: PlanStep) => s.entries.map((x) => `${x.status === "completed" ? "☑" : x.status === "in_progress" ? "▣" : "☐"} ${first(x.content, 40)}`).join("  ");

/** Pure: one step as a block of text at a level; nothing for what jig wrote (its events render themselves). */
export function renderStep(s: Step, level: Level, st: Style, run?: string): string {
  if (level === "raw") return s.events.map((e) => `${JSON.stringify(e)}\n`).join("");
  switch (s.type) {
    case "tool":
      return `${headLine(s, st)}${level === "full" ? `${part(toolInput(s), run, st)}${isDone(s) ? part(toolOutput(s), run, st) : ""}` : ""}`;
    case "message":
    case "thought": {
      if (!s.text) return s.omitted ? st.dim(`  ${notKept(s)}\n`) : "";
      const text = s.text.replaceAll("\n", "\n  ");
      return s.type === "thought" ? st.dim(`  💭 ${text}\n`) : `  ${text}\n`;
    }
    case "plan":
      return planText(s) ? st.dim(`  ${planText(s)}\n`) : "";
    case "limit":
      return st.dim(`  ◷ ${limitText(s.limits, s.ts ?? Date.now())}\n`);
    default:
      return "";
  }
}

// ---------- the stream ----------

/** Pure: one event → the text to print. While a swarm runs, a line from another agent than the last one gets a label. */
export function render(v: View, e: LiveEvent, st: Style): [View, string] {
  const stage = "stage" in e && typeof e.stage === "string" ? e.stage : undefined;
  const switching = !!v.swarm && !!stage && stage !== v.focus && e.e !== "stage.start" && e.e !== "swarm.start";
  const [next, text] = renderOne(switching ? { ...v, inText: false } : v, e, st);
  if (!text) return [next, text];
  if (!switching) return [{ ...next, focus: stage ?? next.focus }, text];
  return [{ ...next, focus: stage }, `${v.inText ? "\n" : ""}${st.cyan(`  ┆ ${stage}`)}\n${text}`];
}

/** Pure: the limits a run reports, kept as its latest reading per harness. */
function readingsAfter(v: View, e: LiveEvent): Reading[] {
  if (e.e !== "agent" || e.ts === undefined) return v.readings;
  const harness = v.trace.harness[`${e.stage}.${e.visit}`];
  const limits = harness === undefined ? undefined : limitsOf(harness, e.update);
  return harness !== undefined && limits ? latestReadings([...v.readings, { ...limits, harness, ts: e.ts }]) : v.readings;
}

type Out = (s: string, more?: Partial<View>) => [View, string];
type Quiet = (more?: Partial<View>) => [View, string];

/** Pure: an event as text, and a line when it names a model its visit has not reported yet (a terminal cannot rewrite the stage's first line). */
function renderOne(v: View, e: LiveEvent, st: Style): [View, string] {
  const [next, text] = renderBody(v, e, st);
  const note = v.level === "raw" || e.e !== "agent" ? undefined : modelNote(v.stats.stages.find((s) => s.key === `${e.stage}.${e.visit}`), e.update);
  if (!note) return [next, text];
  const lead = v.inText ? "\n" : "";
  return [text ? next : { ...next, inText: false }, `${lead}${st.dim(`  ◈ ${note}`)}\n${text.slice(text ? lead.length : 0)}`];
}

function renderBody(v: View, e: LiveEvent, st: Style): [View, string] {
  const [trace, index] = addEvent(v.trace, e);
  const step = trace.steps[index];
  const subagents = e.e === "subagent" ? addSubagent(v.subagents, e) : v.subagents;
  const base: View = { ...v, subagents, trace, live: reduceState(v.live, e), stats: reduceStats(v.stats, e), readings: readingsAfter({ ...v, trace }, e) };
  const quiet: Quiet = (more = {}) => [{ ...base, ...more }, ""];
  // leaving streamed text: end the line first
  const out: Out = (s, more = {}) => [{ ...base, inText: false, lastKey: step.key, ...more }, `${v.inText ? "\n" : ""}${s}`];
  if (v.level === "raw") return out(`${JSON.stringify(e)}\n`);
  // a subagent's conversation is read with `jig trace show --sub`
  if (step.sub || !shows(v.level, step)) return quiet();
  const [next, text] = step.type === "jig" ? renderEvent(base, e, st, out, quiet) : renderAgent(base, v, step, e, st, out, quiet);
  if (!text || !step.condensed || v.noted || !atLeast(v.level, "steps")) return [next, text];
  return [{ ...next, noted: true }, `${v.inText ? "\n" : ""}${st.yellow(`  ${NOT_KEPT}`)}\n${v.inText ? text.slice(1) : text}`];
}

/** Pure: an agent update, as the step it started or changed. */
function renderAgent(base: View, v: View, step: Step, e: LiveEvent, st: Style, out: Out, quiet: Quiet): [View, string] {
  const shown = v.shown[step.key] ?? {};
  const mark = (s: Shown) => ({ shown: { ...v.shown, [step.key]: s } });
  switch (step.type) {
    case "message":
    case "thought": {
      const chunk: unknown = e.e === "agent" ? e.update?.content?.text : undefined;
      if (typeof chunk !== "string" || !chunk) {
        // a condensed text: one line stands for it
        return step.condensed && !shown.head ? out(st.dim(`  (${step.type === "thought" ? "thought" : "message"} not kept)\n`), mark({ head: true })) : quiet();
      }
      const going = v.inText && v.textKey === step.key;
      const body = chunk.replaceAll("\n", "\n  ");
      const dressed = step.type === "thought" ? st.dim(body) : body;
      const start = `${v.inText ? "\n" : ""}  ${step.type === "thought" ? st.dim("💭 ") : ""}`;
      return [{ ...base, inText: true, textKey: step.key, lastKey: step.key }, `${going ? "" : start}${dressed}`];
    }
    case "tool": {
      const full = v.level === "full";
      // calls to jig's own MCP tools are shown by the proxy, with more detail
      if (!full && v.jigTools.some((t) => toolTitle(step).includes(t))) return quiet();
      const run = base.live.run;
      const input = full ? toolInput(step) : "";
      if (!shown.head) {
        if (!isSettled(step)) return quiet();
        const output = full && isDone(step) ? part(toolOutput(step), run, st) : "";
        return out(`${headLine(step, st)}${part(input, run, st)}${output}`, mark({ head: true, input: !!input, end: isDone(step), title: toolTitle(step) }));
      }
      const late = full && !shown.input && input; // the input arrived after the title
      const ends = !shown.end && isDone(step);
      if (!late && !ends) return quiet();
      // under its own line the end needs no name; elsewhere, or with a new title, it says which call it is
      const named = v.lastKey !== step.key || shown.title !== toolTitle(step);
      const endLine = ends ? `  └ ${endText(step, st)}${named ? st.dim(`  ${name(step)}`) : ""}\n${full ? part(toolOutput(step), run, st) : ""}` : "";
      return out(`${late ? part(input, run, st) : ""}${endLine}`, mark({ ...shown, input: shown.input || !!late, end: shown.end || ends, title: toolTitle(step) }));
    }
    case "limit":
      return out(renderStep(step, v.level, st));
    default:
      return quiet();
  }
}

/** Pure: what jig wrote, as text. */
function renderEvent(v: View, e: LiveEvent, st: Style, out: Out, quiet: Quiet): [View, string] {
  switch (e.e) {
    case "run.start":
      return out(`${st.bold(`jig run ${e.run}`)}  ${st.dim(`${e.variant} · topo ${e.topo} · ${e.stages.map((s) => s.id).join(" → ")}`)}\n${st.dim(`task: ${first(e.task, 100)}`)}\n`);
    case "stage.start":
      return out(`\n${st.cyan(st.bold(`── ${e.stage}${e.visit > 1 ? ` (visit ${e.visit})` : ""} · ${e.harness}${e.model ? ` · ${e.model}` : ""}${e.session === "resumed" ? " · resumed" : e.session === "fresh_fallback" ? " · fresh (could not resume)" : ""} `))}${st.cyan("─".repeat(20))}\n${e.tools?.length ? st.dim(`  jig tools: ${e.tools.join(", ")}\n`) : ""}`, { jigTools: e.tools ?? [] });
    case "turn":
      return out(st.dim(`  ⏱ round ${e.round}: ${secs(e.ms)} · ${k(e.tokens_total ?? (e.tokens_in ?? 0) + (e.tokens_out ?? 0))} tokens${e.tokens_in || e.tokens_out ? ` (${k(e.tokens_in ?? 0)} in / ${k(e.tokens_out ?? 0)} out)` : ""}${e.context_used ? ` · context ${contextCell({ used: e.context_used, size: e.context_size })}` : ""} · ${e.stop}\n`));
    case "tool": {
      // a call through the jig MCP proxy: exact tool, status, time, size, findings, budget
      const name = e.server === "check" ? `check:${e.tool}` : `${e.server}__${e.tool}`;
      const budget = e.budget !== undefined ? ` · ${Math.min(e.calls, e.budget)}/${e.budget}` : "";
      if (e.status.startsWith("denied")) return out(`  ${st.red("⛔")} ${name} ${st.red(e.status)}${st.dim(budget)}\n`);
      const ok = e.status === "ok" && !(e.findings ?? 0);
      const result = e.server === "check" ? (e.findings ? st.red(`${e.findings} finding(s)`) : e.summary === "error" ? st.yellow("could not run") : st.green("clean")) : e.status === "ok" ? st.green("ok") : st.red(e.status);
      return out(`  ${ok ? st.cyan("⚙") : st.yellow("⚙")} ${name}${e.args ? st.dim(` ${e.args}`) : ""}  ${result} ${st.dim(`· ${secs(e.ms)} · ${bytes(e.bytes)}${budget}`)}\n`);
    }
    case "swarm.start": {
      const rows = e.agents.map((a) => `    ${st.bold(a.id)} ${st.dim(`· ${a.role} · ${a.harness}${a.model ? `/${a.model}` : ""}${a.files?.length ? ` · ${a.files.join(" ")}` : ""}`)}\n      ${first(a.task, 100)}`);
      return out(`  ${st.cyan("⑂")} swarm: ${e.agents.length} agent(s), ${e.parallel} at a time\n${rows.join("\n")}\n`, { swarm: e.stage });
    }
    case "swarm.end": {
      const parts = [e.merged.length ? st.green(`merged ${e.merged.join(", ")}`) : "", e.conflicts.length ? st.red(`conflicts ${e.conflicts.join(", ")}`) : "", e.failed.length ? st.red(`failed ${e.failed.join(", ")}`) : ""].filter(Boolean);
      return out(`\n  ${st.cyan("⑃")} ${e.stage}: ${parts.join(" · ") || "nothing to merge"}\n`, { swarm: undefined, focus: e.stage });
    }
    case "upstream":
      return e.status === "ok" ? quiet() : out(`  ${st.red("!")} mcp ${e.server}: ${e.status}\n`);
    case "usage": {
      const key = `${e.stage}.${e.visit}`;
      const total = usageTotal(e);
      const note = e.note ? st.yellow(`  ! ${e.note}\n`) : "";
      if (!worthSaying(v.said[key], e.ts ?? 0, total)) return note ? out(note) : quiet();
      return out(`${note}${st.dim(`  ${usageLine(e)}`)}\n`, { said: { ...v.said, [key]: { ts: e.ts ?? 0, total } } });
    }
    case "subagent": {
      const id = `${e.stage}.${e.visit}/${e.id}`;
      const over = e.status !== "running";
      // the start line waits for a name: a harness may say what the subagent is after its call
      const start = !v.announced.includes(id) && (over || !!e.type || !!e.description);
      const end = over && !v.announced.includes(`${id} end`);
      const lines = [start ? subagentStartLine(e) : "", end ? subagentEndLine(e) : ""].filter(Boolean).map((l) => `  ${st.cyan(l)}\n`).join("");
      return lines ? out(lines, { announced: [...v.announced, ...(start ? [id] : []), ...(end ? [`${id} end`] : [])] }) : quiet();
    }
    case "todos": {
      // against the visit's list before this event
      const before = v.trace.steps.slice(0, -1).flatMap((s) => (s.type === "jig" && s.event.e === "todos" && s.event.stage === e.stage && s.event.visit === e.visit ? [s.event.items] : [])).at(-1) ?? [];
      const lines = changedTodos(before, e.items).map((i) => `  ${todoLine(i)}\n`).join("");
      return out(`${lines}${st.dim(`  todo ${todoRatio(e.items)}`)}\n`);
    }
    case "prompt": {
      const whole = v.level === "full" ? part(e.text, v.live.run, st) : "";
      if (e.why === "task") return out(`${st.dim(`  → task sent (${k(e.text.length)} chars)`)}\n${whole}`);
      return out(`  ${st.yellow("↩")} ${st.dim(e.why === "gates" ? "jig → agent: gate feedback" : e.why === "notes" ? "jig → agent: your notes" : "jig → agent: your message")}  ${st.dim(first(e.text, 80))}\n${whole}`);
    }
    case "permission":
      return e.allow ? quiet() : out(`  ${st.red("⛔")} ${e.key}${e.subject ? st.dim(`  ${first(e.subject, 70)}`) : ""}\n`);
    case "gate": {
      const ok = e.status === "pass" || e.status === "identity";
      const mark = ok ? st.green("✓") : e.status === "error" ? st.yellow("!") : st.red("✗");
      const detail = e.text && !ok ? `\n${e.text.split("\n").slice(1, 4).map((l) => st.dim(`      ${first(l, 90)}`)).join("\n")}` : "";
      return out(`  ${mark} gate ${e.slot} ${st.dim(`(${e.plugin}${e.visibility === "hidden" ? ", hidden" : ""})`)}${ok ? "" : ` ${e.findings} finding(s)`}${detail}\n`);
    }
    case "steer":
      return out(`  ${st.yellow("✉")} ${e.from ? `${e.from} → ${e.stage ?? "agent"}` : "you"}: ${first(e.text, 80)} ${st.dim(`(${e.via === "injected" ? "delivered now" : e.via === "queued" ? "after this turn" : "continuing with it"})`)}\n`);
    case "message":
      return out(`  ${st.cyan("✉")} ${messageLine(e)}\n`);
    case "judge":
      return out(`  ${st.cyan("⚖")} ${judgeLine(e)}\n`);
    case "verdict":
      return out(`  ${(e.approve ? st.green : st.red)(verdictLine(e))}\n`);
    case "handoff":
      return out(`  ${st.cyan("✎")} ${handoffLine(e)}\n`);
    case "waiting": {
      if (e.for === "message") return out(st.yellow(`  ⏸ paused: type a message to continue (or /stop)\n`));
      if (e.for === "reason") return out(st.yellow(`  ? what should change? type it and press enter\n`));
      const files = (e.diff ?? []).map((d) => `    ${d.path} ${st.green(`+${d.added}`)} ${st.red(`-${d.deleted}`)}`).join("\n");
      const preview = (e.diff ?? [])
        .filter((d) => d.newText && d.added)
        .slice(0, 2)
        .map((d) => `\n  ${st.bold(d.path)}\n${d.newText!.split("\n").slice(0, 40).map((l) => st.dim(`  │ ${l}`)).join("\n")}`)
        .join("\n");
      return out(`\n${st.bold(st.yellow(`  ? ${e.question ?? "approve?"}`))}\n${files || st.dim("    (no changes)")}${preview}\n${st.yellow("  /approve [note]  or type what should change")}\n`);
    }
    case "answer":
      return out(`  ${e.approve ? st.green("✓ approved") : st.yellow("↩ changes requested")}${e.text ? `: ${first(e.text, 80)}` : ""}\n`);
    case "stage.end": {
      const ok = e.status === "pass";
      const line = e.rounds ? `· ${e.rounds} round(s) · ${k(e.tokens)} tokens · ${secs(e.ms)}${e.files ? ` · ${e.files} file(s) +${e.added}/-${e.deleted}` : ""}` : `· ${secs(e.ms)}`;
      const x = v.stats.stages.find((s) => s.key === `${e.stage}.${e.visit}`);
      const tools = x ? toolsLine(x) : "";
      const files = (e.changes ?? []).map((c) => `${c.status} ${c.path} ${st.green(`+${c.added}`)} ${st.red(`-${c.deleted}`)}`).join(st.dim(", "));
      return out(`${st.cyan("──")} ${e.stage}: ${ok ? st.green(e.status) : st.red(e.status)} ${st.dim(line)}${e.next !== "end" ? `  → ${e.next}` : ""}\n${tools ? st.dim(`   tools: ${tools}\n`) : ""}${files ? `   ${st.dim("files:")} ${files}\n` : ""}`);
    }
    case "run.end":
      return out(`\n${st.bold(`■ ${e.status === "pass" ? st.green(e.status) : st.red(e.status)}`)} ${st.dim(`· ${secs(e.ms)} · ${k(e.tokens)} tokens${e.models?.length ? ` · ${e.models.join(", ")}` : ""}`)}\n\n${renderStats(v.stats).replace(/^/gm, "  ")}`);
    default:
      return quiet();
  }
}

/** Pure: the latest step that is still going on: an unfinished call, or the text its running agent writes. */
function inProgress(v: View): Step | undefined {
  const running = new Set(v.stats.stages.filter((x) => x.status === "running").map((x) => x.key));
  return v.trace.steps.filter((s, i) => {
    const visit = `${s.stage}.${s.visit}`;
    if (s.sub || !running.has(visit)) return false;
    if (s.type === "tool") return !isDone(s);
    return (s.type === "message" || s.type === "thought") && v.trace.open[`${visit}/latest`] === i;
  }).at(-1);
}

/**
 * Pure: `/detail <level>`: from here on at that level. A lower level prints nothing again; a higher one
 * prints the step in progress once more.
 */
export function setDetail(v: View, level: Level, st: Style): [View, string] {
  const next: View = { ...v, level };
  const step = level !== v.level && atLeast(level, v.level) ? inProgress(v) : undefined;
  const text = step ? renderStep(step, level, st, v.live.run) : "";
  if (!step || !text) return [next, ""];
  const lead = v.inText ? "\n" : "";
  // a text goes on where its reprint ends
  const streaming = level !== "raw" && (step.type === "message" || step.type === "thought") && !!step.text;
  const shown: Shown = step.type === "tool" ? { head: true, input: level === "full" && !!toolInput(step), end: false, title: toolTitle(step) } : { head: true };
  return [
    { ...next, shown: { ...v.shown, [step.key]: shown }, lastKey: step.key, inText: streaming, ...(streaming ? { textKey: step.key } : {}) },
    `${lead}${streaming ? text.slice(0, text.lastIndexOf("\n")) + text.slice(text.lastIndexOf("\n") + 1) : text}`,
  ];
}

/** Pure: one subagent's conversation at a level, printed as a stage's own is. */
export function renderSubagentTrace(events: LiveEvent[], id: string, level: Level, st: Style): string {
  const subs = subagentsOf(events);
  const found = subs.find((x) => x.id === id);
  if (!found) return `no subagent ${id}\n${renderSubagents(subs)}`;
  const end = found.status === "running" ? "" : `${st.cyan(subagentEndLine(found))}\n`;
  return `${st.cyan(subagentStartLine(found))}\n${renderTrace(subConversation(events, id), level, st)}${end}`;
}

/** Pure: a finished or half-finished run's trace at a level, each step once, as merged as it gets. */
export function renderTrace(events: LiveEvent[], level: Level, st: Style): string {
  if (level === "raw") return events.map((e) => `${JSON.stringify(e)}\n`).join("");
  const steps = stepsOf(events);
  const run = events.flatMap((e) => (e.e === "run.start" ? [e.run] : []))[0];
  const listed = events.some((e) => e.e === "todos");
  const note = steps.some((s) => s.condensed) ? st.yellow(`${NOT_KEPT}\n`) : "";
  return steps.reduce<{ view: View; text: string }>(
    ({ view, text }, step) => {
      if (step.type === "jig") {
        // tokens along the way are for who watches: a finished trace keeps only the figures
        if (step.event.e === "usage") return { view: { ...view, stats: reduceStats(view.stats, step.event) }, text };
        const [next, said] = render({ ...view, noted: true }, step.event, st);
        return { view: next, text: text + said };
      }
      // the stats read the agent's updates too
      const seen = { ...view, stats: step.events.reduce(reduceStats, view.stats) };
      const hidden = !!step.sub || !shows(level, step) || (step.type === "plan" && listed) || (step.type === "tool" && level === "steps" && view.jigTools.some((t) => toolTitle(step).includes(t)));
      return { view: seen, text: text + (hidden ? "" : renderStep(step, level, st, run)) };
    },
    { view: emptyView(level), text: note },
  ).text;
}

// ---------- the status line ----------

/** Pure: where a running run is: the stage, its time and context, the cost, and the subscription's limits. */
export function liveStatus(v: View, readings: Reading[], now: number): string {
  const stats = withClock(v.stats, now);
  const running = stats.stages.filter((x) => x.status === "running" && x.harness !== "swarm");
  const x = running.length === 1 ? running[0] : undefined;
  const who = x
    ? `${x.stage}${x.visit > 1 ? ` (${x.visit})` : ""} ${secs(x.elapsed ?? 0)}`
    : `${running.length ? `${running.length} agents` : "between stages"} ${secs(stats.elapsed ?? 0)}`;
  const context = [...running].reverse().find((s) => s.context)?.context;
  const costs = sessionEnds(stats.stages).flatMap((s) => (s.cost === undefined ? [] : [s.cost]));
  const harnesses = new Set(running.map((s) => s.harness));
  const limits = latestReadings([...readings, ...v.readings]).filter((r) => !harnesses.size || harnesses.has(r.harness));
  const tokens = totals(stats).tokens.total;
  const lists = running.filter((s) => s.todos?.length);
  const side = running.flatMap((s) => s.subagents ?? []).filter((s) => s.status === "running").length;
  return [
    who,
    tokens ? `tokens ${stats.stages.some(isEstimate) ? "≈" : ""}${tokenAmount(tokens)}` : "",
    ...lists.map((s) => `${lists.length > 1 ? `${s.stage} ` : ""}todo ${todoRatio(s.todos!)}`),
    side ? `${subagentCount(side)} running` : "",
    context ? `context ${contextCell(context)}` : "",
    costs.length ? `$${costs.reduce((a, b) => a + b, 0).toFixed(2)}` : "",
    ...limits.map((r) => `${limits.length > 1 ? `${r.harness} ` : ""}${limitText(r, now)}`),
    v.live.waiting ? "waiting for you" : "",
  ].filter(Boolean).join(" · ");
}

/** Pure: the bottom line within the terminal's width: the status, and what is being typed (its end stays in view). */
export function barLine(status: string, typed: string, width: number): string {
  const max = Math.max(1, width - 1);
  if (!typed) return status.length > max ? `${status.slice(0, max - 1)}…` : status;
  const line = `${status}  › ${typed}`;
  return line.length > max ? line.slice(-max) : line;
}

export const DETAIL_HELP = "  /detail <status|steps|full|raw>  How much this view shows, from here on (not sent to the agent)\n";
export const helpText = () => `${COMMANDS.map((c) => `  /${c.name}${c.hint ? ` <${c.hint}>` : ""}  ${c.description}`).join("\n")}\n  (plain text: a message for the agent)\n`;

/** Pure: does an event belong to a stage (or to an agent of that swarm), or to the run as a whole? */
export const ofStage = (e: LiveEvent, stage: string) =>
  e.e === "run.start" || e.e === "run.end" || ("stage" in e && (e.stage === stage || !!e.stage?.startsWith(`${stage}/`)));

const LIMITS_EVERY = 10_000;

/**
 * Follow a run in the terminal. `send` delivers a command (to the inbox file or straight to the bus);
 * with `input`, lines typed on stdin become commands. In a terminal a status line stays at the bottom.
 * Resolves when the run ends.
 */
export function watch(p: { runDir: string; send?: (c: Command) => void; input: boolean; color: boolean; subscribe?: (fn: (e: LiveEvent) => void) => () => void; level?: Level; stage?: string }) {
  const st = styles(p.color);
  let view = emptyView(p.level);
  // Edge: the terminal. The status line is the last line, without a newline: erased before anything else is written
  const bar = !!process.stdout.isTTY;
  let drawn = false;
  let atLineStart = true;
  let wrote = 0;
  let readings: Reading[] = [];
  let readAt = 0;
  return new Promise<string>((resolve) => {
    let ended: string | undefined;
    let stopFollow: () => void = () => {};
    let timer: ReturnType<typeof setInterval> | undefined;
    // with a status line, readline keeps what is typed and the status line shows it
    const quietOut = new Writable({ write: (_chunk, _encoding, done) => done() });
    const rl = p.input && p.send ? createInterface({ input: process.stdin, ...(bar ? { output: quietOut, terminal: true } : {}) }) : undefined;
    const clear = () => {
      if (drawn) process.stdout.write("\r\x1b[2K");
      drawn = false;
    };
    const draw = () => {
      if (!bar || ended !== undefined || !view.live.run) return;
      const typed = rl?.line ?? "";
      if (!atLineStart) {
        // streaming text keeps its line until it pauses, or something is typed
        if (!typed && Date.now() - wrote < 1000) return;
        process.stdout.write("\n");
        atLineStart = true;
        view = { ...view, inText: false };
      }
      const now = Date.now();
      if (now - readAt >= LIMITS_EVERY) [readings, readAt] = [latestLimits(dirname(p.runDir)), now];
      clear();
      process.stdout.write(st.dim(barLine(liveStatus(view, readings, now), typed, process.stdout.columns || 80)));
      drawn = true;
    };
    const write = (text: string) => {
      clear();
      process.stdout.write(text);
      atLineStart = text.endsWith("\n");
      wrote = Date.now();
      if (atLineStart) draw();
    };
    // a command's answer starts on its own line
    const answer = (text: string) => {
      write(`${atLineStart ? "" : "\n"}${text}`);
      view = { ...view, inText: false };
    };
    const finish = () => {
      stopFollow();
      clearInterval(timer);
      rl?.close();
      resolve(ended!);
    };
    const onEvent = (e: LiveEvent) => {
      if (ended !== undefined || (p.stage !== undefined && !ofStage(e, p.stage))) return;
      const [next, text] = render(view, e, st);
      view = next;
      if (e.e === "run.end") {
        clear();
        ended = e.status;
      }
      if (text) write(text);
      if (ended !== undefined) finish();
    };
    stopFollow = p.subscribe ? p.subscribe(onEvent) : followRun(p.runDir, onEvent);
    if (ended !== undefined) return stopFollow(); // a run that had ended was replayed at once
    if (bar) timer = setInterval(draw, 1000);
    if (rl && bar) process.stdin.on("keypress", () => ended === undefined && setImmediate(draw));
    rl?.on("SIGINT", () => {
      clear();
      rl.close(); // back to the terminal's own mode
      process.kill(process.pid, "SIGINT");
    });
    rl?.on("line", (line) => {
      const i = parseInput(line);
      if (i.c === "error") return answer(st.red(`  ${i.message}\n`));
      if (i.c === "help") return answer(`${helpText()}${DETAIL_HELP}`);
      if (i.c === "status") return answer(`  ${statusLine(view.live)}\n  ${liveStatus(view, latestLimits(dirname(p.runDir)), Date.now())}\n`);
      if (i.c === "stats") return answer(renderStats(withClock(view.stats, Date.now())).replace(/^/gm, "  "));
      if (i.c === "todos") return answer(renderTodos(todoLists(view.trace.steps.flatMap((s) => (s.type === "jig" ? [s.event] : [])))).replace(/^(?=.)/gm, "  "));
      if (i.c === "subagents") return answer(renderSubagents(view.subagents).replace(/^(?=.)/gm, "  "));
      if (i.c === "detail") {
        const [next, text] = setDetail({ ...view, inText: view.inText && !atLineStart }, i.level, st);
        answer(st.dim(`  detail: ${i.level}\n`));
        view = next;
        return text ? write(text.replace(/^\n/, "")) : undefined;
      }
      p.send!(i);
    });
  });
}
