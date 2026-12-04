// The harness's subagents (docs/specs/subagents.md): agents a coding agent starts inside one stage.
// Reading Claude Code's meta files and transcript lines, following subagent tool calls, the tree and
// its formatting. Pure and without imports from Node: the kernel, `jig watch` and the browser run it.
// A subagent's description and conversation are content: they stay on this machine.
import { type Call, addCalls, completeLines, tokenAmount, transcriptUsage, usageTotal } from "./usage.ts";

export type SubagentStatus = "running" | "done" | "failed";

/** What a `subagent` live event says, besides its visit. `id` is the tool call that started it, where known. */
export type SubagentRecord = {
  id: string; parent?: string; tool_call?: string; type?: string; description?: string; model?: string; depth: number;
  status: SubagentStatus; ms?: number; in: number; out: number; cache_read: number; cache_write: number; calls: number;
};

export const DESCRIPTION_CUT = 200;
export const TYPE_CUT = 40;
export const TYPES_MOST = 16;
const SUBAGENT_TOOLS = new Set(["Agent", "Task", "task", "spawn_agent"]);

type Obj = Record<string, unknown>;
const record = (v: unknown): Obj | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : undefined);
const string = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const parsed = (text: string): Obj | undefined => {
  try {
    return record(JSON.parse(text));
  } catch {
    return undefined;
  }
};
const defined = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

// ---------- Claude Code's files ----------

export type Meta = { agentType?: string; description?: string; toolUseId?: string; spawnDepth?: number; model?: string; finished?: boolean };

/** Pure: `agent-<id>.meta.json`; unknown fields are ignored, and a file that does not parse is nothing. */
export function parseMeta(text: string): Meta | undefined {
  const x = parsed(text);
  if (!x) return undefined;
  return defined({
    agentType: string(x.agentType), description: string(x.description), toolUseId: string(x.toolUseId), model: string(x.model),
    spawnDepth: typeof x.spawnDepth === "number" ? x.spawnDepth : undefined,
    finished: typeof x.finished === "boolean" ? x.finished : undefined,
  });
}

/** Pure: the id of the agent a meta file's name is about. */
export const metaAgentId = (name: string) => /^agent-([\w-]+)\.meta\.json$/.exec(name)?.[1];

const KINDS: Record<string, string> = { Read: "read", NotebookRead: "read", Grep: "search", Glob: "search", Edit: "edit", Write: "edit", MultiEdit: "edit", NotebookEdit: "edit", Bash: "execute", WebFetch: "fetch", WebSearch: "fetch" };
const titleOf = (name: string, input: Obj | undefined) => {
  const about = [input?.command, input?.file_path, input?.path, input?.pattern, input?.description, input?.url, input?.query].map(string).find(Boolean);
  return about ? `${name} ${cut(about.split("\n")[0] ?? "", 120)}` : name;
};
const resultText = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.flatMap((c) => string(record(c)?.text) ?? []).join("\n") : "";

/** Pure: one line of a subagent's transcript as ACP session updates, in the shape of the main agent's. */
export function updatesOfLine(line: string): Obj[] {
  const x = parsed(line);
  const message = record(x?.message);
  if (!message || !Array.isArray(message.content) || (x?.type !== "assistant" && x?.type !== "user")) return [];
  const messageId = string(message.id);
  const chunk = (sessionUpdate: string, text: unknown): Obj[] => (string(text) ? [{ sessionUpdate, ...(messageId ? { messageId } : {}), content: { type: "text", text } }] : []);
  return message.content.flatMap((c): Obj[] => {
    const b = record(c);
    if (!b) return [];
    if (x.type === "user") {
      const id = string(b.tool_use_id);
      if (b.type !== "tool_result" || !id) return [];
      const text = resultText(b.content);
      return [{ sessionUpdate: "tool_call_update", toolCallId: id, status: b.is_error === true ? "failed" : "completed", ...(text ? { content: [{ type: "content", content: { type: "text", text } }] } : {}) }];
    }
    if (b.type === "text") return chunk("agent_message_chunk", b.text);
    if (b.type === "thinking") return chunk("agent_thought_chunk", b.thinking);
    const id = string(b.id);
    const name = string(b.name);
    if (b.type !== "tool_use" || !id || !name) return [];
    const input = record(b.input);
    return [{ sessionUpdate: "tool_call", toolCallId: id, title: titleOf(name, input), kind: KINDS[name] ?? "other", status: "pending", rawInput: input ?? {}, _meta: { claudeCode: { toolName: name } } }];
  });
}

