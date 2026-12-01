// The kernel side of outcomes (docs/specs/outcomes.md): find a project's organic runs, ask git (and,
// only when told to, `gh`) what became of their changes, keep `outcome.json` and record the telemetry
// span. The rules are in outcome.ts.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BenchState } from "./bench.ts";
import { type LiveEvent, readLive } from "./live.ts";
import {
  type BlameLine, type Ci, type Commit, DAY_MS, type Mainline, type Outcome, type OutcomeRow, type Settings, type Step,
  attribute, ciConclusion, classify, githubRepo, hasLanded, isFinal, isReverted, landingOf, lineOutcome, linesOf, oldRunBase, parseBlame, passed, spanOf, stepAuthor, through,
} from "./outcome.ts";
import { TELEMETRY, createSink } from "./telemetry.ts";
import { JIG_HOME, canonical, which } from "./util.ts";

/** Edge: the benchmarks on this machine; a state that cannot be read is left out. */
export function benchStates(): BenchState[] {
  const dir = join(JIG_HOME, "bench");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort().flatMap((id) => {
    try {
      const s = JSON.parse(readFileSync(join(dir, id, "state.json"), "utf8")) as BenchState;
      return Array.isArray(s.cells) && s.fp ? [s] : [];
    } catch {
      return [];
    }
  });
}

// ---------- organic runs ----------

type Start = Extract<LiveEvent, { e: "run.start" }>;
type End = Extract<LiveEvent, { e: "run.end" }>;

/** A run a person started on the project, that ended. */
export type OrganicRun = {
  run: string;
  dir: string;
  start: Start;
  end: End;
  events: LiveEvent[];
  record: { project: string; factory: string; variant: string; fp: string; bfp?: string; topo: string; base?: string; stages: { sha: string }[] };
};

const realPath = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

const readJson = <T>(file: string): T | undefined => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
};

/** Edge: the project's organic runs on this machine: not a benchmark's, and ended. */
export function organicRuns(project: string): OrganicRun[] {
  const runs = join(JIG_HOME, "runs");
  if (!existsSync(runs)) return [];
  const here = realPath(project);
  const benched = new Set(benchStates().flatMap((s) => s.cells.flatMap((c) => [...(c.run ? [c.run] : []), ...(c.failed ?? [])])));
  return readdirSync(runs).sort().flatMap((run) => {
    if (benched.has(run)) return [];
    const dir = join(runs, run);
    try {
      const record = readJson<OrganicRun["record"]>(join(dir, "run.json"));
      if (!record || !Array.isArray(record.stages) || typeof record.factory !== "string") return [];
      const events = readLive(dir);
      const start = events.find((e): e is Start => e.e === "run.start");
      const end = events.find((e): e is End => e.e === "run.end");
      if (!start || !end || start.run !== run || start.bench || realPath(start.origin ?? start.project) !== here) return [];
      return [{ run, dir, start, end, events, record }];
    } catch {
      return []; // a damaged record is no evidence
    }
  });
}

const outcomeFile = (dir: string) => join(dir, "outcome.json");

/** Edge: a run's stored outcome. */
export const readOutcome = (dir: string) => readJson<Outcome>(outcomeFile(dir));

// ---------- git ----------

