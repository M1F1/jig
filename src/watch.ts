// Terminal adapter: `jig watch` renders a run's live events, and the line you type goes back as a
// command (the same parser as in the editor adapter). Rendering is a pure reduction:
// (state, event) → (state, text).
import { createInterface } from "node:readline";
import { COMMANDS, type Command, type LiveEvent, type LiveState, follow, liveFile, parseInput, reduceState, statusLine } from "./live.ts";

type Style = { dim: (s: string) => string; bold: (s: string) => string; red: (s: string) => string; green: (s: string) => string; yellow: (s: string) => string; cyan: (s: string) => string };
const ansi = (code: string) => (s: string) => `\x1b[${code}m${s}\x1b[0m`;
export const styles = (color: boolean): Style =>
  color
    ? { dim: ansi("2"), bold: ansi("1"), red: ansi("31"), green: ansi("32"), yellow: ansi("33"), cyan: ansi("36") }
    : { dim: (s) => s, bold: (s) => s, red: (s) => s, green: (s) => s, yellow: (s) => s, cyan: (s) => s };

export type View = { live: LiveState; inText: boolean; thought: number; tools: Record<string, string>; plan: string };
export const emptyView = (): View => ({ live: { stages: {} }, inText: false, thought: 0, tools: {}, plan: "" });

