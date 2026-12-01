// The kernel side of `jig bench mine`: read the history with git, write each candidate's hidden
// tests and solution, and keep the ones that validate on a snapshot of their parent. The decisions
// are in mine.ts. Also the interface sections of a suite's task texts (docs/specs/mine-interface.md).
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { parse } from "yaml";
import { listFiles } from "../../plugins/overlay-test/overlay.ts";
import { loadSuite, parseSuite } from "./bench.ts";
import { type Loaded, loadFactory } from "../flow/config.ts";
import { readLive } from "@jig/contracts/live.ts";
import {
  type Commit, DEFAULT_MAX_TASKS, DEFAULT_SRC_GLOBS, DEFAULT_TEST_CMD, DEFAULT_TEST_GLOBS, type InterfaceMode, LOG_ARGS, type MinedTask, type Read, type Row, type Source,
  type TaskSource, chooseText, factoryText, holdoutIds, interfaceNames, mergesOf, messageText, noRunnableTest, parseLog, renderInterface, renderMined, runOf, selectCommit,
  specPaths, suiteText, taskId, withInterface,
} from "./mine.ts";
import { type CheckResult, loadPlugins, runCheck } from "../flow/plugins.ts";
import { stageChecks } from "../flow/session.ts";
import { buildSnapshot, snapshotRepo } from "../flow/snapshot.ts";
import { JIG_HOME, binDirs, git } from "@jig/contracts/util.ts";
import { JIG_ROOT } from "../flow/root.ts";

export type MineInput = {
  repo: string; out: string; range?: string; max?: number; testGlobs?: string[]; srcGlobs?: string[]; testCmd?: string[];
  taskFrom?: TaskSource; interface?: InterfaceMode; splitHoldout?: number; seed?: number; say?: (line: string) => void;
};

