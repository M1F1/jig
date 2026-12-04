// Live view and control of a run: one core, several adapters (terminal: `jig watch` / `jig steer`;
// editors: `jig acp`). Every adapter reads the same events and sends the same commands, parsed by
// the same function, so `/stop` means the same thing in a terminal and in Zed.
//
// Events carry content (agent text, tool calls, diffs, your messages). They stay on this machine,
// in the run directory next to run.json, and never reach telemetry: telemetry only counts
// interventions. Commands from other processes arrive through an append-only inbox file.
import { appendFileSync, closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SubagentRecord } from "./subagents.ts";
import type { Todo } from "./todos.ts";
import { type Level, type TraceMode, condense, goesToTrace, isCondensed, isLevel, mergeTrace } from "./trace-format.ts";

/** A comment of a review's verdict. */
export type ReviewComment = { file?: string; line?: number; text: string };

/** How an agent stage's visit got its session. */
export type SessionStart = "fresh" | "resumed" | "fresh_fallback";

export type FileDiff = { path: string; oldText: string | null; newText: string | null; added: number; deleted: number };
export type MessageKind = "tell" | "ask" | "answer";
export type Waiting = "message" | "approval" | "reason";
/** A file a stage created (A), modified (M), deleted (D) or renamed (R), with line counts. */
export type FileChange = { path: string; status: string; added: number; deleted: number };

/**
 * The live contract's version (docs/LIVE.md). Adding events or optional fields keeps it; renaming,
 * removing or changing the meaning of a field bumps it. Readers ignore events and fields they do not know.
 */
export const LIVE_VERSION = 1;

