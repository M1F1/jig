// Snapshots: a repo with the tree of one commit and no history, so an agent working on an old commit
// cannot read what came after it (docs/specs/mine.md).
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { JIG_HOME, git, linkWorkspace, sha } from "@jig/contracts/util.ts";

/** Edge: make the one-commit repo of `commit`'s tree in `dir`. */
export function buildSnapshot(project: string, commit: string, dir: string) {
  const repo = join(dir, "repo");
  const tar = join(dir, "tree.tar");
  mkdirSync(repo);
  // the tree, not the commit: `export-subst` would write the commit's refs and message into files
  git(project, ["archive", "--format=tar", "-o", tar, `${commit}^{tree}`]);
  const r = spawnSync("tar", ["-xf", tar, "-C", repo], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`tar failed: ${(r.stderr || String(r.error)).trim()}`);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["add", "-A", "-f"]); // tracked files an ignore rule names are part of the tree too
  git(repo, ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-q", "--allow-empty", "--no-verify", "-m", "snapshot"]);
  return repo;
}

/** Edge: the snapshot of a commit, made once in $JIG_HOME/bench/snapshots and reused. Nothing runs in it. */
export function snapshotOf(project: string, commit: string): string {
  const dest = join(JIG_HOME, "bench", "snapshots", `${sha(realpathSync(project)).slice(0, 12)}-${commit}`);
  if (existsSync(dest)) return dest;
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = mkdtempSync(`${dest}.tmp-`);
  try {
    // renamed into place when complete; another process may have been faster
    const repo = buildSnapshot(project, commit, tmp);
    try {
      renameSync(repo, dest);
    } catch (e) {
      if (!existsSync(dest)) throw e;
    }
    return dest;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Edge: a fresh copy of a commit's snapshot at `dest`, to run in: a run leaves its branches in the
 * repo, and the next one must not see them. The workspace paths are linked from the original project.
 */
export function snapshotRepo(project: string, commit: string, dest: string, link: string[]): string {
  const source = snapshotOf(project, commit);
  git(dirname(dest), ["clone", "-q", "--no-hardlinks", source, dest]);
  git(dest, ["remote", "remove", "origin"]);
  linkWorkspace(project, dest, link);
  return dest;
}
