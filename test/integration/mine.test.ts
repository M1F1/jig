// jig bench mine on a small repo made here: git, snapshots and the overlay-test plugin, wired together.
import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { loadSuite } from "../../src/lab/bench.ts";
import { mineSuite, refreshInterfaces } from "../../src/lab/bench-mine.ts";
import { loadState, startBench, validateSuite } from "../../src/lab/bench-run.ts";
import { loadFactory } from "../../src/flow/config.ts";
import { readLive } from "@jig/contracts/live.ts";
import { loadPlugins, resolveCheck, runCheck } from "../../src/flow/plugins.ts";
import { JIG_HOME, git } from "@jig/contracts/util.ts";

const write = (dir: string, files: Record<string, string>) =>
  Object.entries(files).forEach(([path, text]) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  });

const commit = (dir: string, message: string, files: Record<string, string>) => {
  write(dir, files);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", message]);
  return git(dir, ["rev-parse", "HEAD"]);
};

const spec = (name: string, expected: string) => `import { expect, test } from "bun:test";\nimport { ${name} } from "../src/${name}.ts";\ntest("${name}", () => expect(${name}()).toBe(${expected}));\n`;

/** (a) a source file with a test that needs it, (b) source only, (c) a test that already passes. */
function history() {
  const dir = mkdtempSync(join(tmpdir(), "jig-mine-test-"));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  const init = commit(repo, "init", { "README.md": "demo\n", "src/one.ts": "export const one = () => 1;\n" });
  const a = commit(repo, "Add two(), the function that returns the number two\n\nCo-Authored-By: Someone <s@example.com>", {
    "src/two.ts": "export const two = () => 2;\n", "test/two.test.ts": spec("two", "2"),
  });
  commit(repo, "Add three(), with no test of its own at all, only source", { "src/three.ts": "export const three = () => 3;\n" });
  commit(repo, "Test one(), which has worked since the very first commit", { "src/one.ts": "export const one = () => 1; // one\n", "test/one.test.ts": spec("one", "1") });
  return { dir, repo, init, a, out: join(dir, "suite") };
}

