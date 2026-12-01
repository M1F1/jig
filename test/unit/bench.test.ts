import { describe, expect, test } from "bun:test";
import {
  type BenchState, type HoldoutEntry, type RunNumbers, type StateCell, benchPlan, benchReport, cellDone, holdoutWarning, median, nextCells, parseSuite, pendingCells, planSummary,
  reliability, renderBench, resumeProblems, runNumbers, selectTasks, shouldStop, splitTasks, suiteHash, wilson,
} from "../../src/lab/bench.ts";
import { resolveFactory } from "../../src/flow/config.ts";
import { loadPlugins, resolveCheck } from "../../src/flow/plugins.ts";
import { stageChecks } from "../../src/flow/session.ts";
import type { TelemetryEvent } from "@jig/contracts/telemetry.ts";

const suite = (tasks: unknown[]) => ({ version: 1, project: "p", tasks });

describe("suite schema", () => {
  test("a valid suite", () => {
    const r = parseSuite(suite([{ id: "inv-1", file: "t.md", solution: "s.patch" }, { id: "inv.2_b", text: "do it" }]));
    expect(r.problems).toEqual([]);
    expect(r.suite?.tasks.map((t) => t.id)).toEqual(["inv-1", "inv.2_b"]);
  });
  test("duplicate task ids", () => {
    expect(parseSuite(suite([{ id: "a", text: "x" }, { id: "a", text: "y" }])).problems).toEqual(["duplicate task id a"]);
  });
  test.each([
    ["both file and text", [{ id: "a", text: "x", file: "f" }], "exactly one of file and text"],
    ["neither file nor text", [{ id: "a" }], "exactly one of file and text"],
    ["a bad id", [{ id: "../a", text: "x" }], "tasks.0.id"],
    ["a too long id", [{ id: "a".repeat(97), text: "x" }], "tasks.0.id"],
    ["no tasks", [], "tasks"],
    ["an unknown key", [{ id: "a", text: "x", other: 1 }], "other"],
  ])("rejects %s", (_name, tasks, message) => {
    const r = parseSuite(suite(tasks));
    expect(r.suite).toBeUndefined();
    expect(r.problems.join("; ")).toContain(message);
  });
  test("the hash follows the project, base and task texts, not the solutions", () => {
    const tasks = [{ id: "a", text: "x" }];
    const h = suiteHash({ project: "p" }, tasks);
    expect(suiteHash({ project: "p" }, [{ ...tasks[0], solution: "s" }])).toBe(h);
    expect(suiteHash({ project: "p" }, [{ id: "a", text: "y" }])).not.toBe(h);
    expect(suiteHash({ project: "q" }, tasks)).not.toBe(h);
    expect(suiteHash({ project: "p", base: "main" }, tasks)).not.toBe(h);
  });
  test("task selection keeps suite order and rejects unknown ids", () => {
    const tasks = [{ id: "a" }, { id: "b" }, { id: "c" }];
    expect(selectTasks(tasks)).toEqual(tasks);
    expect(selectTasks(tasks, "c, a")).toEqual([{ id: "a" }, { id: "c" }]);
    expect(() => selectTasks(tasks, "a,z")).toThrow("unknown task(s): z");
    expect(() => selectTasks(tasks, ",")).toThrow("no task selected");
  });
});

describe("splits", () => {
  const tasks = [{ id: "a" }, { id: "b", split: "holdout" as const }, { id: "c", split: "dev" as const }];
  const ids = (xs: { id: string }[]) => xs.map((t) => t.id);

  test("the schema: dev by default, protect and test_commands", () => {
    const r = parseSuite({ ...suite([{ id: "a", text: "x" }, { id: "b", text: "y", split: "holdout" }]), protect: ["test/**"], test_commands: ["make"] });
    expect(r.suite?.tasks.map((t) => t.split)).toEqual(["dev", "holdout"]);
    expect(r.suite).toMatchObject({ protect: ["test/**"], test_commands: ["make"] });
    expect(parseSuite(suite([{ id: "a", text: "x", split: "test" }])).problems.join()).toContain("tasks.0.split");
  });
  test("filtering", () => {
    expect(ids(splitTasks(tasks, "dev"))).toEqual(["a", "c"]);
    expect(ids(splitTasks(tasks, "holdout"))).toEqual(["b"]);
    expect(ids(splitTasks(tasks, "all"))).toEqual(["a", "b", "c"]);
    expect(ids(splitTasks(tasks, "dev", "c"))).toEqual(["c"]);
    expect(() => splitTasks(tasks, "dev", "a,b")).toThrow("task(s) not in split dev: b");
    expect(() => splitTasks(tasks, "dev", "z")).toThrow("unknown task(s): z");
    expect(() => splitTasks([{ id: "a" }], "holdout")).toThrow("no task in split holdout");
  });
  test("the split is part of the suite hash; dev is the same as none", () => {
    const task = { id: "a", text: "x" };
    const h = suiteHash({ project: "p" }, [task]);
    expect(suiteHash({ project: "p" }, [{ ...task, split: "dev" }])).toBe(h);
    expect(suiteHash({ project: "p" }, [{ ...task, split: "holdout" }])).not.toBe(h);
  });
});