/** What happens in a run, as the adapters see it. `update` is an ACP session/update: as the harness sent it, or condensed (trace.ts). */
export type LiveEvent = { ts?: number; v?: number } & (
  // base: the commit the run started from; bfp: its behaviour fingerprint (both absent in older logs)
  // origin: a run on a snapshot, the real path of the repo it came from. bench: the benchmark the run belongs to.
  // from `policy` on: a run under a company policy (docs/specs/recommend.md). `override` is a person's reason: local only
  | { e: "run.start"; run: string; task: string; task_id?: string; variant: string; topo: string; stages: { id: string; harness: string }[]; project: string; origin?: string; bench?: string; base?: string; bfp?: string; policy?: string; zone?: string; kind?: string; recommended?: { factory: string; variant: string }; followed?: boolean; override?: string; trace?: TraceMode; lock?: string; lock_ok?: boolean; context_commit?: string } // context_commit: the commit of the project workspace the run's stages read (docs/specs/context.md); trace: whether the full trace stays after the run (absent in older logs, which hold full updates)
  | { e: "stage.start"; stage: string; visit: number; harness: string; tools?: string[]; model?: string; model_name?: string; billing?: string; session?: SessionStart } // session: agent stages only; billing: subscription or api; tools: what the jig MCP proxy exposes; model: the agent's model id, model_name its display name
  | { e: "turn"; stage: string; visit: number; round: number; ms: number; stop: string; tokens_in?: number; tokens_out?: number; tokens_total?: number; tokens_cached?: number; context_used?: number; context_size?: number; cost?: number; changes?: FileChange[] } // changes: the files this turn changed in the worktree
  // written by the jig MCP proxy (another process): every call the agent made through it
  | { e: "tool"; src: "proxy"; stage: string; visit: number; server: string; tool: string; status: string; ms: number; bytes: number; findings?: number; calls: number; budget?: number; args?: string; summary?: string }
  // written by the jig MCP proxy: a message between the agents of a swarm (`stage` is the sender). The text is content: local only
  | { e: "message"; src?: "proxy"; stage: string; visit: number; to: string; kind: MessageKind; id: number; reply_to?: number; text: string }
  | { e: "swarm.start"; stage: string; visit: number; parallel: number; agents: { id: string; subtask: string; role: string; harness: string; model?: string; task: string; files?: string[] }[] }
  | { e: "swarm.end"; stage: string; visit: number; merged: string[]; conflicts: string[]; failed: string[]; branch: string }
  | { e: "upstream"; src: "proxy"; stage: string; visit: number; server: string; status: string; tools_exposed: number; tools_total: number; ms: number }
  // n: the update's number in the run, the same in live.ndjson (condensed) and trace.ndjson (full)
  // sub: a subagent's update (docs/specs/subagents.md), by its id; via "acp": from the harness's updates, not its transcript
  | { e: "agent"; stage: string; visit: number; update: any; n?: number; sub?: string; via?: "acp" }
  // an agent the harness started inside a stage: when it starts and changes. `description` is content: local only
  | ({ e: "subagent"; stage: string; visit: number } & SubagentRecord)
  | { e: "prompt"; stage: string; visit: number; round: number; text: string; why: "task" | "gates" | "notes" | "message" }
  | { e: "gate"; stage: string; visit: number; round: number; slot: string; plugin: string; visibility: string; role?: string; status: string; findings: number; text?: string; metrics?: Record<string, number> }
  // one sample of a judge check: its scores (1..5) and reasons. The reasons are content: local only
  | { e: "judge"; stage: string; visit: number; slot: string; sample: number; scores: Record<string, number>; reasons: Record<string, string>; model?: string; model_configured?: boolean }
  // a review stage's verdict, and the note a stage leaves the next one. The texts are content: local only
  | { e: "verdict"; stage: string; visit: number; approve: boolean; summary?: string; comments: ReviewComment[] }
  | { e: "handoff"; stage: string; visit: number; text: string }
  // a stage visit with lessons on (docs/specs/lessons.md): the pool's size and the runs shown in the prompt
  | { e: "lessons"; stage: string; visit: number; mode: "tools" | "prompt"; pool: number; shown: string[] }
  // a stage with a stack (docs/specs/stacks.md): up before the agent, down after its gates. `error` is content: local only
  | { e: "stack.up"; stage: string; visit: number; stack: string; services: string[]; ms: number; ok: boolean; error?: string }
  | { e: "stack.down"; stage: string; visit: number; ms: number }
  // a visit's tokens so far (docs/specs/live-progress.md), cumulative; `exact`: from the harness's transcript, else an estimate
  | { e: "usage"; stage: string; visit: number; in: number; out: number; cache_read: number; cache_write: number; calls: number; subagent_calls?: number; exact: boolean; note?: string }
  // a turn's live totals differ from the harness's reported ones by more than 2%: numbers only
  | { e: "usage.drift"; stage: string; visit: number; round: number; live: Record<string, number>; reported: Record<string, number> }
  // the agent's todo list, when it changes. The texts are content: local only
  | { e: "todos"; stage: string; visit: number; items: Todo[] }
  | { e: "permission";stage: string; visit: number; key: string; allow: boolean; subject?: string }
  | { e: "steer"; stage?: string; text: string; via: "injected" | "queued" | "resumed" | "answer"; from?: string } // from: a team message from that agent (else: a person)
  | { e: "waiting"; stage: string; for: Waiting; question?: string; diff?: FileDiff[] }
  | { e: "answer"; stage: string; approve: boolean; text?: string }
  | { e: "stage.end"; stage: string; visit: number; status: string; next: string; rounds: number; tokens: number; ms: number; files: number; added: number; deleted: number; branch: string; changes?: FileChange[]; models?: string[] } // models: the ids the harness reported for this visit
  // changes: the run's final diff (its start commit → its last commit), a rename as a delete and an add
  | { e: "run.end"; run: string; status: string; ms: number; tokens: number; branch?: string; changes?: FileChange[]; models?: string[] } // models: the distinct ids of the run's agents and judges
);

export type Command =
  | { c: "steer"; text: string } // a message for the agent: mid-turn where the harness supports it, otherwise after the turn
  | { c: "pause" } // cancel the agent's current turn and wait for a message
  | { c: "interrupt"; text: string } // pause, then continue with this message
  | { c: "stop" } // end the run; worktrees and branches stay
  | { c: "approve"; text?: string } // a human stage: accept (with an optional note for the next stage)
  | { c: "reject"; text?: string }; // a human stage: request changes (the reason goes to the next stage)