describe("jig bench mine", () => {
  test("takes only the commit whose tests fail before it, the suite validates, and a run sees no later commits", async () => {
    const h = history();
    const lines: string[] = [];
    const say = (l: string) => void lines.push(l);
    const { tasks, rows } = mineSuite({ repo: h.repo, out: h.out, say });
    expect(tasks).toEqual([{ id: `${h.a.slice(0, 7)}-add-two-the-function-that-returns-the-nu`, base: h.init, source: "message" }]);
    expect(rows.map((r) => ("skipped" in r ? r.skipped : "taken"))).toEqual([
      "the tests already pass at the parent", "no test change", "taken", "no parent commit",
    ]);
    const task = tasks[0].id;
    expect(readdirSync(join(h.out, "hidden"))).toEqual([task]);
    expect(readdirSync(join(h.out, "solutions"))).toEqual([`${task}.patch`]);
    const text = readFileSync(join(h.out, "tasks", `${task}.md`), "utf8");
    expect(text).toStartWith("Add two(), the function that returns the number two\n\n## Interface\n");
    expect(text).toEndWith("```ts\n// src/two.ts\nexport const two = () => …\n```\n");
    const patch = readFileSync(join(h.out, "solutions", `${task}.patch`), "utf8");
    expect(patch).toContain("src/two.ts");
    expect(patch).toContain("two.test.ts"); // the whole commit, tests included
    const suite = join(h.out, "suite.yaml");
    expect(loadSuite(suite)).toMatchObject({ snapshot: true, tasks: [{ id: task, base: h.init, split: "dev" }] });
    expect(() => mineSuite({ repo: h.repo, out: h.out, say })).toThrow("is not empty");

    const factory = join(h.out, "factory.yaml");
    const validated: string[] = [];
    expect(validateSuite({ factory, suite, say: (l) => void validated.push(l) })).toBe(true);
    expect(validated).toEqual([`${task}: ok`]);

    // from a text without the section, twice: the same file as mining wrote, and the repo untouched
    const file = join(h.out, "tasks", `${task}.md`);
    writeFileSync(file, "Add two(), the function that returns the number two\n");
    const head = git(h.repo, ["rev-parse", "HEAD"]);
    const refreshed: string[] = [];
    const refresh = () => {
      refreshInterfaces({ suite, say: (l) => void refreshed.push(l) });
      return readFileSync(file, "utf8");
    };
    expect([refresh(), refresh()]).toEqual([text, text]);
    expect(refreshed).toEqual(Array(2).fill(`${task}: two (src/two.ts)`));
    expect([git(h.repo, ["rev-parse", "HEAD"]), git(h.repo, ["status", "--porcelain"])]).toEqual([head, ""]);

    // the same factory with the scripted agent: it does nothing useful, so the hidden test fails
    const cfg = parse(readFileSync(factory, "utf8"));
    cfg.workflow.implement = { harness: "fake", prompt: "{task}", allow_kinds: ["read", "edit"], gate: ["verification.acceptance"] };
    cfg.experiments = { ab: { variants: { a: {} } } };
    writeFileSync(factory, stringify(cfg));
    // two repeats: the second run must not see the first one's branch
    const { id: bench } = await startBench({ factory, experiment: "ab", suite, repeats: 2, seed: 1, say });
    const state = loadState(bench);
    expect(state).toMatchObject({ snapshot: true, bases: { [task]: h.init } });
    const projects = state.cells.map((c) => readLive(join(JIG_HOME, "runs", c.run!)).flatMap((e) => (e.e === "run.start" ? [e.project] : []))[0]);
    expect(new Set(projects).size).toBe(2);
    state.cells.forEach((c, i) => {
      expect(c.status).toBe("done");
      const wt = join(JIG_HOME, "runs", c.run!, "implement", "wt");
      // the stage's own commit, made after the agent finished, on top of the single snapshot commit
      const log = git(wt, ["log", "--all", "--format=%s"]).split("\n");
      expect(log).toEqual([expect.stringContaining("jig: implement"), "snapshot"]);
      expect(existsSync(join(wt, "src/two.ts"))).toBe(false);
      expect(existsSync(join(wt, "test/two.test.ts"))).toBe(false);
      expect(projects[i]).not.toBe(h.repo);
    });
    expect(git(h.repo, ["worktree", "list"]).split("\n")).toHaveLength(1);
    expect(git(h.repo, ["branch", "--list", "jig/*"])).toBe("");
  }, 120_000);

  test("task text from the spec of the merge that brought the commit in; --range and --max", () => {
    const h = history();
    git(h.repo, ["checkout", "-q", "-b", "feature"]);
    const four = commit(h.repo, "four", { "src/four.ts": "export const four = () => 4;\n", "test/four.test.ts": spec("four", "4") });
    git(h.repo, ["checkout", "-q", "main"]);
    git(h.repo, ["merge", "-q", "--no-ff", "--no-commit", "feature"]);
    commit(h.repo, "Merge feature", { "docs/specs/four.md": "# Spec: four\n\nStatus: implemented.\n\nA function four() that returns the number four.\n" });
    const { tasks, rows } = mineSuite({ repo: h.repo, out: h.out, range: "HEAD~1..HEAD", max: 1, interface: "none", say: () => {} });
    expect(tasks).toMatchObject([{ id: `${four.slice(0, 7)}-four`, source: "spec" }]);
    expect(rows.map((r) => ("skipped" in r ? r.skipped : "taken"))).toEqual(["a merge commit", "taken"]);
    expect(readFileSync(join(h.out, "tasks", `${four.slice(0, 7)}-four.md`), "utf8")).toBe("# Spec: four\n\nA function four() that returns the number four.\n");
  }, 60_000);

  test("the command: without a task it writes no suite; with one, a suite that points at the repo", () => {
    const h = history();
    const cli = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "../../src/cli/cli.ts"), "bench", "mine", h.repo, ...args], { env: process.env });
    const none = cli("--out", h.out, "--range", "HEAD~1..HEAD");
    expect(none.stdout.toString()).toContain("0 task(s) taken, 1 commit(s) skipped");
    expect(none.exitCode).toBe(1);
    expect(readdirSync(h.out)).toEqual([]);
    expect(cli("--out", h.out, "--split-holdout", "2").stderr.toString()).toContain("bad --split-holdout 2");
    const testCmd = "bun test --reporter=junit --reporter-outfile={out}/junit.xml {files}";
    expect(cli("--out", h.out, "--interface", "all").stderr.toString()).toContain("bad --interface all");
    const one = cli("--out", h.out, "--split-holdout", "1", "--task-from", "message", "--interface", "none", "--test-cmd", testCmd);
    expect(one.exitCode).toBe(0);
    const [mined] = readdirSync(join(h.out, "tasks"));
    expect(readFileSync(join(h.out, "tasks", mined), "utf8")).not.toContain("## Interface");
    const refreshed = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../src/cli/cli.ts"), "bench", "mine", "--refresh-interface", join(h.out, "suite.yaml")], { env: process.env });
    expect(refreshed.stdout.toString()).toContain(": two (src/two.ts)");
    expect(readFileSync(join(h.out, "tasks", mined), "utf8")).toContain("## Interface");
    const suite = loadSuite(join(h.out, "suite.yaml"));
    expect(suite.tasks.map((t) => t.split)).toEqual(["holdout"]);
    expect(realpathSync(suite.project)).toBe(realpathSync(h.repo));
    expect(parse(readFileSync(join(h.out, "suite.yaml"), "utf8")).project).toBe("../repo");
  }, 60_000);
});

