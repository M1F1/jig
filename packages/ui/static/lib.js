// Pure display helpers for the jig UI. No DOM here, so tests can import them.

export const k = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(Math.round(n)));
export const secs = (ms) => (ms < 60000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60000)}m${String(Math.round((ms % 60000) / 1000)).padStart(2, "0")}s`);
export const usd = (n) => (n ? `$${n < 1 ? n.toFixed(4) : n.toFixed(2)}` : "–");
export const first = (s, n) => {
  const line = String(s ?? "").trim().split("\n")[0] ?? "";
  return line.length > n ? `${line.slice(0, n - 1)}…` : line;
};

/** A cell of the comparison table as text. */
export const cell = (key, v) => {
  if (v === undefined || v === null || v === "") return "–";
  if (key === "ms") return secs(v);
  if (key === "tokens") return k(v);
  if (key === "cost") return usd(v);
  return String(v);
};

/** CSS class for a status. */
export const tone = (status) =>
  status === "pass" ? "ok" : status === "running" ? "live" : status === "pending" || status === "empty" ? "idle" : status === "stopped" ? "warn" : "bad";

export const ago = (ts, now = Date.now()) => {
  if (!ts) return "–";
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(ts).toISOString().slice(0, 10);
};

/** The runs table, filtered. `f` holds a value per filter; empty means any. */
export const filterRuns = (runs, f) =>
  runs.filter(
    (r) =>
      (!f.factory || r.factory === f.factory) &&
      (!f.topo || r.topo === f.topo) &&
      (!f.variant || r.variant === f.variant) &&
      (!f.status || r.status === f.status) &&
      (!f.model || r.stages.some((s) => s.model === f.model)) &&
      (!f.task || `${r.task_id} ${r.task}`.toLowerCase().includes(f.task.toLowerCase())),
  );

/** The distinct values of a column, for a filter's options. */
export const distinct = (runs, get) => [...new Set(runs.flatMap((r) => [].concat(get(r))).filter(Boolean))].sort();

const ICON = { read: "▸", search: "⌕", edit: "✎", delete: "✗", move: "↦", execute: "$", fetch: "⇣", think: "…", other: "•" };

/**
 * One event as a line of the live feed, like `jig watch` prints it:
 * { kind, stage?, text, detail? } or null when the event is not shown.
 * kind: text (agent text, streamed), thought, tool, jig, gate, steer, message, stage, run, wait, warn.
 */
export function feedLine(e) {
  const stage = typeof e.stage === "string" ? e.stage : undefined;
  switch (e.e) {
    case "run.start":
      return { kind: "run", text: `run ${e.run} · ${e.variant} · topo ${e.topo}`, detail: first(e.task, 200) };
    case "stage.start":
      return { kind: "stage", stage, text: `${e.stage}${e.visit > 1 ? ` (visit ${e.visit})` : ""} · ${e.harness}${e.model ? ` · ${e.model}` : ""}` };
    case "swarm.start":
      return { kind: "stage", stage, text: `swarm ${e.stage}: ${e.agents.length} agent(s), ${e.parallel} at a time`, detail: e.agents.map((a) => `${a.id} · ${a.role} · ${first(a.task, 80)}`).join("\n") };
    case "swarm.end": {
      const parts = [e.merged.length && `merged ${e.merged.join(", ")}`, e.conflicts.length && `conflicts ${e.conflicts.join(", ")}`, e.failed.length && `failed ${e.failed.join(", ")}`].filter(Boolean);
      return { kind: "stage", stage, text: `${e.stage}: ${parts.join(" · ") || "nothing to merge"}` };
    }
    case "turn":
      return { kind: "turn", stage, text: `round ${e.round} · ${secs(e.ms)} · ${k(e.tokens_total ?? (e.tokens_in ?? 0) + (e.tokens_out ?? 0))} tokens` };
    case "tool": {
      const name = e.server === "check" ? `check:${e.tool}` : `${e.server}__${e.tool}`;
      const budget = e.budget !== undefined ? ` · ${Math.min(e.calls, e.budget)}/${e.budget}` : "";
      if (String(e.status).startsWith("denied")) return { kind: "warn", stage, text: `⛔ ${name} ${e.status}${budget}` };
      const result = e.server === "check" ? (e.findings ? `${e.findings} finding(s)` : e.summary === "error" ? "could not run" : "clean") : e.status;
      return { kind: "jig", stage, bad: e.status !== "ok" || !!e.findings, text: `⚙ ${name}${e.args ? ` ${first(e.args, 80)}` : ""}  ${result} · ${secs(e.ms)}${budget}` };
    }
    case "prompt":
      return e.why === "task" ? null : { kind: "steer", stage, text: `↩ jig → agent: ${e.why === "gates" ? "gate feedback" : e.why === "notes" ? "your notes" : "your message"}`, detail: first(e.text, 200) };
    case "agent": {
      const u = e.update ?? {};
      switch (u.sessionUpdate) {
        case "agent_message_chunk":
          return typeof u.content?.text === "string" ? { kind: "text", stage, text: u.content.text } : null;
        case "agent_thought_chunk":
          return { kind: "thought", stage, text: `… ${first(u.content?.text ?? "", 140)}` };
        case "tool_call":
          return { kind: "tool", stage, text: `${ICON[u.kind ?? "other"] ?? "•"} ${u.title ?? u.kind ?? "tool"}` };
        case "tool_call_update":
          return u.status === "failed" ? { kind: "warn", stage, text: `✗ failed: ${u.title ?? "tool"}` } : null;
        default:
          return null;
      }
    }
    case "permission":
      return e.allow ? null : { kind: "warn", stage, text: `⛔ ${e.key}${e.subject ? `  ${first(e.subject, 80)}` : ""}` };
    case "gate": {
      const ok = e.status === "pass" || e.status === "identity";
      return { kind: ok ? "gate" : "warn", stage, text: `${ok ? "✓" : e.status === "error" ? "!" : "✗"} gate ${e.slot} (${e.plugin}${e.visibility === "hidden" ? ", hidden" : ""})${ok ? "" : ` ${e.findings} finding(s)`}`, detail: !ok && e.text ? e.text.split("\n").slice(0, 6).join("\n") : undefined };
    }
    case "judge":
      return {
        kind: "gate", stage,
        text: `⚖ judge ${e.slot} #${e.sample}: ${Object.entries(e.scores).map(([name, s]) => `${name} ${s}`).join(" · ")}`,
        detail: Object.entries(e.reasons ?? {}).map(([name, why]) => `${name}: ${first(why, 300)}`).join("\n") || undefined,
      };
    case "verdict": {
      const at = (c) => (c.file ? `${c.file}${c.line ? `:${c.line}` : ""}: ` : c.line ? `line ${c.line}: ` : "");
      return {
        kind: e.approve ? "gate" : "warn", stage,
        text: `${e.approve ? "✓" : "✗"} ${e.stage}: ${e.approve ? "approved" : "changes requested"} · ${e.comments.length} comment(s)`,
        detail: [e.summary, ...e.comments.map((c) => `${at(c)}${c.text}`)].filter(Boolean).join("\n") || undefined,
      };
    }
    case "handoff":
      return { kind: "message", stage, text: `✎ note from ${e.stage}`, detail: first(e.text, 300) };
    case "steer":
      return { kind: e.from ? "message" : "steer", stage, text: `✉ ${e.from ? `${e.from} → ${stage}` : "you"}: ${first(e.text, 120)}`, detail: e.via === "injected" ? "delivered now" : e.via === "queued" ? "after this turn" : "continuing with it" };
    case "message":
      return { kind: "message", stage, text: `✉ ${e.stage} → ${e.to}  ${e.kind} #${e.id}${e.reply_to !== undefined ? ` (to #${e.reply_to})` : ""}: ${first(e.text, 140)}` };
    case "waiting":
      return {
        kind: "wait", stage,
        text: e.for === "message" ? "⏸ paused: send a message to continue (or /stop)" : e.for === "reason" ? "? what should change? type it below" : `? ${e.question ?? "approve?"}`,
        detail: (e.diff ?? []).map((d) => `${d.path} +${d.added} −${d.deleted}`).join("\n") || undefined,
      };
    case "answer":
      return { kind: "steer", stage, text: `${e.approve ? "✓ approved" : "↩ changes requested"}${e.text ? `: ${first(e.text, 100)}` : ""}` };
    case "stage.end":
      return { kind: "stage", stage, bad: e.status !== "pass", text: `${e.stage}: ${e.status} · ${e.rounds} round(s) · ${k(e.tokens)} tokens · ${secs(e.ms)}${e.files ? ` · ${e.files} file(s) +${e.added}/−${e.deleted}` : ""}${e.next !== "end" ? ` → ${e.next}` : ""}` };
    case "run.end":
      return { kind: "run", bad: e.status !== "pass", text: `■ ${e.status} · ${secs(e.ms)} · ${k(e.tokens)} tokens` };
    default:
      return null;
  }
}

/** What a waiting run needs from the person, from the events so far: "approval", "message", "reason" or undefined. */
export const waitingFor = (events) =>
  events.reduce((w, e) => (e.e === "waiting" ? e.for : ["steer", "answer", "prompt", "stage.start", "stage.end", "run.end"].includes(e.e) ? undefined : w), undefined);

/** Tools of a run by kind (the harness's own) and by jig tool, summed over its stages. */
export function toolTotals(stages) {
  const kinds = {};
  const jig = {};
  for (const s of stages) {
    for (const [name, n] of Object.entries(s.kinds)) kinds[name] = (kinds[name] ?? 0) + n;
    for (const [name, t] of Object.entries(s.jig)) {
      const j = (jig[name] ??= { calls: 0, failed: 0, denied: 0, findings: 0 });
      j.calls += t.calls;
      j.failed += t.failed;
      j.denied += t.denied;
      j.findings += t.findings;
      if (t.budget !== undefined) j.budget = t.budget;
    }
  }
  return { kinds, jig };
}