/** The commands every adapter offers (the ACP adapter announces them as slash commands). */
export const COMMANDS: { name: string; hint?: string; description: string }[] = [
  { name: "interrupt", hint: "message", description: "Stop the agent's current turn and continue with this message (also: !message)" },
  { name: "pause", description: "Stop the agent's current turn and wait for your message" },
  { name: "approve", hint: "optional note", description: "Accept at a human stage; the note goes to the next stage" },
  { name: "reject", hint: "what should change", description: "Request changes at a human stage" },
  { name: "stop", description: "End the run (worktrees and branches stay)" },
  { name: "status", description: "Where the run is now" },
  { name: "stats", description: "Tokens, tools and files per stage so far" },
  { name: "todos", description: "The agents' todo lists" },
  { name: "subagents", description: "The agents the harness started inside a stage" },
  { name: "help", description: "List the commands" },
];

export type Input = Command | { c: "detail"; level: Level } | { c: "status" } | { c: "stats" } | { c: "todos" } | { c: "subagents" } | { c: "help" } | { c: "error"; message: string };

/** Pure: what a line typed by a person means. Plain text is a message for the agent. */
export function parseInput(line: string): Input {
  const t = line.trim();
  if (!t) return { c: "error", message: "empty message" };
  if (t.startsWith("!")) return t.slice(1).trim() ? { c: "interrupt", text: t.slice(1).trim() } : { c: "pause" };
  if (!t.startsWith("/")) return { c: "steer", text: t };
  const [, name, rest = ""] = /^\/(\S+)\s*([\s\S]*)$/.exec(t) ?? [];
  const arg = rest.trim();
  switch (name) {
    case "interrupt":
      return arg ? { c: "interrupt", text: arg } : { c: "pause" };
    case "pause":
    case "stop":
    case "status":
    case "stats":
    case "todos":
    case "subagents":
    case "help":
      return { c: name };
    case "detail": // the viewer's own command (`jig watch`): never sent to the agent
      return isLevel(arg) ? { c: "detail", level: arg } : { c: "error", message: "usage: /detail status|steps|full|raw" };
    case "approve":
      return arg ? { c: "approve", text: arg } : { c: "approve" };
    case "reject":
      return arg ? { c: "reject", text: arg } : { c: "reject" };
    default:
      return { c: "error", message: `unknown command /${name} (try /help)` };
  }
}

const firstLine = (s: string, n: number) => {
  const line = s.trim().split("\n")[0] ?? "";
  return line.length > n ? `${line.slice(0, n - 1)}…` : line;
};

