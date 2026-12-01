import { describe, expect, test } from "bun:test";
import { parse } from "yaml";
import { expandCmd, isTestFile, matchingEntries, parseArgs } from "../../plugins/overlay-test/overlay.ts";
import { parseSuite, suiteHash, taskRef } from "../../src/lab/bench.ts";
import { resolveFactory } from "../../src/flow/config.ts";
import {
  type Commit, DEFAULT_SRC_GLOBS, DEFAULT_TEST_CMD, DEFAULT_TEST_GLOBS, MAX_ID, chooseText, cleanText, factoryText, holdoutIds, mergesOf, messageText,
  noRunnableTest, parseLog, pathGlob, renderMined, runOf, selectCommit, specPaths, splitCommand, suiteText, taskId,
} from "../../src/lab/mine.ts";

const globs = { src: DEFAULT_SRC_GLOBS, test: DEFAULT_TEST_GLOBS };
const file = (path: string, added = 1, deleted = 0) => ({ path, added, deleted });
const commit = (files: Commit["files"], parents = ["p"]) => ({ parents, files });
const SHA = "0123456789abcdef0123456789abcdef01234567";

describe("parseLog", () => {
  test("reads parents, message and numstat, binary files and merges included", () => {
    const out = [
      "\x01aaa\x02bbb ccc\x02Merge x\x02\x02\0\n1\t0\tdocs/specs/x.md\0",
      "\x01bbb\x02ddd\x02Add f\x02Why:\nbecause.\n\n\x02\0\n3\t2\tsrc/a b.ts\0-\t-\ttest/data.bin\0",
      "\x01ddd\x02\x02init\x02\x02\0",
    ].join("");
    expect(parseLog(out)).toEqual([
      { sha: "aaa", parents: ["bbb", "ccc"], subject: "Merge x", body: "", files: [file("docs/specs/x.md")] },
      { sha: "bbb", parents: ["ddd"], subject: "Add f", body: "Why:\nbecause.", files: [file("src/a b.ts", 3, 2), file("test/data.bin", 0, 0)] },
      { sha: "ddd", parents: [], subject: "init", body: "", files: [] },
    ]);
    expect(parseLog("")).toEqual([]);
  });
});

describe("globs", () => {
  test("**/ spans directories or none, * stays in one name", () => {
    expect(["test_a.py", "x/y/test_a.py"].every((p) => pathGlob("**/test_*.py").test(p))).toBe(true);
    expect(pathGlob("**/test_*.py").test("latest_a.py")).toBe(false);
    expect(pathGlob("src/**").test("src/a/b.ts")).toBe(true);
    expect(pathGlob("src/**").test("lib/src/a.ts")).toBe(false);
    expect(pathGlob("src/*.ts").test("src/a/b.ts")).toBe(false);
    expect(pathGlob("a?c.ts").test("abc.ts")).toBe(true);
    expect(pathGlob("a.c").test("abc")).toBe(false);
  });
});

describe("commit selection", () => {
  test("source and tests together; the rest of the diff belongs to the solution", () => {
    const c = commit([file("src/a.ts"), file("test/a.test.ts"), file("README.md"), file("src/b.test.ts")]);
    expect(selectCommit(c, globs)).toEqual({ ok: true, tests: ["test/a.test.ts", "src/b.test.ts"], others: ["src/a.ts", "README.md"] });
  });
  test("merges, root commits, no tests, only tests", () => {
    const both = [file("src/a.ts"), file("test/a.test.ts")];
    expect(selectCommit(commit(both, ["a", "b"]), globs)).toEqual({ ok: false, reason: "a merge commit" });
    expect(selectCommit(commit(both, []), globs)).toEqual({ ok: false, reason: "no parent commit" });
    expect(selectCommit(commit([file("src/a.ts")]), globs)).toEqual({ ok: false, reason: "no test change" });
    expect(selectCommit(commit([file("test/a.test.ts"), file("docs/x.md")]), globs)).toEqual({ ok: false, reason: "no source change" });
    expect(selectCommit(commit([file("src/a.test.ts")]), globs)).toEqual({ ok: false, reason: "no source change" });
  });
  test("the size limits are inclusive", () => {
    const c = (src: number, tests: number) => commit([file("src/a.ts", src, 0), file("test/a.test.ts", 0, tests)]);
    expect(selectCommit(c(300, 300), globs).ok).toBe(true);
    expect(selectCommit(c(301, 300), globs)).toEqual({ ok: false, reason: "too large (601 changed lines, at most 600)" });
    expect(selectCommit(c(1, 301), globs)).toEqual({ ok: false, reason: "tests too large (301 changed lines, at most 300)" });
  });
  test("other globs", () => {
    const c = commit([file("lib/a.py"), file("spec/a.py")]);
    expect(selectCommit(c, { src: ["lib/**"], test: ["spec/**"] })).toEqual({ ok: true, tests: ["spec/a.py"], others: ["lib/a.py"] });
  });
  test("a command that takes {files} needs a runnable test file", () => {
    expect(noRunnableTest(DEFAULT_TEST_CMD, ["test/fixture.json"])).toContain("no runnable test file");
    expect(noRunnableTest(DEFAULT_TEST_CMD, ["test/fixture.json", "test/a.test.ts"])).toBeUndefined();
    expect(noRunnableTest(["pytest"], ["test/fixture.json"])).toBeUndefined();
  });
});