const ICON: Record<string, string> = { read: "▸", search: "⌕", edit: "✎", delete: "✗", move: "↦", execute: "$", fetch: "⇣", think: "…", other: "•" };
const first = (s: string, n: number) => {
  const line = s.trim().split("\n")[0] ?? "";
  return line.length > n ? `${line.slice(0, n - 1)}…` : line;
};
const secs = (ms: number) => (ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`);
const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n));

/** Pure: one event → the text to print. */
export function render(v: View, e: LiveEvent, st: Style): [View, string] {
  const live = reduceState(v.live, e);
  // leaving streamed agent text: end the line first
  const nl = v.inText && !(e.e === "agent" && e.update?.sessionUpdate === "agent_message_chunk") ? "\n" : "";
  const out = (s: string, more: Partial<View> = {}): [View, string] => [{ ...v, live, inText: false, ...more }, nl + s];
  switch (e.e) {
    case "run.start":
      return out(`${st.bold(`jig run ${e.run}`)}  ${st.dim(`${e.variant} · topo ${e.topo} · ${e.stages.map((s) => s.id).join(" → ")}`)}\n${st.dim(`task: ${first(e.task, 100)}`)}\n`);
    case "stage.start":
      return out(`\n${st.cyan(st.bold(`── ${e.stage}${e.visit > 1 ? ` (visit ${e.visit})` : ""} · ${e.harness} `))}${st.cyan("─".repeat(20))}\n`, { tools: {}, plan: "" });
    case "prompt":
      if (e.why === "task") return out(st.dim(`  → task sent (${k(e.text.length)} chars)\n`));
      return out(`  ${st.yellow("↩")} ${st.dim(e.why === "gates" ? "jig → agent: gate feedback" : e.why === "notes" ? "jig → agent: your notes" : "jig → agent: your message")}  ${st.dim(first(e.text, 80))}\n`);
    case "agent": {
      const u = e.update ?? {};
      switch (u.sessionUpdate) {
        case "agent_message_chunk":
          return typeof u.content?.text === "string" ? [{ ...v, live, inText: true, thought: 0 }, `${nl}${v.inText ? "" : "  "}${u.content.text.replaceAll("\n", "\n  ")}`] : [v, ""];
        case "agent_thought_chunk": {
          // thoughts: one dim line per thought, not the stream
          if (v.thought > 0) return [{ ...v, live, thought: v.thought + 1 }, ""];
          return out(st.dim(`  💭 ${first(u.content?.text ?? "", 100)}\n`), { thought: 1 });
        }
        case "tool_call": {
          const title = u.title ?? u.kind ?? "tool";
          return out(`  ${ICON[u.kind ?? "other"] ?? "•"} ${title}\n`, { tools: { ...v.tools, [u.toolCallId]: title }, thought: 0 });
        }
        case "tool_call_update":
          return u.status === "failed" ? out(`  ${st.red("✗")} ${st.dim(`failed: ${v.tools[u.toolCallId] ?? u.title ?? "tool"}`)}\n`) : [{ ...v, live }, ""];
        case "plan": {
          const plan = (u.entries ?? []).map((x: { content: string; status: string }) => `${x.status === "completed" ? "☑" : x.status === "in_progress" ? "▣" : "☐"} ${first(x.content, 40)}`).join("  ");
          return plan && plan !== v.plan ? out(st.dim(`  ${plan}\n`), { plan }) : [{ ...v, live }, ""];
        }
        default:
          return [{ ...v, live }, ""];
      }
    }
    case "permission":
      return e.allow ? [{ ...v, live }, ""] : out(`  ${st.red("⛔")} ${e.key}${e.subject ? st.dim(`  ${first(e.subject, 70)}`) : ""}\n`);
    case "gate": {
      const ok = e.status === "pass" || e.status === "identity";
      const mark = ok ? st.green("✓") : e.status === "error" ? st.yellow("!") : st.red("✗");
      const detail = e.text && !ok ? `\n${e.text.split("\n").slice(1, 4).map((l) => st.dim(`      ${first(l, 90)}`)).join("\n")}` : "";
      return out(`  ${mark} gate ${e.slot} ${st.dim(`(${e.plugin}${e.visibility === "hidden" ? ", hidden" : ""})`)}${ok ? "" : ` ${e.findings} finding(s)`}${detail}\n`);
    }
    case "steer":
      return out(`  ${st.yellow("✉")} you: ${first(e.text, 80)} ${st.dim(`(${e.via === "injected" ? "delivered now" : e.via === "queued" ? "after this turn" : "continuing with it"})`)}\n`);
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
      const stats = e.rounds ? `· ${e.rounds} round(s) · ${k(e.tokens)} tokens · ${secs(e.ms)}${e.files ? ` · ${e.files} file(s) +${e.added}/-${e.deleted}` : ""}` : `· ${secs(e.ms)}`;
      return out(`${st.cyan("──")} ${e.stage}: ${ok ? st.green(e.status) : st.red(e.status)} ${st.dim(stats)}${e.next !== "end" ? `  → ${e.next}` : ""}\n`);
    }
    case "run.end":
      return out(`\n${st.bold(`■ ${e.status === "pass" ? st.green(e.status) : st.red(e.status)}`)} ${st.dim(`· ${secs(e.ms)} · ${k(e.tokens)} tokens`)}${e.branch ? `\n  result: branch ${e.branch}  (git merge ${e.branch})` : ""}\n`);
  }
}

export const helpText = () => `${COMMANDS.map((c) => `  /${c.name}${c.hint ? ` <${c.hint}>` : ""}  ${c.description}`).join("\n")}\n  (plain text: a message for the agent)\n`;

/**
 * Follow a run in the terminal. `send` delivers a command (to the inbox file or straight to the bus);
 * with `input`, lines typed on stdin become commands. Resolves when the run ends.
 */
export function watch(p: { runDir: string; send?: (c: Command) => void; input: boolean; color: boolean; subscribe?: (fn: (e: LiveEvent) => void) => () => void }) {
  const st = styles(p.color);
  let view = emptyView();
  return new Promise<string>((resolve) => {
    let stopFollow: () => void = () => {};
    const rl = p.input && p.send ? createInterface({ input: process.stdin }) : undefined;
    const onEvent = (e: LiveEvent) => {
      const [next, text] = render(view, e, st);
      view = next;
      if (text) process.stdout.write(text);
      if (e.e === "run.end") {
        stopFollow();
        rl?.close();
        resolve(e.status);
      }
    };
    stopFollow = p.subscribe ? p.subscribe(onEvent) : follow<LiveEvent>(liveFile(p.runDir), onEvent);
    rl?.on("line", (line) => {
      const i = parseInput(line);
      if (i.c === "error") return process.stdout.write(st.red(`  ${i.message}\n`));
      if (i.c === "help") return process.stdout.write(helpText());
      if (i.c === "status") return process.stdout.write(`  ${statusLine(view.live)}\n`);
      p.send!(i);
    });
  });
}
