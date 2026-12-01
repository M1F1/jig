// The latest subscription limits on this machine, read from the live logs of its runs
// (docs/CONTRACTS.md).
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { type Reading, latestReadings, limitsOf } from "./limits.ts";
import { type LiveEvent, liveFile } from "./live.ts";

/** Pure: the latest reading of every harness in one run's events: a visit's harness is the one it started with. */
export function readingsIn(events: LiveEvent[]): Reading[] {
  const harness = new Map<string, string>();
  const readings = events.flatMap((e): Reading[] => {
    if (e.e === "stage.start") harness.set(`${e.stage}.${e.visit}`, e.harness);
    if (e.e !== "agent" || e.ts === undefined) return [];
    const of = harness.get(`${e.stage}.${e.visit}`);
    const limits = of === undefined ? undefined : limitsOf(of, e.update);
    return of !== undefined && limits ? [{ ...limits, harness: of, ts: e.ts }] : [];
  });
  return latestReadings(readings);
}

// a log that has not changed says what it said: a viewer asks every few seconds
const seen = new Map<string, { stamp: string; readings: Reading[] }>();

/** Edge: the readings of one live log; only the lines that can matter are parsed. */
function readingsOfFile(file: string): Reading[] {
  const s = statSync(file);
  const stamp = `${s.mtimeMs} ${s.size}`;
  const known = seen.get(file);
  if (known?.stamp === stamp) return known.readings;
  const events = readFileSync(file, "utf8").split("\n").flatMap((l): LiveEvent[] => {
    if (!l.includes('"stage.start"') && !l.includes('"usage_update"')) return [];
    try {
      return [JSON.parse(l) as LiveEvent];
    } catch {
      return [];
    }
  });
  const readings = readingsIn(events);
  seen.set(file, { stamp, readings });
  return readings;
}

/** Edge: the latest reading per harness across the live logs under `runsDir`. */
export function latestLimits(runsDir: string): Reading[] {
  if (!existsSync(runsDir)) return [];
  return latestReadings(
    readdirSync(runsDir).flatMap((run) => {
      try {
        return readingsOfFile(liveFile(join(runsDir, run)));
      } catch {
        return []; // no log, or one that cannot be read
      }
    }),
  );
}