describe("overlay-test: from_base", () => {
  test("the files and symlinks of the base tree that match a glob", () => {
    const tree = ["100644 blob a1\ttest/a.test.ts", "100755 blob a2\ttest/deep/run me.sh", "120000 blob a3\ttest/link", "160000 commit a4\ttest/sub", "100644 blob a5\tsrc/a.ts", ""].join("\0");
    expect(matchingEntries(tree, ["test/**"])).toEqual([
      { mode: "100644", oid: "a1", path: "test/a.test.ts" },
      { mode: "100755", oid: "a2", path: "test/deep/run me.sh" },
      { mode: "120000", oid: "a3", path: "test/link" },
    ]);
    expect(matchingEntries(tree, ["src/*.ts", "test/link"]).map((e) => e.path)).toEqual(["test/link", "src/a.ts"]);
    expect(matchingEntries(tree, ["docs/**"])).toEqual([]);
    expect(matchingEntries("", ["**"])).toEqual([]);
  });
  test("the script's arguments", () => {
    const argv = ["/wt", "/out", "abc", "--files", "", "--from-base", "test/**", "--", "bun", "test", "--", "x"];
    expect(parseArgs(argv)).toEqual({ cwd: "/wt", out: "/out", base: "abc", files: "", fromBase: ["test/**"], cmd: ["bun", "test", "--", "x"] });
    expect(parseArgs(argv.slice(0, 8))).toBeUndefined(); // no command
    expect(parseArgs(["/wt", "/out", "abc", "--files", "d", "--from-base", "bun"])).toBeUndefined(); // no "--"
    expect(parseArgs(["/wt", "/out", "/files", "bun", "test"])).toBeUndefined();
  });
});

describe("overlay-test: the command", () => {
  test("test files by name", () => {
    expect(["a.test.ts", "x/a.spec.tsx", "a_test.js", "test_a.py", "x/a_test.go", "a.test.mjs"].filter(isTestFile)).toHaveLength(6);
    expect(["test/setup.ts", "latest_a.py", "a.test.json", "contest.ts"].filter(isTestFile)).toEqual([]);
  });
  test("{files} becomes the test files, as paths; all files when none is a test", () => {
    expect(expandCmd(["bun", "test", "{files}"], ["test/a.test.ts", "test/setup.ts", "b.test.ts"])).toEqual(["bun", "test", "./test/a.test.ts", "./b.test.ts"]);
    expect(expandCmd(["run", "{files}"], ["x.json"])).toEqual(["run", "./x.json"]);
    expect(expandCmd(["sh", "-c", "t {files}"], ["a.test.ts", "b.test.ts"])).toEqual(["sh", "-c", "t ./a.test.ts ./b.test.ts"]);
    expect(expandCmd(["pytest"], ["a.py"])).toEqual(["pytest"]);
  });
});

describe("the merge that brought a commit in", () => {
  const c = (sha: string, ...parents: string[]) => ({ sha, parents });
  test("the commits of the side branch, not those of the first parent", () => {
    // m2 merges d; m1 merges b and c into a
    const commits = [c("m2", "e", "d"), c("e", "m1"), c("d", "m1"), c("m1", "a", "c"), c("c", "b"), c("b", "base"), c("a", "base"), c("base")];
    expect(Object.fromEntries(mergesOf(commits))).toEqual({ c: "m1", b: "m1", d: "m2" });
  });
  test("the oldest merge wins, and parents outside the range are ignored", () => {
    const commits = [c("m2", "x", "m1"), c("m1", "y", "b"), c("b", "outside")];
    expect(Object.fromEntries(mergesOf(commits))).toEqual({ b: "m1", m1: "m2" });
  });
});