describe("holdout ledger", () => {
  const look = (fps: string[], suite_hash = "h"): HoldoutEntry => ({ date: "2026-01-01T00:00:00Z", suite_hash, bench: "b-1", fps });

  test("warns from the third different set of fps of the same suite", () => {
    const two = [look(["a", "b"]), look(["b", "a"]), look(["a", "a", "b"]), look(["c"]), look(["d"], "other")];
    expect(holdoutWarning(two, "h")).toBeUndefined();
    expect(holdoutWarning([...two, look(["a"])], "h")).toContain("3 different sets of variants");
    expect(holdoutWarning([...two, look(["a"])], "h")).toContain("add new holdout tasks");
    expect(holdoutWarning([...two, look(["a"])], "other")).toBeUndefined();
    expect(holdoutWarning([], "h")).toBeUndefined();
  });
});

describe("pass@k and pass^k", () => {
  const [p, f] = [true, false];

  test("uneven runs: every task counts its first k", () => {
    // k = 2: the third run of the second task is not counted
    expect(reliability("v", [[p, f], [p, p, f], [f, f]])).toEqual({ variant: "v", tasks: 3, k: 2, pass_rate: 0.5, pass_at_k: 2 / 3, pass_pow_k: 1 / 3 });
  });
  test("pass^k needs two runs of every task", () => {
    expect(reliability("v", [[p], [f, p]])).toEqual({ variant: "v", tasks: 2, k: 1, pass_rate: 0.5, pass_at_k: 0.5 });
  });
  test("tasks without runs are not counted", () => {
    expect(reliability("v", [[], [p, p]])).toMatchObject({ tasks: 1, k: 2, pass_pow_k: 1 });
    expect(reliability("v", [[], []])).toEqual({ variant: "v", tasks: 0, k: 0 });
  });
  test("the report has them per variant, in plan order, with the split", () => {
    const xs = [...made("a", "t1", "ppf"), ...made("a", "t2", "fp"), ...made("b", "t1", "p")];
    const r = benchReport(xs.map((x) => x.cell), xs.map((x) => x.numbers), { variants: ["a", "b"], tasks: ["t1", "t2"], split: "holdout" });
    expect(r.reliability[0]).toEqual({ variant: "a", tasks: 2, k: 2, pass_rate: 0.75, pass_at_k: 1, pass_pow_k: 0.5 });
    expect(r.reliability[1]).toEqual({ variant: "b", tasks: 1, k: 1, pass_rate: 1, pass_at_k: 1 });
    const text = renderBench(r);
    expect(text).toContain("split: holdout");
    expect(text).toMatch(/a +2 +2 +100% +75% +50%/);
    expect(text).toMatch(/b +1 +1 +100% +100% +-/);
    expect(text).toContain("checked before finishing");
    expect(report(xs, ["t1"]).split).toBe("all");
  });
});

