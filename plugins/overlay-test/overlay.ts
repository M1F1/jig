// Runs tests against a copy of the project: copies the worktree to {out}/copy (symlinks stay
// symlinks, .git is left out), changes the copy, and runs the command there. Either the files of a
// directory are laid over it (tests that are not part of the project), or the files that match the
// globs go back to their versions at the base commit (the old tests against the new code). The
// worktree and its git data are never changed, and the laid-over files never enter it.
//   bun overlay.ts <cwd> <out> <base> --files <dir or ""> --from-base [glob...] -- <cmd...>
// In <cmd>, "{files}" stands for the laid-over, or restored, test files.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, relative } from "node:path";
import { globToRegex } from "../../src/flow/permissions.ts"; // from_base reads globs as the suite's `protect` does

// *.test.* and *.spec.* (JS/TS), test_*.py and *_test.py / *_test.go; and bun's _test and _spec
const TEST_FILE = /([._](test|spec)\.[cm]?[jt]sx?|(^|\/)test_[^/]*\.py|_test\.(py|go))$/;

/** Pure: whether a test runner would take this file for a test (a fixture or a helper is not one). */
export const isTestFile = (path: string) => TEST_FILE.test(path);

/**
 * Pure: the command with "{files}" replaced by the test files among `files` (all of them when none
 * looks like a test). They start with "./", so a runner reads them as paths, not as name filters.
 * A whole-argument "{files}" becomes several arguments.
 */
export function expandCmd(cmd: string[], files: string[]): string[] {
  const tests = files.filter(isTestFile);
  const paths = (tests.length ? tests : files).map((f) => `./${f}`);
  return cmd.flatMap((a) => (a === "{files}" ? paths : [a.replaceAll("{files}", () => paths.join(" "))]));
}

export type Entry = { mode: string; oid: string; path: string };

/** Pure: the files and symlinks of `git ls-tree -r -z` output that match one of the globs (a submodule is neither). */
export function matchingEntries(lsTree: string, globs: string[]): Entry[] {
  const res = globs.map(globToRegex);
  return lsTree.split("\0").flatMap((record) => {
    const tab = record.indexOf("\t");
    const [mode, type, oid] = record.slice(0, tab).split(" ");
    const path = record.slice(tab + 1);
    return tab >= 0 && type === "blob" && res.some((r) => r.test(path)) ? [{ mode, oid, path }] : [];
  });
}

export type Args = { cwd: string; out: string; base: string; files: string; fromBase: string[]; cmd: string[] };

/** Pure: the script's arguments; nothing when they do not have that shape. */
export function parseArgs([cwd, out, base, filesFlag, files, fromFlag, ...rest]: string[]): Args | undefined {
  const end = rest.indexOf("--");
  const cmd = rest.slice(end + 1);
  const shaped = filesFlag === "--files" && fromFlag === "--from-base" && end >= 0 && cmd.length > 0;
  return shaped ? { cwd, out, base, files, fromBase: rest.slice(0, end), cmd } : undefined;
}

const lstat = (path: string) => lstatSync(path, { throwIfNoEntry: false });

/** Edge: copy one file or symlink; a symlink keeps its target as written. */
function copyEntry(from: string, to: string) {
  const s = lstatSync(from);
  if (s.isSymbolicLink()) symlinkSync(readlinkSync(from), to);
  else if (s.isFile()) copyFileSync(from, to);
}

/** Edge: copy a directory tree, without any `.git`. */
export function copyTree(from: string, to: string) {
  mkdirSync(to, { recursive: true });
  readdirSync(from, { withFileTypes: true })
    .filter((e) => e.name !== ".git")
    .forEach((e) => (e.isDirectory() ? copyTree : copyEntry)(join(from, e.name), join(to, e.name)));
}

/** Edge: the files and symlinks under a directory, relative to it, sorted. */
export const listFiles = (root: string, dir = root): string[] =>
  readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? listFiles(root, join(dir, e.name)) : [relative(root, join(dir, e.name))]))
    .sort();

/**
 * Edge: make `path` a real directory. A symlink there is replaced by a copy of what it points to:
 * writing through it could reach the worktree, or the project behind a linked path.
 */
function realDirectory(path: string) {
  const s = lstat(path);
  if (s?.isDirectory()) return;
  const target = s?.isSymbolicLink() && statSync(path, { throwIfNoEntry: false })?.isDirectory() ? realpathSync(path) : undefined;
  if (s) rmSync(path, { force: true });
  if (target) copyTree(target, path);
  else mkdirSync(path);
}

