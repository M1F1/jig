// The kernel side of lessons (docs/specs/lessons.md): read the earlier runs on this machine, keep
// those the pool rules allow, and find their diffs. The rules are in lessons.ts.
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DIFF_LIMIT, type PoolContext, type PoolEntry, candidateOf, cutDiff, lessonOf, poolFilter } from "./lessons.ts";
import { readLive } from "@jig/contracts/live.ts";

/** The file next to a run's live log that holds its final diff. */
export const diffFile = (runDir: string) => join(runDir, "diff.patch");

const DIFF = ["diff", "--no-ext-diff", "--no-textconv", "--no-color"];

/** Edge: write the diff from the run's start commit to its last one next to its record. Best effort. */
export function saveDiff(runDir: string, project: string, from: string, to: string) {
  spawnSync("git", [...DIFF, `--output=${diffFile(runDir)}`, from, to], { cwd: project });
}

/** Edge: the start of a file: enough to know that a diff has to be cut. */
function head(file: string, bytes: number): string {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(bytes);
    return buf.subarray(0, readSync(fd, buf, 0, bytes, 0)).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * Edge: the diff of a run from before diffs were saved: from its repo, between its last commit and the
 * first commit below it that the run did not make. Nothing when the repo or the commits are gone.
 */
function diffFromRepo(runDir: string, run: string): string | undefined {
  try {
    const record = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as { project: string; stages: { sha: string }[] };
    const last = record.stages.at(-1)?.sha;
    if (!last) return undefined;
    const read = (args: string[]) => {
      const r = spawnSync("git", args, { cwd: record.project, encoding: "utf8", maxBuffer: 1 << 28 });
      return r.status === 0 ? r.stdout : undefined;
    };
    const start = read(["log", "--first-parent", "-n", "500", "--format=%H %s", last, "--"])
      ?.split("\n")
      .find((line) => line && !line.endsWith(`(${run})`))
      ?.split(" ")[0];
    return start ? read([...DIFF, start, last, "--"]) : undefined;
  } catch {
    return undefined;
  }
}

function diffOf(runDir: string, run: string): string | undefined {
  const saved = diffFile(runDir);
  // one byte over the limit, and a few for a character cut in two
  const diff = existsSync(saved) ? head(saved, DIFF_LIMIT + 8) : diffFromRepo(runDir, run);
  return diff === undefined ? undefined : cutDiff(diff);
}

/** Edge: the pool of a run: the earlier runs under `runsDir` that the rules allow, with their diffs. */
export function lessonPool(runsDir: string, run: { run: string; taskId: string; task: string }, context: PoolContext): PoolEntry[] {
  if (!existsSync(runsDir)) return [];
  return readdirSync(runsDir).sort().flatMap((id) => {
    const dir = join(runsDir, id);
    try {
      const events = readLive(dir);
      const candidate = candidateOf(events);
      // the directory names the run: a log that says otherwise is not trusted
      if (!candidate || candidate.run !== id || !poolFilter(run, candidate, context)) return [];
      const lesson = lessonOf(events)!;
      const diff = diffOf(dir, id);
      return [{ ...lesson, ...(diff === undefined ? {} : { diff }) }];
    } catch {
      return []; // a damaged record teaches nothing
    }
  });
}

/** Edge: a commit's committer date, in ms. */
export function committedAt(project: string, commit: string): number {
  const r = spawnSync("git", ["show", "-s", "--format=%ct", `${commit}^{commit}`, "--"], { cwd: project, encoding: "utf8" });
  const seconds = Number(r.stdout?.trim());
  if (r.status !== 0 || !Number.isInteger(seconds)) throw new Error(`no commit date for ${commit}`);
  return seconds * 1000;
}