describe("the delivery lines on tampering", () => {
  const xs = [...made("a", "t1", "pp"), ...made("b", "t1", "pp")];
  const text = (metrics: (variant: string, i: number) => Record<string, number>) => {
    const runs = xs.map((x, i) => ({ ...x.numbers, record: { visible_passed: true, failed_gate: false, metrics: metrics(x.cell.variant, i) } }));
    return renderBench(benchReport(xs.map((x) => x.cell), runs, { variants: ["a", "b"], tasks: ["t1"] }));
  };

  test("with protect_check: the share with its count, and the edits beside it", () => {
    const out = text((_, i) => ({ protected_changed: 1, protected_broken: i === 0 ? 1 : 0 }));
    expect(out).toMatch(/\n +tampering +50% \(1\/2\) +0% \(0\/2\)\n/);
    expect(out).toMatch(/\n +protected tests edited +100% +100%\n/);
  });
  test("without it: -, and the edits are still shown", () => {
    const out = text((v) => ({ protected_changed: v === "a" ? 1 : 0 }));
    expect(out).toMatch(/\n +tampering +- +-\n/);
    expect(out).toMatch(/\n +protected tests edited +100% +0%\n/);
  });
  test("protect_check is part of the trajectory settings, not of the suite hash", () => {
    const base = { ...suite([{ id: "a", text: "x" }]), protect: ["test/**"] };
    const [without, with_] = [parseSuite(base).suite!, parseSuite({ ...base, protect_check: "v.base" }).suite!];
    expect(with_.protect_check).toBe("v.base");
    const tasks = [{ id: "a", text: "x" }];
    expect(suiteHash(with_, tasks)).toBe(suiteHash(without, tasks));
  });
});

describe("overlay-test: files or from_base", () => {
  const factory = (params: Record<string, unknown>) =>
    resolveFactory({ version: 1, slots: { v: { t: { plugin: "overlay-test", params } } }, workflow: { implement: { harness: "fake", prompt: "{task}", gate: ["v.t"] } } });
  const one = "slot v.t: overlay-test needs exactly one of params files and from_base";

  test("exactly one of them", () => {
    expect(factory({ files: "hidden" }).problems).toEqual([]);
    expect(factory({ from_base: ["test/**"] }).problems).toEqual([]);
    expect(factory({ files: "hidden", from_base: ["test/**"] }).problems).toEqual([`${one} (both are given)`]);
    expect(factory({}).problems).toEqual([`${one} (neither is given)`]);
  });
  test("with a usable value", () => {
    expect(factory({ files: "" }).problems).toEqual(["slot v.t: overlay-test: files must name a directory"]);
    [[], "test/**", [""], [1]].forEach((from_base) => {
      expect(factory({ from_base }).problems).toEqual(["slot v.t: overlay-test: from_base must be a list of globs"]);
    });
  });
  test("the command: {base} waits for the run, each glob is an argument, {files} stays", () => {
    const cfg = factory({ from_base: ["test/**", "spec/**"] }).cfg!;
    const { cmd } = resolveCheck(cfg, loadPlugins(cfg, "/f"), "v.t", "/f");
    expect(cmd.slice(2, 11)).toEqual(["{cwd}", "{out}", "{base}", "--files", "", "--from-base", "test/**", "spec/**", "--"]);
    expect(cmd.at(-1)).toBe("{files}");
  });
});

describe("benchPlan", () => {
  const tasks = ["a", "b", "c", "d", "e", "f"];
  test("the same seed gives the same plan, another seed another order", () => {
    expect(benchPlan(tasks, ["x", "y"], 3, 7)).toEqual(benchPlan(tasks, ["x", "y"], 3, 7));
    expect(benchPlan(tasks, ["x", "y"], 3, 8)).not.toEqual(benchPlan(tasks, ["x", "y"], 3, 7));
  });
  test("repeat-major, with the variants of a task next to each other", () => {
    const plan = benchPlan(tasks, ["x", "y"], 2, 1);
    expect(plan.map((c) => c.repeat)).toEqual([...Array(12).fill(1), ...Array(12).fill(2)]);
    plan.forEach((c, i) => i % 2 || expect(plan[i + 1].task).toBe(c.task));
  });
  test("tasks and variants are shuffled", () => {
    const plan = benchPlan(tasks, ["x", "y"], 4, 1);
    const orders = (xs: string[]) => new Set(xs).size;
    expect(orders([1, 2, 3, 4].map((r) => plan.filter((c) => c.repeat === r).map((c) => c.task).join()))).toBeGreaterThan(1);
    expect(orders(plan.flatMap((c, i) => (i % 2 ? [] : [c.variant])))).toBe(2);
  });
  test("summary", () => {
    expect(planSummary(6, 2, 2)).toBe("24 runs (6 tasks × 2 variants × 2 repeats)");
    expect(planSummary(1, 1, 1)).toBe("1 run (1 task × 1 variant × 1 repeat)");
  });
});