// ---------- ACP updates ----------

/** Pure: the tool call an update says it belongs to, where the harness says so (Claude Code does). */
export const parentCallOf = (update: unknown) => string(record(record(record(update)?._meta)?.claudeCode)?.parentToolUseId);

/** Pure: is this update about a call of a known subagent tool? Its type and description where the input has them. */
export function subagentCallOf(update: unknown): { id: string; type?: string; description?: string } | undefined {
  const u = record(update);
  const id = string(u?.toolCallId);
  if (!u || !id || (u.sessionUpdate !== "tool_call" && u.sessionUpdate !== "tool_call_update")) return undefined;
  const names = [u.name, u.title, record(record(u._meta)?.claudeCode)?.toolName];
  if (!names.some((n) => typeof n === "string" && SUBAGENT_TOOLS.has(n))) return undefined;
  const input = record(u.rawInput);
  return defined({ id, type: string(input?.subagent_type) ?? string(input?.agent_type), description: string(input?.description) });
}

// ---------- following a visit's subagents ----------

type Tracked = {
  id: string; tool_call?: string; parent?: string; type?: string; description?: string; model?: string; depth?: number;
  status: SubagentStatus; started: number; ended?: number;
  made: string[]; // the tool calls of its own conversation: a subagent started by one is its child
  pending: Uint8Array; calls: Map<string, Call>;
};
/** `ends`: how tool calls ended, also those seen before their subagent was known. */
export type Subagents = { subs: Map<string, Tracked>; ends: Map<string, SubagentStatus> };
export const noSubagents = (): Subagents => ({ subs: new Map(), ends: new Map() });

const fresh = (id: string, now: number): Tracked => ({ id, status: "running", started: now, made: [], pending: new Uint8Array(0), calls: new Map() });

const ended = (t: Tracked, status: SubagentStatus | undefined, now: number): Tracked =>
  status === undefined || status === "running" || t.status !== "running" ? t : { ...t, status, ended: now };

const put = (s: Subagents, t: Tracked, now: number): Subagents => ({ ...s, subs: new Map(s.subs).set(t.id, ended(t, s.ends.get(t.id), now)) });

const callEnded = (s: Subagents, id: string, status: SubagentStatus, now: number): Subagents => {
  const next = { ...s, ends: new Map(s.ends).set(id, status) };
  const t = next.subs.get(id);
  return t ? put(next, t, now) : next;
};

const endOf = (u: Obj): SubagentStatus | undefined => (u.status === "completed" ? "done" : u.status === "failed" ? "failed" : undefined);

/** Pure: a subagent's meta file, as it reads now. */
export function foundMeta(s: Subagents, agentId: string, meta: Meta, now: number): Subagents {
  const id = meta.toolUseId ?? agentId;
  const t = s.subs.get(id) ?? fresh(id, now);
  const next: Tracked = defined({
    ...t, tool_call: meta.toolUseId ?? t.tool_call, type: meta.agentType ?? t.type, description: meta.description ?? t.description,
    model: meta.model ?? t.model, depth: meta.spawnDepth ?? t.depth,
  });
  return put(s, ended(next, meta.finished ? (s.ends.get(id) ?? "done") : undefined, now), now);
}

/** Pure: more bytes of a subagent's transcript, split anywhere: its tokens, and the updates the new lines hold. */
export function readSubagent(s: Subagents, id: string, bytes: Uint8Array, now: number): [Subagents, Obj[]] {
  const t = s.subs.get(id);
  if (!t) return [s, []];
  const { lines, pending } = completeLines(t.pending, bytes);
  const updates = lines.flatMap(updatesOfLine);
  const made = updates.flatMap((u) => (u.sessionUpdate === "tool_call" ? [String(u.toolCallId)] : []));
  const model = [...addCalls(new Map(), lines).values()].at(-1)?.model;
  const next = defined({ ...t, pending, calls: addCalls(t.calls, lines), made: [...t.made, ...made], model: t.model ?? model });
  const after = updates.reduce<Subagents>((a, u) => {
    const status = u.sessionUpdate === "tool_call_update" ? endOf(u) : undefined;
    return status ? callEnded(a, String(u.toolCallId), status, now) : a;
  }, put(s, next, now));
  return [after, updates];
}

