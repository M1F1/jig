// The kernel's side of a visit's progress (docs/specs/live-progress.md, subagents.md): it tails the
// harness's transcript where there is one, estimates where there is none, follows the subagents the
// harness starts, and writes `usage`, `todos`, `subagent` and the subagents' `agent` updates.
import { closeSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Live } from "@jig/contracts/live.ts";
import { type Meta, type SubagentRecord, finishSubagents, foundMeta, metaAgentId, noSubagents, onAcpUpdate, parentCallOf, parseMeta, readSubagent, subagentCalls, subagentNews, subagentRecords } from "@jig/contracts/subagents.ts";
import { type Todo, sameTodos, todosOfUpdate } from "@jig/contracts/todos.ts";
import { type Usage, drifted, emptyEstimate, emptyTranscript, estimateUpdate, estimateUsage, readTranscript, transcriptUsage, usageSince, usageTotal, withSubagents } from "@jig/contracts/usage.ts";

const READ_MS = 2000;
const AFTER_UPDATE_MS = 1000;
const WRITE_MS = 5000;
export const NO_TRANSCRIPT = "transcript unavailable: estimated";

/** Edge: tests shorten the intervals. */
const every = () => Number(process.env.JIG_USAGE_MS) || WRITE_MS;

const sizeOf = (file: string) => {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
};

/** Edge: the bytes of a file from `offset` on, only ever reading; undefined when it cannot be read. */
function readFrom(file: string, offset: number): Uint8Array | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.alloc(Math.max(0, fstatSync(fd).size - offset));
    return buf.subarray(0, readSync(fd, buf, 0, buf.length, offset));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Edge: the subagents beside a session's transcript: each meta file that can be read, and its transcript. */
function metasBeside(transcript: string): { agentId: string; meta: Meta; jsonl: string }[] {
  const dir = join(transcript.replace(/\.jsonl$/, ""), "subagents");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.sort().flatMap((name) => {
    const agentId = metaAgentId(name);
    if (!agentId) return [];
    try {
      const meta = parseMeta(readFileSync(join(dir, name), "utf8"));
      return meta ? [{ agentId, meta, jsonl: join(dir, `agent-${agentId}.jsonl`) }] : [];
    } catch {
      return [];
    }
  });
}

export type Reported = { inputTokens?: number; outputTokens?: number; totalTokens?: number; cachedReadTokens?: number };

/**
 * Edge: the progress of one visit. `attach` names where the session's transcript may be (nothing for a
 * harness without one); what the file already holds then belongs to earlier visits.
 */