/** Edge: git's output as bytes: file contents and patches must not be decoded or trimmed. */
function gitBytes(cwd: string, args: string[]): Buffer {
  const r = spawnSync("git", args, { cwd, maxBuffer: 1 << 29 });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${String(r.stderr || r.error).trim().split("\n").pop()}`);
  return r.stdout;
}

const history = (repo: string, range: string): Commit[] => parseLog(gitBytes(repo, [...LOG_ARGS, "--end-of-options", range, "--"]).toString("utf8"));

/** Edge: the task of a run on this machine, if its live log is here. */
function runTask(run: string): string | undefined {
  const dir = join(JIG_HOME, "runs", run);
  if (!existsSync(join(dir, "live.ndjson"))) return undefined;
  return readLive(dir).flatMap((e) => (e.e === "run.start" ? [e.task] : []))[0];
}

/** Edge: the first spec the commit changes that exists there; else one of the merge that brought it in. */
function specText(repo: string, commits: (Commit | undefined)[]): string | undefined {
  const found = commits.flatMap((c) => (c ? specPaths(c.files).map((path) => `${c.sha}:${path}`) : []));
  const at = found.find((object) => spawnSync("git", ["cat-file", "-e", object], { cwd: repo }).status === 0);
  return at === undefined ? undefined : gitBytes(repo, ["cat-file", "blob", at]).toString("utf8");
}

/** Edge: the raw task texts a commit has. */
function rawTexts(repo: string, c: Commit, merge: Commit | undefined): Partial<Record<Source, string>> {
  const run = runOf(c.subject);
  return { message: messageText(c), spec: specText(repo, [c, merge]), run: run ? runTask(run) : undefined };
}

/** Edge: write the commit's versions of its test files under `dir`; the count (deleted files have none). */
function writeHidden(repo: string, commit: string, paths: string[], dir: string): number {
  return paths.filter((path) => {
    const entry = gitBytes(repo, ["ls-tree", "-z", commit, "--", `:(literal)${path}`]).toString("utf8");
    const [mode, type] = entry.split(/\s/);
    if (type !== "blob") return false;
    const content = gitBytes(repo, ["cat-file", "blob", `${commit}:${path}`]);
    const file = join(dir, path);
    mkdirSync(dirname(file), { recursive: true });
    if (mode === "120000") symlinkSync(content.toString("utf8"), file);
    else writeFileSync(file, content);
    if (mode === "100755") chmodSync(file, 0o755);
    return true;
  }).length;
}

const patchOf = (repo: string, parent: string, commit: string, paths: string[]) =>
  gitBytes(repo, ["diff", "--binary", "--no-renames", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", parent, commit, "--", ...paths.map((p) => `:(literal)${p}`)]);

/** Edge: the files of a repo at a revision; "" is the index. */
const blobs = (repo: string, rev: string): Read => (path) => {
  const r = spawnSync("git", ["cat-file", "blob", `${rev}:${path}`], { cwd: repo, maxBuffer: 1 << 29 });
  return r.status === 0 ? r.stdout.toString("utf8") : undefined;
};

/** Edge: the names a task's interface section lists, and the section, from its hidden directory. */
function interfaceOf(hidden: string, base: Read, solution: Read) {
  const files = listFiles(hidden)
    .filter((path) => lstatSync(join(hidden, path)).isFile())
    .map((path) => ({ path, text: readFileSync(join(hidden, path), "utf8") }));
  const names = interfaceNames(files, base, solution);
  return { names, section: renderInterface(names, files) };
}

const why = (r: CheckResult) => r.output.trim().split("\n").filter(Boolean).at(-1)?.slice(0, 200) ?? "no output";

/**
 * Edge: rule 4, run the way the suite will run it, on a snapshot of the parent: the hidden check must
 * fail there, and pass with the solution applied. Returns why it does not.
 */
function validate(l: Loaded, repo: string, id: string, parent: string, solution: string): string | undefined {
  const tmp = mkdtempSync(join(tmpdir(), "jig-mine-"));
  try {
    const wt = snapshotRepo(repo, parent, join(tmp, "wt"), l.cfg.workspace.link);
    const check = stageChecks(l.cfg, loadPlugins(l.cfg, l.dir), l.cfg.workflow.implement, l.dir, id).hidden.find((c) => !c.judge)!;
    const start = git(wt, ["rev-parse", "HEAD"]);
    const run = () => runCheck(check, wt, binDirs(wt, repo, JIG_ROOT), start);
    const before = run();
    if (before.status === "pass") return "the tests already pass at the parent";
    if (before.status !== "fail") return `the tests could not run at the parent (${why(before)})`;
    git(wt, ["apply", "--whitespace=nowarn", solution]);
    const after = run();
    return after.status === "pass" ? undefined : `the tests do not pass with the commit (${why(after)})`;
  } catch (e) {
    return `validation failed (${(e as Error).message})`;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

type Context = { repo: string; out: string; l: Loaded; input: MineInput; cmd: string[]; merges: Map<string, Commit> };
type Taken = MinedTask & { source: Source };

/** Edge: one commit: its task, written to the suite directory, or why not. */
function mineCommit(x: Context, c: Commit): { task: Taken } | { skipped: string } {
  const globs = { src: x.input.srcGlobs ?? DEFAULT_SRC_GLOBS, test: x.input.testGlobs ?? DEFAULT_TEST_GLOBS };
  const selection = selectCommit(c, globs);
  if (!selection.ok) return { skipped: selection.reason };
  const unrunnable = noRunnableTest(x.cmd, selection.tests);
  if (unrunnable) return { skipped: unrunnable };
  const text = chooseText(x.input.taskFrom ?? "auto", rawTexts(x.repo, c, x.merges.get(c.sha)));
  if (!text.ok) return { skipped: text.reason };

  const id = taskId(c.sha, c.subject);
  const parent = c.parents[0];
  const hidden = join(x.out, "hidden", id);
  const solution = join(x.out, "solutions", `${id}.patch`);
  const drop = (reason: string) => {
    rmSync(hidden, { recursive: true, force: true });
    rmSync(solution, { force: true });
    return { skipped: reason };
  };
  // a deleted test has no version at the commit
  if (!writeHidden(x.repo, c.sha, selection.tests, hidden)) return drop("no test file to lay over (tests only deleted)");
  mkdirSync(dirname(solution), { recursive: true });
  // the whole commit: a change of behaviour also updates the tests that pinned the old one, and the
  // visible gates run those tests, so the source change alone would fail them
  writeFileSync(solution, patchOf(x.repo, parent, c.sha, [...selection.tests, ...selection.others]));
  const problem = validate(x.l, x.repo, id, parent, solution);
  if (problem) return drop(problem);
  mkdirSync(join(x.out, "tasks"), { recursive: true });
  const section = () => interfaceOf(hidden, blobs(x.repo, parent), blobs(x.repo, c.sha)).section;
  writeFileSync(join(x.out, "tasks", `${id}.md`), x.input.interface === "none" ? `${text.text}\n` : withInterface(text.text, section()));
  return { task: { id, base: parent, source: text.source } };
}

export type Mined = { tasks: Taken[]; rows: Row[] };

/** Edge: write a suite of tasks mined from a repo's history to `out`. */
export function mineSuite(input: MineInput): Mined {
  const say = input.say ?? console.log;
  const repo = git(resolve(input.repo), ["rev-parse", "--show-toplevel"]);
  const out = resolve(input.out);
  if (existsSync(out) && readdirSync(out).length) throw new Error(`--out ${input.out} is not empty`);
  const commits = history(repo, input.range ?? "HEAD");
  const bySha = new Map(commits.map((c) => [c.sha, c]));
  const merges = new Map([...mergesOf(commits)].map(([commit, merge]) => [commit, bySha.get(merge)!]));
  const cmd = input.testCmd ?? DEFAULT_TEST_CMD;
  const max = input.max ?? DEFAULT_MAX_TASKS;
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "factory.yaml"), factoryText(cmd));
  const x: Context = { repo, out, l: loadFactory(join(out, "factory.yaml")), input, cmd, merges };

  // newest first, one at a time: each validation runs the repo's tests
  const { tasks, rows } = commits.reduce<Mined>(
    (acc, c) => {
      const row = { sha: c.sha, subject: c.subject };
      if (acc.tasks.length >= max) return { ...acc, rows: [...acc.rows, { ...row, skipped: `--max ${max} reached` }] };
      const r = mineCommit(x, c);
      if ("skipped" in r) return { ...acc, rows: [...acc.rows, { ...row, ...r }] };
      say(`took ${r.task.id}`);
      return { tasks: [...acc.tasks, r.task], rows: [...acc.rows, { ...row, taken: { id: r.task.id, source: r.task.source } }] };
    },
    { tasks: [], rows: [] },
  );

  const holdout = holdoutIds(tasks.map((t) => t.id), input.splitHoldout ?? 0, input.seed ?? 1);
  say(`\n${renderMined(rows, holdout)}`);
  // a suite needs a task: without one, nothing is left behind
  if (!tasks.length) ["factory.yaml", "hidden", "solutions", "tasks"].forEach((f) => rmSync(join(out, f), { recursive: true, force: true }));
  else {
    // both real paths (git gives the repo's): a symlinked directory must not end up in the relative path
    writeFileSync(join(out, "suite.yaml"), suiteText(relative(realpathSync(out), repo) || ".", tasks, holdout));
    say(`\nsuite: ${join(input.out, "suite.yaml")}\nnext: read the tasks, edit factory.yaml, then jig bench --validate --suite ${join(input.out, "suite.yaml")} ${join(input.out, "factory.yaml")}`);
  }
  return { tasks, rows };
}

/** Edge: a task's interface at its base and with its solution applied, in a temporary snapshot. */
function suiteInterface(project: string, base: string, hidden: string, solution: string) {
  const tmp = mkdtempSync(join(tmpdir(), "jig-interface-"));
  try {
    const commit = git(project, ["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`]);
    const repo = buildSnapshot(project, commit, tmp);
    git(repo, ["apply", "--index", "--whitespace=nowarn", solution]);
    return interfaceOf(hidden, blobs(repo, "HEAD"), blobs(repo, ""));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Edge: write the interface section into the task files of an existing suite: of every task that has
 * a base, and hidden tests and a solution next to the suite. Nothing is written when one of them fails.
 */