/** Pure: an ACP update of the harness: a subagent tool call starts a subagent, and the end of its call ends it. */
export function onAcpUpdate(s: Subagents, update: unknown, now: number): Subagents {
  const u = record(update);
  const id = string(u?.toolCallId);
  if (!u || !id) return s;
  const call = subagentCallOf(u);
  const known = s.subs.get(id);
  const started = call
    ? put(s, defined({
        ...(known ?? fresh(id, now)), tool_call: id, type: call.type ?? known?.type, description: known?.description ?? call.description,
        parent: parentCallOf(u) ?? known?.parent,
      }), now)
    : s;
  const status = endOf(u);
  return status && started.subs.has(id) ? callEnded(started, id, status, now) : started;
}

/** Pure: the visit is over: what still runs did not finish. */
export const finishSubagents = (s: Subagents, now: number): Subagents => ({ ...s, subs: new Map([...s.subs].map(([id, t]) => [id, ended(t, "failed", now)])) });

/** Pure: the subagent whose conversation made this one's call, else the one the harness named. */
const parentOf = (s: Subagents, t: Tracked) => [...s.subs.values()].find((p) => p.id !== t.id && p.made.includes(t.id))?.id ?? t.parent;

/** Pure: every subagent as its record says it now, in the order they were first seen. */
export function subagentRecords(s: Subagents): SubagentRecord[] {
  const depth = (t: Tracked, seen: string[]): number => {
    const parent = parentOf(s, t);
    const p = parent === undefined || seen.includes(parent) ? undefined : s.subs.get(parent);
    return p ? depth(p, [...seen, t.id]) + 1 : 1;
  };
  return [...s.subs.values()].map((t) => {
    const u = transcriptUsage({ pending: t.pending, calls: t.calls });
    return defined({
      id: t.id, parent: parentOf(s, t), tool_call: t.tool_call, type: t.type === undefined ? undefined : cut(t.type, TYPE_CUT),
      description: t.description === undefined ? undefined : cut(t.description, DESCRIPTION_CUT), model: t.model, depth: t.depth ?? depth(t, []),
      status: t.status, ms: t.ended === undefined ? undefined : t.ended - t.started,
      in: u.in, out: u.out, cache_read: u.cache_read, cache_write: u.cache_write, calls: u.calls + (u.subagent_calls ?? 0),
    });
  });
}

/** Pure: the calls of every subagent's transcript, for the visit's totals. */
export const subagentCalls = (s: Subagents) => [...s.subs.values()].map((t) => t.calls);

/**
 * Pure: should a record be written, given the last one written? At once when it starts, when its
 * status or what it is changes; for its tokens only when `due`.
 */
export function subagentNews(last: SubagentRecord | undefined, next: SubagentRecord, due: boolean): boolean {
  if (!last) return true;
  const what = (r: SubagentRecord) => JSON.stringify([r.status, r.type, r.description, r.model, r.parent, r.depth]);
  return what(last) !== what(next) || (due && JSON.stringify(last) !== JSON.stringify(next));
}

// ---------- reading a run ----------

/** A subagent as a run's log has it: its latest record, its visit, and when it was first said and ended. */
export type Subagent = SubagentRecord & { key: string; stage: string; visit: number; started?: number; ended?: number };

type SubagentEvent = SubagentRecord & { e: string; v?: number; ts?: number; stage: string; visit: number };

/** Pure: the latest record added to those so far, matched by visit and id. */
export function addSubagent(list: Subagent[], event: object): Subagent[] {
  const { e: _e, v: _v, ts, ...rest } = event as SubagentEvent;
  const key = `${rest.stage}.${rest.visit}`;
  const before = list.find((x) => x.key === key && x.id === rest.id);
  const next: Subagent = defined({ ...rest, key, started: before?.started ?? ts, ended: rest.status === "running" ? undefined : (before?.ended ?? ts) });
  return before ? list.map((x) => (x === before ? next : x)) : [...list, next];
}

export const subagentsOf = (events: { e: string }[]): Subagent[] => events.reduce<Subagent[]>((l, e) => (e.e === "subagent" ? addSubagent(l, e) : l), []);

export type SubagentNode<T> = T & { children: SubagentNode<T>[] };

