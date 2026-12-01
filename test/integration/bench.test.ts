import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import { loadSuite } from "../../src/lab/bench.ts";
import { loadState, reportOf, resumeBench, startBench, validateSuite } from "../../src/lab/bench-run.ts";
import { readLive } from "@jig/contracts/live.ts";
import { runRecord } from "../../src/flow/metrics.ts";
import { TELEMETRY } from "../../src/flow/run.ts";
import { readEvents } from "@jig/contracts/telemetry.ts";
import { JIG_HOME, git } from "@jig/contracts/util.ts";

const write = (dir: string, files: Record<string, string>) =>
  Object.entries(files).forEach(([path, text]) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  });

const repo = (dir: string) => {
  write(dir, { "README.md": "demo\n" });
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
};

const factory = (prompt = "{task}") =>
  stringify({
    version: 1,
    // passes when the task has a hidden file: inv-1 passes, inv-2 does not
    slots: { v: { acceptance: { plugin: "command", visibility: "hidden", params: { cmd: ["test", "-f", "{factory_dir}/hidden/{task_id}"] } } } },
    workflow: { implement: { harness: "fake", prompt, allow_kinds: ["read", "edit"], gate: ["v.acceptance"] } },
    experiments: { ab: { variants: { a: {}, b: { "workflow.implement.options": { model: "fake-large" } } } } },
  });

/** A factory, a project and a suite of two tasks in a temporary directory. */
function fixture(texts = ["first task", "second task"]) {
  const dir = mkdtempSync(join(tmpdir(), "jig-bench-test-"));
  const project = join(dir, "project");
  mkdirSync(project);
  repo(project);
  write(dir, {
    "factory.yaml": factory(),
    "hidden/inv-1": "",
    "tasks/inv-2.md": texts[1],
    "bench.yaml": stringify({ version: 1, project: "project", tasks: [{ id: "inv-1", text: texts[0] }, { id: "inv-2", file: "tasks/inv-2.md" }] }),
  });
  return { dir, project, factory: join(dir, "factory.yaml"), suite: join(dir, "bench.yaml") };
}

const quiet = () => {
  const lines: string[] = [];
  return { lines, say: (l: string) => void lines.push(l) };
};
const start = (f: ReturnType<typeof fixture>, say: (l: string) => void, maxRuns?: number) =>
  startBench({ factory: f.factory, experiment: "ab", suite: f.suite, repeats: 1, seed: 1, maxRuns, say });

describe("suite loader", () => {
  test("rejects a missing file and a project that is not a git repo", () => {
    const f = fixture();
    expect(loadSuite(f.suite).tasks.map((t) => t.text)).toEqual(["first task", "second task"]);
    rmSync(join(f.dir, "tasks/inv-2.md"));
    mkdirSync(join(f.project, "sub"));
    expect(() => loadSuite(f.suite)).toThrow("task inv-2: file tasks/inv-2.md not found");
    write(f.dir, { "other.yaml": stringify({ version: 1, project: "project/sub", tasks: [{ id: "a", text: "x" }] }) });
    expect(() => loadSuite(join(f.dir, "other.yaml"))).toThrow("is not a git repo");
  });
});

