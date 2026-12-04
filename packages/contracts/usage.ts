// Live token usage of a running visit (docs/specs/live-progress.md): Claude Code's transcript read
// into totals, the estimate where there is none, and their formatting. Pure and without imports from
// Node: the kernel, the stats, `jig watch` and the browser UI run the same code.

/** Totals of a visit so far. `calls` are the main agent's model calls, `subagent_calls` its subagents'. */
export type Usage = { in: number; out: number; cache_read: number; cache_write: number; calls: number; subagent_calls?: number; exact: boolean };

export const usageTotal = (u: Pick<Usage, "in" | "out" | "cache_read" | "cache_write">) => u.in + u.out + u.cache_read + u.cache_write;

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const record = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

// ---------- the transcript ----------

/** One model call: only numbers and its model are kept, never the text. */
export type Call = { in: number; out: number; cache_read: number; cache_write: number; side: boolean; model?: string };
/** `pending`: the bytes of a line that is not complete yet. `calls`: by message id. */
export type Transcript = { pending: Uint8Array; calls: Map<string, Call> };
export const emptyTranscript = (): Transcript => ({ pending: new Uint8Array(0), calls: new Map() });

/** Pure: Claude Code's directory name for a cwd. */
export const encodeCwd = (cwd: string) => cwd.replace(/[/.]/g, "-");

/** Pure: the model call a transcript line reports, if it is an assistant line with usage. */
export function callOfLine(line: string): [string, Call] | undefined {
  let x: Record<string, unknown> | undefined;
  try {
    x = record(JSON.parse(line));
  } catch {
    return undefined;
  }
  const m = record(x?.message);
  const u = record(m?.usage);
  if (x?.type !== "assistant" ||!m || !u || m.model === "<synthetic>") return undefined;
  const id = typeof m.id === "string" ? m.id : typeof x.uuid === "string" ? x.uuid : undefined;
  if (id === undefined) return undefined;
  return [id, {
    in: num(u.input_tokens), out: num(u.output_tokens), cache_read: num(u.cache_read_input_tokens), cache_write: num(u.cache_creation_input_tokens),
    side: x.isSidechain === true, ...(typeof m.model === "string" ? { model: m.model } : {}),
  }];
}

/** Pure: the transcript after more of the file's bytes, split anywhere. The last line of a message id wins. */
export function readTranscript(t: Transcript, bytes: Uint8Array): Transcript {
  const { lines, pending } = completeLines(t.pending, bytes);
  return { pending, calls: addCalls(t.calls, lines) };
}

/** Pure: the complete lines of a file read in pieces, and the bytes of the line that is not complete yet. */
export function completeLines(before: Uint8Array, bytes: Uint8Array): { lines: string[]; pending: Uint8Array } {
  const all = new Uint8Array(before.length + bytes.length);
  all.set(before);
  all.set(bytes, before.length);
  const end = all.lastIndexOf(10) + 1;
  if (!end) return { lines: [], pending: all };
  return { lines: new TextDecoder().decode(all.subarray(0, end)).split("\n").filter(Boolean), pending: all.slice(end) };
}

/** Pure: the calls after more lines. The last line of a message id wins. */
export function addCalls(calls: Map<string, Call>, lines: string[]): Map<string, Call> {
  const next = new Map(calls);
  for (const line of lines) {
    const call = callOfLine(line);
    if (call) next.set(call[0], call[1]);
  }
  return next;
}

/** Pure: the session's transcript and its subagents' together: each message id once, a subagent's calls as sidechain ones. */
export function withSubagents(session: Transcript, subs: Map<string, Call>[]): Transcript {
  const calls = new Map<string, Call>(subs.flatMap((m) => [...m].map(([id, c]): [string, Call] => [id, { ...c, side: true }])));
  for (const [id, c] of session.calls) calls.set(id, c);
  return { pending: session.pending, calls };
}

