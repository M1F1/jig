// The two files of a run's agent updates (docs/LIVE.md): how an update is condensed for the live
// log and how the full ones are merged back; and the names a viewer's detail levels go by. Pure and
// without imports: the live contract, the trace's steps and the browser UI all build on it.

/** Whether the full trace stays after a run (`keep`) or lasts only while it runs (`live`). */
export type TraceMode = "keep" | "live";
export const TRACE_MODES: readonly TraceMode[] = ["keep", "live"];

export const LEVELS = ["status", "steps", "full", "raw"] as const;
export type Level = (typeof LEVELS)[number];
export const isLevel = (s: unknown): s is Level => LEVELS.some((l) => l === s);

/** The parts of an ACP session/update that jig reads, in full or condensed. */
export type Update = {
  sessionUpdate?: string; toolCallId?: string; messageId?: string; title?: string; kind?: string; status?: string;
  content?: unknown; locations?: unknown; rawInput?: unknown; rawOutput?: unknown; entries?: unknown;
  /** Only in a condensed update: the length of each field left out, and `text` of a chunk's text. */
  omitted?: Record<string, number>;
  /** Only in a condensed tool call: the command and the paths it names. */
  jig?: { input?: Record<string, unknown>; paths?: string[] };
};

/** The fields of a live event the two files are about. */
type Numbered = { e: string; n?: number; update?: Update };

/** Pure: does this event have a full form that goes to the trace file? A `usage_update` holds no content. */
export const goesToTrace = (e: Numbered) => e.e === "agent" && e.update?.sessionUpdate !== "usage_update";

const KEPT = ["sessionUpdate", "toolCallId", "messageId", "title", "kind", "status"];
/** The parts of a tool's input that name what it is about: metrics read them after a run. */
const SUBJECT = ["command", "cmd", "path", "file_path", "filePath"];

export const lengthOf = (v: unknown) => (typeof v === "string" ? v.length : (JSON.stringify(v)?.length ?? 0));
export const recordOf = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
/** Pure: the objects of a list; empty for anything else. */
export const listOf = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.flatMap((x): Record<string, unknown>[] => (recordOf(x) ? [x as Record<string, unknown>] : [])) : []);
/** Pure: the text of a message or thought chunk. */
export const chunkText = (u: Update | undefined): string | undefined => {
  const text = recordOf(u?.content)?.text;
  return typeof text === "string" ? text : undefined;
};
const isText = (v: unknown) => typeof v === "string" || (Array.isArray(v) && v.every((x) => typeof x === "string"));

/**
 * Pure: an agent update as the live log keeps it: what it is and which call or message it belongs to,
 * the lengths of what was left out, and for a tool call the command and the paths it names.
 */
export function condense(update: Update): Update {
  const all = Object.entries(update ?? {}).filter(([, v]) => v !== undefined);
  const kept = Object.fromEntries(all.filter(([k]) => KEPT.includes(k)));
  const text = chunkText(update);
  const omitted = { ...Object.fromEntries(all.filter(([k]) => !KEPT.includes(k)).map(([k, v]) => [k, lengthOf(v)])), ...(text === undefined ? {} : { text: text.length }) };
  const tool = update?.sessionUpdate === "tool_call" || update?.sessionUpdate === "tool_call_update";
  const raw = recordOf(update?.rawInput);
  const input = tool ? Object.fromEntries(SUBJECT.flatMap((k) => (isText(raw?.[k]) ? [[k, raw?.[k]]] : []))) : {};
  const named = tool ? [...listOf(update.locations), ...listOf(update.content)].map((x) => x.path) : [];
  const paths = [...new Set(named.filter((p): p is string => typeof p === "string"))];
  const jig = { ...(Object.keys(input).length ? { input } : {}), ...(paths.length ? { paths } : {}) };
  return { ...kept, omitted, ...(Object.keys(jig).length ? { jig } : {}) };
}

export const isCondensed = (e: Numbered) => e.e === "agent" && typeof e.update?.omitted === "object";

/** Pure: the live events, with each condensed update replaced by its full one where the trace has it. */
export function mergeTrace<T extends Numbered>(live: T[], full: T[]): T[] {
  const byNumber = new Map(full.flatMap((e) => (e.e === "agent" && e.n !== undefined ? [[e.n, e] as const] : [])));
  return live.map((e) => (e.n !== undefined && isCondensed(e) ? (byNumber.get(e.n) ?? e) : e));
}