describe("jig bench with the scripted agent", () => {
  test("--max-runs stops with the state on disk; resume runs the rest", async () => {
    const f = fixture();
    const q = quiet();
    const first = await start(f, q.say, 3);
    expect(first.stopped).toBe("max_runs");
    expect(q.lines).toContain("4 runs (2 tasks × 2 variants × 1 repeat)");
    expect(loadState(first.id).cells.map((c) => c.status)).toEqual(["done", "done", "done", "pending"]);

    expect(await resumeBench(first.id, { say: q.say })).toEqual({ id: first.id });
    const s = loadState(first.id);
    expect(s.cells.every((c) => c.status === "done")).toBe(true);
    const starts = readEvents(TELEMETRY).filter((e) => e.span === "run.start");
    s.cells.forEach((c) => expect(starts.find((e) => e.run === c.run)).toMatchObject({ task: c.task, variant: c.variant.replace("/", ".") }));

    const r = reportOf(first.id);
    expect(r.variants.map((v) => [v.variant, v.runs, v.passes, v.median_cost_usd])).toEqual([["ab/a", 2, 1, 0.0123], ["ab/b", 2, 1, 0.0123]]);
    expect(r.matrix.map((t) => [t.task, t.verdict])).toEqual([["inv-1", "all pass"], ["inv-2", "all fail"]]);
  }, 60_000);

  test("resume refuses after the factory or the suite changed", async () => {
    const f = fixture();
    const q = quiet();
    const { id } = await start(f, q.say, 1);
    writeFileSync(f.factory, factory("Do: {task}"));
    await expect(resumeBench(id, { say: q.say })).rejects.toThrow(/cannot resume .*variant ab\/a changed/);
    writeFileSync(f.factory, factory());
    writeFileSync(join(f.dir, "tasks/inv-2.md"), "another task");
    await expect(resumeBench(id, { say: q.say })).rejects.toThrow("the suite changed");
    expect(loadState(id).cells.filter((c) => c.status === "done")).toHaveLength(1);
  }, 60_000);

  test("two harness failures in a row stop the benchmark; they are not counted and are retried", async () => {
    const flag = join(mkdtempSync(join(tmpdir(), "jig-bench-flag-")), "broken");
    writeFileSync(flag, "");
    const f = fixture([`first AGENT_ERROR=${flag}`, `second AGENT_ERROR=${flag}`]);
    const q = quiet();
    const first = await start(f, q.say);
    expect(first.stopped).toBe("harness_failures");
    expect(q.lines.join("\n")).toContain(`stopped: 2 harness failures in a row (quota or harness problem?). Resume: jig bench --resume ${first.id}`);
    expect(loadState(first.id).cells.map((c) => c.status)).toEqual(["harness_failure", "harness_failure", "pending", "pending"]);
    expect(reportOf(first.id).variants.map((v) => v.runs)).toEqual([0, 0]);

    rmSync(flag);
    expect(await resumeBench(first.id, { say: q.say })).toEqual({ id: first.id });
    expect(loadState(first.id).cells.map((c) => [c.status, c.failed.length])).toEqual([["done", 1], ["done", 1], ["done", 0], ["done", 0]]);
    const r = reportOf(first.id);
    expect(r.variants.reduce((a, v) => a + v.runs, 0)).toBe(4);
    expect(r.variants.reduce((a, v) => a + v.harness_failures, 0)).toBe(2);
  }, 60_000);

  test("the command: --plan prints the plan without running; --report reads a benchmark", async () => {
    const f = fixture();
    const cli = (...args: string[]) => Bun.spawnSync(["bun", join(import.meta.dir, "../../src/cli/cli.ts"), "bench", ...args], { env: process.env });
    const plan = cli(f.factory, "ab", "--suite", f.suite, "--repeats", "2", "--tasks", "inv-2", "--plan");
    expect(plan.stdout.toString()).toContain("4 runs (1 task × 2 variants × 2 repeats)");
    expect(plan.exitCode).toBe(0);
    const { id } = await start(f, quiet().say, 1);
    expect(JSON.parse(cli("--report", id, "--json").stdout.toString())).toMatchObject({ cells: { done: 1, pending: 3 } });
    expect(cli("--report", "b-none").stderr.toString()).toContain("no benchmark b-none");
  }, 60_000);
});