export function trackProgress(live: Live, at: { stage: string; visit: number }, ready: () => boolean) {
  const interval = every();
  let files: { path: string; offset: number }[] = [];
  let transcript = emptyTranscript();
  let estimate = emptyEstimate();
  let written = "";
  let writtenAt = 0;
  let readAt = 0;
  let estimatingSince: number | undefined;
  let noted = false;
  let atTurnStart: Usage | undefined;
  let todos: Todo[] | undefined;
  let planned = false; // the harness sends plan updates: its todo tool is not read as well
  let unsaid = false; // a list that waits for the visit's stage.start
  let subs = noSubagents();
  let beside: string[] = []; // the transcripts whose subagents are watched
  const subRead = new Map<string, number>(); // by subagent transcript: the bytes read
  const earlier = new Map<string, number>(); // subagent transcripts of earlier visits, with their size at attach
  const heard: { sub: string; update: unknown }[] = []; // subagents' updates waiting for the visit's stage.start
  const records = new Map<string, { record: SubagentRecord; at: number }>(); // as last written

  const readSubagents = () => {
    for (const { agentId, meta, jsonl } of beside.flatMap(metasBeside)) {
      const before = earlier.get(jsonl);
      if (before !== undefined && sizeOf(jsonl) <= before) continue; // an earlier visit's, unless it goes on
      subs = foundMeta(subs, agentId, meta, Date.now());
      const id = meta.toolUseId ?? agentId;
      const offset = subRead.get(jsonl) ?? before ?? 0;
      const bytes = readFrom(jsonl, offset);
      if (!bytes?.length) continue;
      subRead.set(jsonl, offset + bytes.length);
      const [next, updates] = readSubagent(subs, id, bytes, Date.now());
      subs = next;
      heard.push(...updates.map((update) => ({ sub: id, update })));
    }
  };
  const read = () => {
    readAt = Date.now();
    // the first candidate that can be read is the session's file
    for (const f of files) {
      const bytes = readFrom(f.path, f.offset);
      if (!bytes) continue;
      f.offset += bytes.length;
      if (bytes.length) transcript = readTranscript(transcript, bytes);
      files = [f];
      break;
    }
    readSubagents();
  };
  const together = () => withSubagents(transcript, subagentCalls(subs));
  const current = (): Usage | undefined => {
    const t = together();
    if (t.calls.size) return transcriptUsage(t);
    const u = estimateUsage(estimate);
    return u.calls || u.out ? u : undefined;
  };
  const sayTodos = () => {
    if (!unsaid || !todos || !ready()) return;
    unsaid = false;
    live.emit({ e: "todos", ...at, items: todos });
  };
  const saySubagents = (force: boolean) => {
    // nothing to say: `ready` may not be asked yet (the visit is still being set up)
    if (!subs.subs.size || !ready()) return;
    for (const { sub, update } of heard.splice(0)) live.emit({ e: "agent", ...at, sub, update });
    const now = Date.now();
    for (const record of subagentRecords(subs)) {
      const last = records.get(record.id);
      if (!subagentNews(last?.record, record, force || now - (last?.at ?? 0) >= interval)) continue;
      records.set(record.id, { record, at: now });
      live.emit({ e: "subagent", ...at, ...record });
    }
  };
  const write = (force: boolean) => {
    sayTodos();
    saySubagents(force);
    const u = current();
    if (!u || !ready()) return;
    const now = Date.now();
    const missing = !u.exact && files.length > 0;
    if (missing) {
      estimatingSince ??= now;
      // the file may be a moment behind the first updates
      if (!force && now - estimatingSince < 2 * interval) return;
    }
    const said = JSON.stringify(u);
    if (said === written || (!force && now - writtenAt < interval)) return;
    written = said;
    writtenAt = now;
    live.emit({ e: "usage", ...at, ...u, ...(missing && !noted ? { note: NO_TRANSCRIPT } : {}) });
    noted ||= missing;
  };
  const timer = setInterval(() => {
    read();
    write(false);
  }, Math.min(READ_MS, interval));

  return {
    attach: (paths: string[]) => {
      files = paths.map((path) => ({ path, offset: sizeOf(path) }));
      beside = paths;
      for (const { jsonl } of paths.flatMap(metasBeside)) earlier.set(jsonl, sizeOf(jsonl));
    },
    /** How the `agent` event of an update is marked: a subagent's own update is not the stage's. */
    tag: (update: unknown): { sub?: string; via?: "acp" } => {
      const sub = parentCallOf(update);
      return sub ? { sub, via: "acp" } : {};
    },
    update: (update: unknown) => {
      subs = onAcpUpdate(subs, update, Date.now());
      if (parentCallOf(update)) return write(false); // not the stage's own list or output
      estimate = estimateUpdate(estimate, update);
      const list = todosOfUpdate(update);
      if (list && (list.from === "plan" || !planned)) {
        planned ||= list.from === "plan";
        if (!todos || !sameTodos(todos, list.items)) {
          todos = list.items;
          unsaid = true;
        }
      }
      if (Date.now() - readAt >= Math.min(AFTER_UPDATE_MS, interval)) read();
      write(false);
    },
    // the harness's reported totals are the main agent's: the drift check reads the session's file alone
    turnStart: () => {
      read();
      atTurnStart = transcript.calls.size ? transcriptUsage(transcript) : undefined;
    },
    /** Before the turn's own record: the last live figures, and how far they are from the harness's. */
    turnEnd: (round: number, reported: Reported) => {
      read();
      write(true);
      if (!transcript.calls.size) return;
      const turn = usageSince(transcriptUsage(transcript), atTurnStart);
      const total = reported.totalTokens ?? 0;
      if (!drifted(usageTotal(turn), total)) return;
      live.emit({
        e: "usage.drift", ...at, round,
        live: { total: usageTotal(turn), in: turn.in, out: turn.out, cache_read: turn.cache_read, cache_write: turn.cache_write },
        reported: { total, in: reported.inputTokens ?? 0, out: reported.outputTokens ?? 0, cache_read: reported.cachedReadTokens ?? 0 },
      });
    },
    /** The visit's last list, written to the live log if it was still waiting. */
    todos: () => {
      sayTodos();
      return todos;
    },
    /** The visit is over: the rest of the subagents is read, and what still runs is said to have failed. */
    finish: (): SubagentRecord[] => {
      read();
      subs = finishSubagents(subs, Date.now());
      write(true);
      return subagentRecords(subs);
    },
    stop: () => clearInterval(timer),
  };
}