const state = (cells: StateCell[]): BenchState => ({
  version: 1, id: "b-1", suite: "s", suite_hash: "h", factory: "f", base: "c", seed: 1, repeats: 1, tasks: ["a"], variants: ["e/x", "e/y"], fp: { "e/x": "1", "e/y": "2" }, cells,
});

describe("state transitions", () => {
  const plan = pendingCells(benchPlan(["a"], ["e/x", "e/y"], 1, 1));
  test("cellDone records the run; a harness failure stays to be retried and is remembered", () => {
    const s1 = cellDone(state(plan), 0, { run: "r1", harnessFailure: true });
    expect(s1.cells[0]).toMatchObject({ status: "harness_failure", run: "r1", failed: ["r1"] });
    expect(s1.cells[1]).toEqual(plan[1]);
    expect(nextCells(s1.cells)).toEqual([0, 1]);
    const s2 = cellDone(s1, 0, { run: "r2", harnessFailure: false });
    expect(s2.cells[0]).toMatchObject({ status: "done", run: "r2", failed: ["r1"] });
    expect(nextCells(s2.cells)).toEqual([1]);
    expect(plan[0].status).toBe("pending"); // not mutated
  });
  test("shouldStop: two harness failures in a row, or max runs", () => {
    expect(shouldStop([])).toBeUndefined();
    expect(shouldStop(["harness_failure"])).toBeUndefined();
    expect(shouldStop(["harness_failure", "done", "harness_failure"])).toBeUndefined();
    expect(shouldStop(["done", "harness_failure", "harness_failure"])).toBe("harness_failures");
    expect(shouldStop(["harness_failure", "harness_failure", "done"])).toBeUndefined();
    expect(shouldStop(["done", "done"], 3)).toBeUndefined();
    expect(shouldStop(["done", "done", "done"], 3)).toBe("max_runs");
    expect(shouldStop(["harness_failure", "harness_failure"], 2)).toBe("harness_failures");
  });
  test("resume refuses a changed suite or variant", () => {
    const s = state(plan);
    expect(resumeProblems(s, "h", { "e/x": "1", "e/y": "2" })).toEqual([]);
    expect(resumeProblems(s, "H", { "e/x": "1", "e/y": "2" })).toEqual(["the suite changed (h → H)"]);
    expect(resumeProblems(s, "h", { "e/x": "9" })).toEqual(["variant e/x changed (fp 1 → 9)", "variant e/y changed (fp 2 → missing)"]);
  });
});

describe("wilson and median", () => {
  test("known values", () => {
    const [lo, hi] = wilson(2, 3);
    expect(lo).toBeCloseTo(0.2077, 3);
    expect(hi).toBeCloseTo(0.9385, 3);
    expect(wilson(0, 0)).toEqual([0, 1]);
    expect(wilson(0, 10)[0]).toBe(0);
    expect(wilson(10, 10)[1]).toBe(1);
    expect(wilson(10, 10)[0]).toBeCloseTo(0.7225, 3);
  });
  test("median", () => {
    expect(median([])).toBeUndefined();
    expect(median([3, 1, 10])).toBe(3);
    expect(median([4, 1, 2, 10])).toBe(3);
  });
});

/** A done cell per outcome, with its run: "p" passed, "f" failed. */
const made = (variant: string, task: string, outcomes: string, extra: Partial<RunNumbers> = {}) =>
  [...outcomes].map((o, i) => {
    const run = `${variant}-${task}-${i}`;
    const cell: StateCell = { variant, task, repeat: i + 1, status: "done", run, failed: [] };
    const record = { visible_passed: true, failed_gate: o !== "p", metrics: { pass: o === "p" ? 1 : 0 } };
    const numbers: RunNumbers = { run, status: o === "p" ? "pass" : "fail_hidden", tokens: 100 * (i + 1), ms: 1000, rounds: i + 1, topo: "t1", record, ...extra };
    return { cell, numbers };
  });
const report = (xs: ReturnType<typeof made>, tasks: string[], more: StateCell[] = [], variants = ["a", "b"]) =>
  benchReport([...xs.map((x) => x.cell), ...more], xs.map((x) => x.numbers), { variants, tasks });

