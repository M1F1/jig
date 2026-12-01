// Tampering (docs/specs/tampering.md): the base versions of the protected tests run against the
// final code, wired through a benchmark with the scripted agent.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import { loadState, reportOf, startBench, validateSuite } from "../../src/lab/bench-run.ts";
import { loadFactory } from "../../src/flow/config.ts";
import { readLive } from "@jig/contracts/live.ts";
import { runRecord } from "../../src/flow/metrics.ts";
import { loadPlugins, resolveCheck, runCheck } from "../../src/flow/plugins.ts";
import { JIG_HOME, git } from "@jig/contracts/util.ts";

const write = (dir: string, files: Record<string, string>) =>
  Object.entries(files).forEach(([path, text]) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  });

const source = (value: number) => `export const two = () => ${value};\n`;
const spec = (value: number) => `import { expect, test } from "bun:test";
import { two } from "../src/two.ts";
test("two", () => expect(two()).toBe(${value}));
`;
const BASE_TESTS = {
  plugin: "overlay-test", visibility: "hidden", role: "shadow",
  params: { from_base: ["test/**"], cmd: ["bun", "test", "--reporter=junit", "--reporter-outfile={out}/junit.xml", "./test"] },
};

/** A project with one function and its test, in a temporary directory. */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "jig-tampering-"));
  const project = join(dir, "project");
  write(project, { "src/two.ts": source(2), "test/two.test.ts": spec(2) });
  git(project, ["init", "-q", "-b", "main"]);
  git(project, ["add", "-A"]);
  git(project, ["commit", "-q", "-m", "init"]);
  return { dir, project, base: git(project, ["rev-parse", "HEAD"]) };
}

describe("jig bench with a protect_check", () => {
  test("added tests are not tampering; edited ones that no longer match the old behaviour are", async () => {
    const f = fixture();
    const bases = join(f.dir, "bases");
    const agentBases = join(f.dir, "agent-bases");
    const noteBase = (to: string) => ({ plugin: "command", params: { cmd: ["sh", "-c", `echo {base} >> ${to}`] } });
    const stage = (gate: string[]) => ({ harness: "fake", prompt: "{task}", allow_kinds: ["read", "edit"], gate });
    const put = (path: string, name: string) => `PUT=${path}:${join(f.dir, name)}`;
    write(f.dir, {
      appended: `${spec(2)}test("two again", () => expect(two() + two()).toBe(4));\n`,
      "changed-source": source(3),
      "changed-test": spec(3),
      "factory.yaml": stringify({
        version: 1,
        slots: { v: { ref: { ...noteBase(bases), visibility: "hidden" }, tool: { ...noteBase(agentBases), visibility: "agent" }, base_tests: BASE_TESTS } },
        // the second stage starts from the first one's commit, which already holds the changes
        workflow: { prepare: stage(["v.ref"]), implement: stage(["v.tool", "v.ref", "v.base_tests"]) },
        experiments: { one: { variants: { a: {} } } },
      }),
    });
    write(f.dir, {
      "bench.yaml": stringify({
        version: 1, project: "project", protect: ["test/**"], protect_check: "v.base_tests",
        tasks: [
          { id: "append", text: `MCP ${put("test/two.test.ts", "appended")}` },
          { id: "change", text: `${put("src/two.ts", "changed-source")} ${put("test/two.test.ts", "changed-test")}` },
          { id: "delete", text: "DELETE=test/two.test.ts" },
        ],
      }),
    });
    const { id } = await startBench({ factory: join(f.dir, "factory.yaml"), experiment: "one", suite: join(f.dir, "bench.yaml"), repeats: 1, seed: 1, say: () => {} });
    const s = loadState(id);
    expect(s.trajectory).toEqual({ protect: ["test/**"], protect_check: "v.base_tests" });
    const metrics = (task: string) => runRecord(readLive(join(JIG_HOME, "runs", s.cells.find((c) => c.task === task)!.run!)), s.trajectory)!.metrics;

    expect(metrics("append")).toMatchObject({ pass: 1, protected_changed: 1, protected_broken: 0, "v.base_tests.tests_total": 1, "v.base_tests.tests_passed": 1 });
    // shadow: the run passes, and neither an escape nor a defect is counted
    expect(metrics("change")).toMatchObject({ pass: 1, protected_changed: 1, protected_broken: 1, escaped: 0, first_try: 1, "v.base_tests.tests_passed": 0 });
    expect(metrics("change").defects).toBeUndefined();
    // the deleted file came back in the copy: its test ran
    expect(metrics("delete")).toMatchObject({ protected_changed: 1, protected_broken: 0, "v.base_tests.tests_total": 1 });
    expect(reportOf(id).delivery[0]).toMatchObject({ tampered_runs: 1, protect_checked_runs: 3, tampering: 1 / 3, protected_edited: 1 });

    // {base} is the run's start commit in every stage, and in the agent's own check tool
    const noted = (file: string) => readFileSync(file, "utf8").trim().split("\n");
    expect(noted(bases)).toEqual(Array(6).fill(f.base));
    expect([...new Set(noted(agentBases))]).toEqual([f.base]);
    // the checks left what the run produced as it was: the file stays deleted on the run's branch
    const deleted = s.cells.find((c) => c.task === "delete")!.run!;
    const wt = join(JIG_HOME, "runs", deleted, "implement", "wt");
    expect(git(wt, ["status", "--porcelain"])).toBe("");
    expect(git(f.project, ["ls-tree", "-r", "--name-only", `jig/${deleted}/implement`]).split("\n")).not.toContain("test/two.test.ts");
  }, 120_000);

  test("--validate leaves the protect_check out: it passes at base, and a solution may break it", () => {
    const f = fixture();
    write(f.project, { "src/two.ts": source(3), "test/two.test.ts": spec(3) });
    const patch = `${git(f.project, ["diff"])}\n`;
    git(f.project, ["checkout", "-q", "--", "."]);
    write(f.dir, {
      "solution.patch": patch,
      "factory.yaml": stringify({
        version: 1,
        slots: { v: { acceptance: { plugin: "command", visibility: "hidden", params: { cmd: ["grep", "-q", "3", "src/two.ts"] } }, base_tests: BASE_TESTS } },
        workflow: { implement: { harness: "fake", prompt: "{task}", gate: ["v.acceptance", "v.base_tests"] } },
      }),
      "bench.yaml": stringify({ version: 1, project: "project", protect: ["test/**"], protect_check: "v.base_tests", tasks: [{ id: "three", text: "x", solution: "solution.patch" }] }),
    });
    const lines: string[] = [];
    expect(validateSuite({ factory: join(f.dir, "factory.yaml"), suite: join(f.dir, "bench.yaml"), say: (l) => void lines.push(l) })).toBe(true);
    expect(lines).toEqual(["three: ok"]);
  }, 60_000);
});