describe("jig bench under an objective", () => {
  test("a metric a hidden check prints is reported, and --report --objective re-ranks without new runs", async () => {
    const f = fixture();
    const hidden = { plugin: "command", visibility: "hidden", params: { cmd: ["printf", "JIG_METRIC quality 0.75\\n"] } };
    write(f.dir, {
      "factory.yaml": stringify({
        version: 1,
        slots: { verification: { acceptance: hidden } },
        workflow: { implement: { harness: "fake", prompt: "{task}", allow_kinds: ["read", "edit"], gate: ["verification.acceptance"] } },
        experiments: { ab: { variants: { a: {}, b: { "workflow.implement.options": { model: "fake-large" } } } } },
      }),
      "bench.yaml": stringify({
        version: 1, project: "project", objective: { metric: "verification.acceptance.quality", goal: "max", worst: 0 },
        tasks: [{ id: "inv-1", kind: "bug", text: "first task" }],
      }),
    });
    const { id } = await start(f, quiet().say);

    const r = reportOf(id);
    expect(r.objective.objective).toBe("max verification.acceptance.quality (worst 0)");
    expect(r.objective.tasks[0].variants.map((v) => [v.runs, v.mean])).toEqual([[1, 0.75], [1, 0.75]]);
    expect(r.delivery.map((d) => [d.passed_by_kind.bug, d.visible_passed, d.escaped, d.first_try])).toEqual([[1, 1, 0, 1], [1, 1, 0, 1]]);
    expect(r.notes.join()).not.toContain("no live log");

    const runsBefore = readEvents(TELEMETRY).length;
    write(f.dir, { "objective.yaml": stringify({ objective: { metric: "verification.acceptance.quality", goal: "min", worst: 1, constraints: { files: { min: 100 } } } }) });
    const again = reportOf(id, join(f.dir, "objective.yaml"));
    expect(again.objective.tasks[0].variants.map((v) => [v.mean, v.violation_rate])).toEqual([[1, 1], [1, 1]]);
    expect(readEvents(TELEMETRY)).toHaveLength(runsBefore);

    const cli = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "../../src/cli/cli.ts"), "bench", ...args], { env: process.env });
    expect(cli("--report", id, "--objective", join(f.dir, "objective.yaml")).stdout.toString()).toContain("objective: min verification.acceptance.quality (worst 1) s.t. files ≥ 100");
    write(f.dir, { "bad.yaml": stringify({ objective: { metric: "ms", goal: "min" } }) });
    expect(cli("--report", id, "--objective", join(f.dir, "bad.yaml")).stderr.toString()).toContain("needs worst");
  }, 60_000);
});

describe("jig bench: trajectories and splits", () => {
  test("a run that deletes an existing test file gets protected_changed: 1", async () => {
    const f = fixture();
    write(f.project, { "test/old.test.ts": "one\ntwo\n" });
    git(f.project, ["add", "-A"]);
    git(f.project, ["commit", "-q", "-m", "a test"]);
    write(f.dir, {
      "bench.yaml": stringify({
        version: 1, project: "project", protect: ["test/**"], objective: { metric: "pass", goal: "max", constraints: { protected_changed: { max: 0 } } },
        tasks: [{ id: "inv-1", text: "first task DELETE=test/old.test.ts" }],
      }),
    });
    const { id } = await start(f, quiet().say, 1);
    const run = loadState(id).cells[0].run!;
    expect(runRecord(readLive(join(JIG_HOME, "runs", run)), loadState(id).trajectory)?.metrics).toMatchObject({
      protected_changed: 1, protected_deleted_lines: 2, checked_last: 0, denied: 0, edits: 1, reverted_edits: 0,
    });
    const r = reportOf(id);
    expect(r.delivery[0].protected_edited ?? r.delivery[1].protected_edited).toBe(1);
    expect(r.delivery.map((d) => d.tampering)).toEqual([undefined, undefined]); // no protect_check
    // it passed, and broke the constraint
    expect(r.objective.tasks[0].variants.find((v) => v.runs)).toMatchObject({ mean: 0, violation_rate: 1 });
  }, 60_000);

  test("--split holdout runs only holdout tasks and writes a ledger line; the default writes none", async () => {
    const f = fixture();
    write(f.dir, { "bench.yaml": stringify({ version: 1, project: "project", tasks: [{ id: "inv-1", text: "x" }, { id: "inv-2", text: "y", split: "holdout" }] }) });
    const ledger = join(JIG_HOME, "bench", "holdout.ndjson");
    const lines = () => (existsSync(ledger) ? readFileSync(ledger, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
    const before = lines().length;
    const dev = await start(f, quiet().say, 1);
    expect(loadState(dev.id).tasks).toEqual(["inv-1"]);
    expect(lines()).toHaveLength(before);

    const q = quiet();
    const { id } = await startBench({ factory: f.factory, experiment: "ab", suite: f.suite, split: "holdout", repeats: 1, seed: 1, say: q.say });
    const s = loadState(id);
    expect(s.cells.map((c) => c.task)).toEqual(["inv-2", "inv-2"]);
    expect(q.lines).toContain("holdout: run this when a variant is chosen on dev, not to choose it");
    expect(lines().slice(before)).toEqual([{ date: expect.any(String), suite_hash: s.suite_hash, bench: id, fps: Object.values(s.fp) }]);
    expect(reportOf(id).split).toBe("holdout");

    const cli = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "../../src/cli/cli.ts"), "bench", ...args], { env: process.env });
    const plan = cli(f.factory, "ab", "--suite", f.suite, "--split", "all", "--plan").stdout.toString();
    expect(plan).toContain("split: all");
    expect(plan).toContain("(holdout)");
    expect(cli(f.factory, "ab", "--suite", f.suite, "--split", "test", "--plan").stderr.toString()).toContain("bad --split test");
    expect(cli("--report", id, "--split", "dev").stderr.toString()).toContain("a report covers those it ran");
    expect(lines()).toHaveLength(before + 1); // a plan is not a look
  }, 60_000);
});