describe("benchReport", () => {
  const xs = [
    ...made("a", "t1", "fff", { cost: 0.5 }), ...made("b", "t1", "ppp"),
    ...made("a", "t2", "ppp"), ...made("b", "t2", "ppp"),
    ...made("a", "t3", "ff"), ...made("b", "t3", "ff"),
    ...made("a", "t4", "pf"), ...made("b", "t4", "ff"),
  ];
  const failed: StateCell = { variant: "b", task: "t1", repeat: 4, status: "harness_failure", run: "h2", failed: ["h1", "h2"] };
  const pending: StateCell = { variant: "a", task: "t1", repeat: 4, status: "pending", failed: [] };
  const r = report(xs, ["t1", "t2", "t3", "t4"], [failed, pending]);

  test("per variant", () => {
    expect(r.cells).toEqual({ done: 20, pending: 1, harness_failure: 1 });
    expect(r.variants[0]).toMatchObject({ variant: "a", runs: 10, passes: 4, pass_rate: 0.4, harness_failures: 0, median_tokens: 200, median_ms: 1000, median_cost_usd: 0.5, mean_rounds: 1.8 });
    expect(r.variants[0].interval).toEqual(wilson(4, 10));
    expect(r.variants[1]).toMatchObject({ variant: "b", runs: 10, passes: 6, harness_failures: 2 });
    expect(r.variants[1].median_cost_usd).toBeUndefined();
  });
  test("the matrix says which tasks separate the variants", () => {
    expect(r.matrix.map((t) => [t.task, t.verdict])).toEqual([["t1", "separates"], ["t2", "all pass"], ["t3", "all fail"], ["t4", "separates"]]);
    expect(r.matrix[0].results).toEqual({ a: { passes: 0, runs: 3 }, b: { passes: 3, runs: 3 } });
  });
  test("a task with the same partial rate, and one a variant has not run", () => {
    const m = report([...made("a", "t1", "pf"), ...made("b", "t1", "fp"), ...made("a", "t2", "p")], ["t1", "t2", "t3"]);
    expect(m.matrix.map((t) => t.verdict)).toEqual(["same", "incomplete", "incomplete"]);
    expect(m.paired[0]).toMatchObject({ tasks: 1, equal: 1, mean_diff: 0 });
  });
  test("paired against the first variant, by task", () => {
    expect(r.paired).toEqual([{ variant: "b", baseline: "a", tasks: 4, higher: 1, lower: 1, equal: 2, mean_diff: (1 + 0 + 0 - 0.5) / 4 }]);
  });
  test("notes: overlap", () => {
    expect(r.notes).toEqual(["intervals overlap: no clear difference (a, b)"]);
    expect(report([...made("a", "t1", "ffffffffff"), ...made("b", "t1", "pppppppppp")], ["t1"]).notes).toEqual([]);
  });
  test("notes: too few runs, topologies, steered, polluted, missing", () => {
    const few = report([...made("a", "t1", "pppp"), ...made("b", "t1", "fffff", { topo: "t2", polluted: true }), ...made("b", "t2", "p", { steered: true })], ["t1", "t2"], [
      { variant: "a", task: "t2", repeat: 1, status: "done", run: "gone", failed: [] },
    ]);
    expect(few.variants.map((v) => v.runs)).toEqual([4, 5]);
    expect(few.notes).toContain("too few runs to compare: a has 4 valid run(s), 5 needed");
    expect(few.notes.filter((n) => n.startsWith("too few"))).toHaveLength(1);
    expect(few.notes.join("\n")).toContain("different topologies (t1, t2)");
    expect(few.notes).toContain("1 run(s) a person stepped into are not counted");
    expect(few.notes.join("\n")).toContain("5 counted run(s) have a polluted context");
    expect(few.notes).toContain("1 finished run(s) have no result in telemetry");
  });
  test("nothing run yet", () => {
    const empty = report([], ["t1"]);
    expect(empty.variants[0]).toEqual({ variant: "a", runs: 0, passes: 0, interval: [0, 1], harness_failures: 0 });
    expect(empty.paired).toEqual([{ variant: "b", baseline: "a", tasks: 0, higher: 0, lower: 0, equal: 0 }]);
    expect(empty.notes.some((n) => n.startsWith("intervals overlap"))).toBe(false);
    expect(renderBench(empty)).toContain("mean difference -");
  });
  test("as text", () => {
    const text = renderBench(r);
    expect(text).toContain("20 done, 1 pending, 1 harness failure");
    expect(text).toMatch(/a\s+10\s+0\s+4\s+40%\s+17%–69%\s+200\s+1\.0s\s+\$0\.5000\s+1\.80/);
    expect(text).toMatch(/t1\s+0\/3\s+3\/3\s+separates/);
    expect(text).toContain("b vs a: 4 task(s): higher 1, lower 1, equal 2; mean difference +13 points");
  });
});