/** Edge: put a file or symlink at `dest`/`file` with `write`, replacing what is there. */
function place(dest: string, file: string, write: (to: string) => void) {
  const parts = file.split("/");
  parts.slice(0, -1).forEach((_, i) => realDirectory(join(dest, ...parts.slice(0, i + 1))));
  const to = join(dest, file);
  rmSync(to, { recursive: true, force: true }); // a symlink is removed, not followed
  mkdirSync(dirname(to), { recursive: true });
  write(to);
}

/** Edge: lay the tree of `files` over `dest`, replacing files of the same path. */
export function layOver(files: string, dest: string): string[] {
  const all = listFiles(files);
  all.forEach((file) => {
    place(dest, file, (to) => copyEntry(join(files, file), to));
  });
  return all;
}

/** Edge: read from a repo's git data. Replace refs are ignored: they could stand in for what base holds. */
function gitRead(repo: string, args: string[]): Buffer {
  const r = spawnSync("git", ["--no-replace-objects", ...args], { cwd: repo, maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${String(r.error ?? r.stderr).trim()}`);
  return r.stdout;
}

/**
 * Edge: in `dest`, put every file that matches a glob and exists at `base` back to its version there.
 * Files added since stay. `repo` is only read.
 */
export function restore(repo: string, base: string, globs: string[], dest: string): string[] {
  const entries = matchingEntries(gitRead(repo, ["ls-tree", "-r", "-z", base]).toString("utf8"), globs);
  entries.forEach(({ mode, oid, path }) => {
    const content = gitRead(repo, ["cat-file", "blob", oid]);
    place(dest, path, (to) => {
      if (mode === "120000") return symlinkSync(content.toString("utf8"), to);
      writeFileSync(to, content);
      if (mode === "100755") chmodSync(to, 0o755);
    });
  });
  return entries.map((e) => e.path);
}

// bun test writes no report when a test file does not load (it imports what is not there yet)
const NO_REPORT = `<testsuites><testsuite><testcase classname="overlay-test" name="load"><error message="the test command failed and wrote no report (a test file did not load?)"/></testcase></testsuite></testsuites>\n`;

/** Edge: make the copy the command runs in. Returns the files put there, or why there are none. */
function prepare({ cwd, base, files, fromBase }: Args, copy: string): string[] | string {
  if (!files === !fromBase.length) return "needs exactly one of files and from_base";
  if (files && !statSync(files, { throwIfNoEntry: false })?.isDirectory()) return `no directory ${files}`;
  copyTree(cwd, copy);
  if (files) {
    const laid = layOver(files, copy);
    return laid.length ? laid : `no file in ${files}`;
  }
  const restored = restore(cwd, base, fromBase, copy);
  // globs that match nothing would check nothing, and pass
  return restored.length ? restored : `no file at ${base} matches ${fromBase.join(", ")}`;
}

/** Edge: the plugin's run. Exits with the command's code, or 2 when it could not run it. */
function main(argv: string[]): number {
  const a = parseArgs(argv);
  if (!a) {
    console.error('usage: overlay.ts <cwd> <out> <base> --files <dir or ""> --from-base [glob...] -- <cmd...>');
    return 2;
  }
  const copy = join(a.out, "copy");
  const put = prepare(a, copy);
  if (typeof put === "string") {
    console.error(`overlay-test: ${put}`);
    return 2;
  }
  const [bin, ...args] = expandCmd(a.cmd, put);
  const path = [join(copy, "node_modules/.bin"), join(copy, ".venv/bin"), process.env.PATH ?? ""].join(delimiter);
  const r = spawnSync(bin, args, { cwd: copy, env: { ...process.env, PATH: path }, stdio: "inherit" });
  if (r.error) console.error(`overlay-test: ${bin}: ${r.error.message}`);
  // exit code 1 says "tests failed"; other codes mean the command itself did not work
  const report = join(a.out, "junit.xml");
  if (r.status === 1 && !existsSync(report)) writeFileSync(report, NO_REPORT);
  return r.status ?? 2;
}

if (import.meta.main) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (e) {
    // exit code 1 would read as "tests failed"
    console.error(`overlay-test: ${(e as Error).message}`);
    process.exit(2);
  }
}