export function transcriptUsage(t: Transcript): Usage {
  const sum = [...t.calls.values()].reduce(
    (a, c) => ({ in: a.in + c.in, out: a.out + c.out, cache_read: a.cache_read + c.cache_read, cache_write: a.cache_write + c.cache_write, calls: a.calls + (c.side ? 0 : 1), side: a.side + (c.side ? 1 : 0) }),
    { in: 0, out: 0, cache_read: 0, cache_write: 0, calls: 0, side: 0 },
  );
  const { side, ...rest } = sum;
  return { ...rest, ...(side ? { subagent_calls: side } : {}), exact: true };
}

// ---------- the estimate ----------

/** What the updates say: the contexts seen, and the characters streamed (tool inputs by call, at their longest). */
export type Estimate = { used?: number; sum: number; calls: number; chars: number; inputs: Record<string, number> };
export const emptyEstimate = (): Estimate => ({ sum: 0, calls: 0, chars: 0, inputs: {} });

export function estimateUpdate(e: Estimate, update: unknown): Estimate {
  const u = record(update);
  switch (u?.sessionUpdate) {
    case "usage_update":
      return typeof u.used === "number" && u.used !== e.used ? { ...e, used: u.used, sum: e.sum + u.used, calls: e.calls + 1 } : e;
    case "agent_message_chunk":
    case "agent_thought_chunk": {
      const text = record(u.content)?.text;
      return typeof text === "string" ? { ...e, chars: e.chars + text.length } : e;
    }
    case "tool_call":
    case "tool_call_update": {
      const input = record(u.rawInput);
      if (!input || !Object.keys(input).length) return e;
      const id = String(u.toolCallId);
      const length = JSON.stringify(input).length;
      const more = length - (e.inputs[id] ?? 0);
      return more > 0 ? { ...e, chars: e.chars + more, inputs: { ...e.inputs, [id]: length } } : e;
    }
    default:
      return e;
  }
}

/** Pure: `in` holds the sum of the contexts, so it stands for input and cache together. */
export const estimateUsage = (e: Estimate): Usage => ({ in: e.sum, out: Math.round(e.chars / 4), cache_read: 0, cache_write: 0, calls: e.calls, exact: false });

// ---------- drift ----------

export const DRIFT = 0.02;
/** Pure: what was added to the live totals since an earlier reading. */
export const usageSince = (now: Usage, before: Usage | undefined): Usage => ({
  ...now,
  in: now.in - (before?.in ?? 0), out: now.out - (before?.out ?? 0), cache_read: now.cache_read - (before?.cache_read ?? 0),
  cache_write: now.cache_write - (before?.cache_write ?? 0), calls: now.calls - (before?.calls ?? 0),
});
/** Pure: do two token totals differ by more than 2% of the reported one? */
export const drifted = (live: number, reported: number) => reported > 0 && Math.abs(live - reported) > DRIFT * reported;

// ---------- text ----------

/** Pure: `950`, `2k`, `41k`, `1.24M`. */
export const tokenAmount = (n: number) =>
  n >= 1_000_000 ? `${Number((n / 1_000_000).toFixed(2))}M` : n >= 1000 ? `${Number((n / 1000).toFixed(n >= 10_000 ? 0 : 1))}k` : String(n);

export const ESTIMATE_HINT = "estimated from the context size; exact at the end of the turn";

/** Pure: `tokens 1.24M (in 2k / out 41k / cached 1.19M) · 37 calls`; `≈` for an estimate. */
export function usageLine(u: Usage): string {
  const parts = u.exact
    ? `in ${tokenAmount(u.in)} / out ${tokenAmount(u.out)} / cached ${tokenAmount(u.cache_read)}`
    : `in+cached ${tokenAmount(u.in)} / out ${tokenAmount(u.out)}`;
  const calls = `${u.calls} call${u.calls === 1 ? "" : "s"}${u.subagent_calls ? ` + ${u.subagent_calls} by subagents` : ""}`;
  return `tokens ${u.exact ? "" : "≈"}${tokenAmount(usageTotal(u))} (${parts}) · ${calls}`;
}

/** Pure: is a new reading worth another line: 30 s after the last one, or a change of more than 5%. */
export const worthSaying = (last: { ts: number; total: number } | undefined, ts: number, total: number) =>
  !last || ts - last.ts >= 30_000 || Math.abs(total - last.total) > 0.05 * last.total;
