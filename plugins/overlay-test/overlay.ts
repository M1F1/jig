// Runs tests that are not part of the project: copies the worktree to {out}/copy (symlinks stay
// symlinks, .git is left out), lays the files of a directory over the copy, and runs the command
// there. The worktree is never changed, and the laid-over files never enter it.
//   bun overlay.ts <cwd> <out> <files-dir> <cmd...>
// In <cmd>, "{files}" stands for the laid-over test files.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, relative } from "node:path";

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

/** Edge: lay the tree of `files` over `dest`, replacing files of the same path. */
export function layOver(files: string, dest: string): string[] {
  const all = listFiles(files);
  all.forEach((file) => {
    const parts = file.split("/");
    parts.slice(0, -1).forEach((_, i) => realDirectory(join(dest, ...parts.slice(0, i + 1))));
    const to = join(dest, file);
    rmSync(to, { recursive: true, force: true }); // a symlink is removed, not followed
    mkdirSync(dirname(to), { recursive: true });
    copyEntry(join(files, file), to);
  });
  return all;
}

// bun test writes no report when a test file does not load (it imports what is not there yet)
const NO_REPORT = `<testsuites><testsuite><testcase classname="overlay-test" name="load"><error message="the test command failed and wrote no report (a test file did not load?)"/></testcase></testsuite></testsuites>\n`;

/** Edge: the plugin's run. Exits with the command's code, or 2 when it could not run it. */
function main([cwd, out, files, ...cmd]: string[]): number {
  if (!cwd || !out || !files || !cmd.length) {
    console.error("usage: overlay.ts <cwd> <out> <files-dir> <cmd...>");
    return 2;
  }
  if (!statSync(files, { throwIfNoEntry: false })?.isDirectory()) {
    console.error(`overlay-test: no directory ${files}`);
    return 2;
  }
  const copy = join(out, "copy");
  copyTree(cwd, copy);
  const laid = layOver(files, copy);
  if (!laid.length) {
    console.error(`overlay-test: no file in ${files}`);
    return 2;
  }
  const [bin, ...args] = expandCmd(cmd, laid);
  const path = [join(copy, "node_modules/.bin"), join(copy, ".venv/bin"), process.env.PATH ?? ""].join(delimiter);
  const r = spawnSync(bin, args, { cwd: copy, env: { ...process.env, PATH: path }, stdio: "inherit" });
  if (r.error) console.error(`overlay-test: ${bin}: ${r.error.message}`);
  // exit code 1 says "tests failed"; other codes mean the command itself did not work
  const report = join(out, "junit.xml");
  if (r.status === 1 && !existsSync(report)) writeFileSync(report, NO_REPORT);
  return r.status ?? 2;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
