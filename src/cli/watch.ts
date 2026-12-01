// Terminal adapter: `jig watch` renders a run's live events, and the line you type goes back as a
// command (the same parser as in the editor adapter). Rendering is a pure reduction:
// (state, event) → (state, text).
import { createInterface } from "node:readline";
import { COMMANDS, type Command, type LiveEvent, type LiveState, follow, handoffLine, judgeLine, liveFile, messageLine, parseInput, reduceState, statusLine, verdictLine } from "@jig/contracts/live.ts";
import { type RunStats, emptyStats, k, reduceStats, renderStats, secs, toolsLine } from "@jig/contracts/stats.ts";

type Style = { dim: (s: string) => string; bold: (s: string) => string; red: (s: string) => string; green: (s: string) => string; yellow: (s: string) => string; cyan: (s: string) => string };
const ansi = (code: string) => (s: string) => `\x1b[${code}m${s}\x1b[0m`;
export const styles = (color: boolean): Style =>
  color
    ? { dim: ansi("2"), bold: ansi("1"), red: ansi("31"), green: ansi("32"), yellow: ansi("33"), cyan: ansi("36") }
    : { dim: (s) => s, bold: (s) => s, red: (s) => s, green: (s) => s, yellow: (s) => s, cyan: (s) => s };

export type View = {
  live: LiveState; stats: RunStats; inText: boolean; thought: number; tools: Record<string, string>; plan: string; jigTools: string[];
  swarm?: string; // a swarm is running: lines are labelled with the agent they come from
  focus?: string; // the stage the last printed line came from
};
export const emptyView = (): View => ({ live: { stages: {} }, stats: emptyStats(), inText: false, thought: 0, tools: {}, plan: "", jigTools: [] });

const ICON: Record<string, string> = { read: "▸", search: "⌕", edit: "✎", delete: "✗", move: "↦", execute: "$", fetch: "⇣", think: "…", other: "•" };
const first = (s: string, n: number) => {
  const line = s.trim().split("\n")[0] ?? "";
  return line.length > n ? `${line.slice(0, n - 1)}…` : line;
};
const bytes = (n: number) => (n >= 1024 ? `${(n / 1024).toFixed(1)}kB` : `${n}B`);

/** Pure: one event → the text to print. While a swarm runs, a line from another agent than the last one gets a label. */
export function render(v: View, e: LiveEvent, st: Style): [View, string] {
  const stage = "stage" in e && typeof e.stage === "string" ? e.stage : undefined;
  const switching = !!v.swarm && !!stage && stage !== v.focus && e.e !== "stage.start" && e.e !== "swarm.start";
  const [next, text] = renderOne(switching ? { ...v, inText: false } : v, e, st);
  if (!text) return [next, text];
  if (!switching) return [{ ...next, focus: stage ?? next.focus }, text];
  return [{ ...next, focus: stage }, `${v.inText ? "\n" : ""}${st.cyan(`  ┆ ${stage}`)}\n${text}`];
}

