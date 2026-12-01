// The benchmark state, `$JIG_HOME/bench/<id>/state.json` (docs/CONTRACTS.md): what a reader outside
// the lab needs of it, above all which runs belong to a benchmark.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { JIG_HOME } from "./util.ts";

/** The fields every reader may count on; the lab's own type has the rest. */
export type BenchStateFile = {
  fp: Record<string, string>;
  /** One planned run each: `run` is its last attempt, `failed` the attempts the harness failed. */
  cells: { run?: string; failed?: string[] }[];
};

/** Edge: the benchmarks on this machine; a state that cannot be read is left out. */
export function benchStates<S extends BenchStateFile = BenchStateFile>(home: string = JIG_HOME): S[] {
  const dir = join(home, "bench");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort().flatMap((id) => {
    try {
      const s = JSON.parse(readFileSync(join(dir, id, "state.json"), "utf8")) as S;
      return Array.isArray(s.cells) && s.fp ? [s] : [];
    } catch {
      return [];
    }
  });
}

/** Pure: every run a benchmark made, failed attempts included. */
export const benchRunIds = (states: BenchStateFile[]): Set<string> =>
  new Set(states.flatMap((s) => s.cells.flatMap((c) => [...(c.run ? [c.run] : []), ...(c.failed ?? [])])));