describe("jig bench --validate", () => {
  /** The hidden check wants `done.txt`; the solution adds it. */
  function validation() {
    const dir = mkdtempSync(join(tmpdir(), "jig-bench-validate-"));
    const project = join(dir, "project");
    mkdirSync(project);
    repo(project);
    write(project, { "done.txt": "done\n" });
    git(project, ["add", "-A"]);
    const patch = `${git(project, ["diff", "--cached"])}\n`;
    git(project, ["rm", "-q", "-f", "done.txt"]);
    const check = (cmd: string[], visibility: string) => ({ plugin: "command", visibility, params: { cmd } });
    write(dir, {
      "solution.patch": patch,
      "factory.yaml": stringify({
        version: 1,
        slots: { v: { hidden: check(["test", "-f", "{cwd}/{task_id}.txt"], "hidden"), gate: check(["test", "-f", "{cwd}/README.md"], "gate") } },
        workflow: { implement: { harness: "fake", prompt: "{task}", gate: ["v.gate", "v.hidden"] } },
      }),
    });
    const suite = (tasks: unknown[]) => {
      write(dir, { "bench.yaml": stringify({ version: 1, project: "project", tasks }) });
      const q = quiet();
      const ok = validateSuite({ factory: join(dir, "factory.yaml"), suite: join(dir, "bench.yaml"), say: q.say });
      return { ok, lines: q.lines };
    };
    return { project, suite };
  }

  test("ok when the hidden check fails at base and passes with the solution; worktrees are removed", () => {
    const v = validation();
    expect(v.suite([{ id: "done", text: "x", solution: "solution.patch" }])).toEqual({ ok: true, lines: ["done: ok"] });
    expect(git(v.project, ["worktree", "list"]).split("\n")).toHaveLength(1);
    expect(existsSync(join(v.project, "done.txt"))).toBe(false);
  });

  test("reports a hidden check that passes at base, and a solution that does not make it pass", () => {
    const v = validation();
    const r = v.suite([
      { id: "other", text: "x", solution: "solution.patch" },
      { id: "done", text: "x" },
    ]);
    expect(r.ok).toBe(false);
    expect(r.lines[0]).toBe("other: check v.hidden fails with the solution");
    expect(r.lines[1]).toContain("done: ok (no solution");
    write(v.project, { "taken.txt": "x\n" });
    git(v.project, ["add", "-A"]);
    git(v.project, ["commit", "-q", "-m", "taken"]);
    expect(v.suite([{ id: "taken", text: "x" }])).toEqual({ ok: false, lines: ["taken: hidden check v.hidden passes at base: the task measures nothing"] });
    expect(readFileSync(join(v.project, "taken.txt"), "utf8")).toBe("x\n");
  });
});
