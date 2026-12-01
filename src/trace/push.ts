// `jig push`: opt-in upload of local telemetry to a jig-telemetry server. Nothing is sent unless
// you run it. Only the telemetry file is read (numbers and identifiers, validated when written);
// run.json, worktrees and permission logs never leave the machine.
// A cursor per server URL remembers how far the file was pushed; the server deduplicates anyway.
import { existsSync, openSync, readFileSync, readSync, statSync, closeSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { JIG_HOME } from "@jig/contracts/util.ts";

const CURSORS = join(JIG_HOME, "push.json");

/** Pure: complete lines from `text` (bytes after the cursor), grouped in batches; the byte length consumed. */
export function batches(text: string, size: number): { batches: string[][]; consumed: number } {
  const end = text.lastIndexOf("\n") + 1; // a partial last line waits for the next push
  const lines = text.slice(0, end).split("\n").filter(Boolean);
  const out = Array.from({ length: Math.ceil(lines.length / size) }, (_, i) => lines.slice(i * size, (i + 1) * size));
  return { batches: out, consumed: Buffer.byteLength(text.slice(0, end)) };
}

const readCursors = (): Record<string, number> => (existsSync(CURSORS) ? JSON.parse(readFileSync(CURSORS, "utf8")) : {});

const readFrom = (file: string, offset: number) => {
  const size = statSync(file).size;
  if (offset >= size) return "";
  const fd = openSync(file, "r");
  const buf = Buffer.alloc(size - offset);
  readSync(fd, buf, 0, buf.length, offset);
  closeSync(fd);
  return buf.toString("utf8");
};

export async function push(p: { file: string; url: string; token: string; dryRun?: boolean; batchSize?: number }) {
  const base = p.url.replace(/\/$/, "");
  const cursors = readCursors();
  const offset0 = cursors[base] ?? 0;
  const fileSize = existsSync(p.file) ? statSync(p.file).size : 0;
  const start = offset0 > fileSize ? 0 : offset0; // the file was rotated or truncated
  const { batches: bs } = batches(existsSync(p.file) ? readFrom(p.file, start) : "", p.batchSize ?? 1000);
  if (p.dryRun) return { batches: bs.length, events: bs.flat().length, accepted: 0, duplicates: 0, rejected: 0 };

  // sequential: the cursor advances only after the server stored a batch
  const total = await bs.reduce<Promise<{ offset: number; accepted: number; duplicates: number; rejected: number }>>(async (accP, batch) => {
    const acc = await accP;
    const body = `${batch.join("\n")}\n`;
    const res = await fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${p.token}`, "content-type": "application/x-ndjson" }, body });
    if (!res.ok) throw new Error(`server answered ${res.status}${res.status === 401 ? " (check JIG_TELEMETRY_TOKEN; it needs the ingest scope)" : ""}`);
    const r = (await res.json()) as { accepted: number; duplicates: number; rejected: number };
    const offset = acc.offset + Buffer.byteLength(body);
    writeFileSync(CURSORS, JSON.stringify({ ...readCursors(), [base]: offset }, null, 2));
    return { offset, accepted: acc.accepted + r.accepted, duplicates: acc.duplicates + r.duplicates, rejected: acc.rejected + r.rejected };
  }, Promise.resolve({ offset: start, accepted: 0, duplicates: 0, rejected: 0 }));
  return { batches: bs.length, events: bs.flat().length, accepted: total.accepted, duplicates: total.duplicates, rejected: total.rejected };
}