describe("task text", () => {
  test("diff-like lines go, bullets stay", () => {
    const text = "Fix the total.\n\ndiff --git a/x b/x\nindex 0a1b..2c3d 100644\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n context\nAfter the hunk.\n- a bullet\n```diff\n+secret\n```\nEnd.";
    expect(cleanText(text, "message")).toBe("Fix the total.\n\nAfter the hunk.\n- a bullet\nEnd.");
  });
  test("trailers go: known ones anywhere, and a closing trailer block", () => {
    expect(cleanText("Add f\n\nBody.\n\nCo-Authored-By: A <a@x>\nSigned-off-by: B <b@x>", "message")).toBe("Add f\n\nBody.");
    expect(cleanText("Add f\n\nBody.\n\nFixes: 12\nBug-Id: 9", "message")).toBe("Add f\n\nBody.");
    expect(cleanText("Add f\nco-authored-by: A <a@x>\n\n🤖 Generated with [Claude Code](u)", "message")).toBe("Add f");
    expect(cleanText("fix: the total\n\nNote: keep the order", "message")).toBe("fix: the total\n\nNote: keep the order");
    expect(cleanText("re-do: the total", "message")).toBe("re-do: the total");
  });
  test("a spec loses its status and where the build differs, not its other sections", () => {
    const spec = "# Spec: x\n\nStatus: implemented.\n\nWhere the build differs from the text below:\n- the secret\n\n- more\n\n## Why\n\nBecause.\n\n## Deviations\n\nsecret too\n\n## Tests\n\nUnit.";
    expect(cleanText(spec, "spec")).toBe("# Spec: x\n\n## Why\n\nBecause.\n\n## Tests\n\nUnit.");
    expect(cleanText("Status: broken", "message")).toBe("Status: broken");
  });
  test("line ends", () => {
    expect(cleanText("a\r\n\r\n\r\n\r\nb\r\n", "run")).toBe("a\n\nb");
  });
  test("message text", () => {
    expect(messageText({ subject: "s", body: "b" })).toBe("s\n\nb");
    expect(messageText({ subject: "s", body: "" })).toBe("s");
  });
});

describe("the source choice", () => {
  const long = (name: string) => `${name}: ${"words ".repeat(10)}`.trim();
  const all = { run: long("run"), spec: long("spec"), message: long("message") };
  test("auto takes run, else spec, else message", () => {
    expect(chooseText("auto", all)).toEqual({ ok: true, source: "run", text: all.run });
    expect(chooseText("auto", { ...all, run: undefined })).toMatchObject({ source: "spec" });
    expect(chooseText("auto", { message: all.message })).toMatchObject({ source: "message" });
    expect(chooseText("auto", { run: "short", message: all.message })).toMatchObject({ source: "message" });
  });
  test("a named source is the only one", () => {
    expect(chooseText("message", all)).toMatchObject({ source: "message" });
    expect(chooseText("spec", { message: all.message })).toEqual({ ok: false, reason: "no task text from spec" });
  });
  test("at least 40 characters, counted after cleaning", () => {
    expect(chooseText("message", { message: "x".repeat(40) }).ok).toBe(true);
    expect(chooseText("message", { message: `${"x".repeat(39)}\n\nCo-Authored-By: someone <a@example.com>` })).toEqual({ ok: false, reason: "task text shorter than 40 characters" });
  });
  test("the run of a subject, and the specs of a commit", () => {
    expect(runOf("jig: implement (rmx1ja38x3nab)")).toBe("rmx1ja38x3nab");
    expect(runOf("jig: implement (../x)")).toBeUndefined();
    expect(runOf("revert jig: implement (r1)")).toBeUndefined();
    expect(specPaths([file("src/a.ts", 9), file("docs/specs/b.md", 2), file("docs/specs/a.md", 2), file("docs/specs/c.md", 7)])).toEqual(["docs/specs/c.md", "docs/specs/a.md", "docs/specs/b.md"]);
  });
});