export function refreshInterfaces(input: { suite: string; say?: (line: string) => void }): void {
  const say = input.say ?? console.log;
  const { project, path } = loadSuite(input.suite);
  const suite = parseSuite(parse(readFileSync(path, "utf8"))).suite!;
  const at = (p: string) => resolve(dirname(path), p);
  const results = suite.tasks.map((t) => {
    const hidden = at(join("hidden", t.id));
    const solution = at(join("solutions", `${t.id}.patch`));
    const base = t.base ?? suite.base;
    if (!t.file || !base || !existsSync(hidden) || !existsSync(solution)) {
      return { line: `${t.id}: skipped (needs a task file, a base, hidden/${t.id}/ and solutions/${t.id}.patch)` };
    }
    try {
      const { names, section } = suiteInterface(project, base, hidden, solution);
      const found = names.map((n) => `${n.name} (${n.module}${n.shown === undefined ? ", declaration not found" : ""})`);
      const file = at(t.file);
      return { line: `${t.id}: ${found.join(", ") || "no interface"}`, file, text: withInterface(readFileSync(file, "utf8"), section) };
    } catch (e) {
      throw new Error(`task ${t.id}: ${(e as Error).message}`);
    }
  });
  results.forEach((r) => {
    if (r.file !== undefined) writeFileSync(r.file, r.text);
    say(r.line);
  });
}
