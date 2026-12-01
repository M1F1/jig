// The machine's own settings, `$JIG_HOME/config.yaml` (docs/CONTRACTS.md): whether runs keep their
// full trace, and for how long.
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { traceFile } from "./live.ts";
import { TRACE_MODES, type TraceMode } from "./trace-format.ts";

export type MachineConfig = { trace?: TraceMode; trace_keep_days?: number };

export const machineFile = (home: string) => join(home, "config.yaml");

/** Pure: the settings in a parsed config file, with every problem found. Keys it does not know are left alone. */
export function parseMachine(raw: unknown): { config: MachineConfig; problems: string[] } {
  if (raw === null || raw === undefined) return { config: {}, problems: [] };
  if (typeof raw !== "object" || Array.isArray(raw)) return { config: {}, problems: ["not a map of settings"] };
  const { trace, trace_keep_days: days } = raw as Record<string, unknown>;
  const mode = TRACE_MODES.find((m) => m === trace);
  const kept = typeof days === "number" && Number.isFinite(days) && days > 0 ? days : undefined;
  return {
    config: { ...(mode ? { trace: mode } : {}), ...(kept ? { trace_keep_days: kept } : {}) },
    problems: [
      ...(trace !== undefined && !mode ? [`trace: ${TRACE_MODES.join(" or ")}`] : []),
      ...(days !== undefined && !kept ? ["trace_keep_days: a number of days, more than 0"] : []),
    ],
  };
}

/** Pure: whether a run keeps its trace: the flag wins, then the factory, then the machine. */
export const traceMode = (flag?: TraceMode, factory?: TraceMode, machine?: TraceMode): TraceMode => flag ?? factory ?? machine ?? "live";

/** Edge: the machine's settings; none without the file. Throws with every problem of a file that has some. */
export function readMachine(home: string): MachineConfig {
  const file = machineFile(home);
  if (!existsSync(file)) return {};
  const r = parseMachine(Bun.YAML.parse(readFileSync(file, "utf8")));
  if (r.problems.length) throw new Error(`${file}: ${r.problems.join("; ")}`);
  return r.config;
}

/** Pure: is a trace last written at `written` older than `days`? */
export const isExpired = (written: number, days: number, now: number) => now - written > days * 86_400_000;

/**
 * Edge: delete the traces older than the machine's `trace_keep_days`. Says what it deleted, or why it
 * could not; nothing when there is nothing to say.
 */
export function sweepTraces(home: string, now: number = Date.now()): string | undefined {
  try {
    const days = readMachine(home).trace_keep_days;
    const runs = join(home, "runs");
    if (days === undefined || !existsSync(runs)) return undefined;
    const old = readdirSync(runs).filter((run) => {
      const file = traceFile(join(runs, run));
      return existsSync(file) && isExpired(statSync(file).mtimeMs, days, now);
    });
    old.forEach((run) => rmSync(traceFile(join(runs, run)), { force: true }));
    return old.length ? `deleted ${old.length} kept trace(s) older than ${days} day(s)` : undefined;
  } catch (e) {
    return `old traces are not deleted: ${(e as Error).message}`;
  }
}