/** Edge: git's output as it is (histories and blames are large). */
function read(repo: string, args: string[], input?: string): string {
  const r = spawnSync("git", ["-c", "core.quotePath=false", ...args], { cwd: repo, encoding: "utf8", maxBuffer: 1 << 29, ...(input === undefined ? {} : { input }) });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || String(r.error)).trim().split("\n").pop()}`);
  return r.stdout;
}

const linesIn = (text: string) => text.split("\n").filter(Boolean);
const commitOf = (repo: string, ref: string) => read(repo, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();

/** Edge: the history of `range`, newest first. */
const logOf = (repo: string, args: string[]): Commit[] =>
  linesIn(read(repo, ["log", "--topo-order", "--format=%H%x00%P%x00%an%x00%s", ...args, "--"])).map((l) => {
    const [sha, parents, author, subject] = l.split("\0");
    return { sha, parents: parents.split(" ").filter(Boolean), author, subject };
  });

/** Edge: the target branch: the one given, else what the project's main worktree has checked out. */
function targetOf(project: string, given?: string): { name: string; sha: string } {
  if (given !== undefined) return { name: given, sha: commitOf(project, given) };
  const main = read(project, ["worktree", "list", "--porcelain"]).split("\n\n")[0].split("\n");
  const value = (key: string) => main.find((l) => l.startsWith(`${key} `))?.slice(key.length + 1);
  const branch = value("branch");
  const sha = commitOf(project, branch ?? value("HEAD") ?? "HEAD");
  return { name: branch?.replace(/^refs\/heads\//, "") ?? "HEAD", sha };
}

/** The target as it is now, read once for all runs. */
type Target = { name: string; sha: string; line: Mainline[] };

function readTarget(project: string, given?: string): Target {
  const t = targetOf(project, given);
  const line = linesIn(read(project, ["log", "--first-parent", "--format=%H %ct", t.sha, "--"])).map((l) => {
    const [sha, seconds] = l.split(" ");
    return { sha, at: Number(seconds) * 1000 };
  });
  return { ...t, line };
}

/** Edge: the run's commits: from its start commit to its last stage's. Nothing for a run that made none. */
function commitsOf(project: string, r: OrganicRun): { base: string; tip: string; own: string[] } | undefined {
  const last = r.record.stages.at(-1)?.sha;
  if (!last) return undefined;
  const tip = commitOf(project, last);
  const base = r.record.base ?? r.start.base ?? oldRunBase(logOf(project, ["-n", "1000", tip]), r.run);
  if (!base) return undefined;
  const own = linesIn(read(project, ["rev-list", `${base}..${tip}`, "--"]));
  return own.length ? { base, tip, own } : undefined;
}

/** Edge: the commit that landed `commit`, when the target contains it. */
function landedBy(project: string, target: Target, commit: string): Mainline | undefined {
  if (spawnSync("git", ["merge-base", "--is-ancestor", commit, target.sha], { cwd: project }).status !== 0) return undefined;
  const descendants = linesIn(read(project, ["rev-list", "--ancestry-path", `${commit}..${target.sha}`, "--"]));
  return landingOf(target.line, new Set([commit, ...descendants]));
}

const PATCH = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/"];

const patchIds = (project: string, patches: string) => linesIn(read(project, ["patch-id", "--stable"], patches)).map((l) => l.split(" "));

/** Edge: the oldest commit of the target whose patch is the run's whole change. */
function squashOf(project: string, target: Target, base: string, tip: string): string | undefined {
  const [whole] = patchIds(project, read(project, ["diff", ...PATCH, base, tip, "--"]));
  if (!whole) return undefined;
  const candidates = read(project, ["log", "--no-merges", "-p", "--format=commit %H", ...PATCH, `${base}..${target.sha}`, "--"]);
  return patchIds(project, candidates).filter(([id]) => id === whole[0]).at(-1)?.[1];
}

/** Edge: the text files a change added lines to. */
const filesWithLines = (project: string, from: string, to: string) =>
  read(project, ["diff", "--numstat", "--no-renames", "-z", from, to, "--"])
    .split("\0")
    .flatMap((entry) => {
      const [added, , ...path] = entry.split("\t");
      return Number(added) > 0 ? [path.join("\t")] : [];
    });

type Change = { status: string; from: string; to: string };

/** Edge: the files that differ between two commits, renames told. */
function changesBetween(project: string, from: string, to: string): Change[] {
  const parts = read(project, ["diff", "--name-status", "-M", "-z", from, to, "--"]).split("\0");
  const walk = (at: number, done: Change[]): Change[] => {
    const status = parts[at]?.[0];
    if (!status) return done;
    const two = status === "R" || status === "C";
    return walk(at + (two ? 3 : 2), [...done, { status, from: parts[at + 1], to: parts[at + (two ? 2 : 1)] }]);
  };
  return walk(0, []);
}

/** Edge: the blame of a file at a commit; nothing for a path that is not a file there. */
function blame(project: string, commit: string, path: string): BlameLine[] {
  try {
    return parseBlame(read(project, ["blame", "--line-porcelain", "-M", commit, "--", path]));
  } catch {
    return [];
  }
}

/** The run's lines per file the run changed, under the name the file has now. */
type Files = Map<string, string[]>;

const allLines = (files: Files) => new Set([...files.values()].flat());

/** Edge: the files after the step from `before` to `after`: the changed ones blamed again; undefined when none was. */
function follow(project: string, files: Files, before: string, after: string, own: Set<string>): Files | undefined {
  const touched = changesBetween(project, before, after).filter((c) => c.status !== "C" && files.has(c.from));
  if (!touched.length) return undefined;
  const next = new Map(files);
  touched.forEach((c) => next.delete(c.from));
  touched.filter((c) => c.status !== "D").forEach((c) => next.set(c.to, linesOf(blame(project, after, c.to), own)));
  return next;
}

/** Edge: who made a step of the target that touched `paths`. */
function authorOf(project: string, commit: Commit, paths: string[], own: Set<string>) {
  if (commit.parents.length < 2) return attribute(commit, own);
  const brought = logOf(project, ["--no-merges", `${commit.parents[0]}..${commit.sha}`, "--", ...paths]);
  return stepAuthor(brought.map((c) => attribute(c, own)));
}

/** Edge: the lines of a landed change: what it added, what was fixed in the window and what survives the horizon. */
function measure(project: string, target: Target, change: { base: string; tip: string; own: string[] }, landing: Mainline, s: Settings, now: number) {
  const own = new Set(change.own);
  const atTip: Files = new Map(filesWithLines(project, change.base, change.tip).map((path) => [path, linesOf(blame(project, change.tip, path), own)]));
  const added = allLines(atTip);
  const atLanding = landing.sha === change.tip ? atTip : (follow(project, atTip, change.tip, landing.sha, own) ?? atTip);
  const until = (days: number) => Math.min(now, landing.at + days * DAY_MS);
  const window = through(target.line, landing.sha, until(s.fix_window)).length;
  const horizon = through(target.line, landing.sha, until(s.horizon)).length;
  const later = through(target.line, landing.sha, until(Math.max(s.fix_window, s.horizon)));
  type Walk = { files: Files; before: string; steps: (Step & { index: number })[] };
  const walked = later.reduce<Walk>(
    ({ files, before, steps }, c, index) => {
      const next = follow(project, files, before, c.sha, own);
      if (!next) return { files, before: c.sha, steps };
      const [commit] = logOf(project, ["-n", "1", c.sha]);
      const paths = [...new Set([...files.keys(), ...next.keys()])];
      steps.push({ index, by: authorOf(project, commit, paths, own), lines: allLines(next) });
      return { files: next, before: c.sha, steps };
    },
    { files: atLanding, before: landing.sha, steps: [] },
  );
  const landedLines = allLines(atLanding);
  const atHorizon = walked.steps.filter((x) => x.index < horizon).at(-1)?.lines ?? landedLines;
  const end = later[horizon - 1]?.sha ?? landing.sha;
  // what the target got after the run's last commit, up to the horizon
  const messages = read(project, ["log", "--format=%ct%x00%B%x01", end, `^${change.tip}`, "--"])
    .split("\x01")
    .flatMap((entry) => {
      const [seconds, message] = entry.trim().split("\0");
      return message && Number(seconds) * 1000 <= until(s.horizon) ? [message] : [];
    });
  return {
    ...lineOutcome(added, landedLines, walked.steps.filter((x) => x.index < window), passed(landing.at, s.horizon, now) ? atHorizon : undefined),
    reverted: isReverted(messages, [...change.own, landing.sha]),
  };
}

// ---------- CI ----------

export const GH_HINT = "CI is unknown: `gh` is not on PATH. Install the GitHub CLI and run `gh auth login`";

/** Edge: the check runs of a commit, from GitHub through `gh`. */
function ciOf(project: string, commit: string): Ci {
  const gh = which("gh", []);
  const remote = spawnSync("git", ["remote", "get-url", "origin"], { cwd: project, encoding: "utf8" });
  const repo = remote.status === 0 ? githubRepo(remote.stdout) : undefined;
  if (!gh || !repo) return "unknown";
  const r = spawnSync(gh, ["api", `repos/${repo}/commits/${commit}/check-runs?per_page=100`], { cwd: project, encoding: "utf8", timeout: 30_000, maxBuffer: 1 << 26 });
  if (r.status !== 0) return "unknown";
  try {
    return ciConclusion(JSON.parse(r.stdout));
  } catch {
    return "unknown";
  }
}

// ---------- one run ----------

/** Edge: the outcome of a run's change at `now`; nothing for a run that committed nothing. Throws when git cannot say. */
function evaluate(project: string, target: Target, r: OrganicRun, s: Settings, now: number, previous: Outcome | undefined): Outcome | undefined {
  const commits = commitsOf(project, r);
  if (!commits) return undefined;
  const merged = landedBy(project, target, commits.tip);
  const squash = merged ? undefined : squashOf(project, target, commits.base, commits.tip);
  const squashed = squash ? landedBy(project, target, squash) : undefined;
  const { landed, at } = classify({ merged, squashed, ended: r.end.ts ?? r.start.ts ?? 0, now, horizon: s.horizon });
  const common = { run: r.run, landed, target: target.name, horizon: s.horizon, fix_window: s.fix_window, evaluated_at: now, final: isFinal(landed, at?.at, s.horizon, now) };
  if (!at) return common;
  // a squash stands in for the run's commits
  const change = squash && landed === "squashed" ? { base: `${squash}^`, tip: squash, own: [squash] } : commits;
  // an answer GitHub gave before is not lost to a refresh that does not ask
  const before = previous?.commit === at.sha ? previous.ci : undefined;
  const asked = s.ci === "gh" ? ciOf(project, at.sha) : "unknown";
  return { ...common, landed_at: at.at, commit: at.sha, ...measure(project, target, change, at, s, now), ci: asked === "unknown" ? (before ?? asked) : asked };
}

/** Edge: write an outcome, and record it in telemetry when it is new or says something else than before. */
function save(r: OrganicRun, o: Outcome, previous: Outcome | undefined) {
  writeFileSync(outcomeFile(r.dir), JSON.stringify(o, null, 2));
  if (previous && canonical(spanOf(previous)) === canonical(spanOf(o))) return;
  createSink(TELEMETRY, "kernel").outcome(r.run, spanOf(o));
}

/** Edge: the time outcomes are judged at: `JIG_NOW` (ms or a date) for tests, else the clock. */
export function nowMs(): number {
  const given = process.env.JIG_NOW;
  if (!given) return Date.now();
  const at = /^\d+$/.test(given) ? Number(given) : Date.parse(given);
  if (Number.isNaN(at)) throw new Error(`bad JIG_NOW ${given}`);
  return at;
}

export type Refreshed = {
  rows: OutcomeRow[]; // the organic runs that have an outcome, oldest first
  skipped: { run: string; why: string }[];
  hints: string[];
};

/**
 * Edge: bring the outcomes of the project's organic runs up to date. A final one is not computed
 * again; only a CI result it never had is added when `gh` is asked.
 */
export function refreshOutcomes(project: string, s: Settings, now = nowMs()): Refreshed {
  const runs = organicRuns(project);
  const hints = s.ci === "gh" && !which("gh", []) ? [GH_HINT] : [];
  if (!runs.length) return { rows: [], skipped: [], hints };
  // the target is read only when some run needs it
  const open = runs.some((r) => !readOutcome(r.dir)?.final);
  const target = open ? readTarget(project, s.target) : undefined;
  const results = runs.map((r) => {
    const previous = readOutcome(r.dir);
    const attempt = (): { outcome?: Outcome; why?: string } => {
      if (previous?.final) {
        const ci = s.ci === "gh" && hasLanded(previous) && previous.commit && (previous.ci ?? "unknown") === "unknown" ? ciOf(project, previous.commit) : "unknown";
        if (ci === "unknown") return { outcome: previous };
        const next = { ...previous, ci };
        save(r, next, previous);
        return { outcome: next };
      }
      try {
        const next = evaluate(project, target!, r, s, now, previous);
        if (!next) return { why: "it committed no change" };
        save(r, next, previous);
        return { outcome: next };
      } catch (e) {
        return { ...(previous ? { outcome: previous } : {}), why: (e as Error).message };
      }
    };
    return { r, ...attempt() };
  });
  return {
    rows: results
      .flatMap(({ r, outcome }) =>
        outcome ? [{ started: r.start.ts ?? 0, task: r.start.task, factory: r.record.factory, variant: r.record.variant, topo: r.record.topo, outcome }] : [],
      )
      .sort((a, b) => a.started - b.started),
    skipped: results.flatMap(({ r, why }) => (why ? [{ run: r.run, why }] : [])),
    hints,
  };
}