describe("task ids", () => {
  test("short sha and a slug of the subject", () => {
    expect(taskId(SHA, "Fix: the café's `total()`!")).toBe("0123456-fix-the-cafe-s-total");
    expect(taskId(SHA, "…")).toBe("0123456");
  });
  test("cut to 48 characters, without a trailing dash; a valid suite id", () => {
    const id = taskId(SHA, `${"a".repeat(39)} bcd`);
    expect(id).toBe(`0123456-${"a".repeat(39)}`);
    expect(taskId(SHA, "b".repeat(80))).toHaveLength(MAX_ID);
  });
});

describe("the seeded split", () => {
  const ids = Array.from({ length: 10 }, (_, i) => `t${i}`);
  test("a share of the tasks, the same for the same seed, whatever the order", () => {
    expect(holdoutIds(ids, 0.3, 1).size).toBe(3);
    expect(holdoutIds([...ids].reverse(), 0.3, 1)).toEqual(holdoutIds(ids, 0.3, 1));
    expect(holdoutIds(ids, 0, 1).size).toBe(0);
    expect(holdoutIds(ids, 1, 1).size).toBe(10);
    expect(new Set([1, 2, 3, 4, 5].map((seed) => [...holdoutIds(ids, 0.3, seed)].sort().join())).size).toBeGreaterThan(1);
  });
});

describe("--test-cmd", () => {
  test("words and quotes", () => {
    expect(splitCommand(`pytest  --junitxml={out}/junit.xml -k "a b" --x='c d'e`)).toEqual(["pytest", "--junitxml={out}/junit.xml", "-k", "a b", "--x=c de"]);
    expect(splitCommand(`sh -c "it's"`)).toEqual(["sh", "-c", "it's"]);
    expect(splitCommand("  ")).toEqual([]);
    expect(() => splitCommand(`a "b`)).toThrow("unclosed quote");
  });
});

describe("the generated files", () => {
  test("the factory is valid, with the hidden overlay check", () => {
    const r = resolveFactory(parse(factoryText(DEFAULT_TEST_CMD)));
    expect(r.problems).toEqual([]);
    expect(r.cfg?.slots.verification.acceptance).toMatchObject({ plugin: "overlay-test", visibility: "hidden", params: { files: "{factory_dir}/hidden/{task_id}", cmd: DEFAULT_TEST_CMD } });
    expect(r.cfg?.workflow.implement.gate).toEqual(["verification.acceptance"]);
  });
  test("the suite reads back, with snapshot, bases and the holdout", () => {
    const tasks = [{ id: "a", base: "1111111" }, { id: "b", base: "2222222" }];
    const { suite } = parseSuite(parse(suiteText("..", tasks, new Set(["b"]))));
    expect(suite).toMatchObject({ project: "..", snapshot: true });
    expect(suite?.tasks.map((t) => [t.id, t.base, t.split, t.file, t.solution])).toEqual([
      ["a", "1111111", "dev", "tasks/a.md", "solutions/a.patch"], ["b", "2222222", "holdout", "tasks/b.md", "solutions/b.patch"],
    ]);
  });
  test("the table", () => {
    const out = renderMined([{ sha: SHA, subject: "Add f", taken: { id: "a", source: "spec" } }, { sha: SHA, subject: "Docs", skipped: "no test change" }], new Set(["a"]));
    expect(out).toBe("  0123456  taken    a  (text: spec, holdout)\n  0123456  skipped  no test change: Docs\n1 task(s) taken, 1 commit(s) skipped, 1 in holdout");
  });
});

describe("suite hash and bases", () => {
  const tasks = [{ id: "a", text: "x" }];
  test("snapshot and a task's base change the hash; without them it is as before", () => {
    const h = suiteHash({ project: "p" }, tasks);
    expect(suiteHash({ project: "p", snapshot: false }, tasks)).toBe(h);
    expect(suiteHash({ project: "p", snapshot: true }, tasks)).not.toBe(h);
    expect(suiteHash({ project: "p" }, [{ ...tasks[0], base: "abc" }])).not.toBe(h);
    expect(suiteHash({ project: "p" }, [{ ...tasks[0], base: "abc" }])).not.toBe(suiteHash({ project: "p" }, [{ ...tasks[0], base: "abd" }]));
  });
  test("a task's base, else the suite's, else HEAD", () => {
    expect(taskRef({ base: "main" }, { base: "abc" })).toBe("abc");
    expect(taskRef({ base: "main" }, {})).toBe("main");
    expect(taskRef({}, {})).toBe("HEAD");
  });
});