/** Pure: one line for a message between agents: `build/api → build/ui  ask #3: ...`. */
export const messageLine = (e: Extract<LiveEvent, { e: "message" }>) =>
  `${e.stage} → ${e.to}  ${e.kind} #${e.id}${e.reply_to !== undefined ? ` (to #${e.reply_to})` : ""}: ${firstLine(e.text, 100)}`;

/** Pure: one line for a judge's sample: `judge verification.review #1: scope 4 · tests 2`. */
export const judgeLine = (e: Extract<LiveEvent, { e: "judge" }>) =>
  `judge ${e.slot} #${e.sample}: ${Object.entries(e.scores).map(([name, s]) => `${name} ${s}`).join(" · ")}`;

/** Pure: one line for a review's verdict: `✗ review: changes requested · 2 comment(s)`. */
export const verdictLine = (e: Extract<LiveEvent, { e: "verdict" }>) =>
  `${e.approve ? "✓" : "✗"} ${e.stage}: ${e.approve ? "approved" : "changes requested"} · ${e.comments.length} comment(s)`;

/** Pure: one line for a handoff note: its first line. */
export const handoffLine = (e: Extract<LiveEvent, { e: "handoff" }>) => `note from ${e.stage}: ${firstLine(e.text, 100)}`;

/** Pure: a run's state, reduced from its events (for /status and the adapters). */
export type LiveState = { run?: string; stage?: string; visit?: number; waiting?: Waiting; ended?: string; stages: Record<string, string> };
export const reduceState = (s: LiveState, e: LiveEvent): LiveState => {
  switch (e.e) {
    case "run.start":
      return { ...s, run: e.run, stages: Object.fromEntries(e.stages.map((x) => [x.id, "pending"])) };
    case "stage.start":
      return { ...s, stage: e.stage, visit: e.visit, waiting: undefined, stages: { ...s.stages, [e.stage]: "running" } };
    case "waiting":
      return { ...s, waiting: e.for };
    case "steer":
    case "answer":
    case "prompt":
      return { ...s, waiting: undefined };
    case "stage.end":
      return { ...s, waiting: undefined, stages: { ...s.stages, [e.stage]: e.status } };
    case "run.end":
      return { ...s, waiting: undefined, stage: undefined, ended: e.status };
    default:
      return s;
  }
};

export const statusLine = (s: LiveState) =>
  s.ended
    ? `run ${s.run}: ${s.ended}`
    : `run ${s.run ?? "?"}: ${Object.entries(s.stages).map(([id, st]) => `${id}=${st}`).join(" ")}${s.waiting ? `  (waiting for ${s.waiting === "message" ? "your message" : s.waiting === "approval" ? "/approve or /reject" : "what should change"})` : ""}`;

// ---------- the bus ----------

export type Live = {
  emit: (e: LiveEvent) => void;
  subscribe: (fn: (e: LiveEvent) => void) => () => void;
  /** Commands from any adapter, in this process or another one (through the inbox file). */
  onCommand: (fn: (c: Command) => void) => () => void;
  send: (c: Command) => void;
  close: () => void;
};

export const liveFile = (runDir: string) => join(runDir, "live.ndjson");
export const inboxFile = (runDir: string) => join(runDir, "inbox.ndjson");

/** The full agent updates of a run (docs/LIVE.md): there while it runs, and afterwards with `trace: keep`. */
export const traceFile = (runDir: string) => join(runDir, "trace.ndjson");

/** Read the lines appended to an open file since `offset`. */
const readOpen = (fd: number, offset: number): { lines: string[]; offset: number } => {
  const size = fstatSync(fd).size;
  if (size <= offset) return { lines: [], offset };
  const buf = Buffer.alloc(size - offset);
  readSync(fd, buf, 0, buf.length, offset);
  const text = buf.toString("utf8");
  const end = text.lastIndexOf("\n") + 1; // only complete lines
  return { lines: text.slice(0, end).split("\n").filter(Boolean), offset: offset + Buffer.byteLength(text.slice(0, end)) };
};

/** Read the lines appended to a file since `offset`. */
const readFrom = (file: string, offset: number): { lines: string[]; offset: number } => {
  if (!existsSync(file)) return { lines: [], offset };
  const fd = openSync(file, "r");
  try {
    return readOpen(fd, offset);
  } finally {
    closeSync(fd);
  }
};

const parse = <T>(l: string): T[] => {
  try {
    return [JSON.parse(l) as T];
  } catch {
    return [];
  }
};

/** Follow a file: call `fn` for every complete JSON line, now and as lines are appended. */
export function follow<T>(file: string, fn: (x: T) => void, opts: { from?: "start" | "end"; everyMs?: number; flushOnStop?: boolean } = {}) {
  let offset = opts.from === "end" && existsSync(file) ? statSync(file).size : 0;
  const tick = () => {
    const r = readFrom(file, offset);
    offset = r.offset;
    r.lines.flatMap((l) => parse<T>(l)).forEach(fn);
  };
  tick();
  const timer = setInterval(tick, opts.everyMs ?? 150);
  return () => {
    clearInterval(timer);
    if (opts.flushOnStop) tick(); // lines appended since the last tick
  };
}

/**
 * The bus of one run: events are appended to live.ndjson, commands are read from inbox.ndjson. An
 * agent update goes in full to trace.ndjson and condensed to live.ndjson; subscribers get it in full.
 * The trace file is deleted when the bus closes, unless `keepTrace`.
 */
export function createLive(runDir: string, opts: { keepTrace?: boolean } = {}): Live {
  let updates = 0;
  const subs = new Set<(e: LiveEvent) => void>();
  const handlers = new Set<(c: Command) => void>();
  writeFileSync(inboxFile(runDir), "", { flag: "a" });
  // commands sent before this run started (an old inbox) are not replayed
  const stop = follow<Command>(inboxFile(runDir), (c) => handlers.forEach((h) => h(c)), { from: "end", everyMs: 100 });
  // events other processes append (the MCP proxy) reach this process's subscribers too
  const stopForeign = follow<LiveEvent>(liveFile(runDir), (e) => "src" in e && subs.forEach((f) => f(e)), { from: "end", everyMs: 150, flushOnStop: true });
  return {
    emit: (e) => {
      const stamped = { v: LIVE_VERSION, ts: Date.now(), ...e } as LiveEvent;
      const traced = stamped.e === "agent" && goesToTrace(stamped) ? { ...stamped, n: ++updates } : undefined;
      const ev: LiveEvent = traced ?? stamped;
      // the full line first: a reader that sees the condensed one finds it
      if (traced) appendFileSync(traceFile(runDir), `${JSON.stringify(ev)}\n`);
      appendFileSync(liveFile(runDir), `${JSON.stringify(traced ? { ...traced, update: condense(traced.update) } : ev)}\n`);
      subs.forEach((f) => f(ev));
    },
    subscribe: (fn) => {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    onCommand: (fn) => {
      handlers.add(fn);
      return () => handlers.delete(fn);
    },
    send: (c) => sendCommand(runDir, c),
    close: () => {
      stop();
      stopForeign();
      if (!opts.keepTrace) rmSync(traceFile(runDir), { force: true });
      subs.clear();
      handlers.clear();
    },
  };
}

export const sendCommand = (runDir: string, c: Command) => appendFileSync(inboxFile(runDir), `${JSON.stringify(c)}\n`);

/** Edge: the events in a live log file (complete lines only). */
export const readLiveFile = (file: string): LiveEvent[] =>
  existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((l) => parse<LiveEvent>(l)) : [];

export const readLive = (runDir: string): LiveEvent[] => readLiveFile(liveFile(runDir));

/** Edge: a run's events with the full agent updates, where its trace is there. */
export const readRun = (runDir: string): LiveEvent[] => {
  const live = readLive(runDir); // read first: the trace holds at least what these lines condense
  return mergeTrace(live, readLiveFile(traceFile(runDir)));
};

/**
 * Edge: follow a run's events, with the full agent updates where its trace is there. The trace file
 * stays open once seen, so what was written before it was deleted can still be read.
 */
export function followRun(runDir: string, fn: (e: LiveEvent) => void, opts: { everyMs?: number } = {}) {
  const full = new Map<number, LiveEvent>();
  let fd: number | undefined;
  let offset = 0;
  const pull = () => {
    if (fd === undefined) {
      if (!existsSync(traceFile(runDir))) return;
      fd = openSync(traceFile(runDir), "r");
    }
    const r = readOpen(fd, offset);
    offset = r.offset;
    r.lines.flatMap((l) => parse<LiveEvent>(l)).forEach((e) => e.e === "agent" && e.n !== undefined && full.set(e.n, e));
  };
  const stop = follow<LiveEvent>(
    liveFile(runDir),
    (e) => {
      if (e.e !== "agent" || e.n === undefined || !isCondensed(e)) return fn(e);
      if (!full.has(e.n)) pull();
      const whole = full.get(e.n);
      full.delete(e.n);
      fn(whole ?? e);
    },
    opts,
  );
  return () => {
    stop();
    if (fd !== undefined) closeSync(fd);
    fd = undefined;
  };
}

/** The most recently started run that has a live log (for `jig watch` / `jig steer last`). */
export function latestRun(runsDir: string): string | undefined {
  if (!existsSync(runsDir)) return undefined;
  return readdirSync(runsDir)
    .filter((r) => existsSync(liveFile(join(runsDir, r))))
    .map((r) => ({ r, t: statSync(liveFile(join(runsDir, r))).birthtimeMs }))
    .sort((a, b) => b.t - a.t)[0]?.r;
}

/** Pure: added/deleted line counts between two texts (a multiset diff, enough for a summary). */
export function lineCounts(oldText: string | null, newText: string | null) {
  const count = (t: string | null) => (t ?? "").split("\n").filter((l, i, a) => l || i < a.length - 1).reduce((m, l) => m.set(l, (m.get(l) ?? 0) + 1), new Map<string, number>());
  const a = count(oldText);
  const b = count(newText);
  const minus = (x: Map<string, number>, y: Map<string, number>) => [...x].reduce((n, [l, c]) => n + Math.max(0, c - (y.get(l) ?? 0)), 0);
  return { added: minus(b, a), deleted: minus(a, b) };
}