function renderOne(v: View, e: LiveEvent, st: Style): [View, string] {
  const live = reduceState(v.live, e);
  const stats = reduceStats(v.stats, e);
  // leaving streamed agent text: end the line first
  const nl = v.inText && !(e.e === "agent" && e.update?.sessionUpdate === "agent_message_chunk") ? "\n" : "";
  const out = (s: string, more: Partial<View> = {}): [View, string] => [{ ...v, live, stats, inText: false, ...more }, nl + s];
  const quiet = (more: Partial<View> = {}): [View, string] => [{ ...v, live, stats, ...more }, ""];
  switch (e.e) {
    case "run.start":
      return out(`${st.bold(`jig run ${e.run}`)}  ${st.dim(`${e.variant} · topo ${e.topo} · ${e.stages.map((s) => s.id).join(" → ")}`)}\n${st.dim(`task: ${first(e.task, 100)}`)}\n`);
    case "stage.start":
      return out(`\n${st.cyan(st.bold(`── ${e.stage}${e.visit > 1 ? ` (visit ${e.visit})` : ""} · ${e.harness}${e.session === "resumed" ? " · resumed" : e.session === "fresh_fallback" ? " · fresh (could not resume)" : ""} `))}${st.cyan("─".repeat(20))}\n${e.tools?.length ? st.dim(`  jig tools: ${e.tools.join(", ")}\n`) : ""}`, { tools: {}, plan: "", jigTools: e.tools ?? [] });
    case "turn":
      return out(st.dim(`  ⏱ round ${e.round}: ${secs(e.ms)} · ${k(e.tokens_total ?? (e.tokens_in ?? 0) + (e.tokens_out ?? 0))} tokens${e.tokens_in || e.tokens_out ? ` (${k(e.tokens_in ?? 0)} in / ${k(e.tokens_out ?? 0)} out)` : ""}${e.context_used ? ` · context ${k(e.context_used)}${e.context_size ? `/${k(e.context_size)}` : ""}` : ""} · ${e.stop}\n`));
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
    case "prompt":
      if (e.why === "task") return out(st.dim(`  → task sent (${k(e.text.length)} chars)\n`));
      return out(`  ${st.yellow("↩")} ${st.dim(e.why === "gates" ? "jig → agent: gate feedback" : e.why === "notes" ? "jig → agent: your notes" : "jig → agent: your message")}  ${st.dim(first(e.text, 80))}\n`);
    case "agent": {
      const u = e.update ?? {};
      switch (u.sessionUpdate) {
        case "agent_message_chunk":
          return typeof u.content?.text === "string" ? [{ ...v, live, stats, inText: true, thought: 0 }, `${nl}${v.inText ? "" : "  "}${u.content.text.replaceAll("\n", "\n  ")}`] : quiet();
        case "agent_thought_chunk": {
          // thoughts: one dim line per thought, not the stream
          if (v.thought > 0) return quiet({ thought: v.thought + 1 });
          return out(st.dim(`  💭 ${first(u.content?.text ?? "", 100)}\n`), { thought: 1 });
        }
        case "tool_call": {
          const title = u.title ?? u.kind ?? "tool";
          // calls to jig's own MCP tools are shown by the proxy, with more detail
          if (v.jigTools.some((t) => title.includes(t))) return quiet({ tools: { ...v.tools, [u.toolCallId]: title }, thought: 0 });
          return out(`  ${ICON[u.kind ?? "other"] ?? "•"} ${title}\n`, { tools: { ...v.tools, [u.toolCallId]: title }, thought: 0 });
        }
        case "tool_call_update":
          return u.status === "failed" ? out(`  ${st.red("✗")} ${st.dim(`failed: ${v.tools[u.toolCallId] ?? u.title ?? "tool"}`)}\n`) : quiet();
        case "plan": {
          const plan = (u.entries ?? []).map((x: { content: string; status: string }) => `${x.status === "completed" ? "☑" : x.status === "in_progress" ? "▣" : "☐"} ${first(x.content, 40)}`).join("  ");
          return plan && plan !== v.plan ? out(st.dim(`  ${plan}\n`), { plan }) : quiet();
        }
        default:
          return quiet();
      }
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
      const x = stats.stages.find((s) => s.key === `${e.stage}.${e.visit}`);
      const tools = x ? toolsLine(x) : "";
      const files = (e.changes ?? []).map((c) => `${c.status} ${c.path} ${st.green(`+${c.added}`)} ${st.red(`-${c.deleted}`)}`).join(st.dim(", "));
      return out(`${st.cyan("──")} ${e.stage}: ${ok ? st.green(e.status) : st.red(e.status)} ${st.dim(line)}${e.next !== "end" ? `  → ${e.next}` : ""}\n${tools ? st.dim(`   tools: ${tools}\n`) : ""}${files ? `   ${st.dim("files:")} ${files}\n` : ""}`);
    }
    case "run.end":
      return out(`\n${st.bold(`■ ${e.status === "pass" ? st.green(e.status) : st.red(e.status)}`)} ${st.dim(`· ${secs(e.ms)} · ${k(e.tokens)} tokens`)}\n\n${renderStats(stats).replace(/^/gm, "  ")}`);
    default:
      return quiet();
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
      if (i.c === "stats") return process.stdout.write(renderStats(view.stats).replace(/^/gm, "  "));
      p.send!(i);
    });
  });
}
