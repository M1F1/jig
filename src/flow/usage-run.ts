// The kernel's side of a visit's progress (docs/specs/live-progress.md): it tails the harness's
// transcript where there is one, estimates where there is none, and writes `usage` and `todos`.
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import type { Live } from "@jig/contracts/live.ts";
import { type Todo, sameTodos, todosOfUpdate } from "@jig/contracts/todos.ts";
import { type Usage, drifted, emptyEstimate, emptyTranscript, estimateUpdate, estimateUsage, readTranscript, transcriptUsage, usageSince, usageTotal } from "@jig/contracts/usage.ts";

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

  const read = () => {
    readAt = Date.now();
    // the first candidate that can be read is the session's file
    for (const f of files) {
      const bytes = readFrom(f.path, f.offset);
      if (!bytes) continue;
      f.offset += bytes.length;
      if (bytes.length) transcript = readTranscript(transcript, bytes);
      files = [f];
      return;
    }
  };
  const current = (): Usage | undefined => {
    if (transcript.calls.size) return transcriptUsage(transcript);
    const u = estimateUsage(estimate);
    return u.calls || u.out ? u : undefined;
  };
  const sayTodos = () => {
    if (!unsaid || !todos || !ready()) return;
    unsaid = false;
    live.emit({ e: "todos", ...at, items: todos });
  };
  const write = (force: boolean) => {
    sayTodos();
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
    },
    update: (update: unknown) => {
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
    stop: () => clearInterval(timer),
  };
}