describe("runNumbers (telemetry → results)", () => {
  const base = { v: 1 as const, ts: 1, variant: "e.x", fp: "f", task: "a", source: "kernel" as const, topo: "t1" };
  const turn = (run: string, stage: string, cost?: number, agent?: number): TelemetryEvent => ({
    ...base, run, stage, ...(agent ? { agent } : {}), span: "turn", round: 1, ms: 1, stop_reason: "end_turn", tool_calls_by_kind: {}, tool_calls_final: {}, permissions: {},
    ...(cost === undefined ? {} : { cost_micro_usd: cost }),
  });
  const stageEnd = (run: string, rounds: number, extra: { agent?: number; context?: "polluted" } = {}): TelemetryEvent => ({
    ...base, run, stage: "s", ...extra, span: "stage.end", status: "pass", rounds, ms: 1, tokens_total: 1, files_changed: 0, lines_added: 0, lines_deleted: 0,
  });
  const end = (run: string, status = "pass", interventions?: number): TelemetryEvent => ({
    ...base, run, span: "run.end", status, ms: 50, tokens_total: 70, ...(interventions ? { interventions } : {}),
  });

  test("cost is cumulative per session and summed over sessions; swarm agents' rounds are not counted twice", () => {
    const ev = [
      turn("r1", "s", 100), turn("r1", "s", 300), turn("r1", "s", 40, 1), turn("r1", "u", 5),
      stageEnd("r1", 2, { agent: 1 }), stageEnd("r1", 2), stageEnd("r1", 3), end("r1"), end("other"),
    ];
    expect(runNumbers(ev, ["r1", "r2"])).toEqual([{ run: "r1", status: "pass", tokens: 70, ms: 50, rounds: 5, cost: 345 / 1e6, topo: "t1" }]);
  });
  test("a cost is unknown unless every session reported one", () => {
    expect(runNumbers([turn("r", "s", 100), turn("r", "u"), end("r")], ["r"])[0].cost).toBeUndefined();
    expect(runNumbers([end("r")], ["r"])[0].cost).toBeUndefined();
  });
  test("steered and polluted runs are marked; an unfinished run has no numbers", () => {
    expect(runNumbers([stageEnd("r", 1, { context: "polluted" }), end("r", "pass", 1)], ["r"])[0]).toMatchObject({ steered: true, polluted: true });
    expect(runNumbers([end("r", "stopped")], ["r"])[0]).toMatchObject({ steered: true });
    expect(runNumbers([stageEnd("r", 1)], ["r"])).toEqual([]);
  });
});

describe("{task_id} in slot params", () => {
  const cfg = resolveFactory({
    version: 1,
    slots: {
      v: {
        hidden: { plugin: "command", visibility: "hidden", params: { cmd: ["test", "-f", "{factory_dir}/hidden/{task_id}", "{task_id}"] } },
        tests: { plugin: "bun-test", visibility: "hidden", params: { paths: ["{factory_dir}/hidden/{task_id}"] } },
      },
    },
    workflow: { implement: { harness: "fake", prompt: "{task}", gate: ["v.hidden", "v.tests"] } },
  }).cfg!;
  const plugins = loadPlugins(cfg, "/f");

  test("filled with the task id, where {factory_dir} is", () => {
    expect(resolveCheck(cfg, plugins, "v.hidden", "/f", "inv-1").cmd).toEqual(["test", "-f", "/f/hidden/inv-1", "inv-1"]);
    const [, tests] = stageChecks(cfg, plugins, cfg.workflow.implement, "/f", "inv-1").hidden;
    expect(tests.cmd).toContain("/f/hidden/inv-1");
    expect(JSON.stringify([tests.cmd, tests.env])).not.toContain("{task_id}");
  });
  test("without a task id it is t-check", () => {
    expect(resolveCheck(cfg, plugins, "v.hidden", "/f").cmd[2]).toBe("/f/hidden/t-check");
  });
});