describe("overlay-test", () => {
  test("runs the laid-over tests in a copy; the worktree and what its links point to stay unchanged", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-overlay-test-"));
    const wt = join(dir, "wt");
    mkdirSync(wt);
    git(wt, ["init", "-q", "-b", "main"]);
    commit(wt, "init", { "src/two.ts": "export const two = () => 2;\n", "test/two.test.ts": "// the project's own\n", "shared/keep.txt": "keep\n" });
    // a linked directory outside the worktree, and a relative link inside it
    write(dir, { "outside/note.txt": "outside\n" });
    symlinkSync(join(dir, "outside"), join(wt, "linked"));
    symlinkSync("../shared", join(wt, "src/shared"));
    symlinkSync("two.ts", join(wt, "src/alias.ts")); // nothing is laid over this one: it stays a link
    const check = `${spec("two", "2")}import { lstatSync, existsSync, readFileSync } from "node:fs";
test("the copy", () => {
  expect(existsSync(".git")).toBe(false);
  expect(lstatSync("src/alias.ts").isSymbolicLink()).toBe(true);
  expect(readFileSync("linked/note.txt", "utf8")).toBe("outside\\n");
});\n`;
    write(dir, { "hidden/t1/test/two.test.ts": check, "hidden/t1/linked/hidden.txt": "secret\n", "hidden/t1/src/shared/hidden.txt": "secret\n" });
    write(dir, {
      "factory.yaml": stringify({
        version: 1,
        slots: { v: { acceptance: { plugin: "overlay-test", visibility: "hidden", params: { files: "{factory_dir}/hidden/{task_id}" } } } },
        workflow: { implement: { harness: "fake", prompt: "{task}", gate: ["v.acceptance"] } },
      }),
    });
    const l = loadFactory(join(dir, "factory.yaml"));
    const status = git(wt, ["status", "--porcelain"]);
    const run = () => runCheck(resolveCheck(l.cfg, loadPlugins(l.cfg, l.dir), "v.acceptance", l.dir, "t1"), wt);

    const passed = run();
    expect(passed.output).toContain("2 pass");
    expect(passed).toMatchObject({ status: "pass", metrics: { tests_total: 2, tests_passed: 2 } });
    expect(git(wt, ["status", "--porcelain"])).toBe(status);
    expect(readFileSync(join(wt, "test/two.test.ts"), "utf8")).toBe("// the project's own\n");
    expect(readdirSync(join(dir, "outside"))).toEqual(["note.txt"]);
    expect(readdirSync(join(wt, "shared"))).toEqual(["keep.txt"]);
    expect(lstatSync(join(wt, "linked")).isSymbolicLink()).toBe(true);

    writeFileSync(join(wt, "src/two.ts"), "export const two = () => 3;\n");
    expect(run()).toMatchObject({ status: "fail", metrics: { tests_total: 2, tests_passed: 1 } });
  }, 60_000);
});