/** Pure: the subagents of one visit as a tree: roots and children by start, then id. A parent not known leaves a root. */
export function subagentTree<T extends { id: string; parent?: string; started?: number }>(subs: T[]): SubagentNode<T>[] {
  const sorted = [...subs].sort((a, b) => (a.started ?? 0) - (b.started ?? 0) || a.id.localeCompare(b.id));
  const byId = new Map(sorted.map((x) => [x.id, x]));
  /** Does the chain of parents end, rather than go round? */
  const ends = (x: T, seen: Set<string>): boolean => {
    const p = x.parent === undefined ? undefined : byId.get(x.parent);
    if (!p) return true;
    return !seen.has(p.id) && ends(p, new Set([...seen, p.id]));
  };
  const isRoot = (x: T) => x.parent === undefined || !byId.has(x.parent) || !ends(x, new Set([x.id]));
  const node = (x: T): SubagentNode<T> => ({ ...x, children: sorted.filter((c) => c.parent === x.id && !isRoot(c)).map(node) });
  return sorted.filter(isRoot).map(node);
}

/** Pure: how many subagents, their tokens, and the count per type (the harness's names, as identifiers). */
export function subagentSummary(subs: SubagentRecord[]): { count: number; tokens: number; types: Record<string, number> } {
  const types = subs.reduce((m, x) => {
    const type = (x.type ?? "unknown").slice(0, TYPE_CUT).replace(/[^A-Za-z0-9_.:@+\-[\]]/g, "_");
    return m.set(type, (m.get(type) ?? 0) + 1);
  }, new Map<string, number>());
  return {
    count: subs.length,
    tokens: subs.reduce((a, x) => a + usageTotal(x), 0),
    types: Object.fromEntries([...types].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, TYPES_MOST)),
  };
}

/** An agent event of a subagent: from its transcript, or (`via: "acp"`) from the harness's updates. */
type Sided = { e: string; sub?: string; via?: string };

/** Pure: one subagent's conversation as agent events of its own: its transcript's, else the harness's updates. */
export function subConversation<T extends Sided>(events: T[], id: string): T[] {
  const mine = events.filter((e) => e.e === "agent" && e.sub === id);
  const read = mine.filter((e) => !e.via);
  return (read.length ? read : mine).map(({ sub: _sub, via: _via, ...e }) => e as unknown as T);
}

// ---------- text ----------

export const subagentName = (r: { type?: string }) => r.type ?? "subagent";
/** Pure: `haiku` of `claude-haiku-5-5`; any other id as it is. */
export const shortModel = (model: string) => /claude-(?:\d+-\d+-)?([a-z]+)/.exec(model)?.[1] ?? model;
const duration = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`);

const intro = (r: SubagentRecord) =>
  `${subagentName(r)}${r.description ? ` "${cut(r.description.split("\n")[0] ?? "", 80)}"` : ""}${r.model ? ` (${shortModel(r.model)})` : ""}`;

/** Pure: `⤷ Explore "Find the tests" (haiku)`. */
export const subagentStartLine = (r: SubagentRecord) => `⤷ ${intro(r)}`;

/** Pure: its time and tokens, where known: `42s 120k tokens`. */
export const subagentFigures = (r: SubagentRecord) =>
  [r.ms === undefined ? "" : duration(r.ms), usageTotal(r) ? `${tokenAmount(usageTotal(r))} tokens` : ""].filter(Boolean).join(" ");

/** Pure: `⤶ Explore done 42s 120k tokens`. */
export const subagentEndLine = (r: SubagentRecord) => [`⤶ ${subagentName(r)} ${r.status}`, subagentFigures(r)].filter(Boolean).join(" ");

export const subagentCount = (n: number) => `${n} subagent${n === 1 ? "" : "s"}`;

/** Pure: `3 subagents · 120k tokens · Explore ×2, general-purpose ×1`. */
export function subagentsCell(subs: SubagentRecord[]): string {
  const s = subagentSummary(subs);
  const types = Object.entries(s.types).map(([t, n]) => `${t} ×${n}`).join(", ");
  return [subagentCount(s.count), s.tokens ? `${tokenAmount(s.tokens)} tokens` : "", types].filter(Boolean).join(" · ");
}

/** Pure: the trees of a run's visits as text, each subagent with its id. */
export function renderSubagents(subs: Subagent[]): string {
  if (!subs.length) return "no subagents\n";
  const lines = (nodes: SubagentNode<Subagent>[], indent: string): string[] =>
    nodes.flatMap((n) => [
      `${indent}${intro(n)}  ${[n.status, subagentFigures(n)].filter(Boolean).join(" ")}  [${n.id}]`,
      ...lines(n.children, `${indent}  `),
    ]);
  return [...new Set(subs.map((x) => x.key))].map((key) => {
    const mine = subs.filter((x) => x.key === key);
    return [`${key}  ${subagentsCell(mine)}`, ...lines(subagentTree(mine), "  ")].map((l) => `${l}\n`).join("");
  }).join("");
}