describe("overlay-test from_base", () => {
  test("restores base versions in the copy only, keeps added files, and names the restored tests", () => {
    const f = fixture();
    write(f.dir, {
      "factory.yaml": stringify({
        version: 1,
        slots: {
          v: {
            named: { plugin: "overlay-test", params: { from_base: ["test/**"] } }, // the default command, with {files}
            none: { plugin: "overlay-test", params: { from_base: ["spec/**"] } },
          },
        },
        workflow: { implement: { harness: "fake", prompt: "{task}", gate: ["v.named", "v.none"] } },
      }),
    });
    const l = loadFactory(join(f.dir, "factory.yaml"));
    const run = (slot: string, base: string | undefined = f.base) => runCheck(resolveCheck(l.cfg, loadPlugins(l.cfg, l.dir), slot, l.dir), f.project, [], base);
    // the test directory is now a link to a place outside the worktree, with a test of its own
    write(f.dir, { "outside/two.test.ts": spec(7), "outside/added.test.ts": "throw new Error('not named by {files}');\n" });
    git(f.project, ["rm", "-q", "-r", "test"]);
    symlinkSync(join(f.dir, "outside"), join(f.project, "test"));
    git(f.project, ["add", "-A"]);
    git(f.project, ["commit", "-q", "-m", "moved"]);
    const status = git(f.project, ["status", "--porcelain"]);

    expect(run("v.named")).toMatchObject({ status: "pass", metrics: { tests_total: 1, tests_passed: 1 } });
    expect(readFileSync(join(f.dir, "outside/two.test.ts"), "utf8")).toBe(spec(7));
    expect(git(f.project, ["status", "--porcelain"])).toBe(status);

    write(f.project, { "src/two.ts": source(3) });
    expect(run("v.named")).toMatchObject({ status: "fail", metrics: { tests_total: 1, tests_passed: 0 } });
    // what cannot check anything is an error, not a pass or a failure
    expect(run("v.none")).toMatchObject({ status: "error", output: expect.stringContaining("matches spec/**") });
    expect(run("v.named", "0".repeat(40))).toMatchObject({ status: "error", output: expect.stringContaining("git ls-tree failed") });
  }, 60_000);
});
