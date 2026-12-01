// The kernel side of `jig bench`: run the plan cell by cell, keep the state on disk, and validate a
// suite's tasks in temporary worktrees. The decisions are in bench.ts.
import { appendFileSync, existsSync, mkdirSync, mkdtempSync,readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type BenchReport, type BenchState, FAILURES_IN_A_ROW, type CellStatus, HOLDOUT_REMINDER, type HoldoutEntry, type SplitFilter, type Stop, type Suite, type Task,
  benchPlan, benchReport, cellDone, holdoutWarning, lensOf, loadSuite, nextCells, pendingCells, planSummary, resumeProblems, runNumbers, shouldStop, splitTasks, taskRef,
  LIMIT_STOP, harnessesOf, limitMessage, limitStop,
} from "./bench.ts";
import { parse } from "yaml";
import { latestLimits } from "@jig/contracts/limit-readings.ts";
import { readLive } from "@jig/contracts/live.ts";
import { runRecord } from "../flow/metrics.ts";
import { type CriterionCalibration, calibration, judgedFrom, parseLabels } from "../flow/judge.ts";
import { type Lens, parseLens } from "./objective.ts";
import { dryRun, printFindings } from "../flow/check.ts";
import { type Loaded, loadFactory } from "../flow/config.ts";
import { type Check, loadPlugins, runCheck } from "../flow/plugins.ts";
import { TELEMETRY, fingerprint, isHarnessFailure, runWorkflow } from "../flow/run.ts";
import { stageChecks } from "../flow/session.ts";
import { policyRunFor, taskZoning } from "./policy-run.ts";
import { behaviourFingerprint } from "../flow/fingerprint.ts";
import { snapshotRepo } from "../flow/snapshot.ts";
import { readEvents } from "@jig/contracts/telemetry.ts";
import { JIG_HOME, binDirs, git, linkWorkspace } from "@jig/contracts/util.ts";
import { JIG_ROOT } from "../flow/root.ts";

const stateFile = (id: string) => join(JIG_HOME, "bench", id, "state.json");

/** Edge: write the state atomically: a stopped process leaves the old file or the new one. */
function saveState(s: BenchState) {
  const file = stateFile(s.id);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(s, null, 2));
  renameSync(`${file}.tmp`, file);
}

export function loadState(id: string): BenchState {
  if (!/^b-[a-z0-9]+$/.test(id) || !existsSync(stateFile(id))) throw new Error(`no benchmark ${id}`);
  return JSON.parse(readFileSync(stateFile(id), "utf8")) as BenchState;
}

const HOLDOUT_LEDGER = join(JIG_HOME, "bench", "holdout.ndjson");

/** Edge: note one more look at a suite's holdout in the ledger, and say what it means. */
function lookAtHoldout(entry: HoldoutEntry, say: (line: string) => void) {
  mkdirSync(join(HOLDOUT_LEDGER, ".."), { recursive: true });
  appendFileSync(HOLDOUT_LEDGER, `${JSON.stringify(entry)}\n`);
  const ledger = readFileSync(HOLDOUT_LEDGER, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as HoldoutEntry);
  say(HOLDOUT_REMINDER);
  const warning = holdoutWarning(ledger, entry.suite_hash);
  if (warning) say(warning);
}

/** Edge: read an `--objective` file. Throws with every problem found. */
function loadLens(path: string, tasks: string[]): Lens {
  if (!existsSync(path)) throw new Error(`objective ${path}: not found`);
  const r = parseLens(parse(readFileSync(path, "utf8")), tasks);
  if (!r.lens) throw new Error(`objective ${path}: ${r.problems.join("; ")}`);
  return r.lens;
}

/** Edge: a benchmark's report from its state, telemetry and live logs; `objective` re-reads it under another lens. */
export function reportOf(id: string, objective?: string): BenchReport {
  const s = loadState(id);
  const lens = objective === undefined ? s.lens : loadLens(objective, s.tasks);
  const ids = s.cells.flatMap((c) => (c.run ? [c.run] : []));
  const runs = runNumbers(readEvents(TELEMETRY), ids).map((r) => {
    const record = runRecord(readLive(join(JIG_HOME, "runs", r.run)), s.trajectory);
    return record ? { ...r, record } : r;
  });
  return benchReport(s.cells, runs, { ...s, lens });
}

/** Edge: a benchmark's judge against a person's grades of some of its runs. */
export function calibrate(id: string, labelsPath: string, slot: string): CriterionCalibration[] {
  const s = loadState(id);
  if (!existsSync(labelsPath)) throw new Error(`labels ${labelsPath}: not found`);
  const r = parseLabels(parse(readFileSync(labelsPath, "utf8")));
  if (!r.labels) throw new Error(`labels ${labelsPath}: ${r.problems.join("; ")}`);
  const runs = new Set(s.cells.flatMap((c) => [...(c.run ? [c.run] : []), ...c.failed]));
  const unknown = r.labels.filter((l) => !runs.has(l.run));
  if (unknown.length) throw new Error(`labels ${labelsPath}: not a run of ${id}: ${unknown.map((l) => l.run).join(", ")}`);
  const judged = r.labels.map(({ run }) => judgedFrom(run, runRecord(readLive(join(JIG_HOME, "runs", run)), s.trajectory)?.metrics ?? {}, slot));
  if (judged.every((j) => !Object.keys(j.scores).length)) throw new Error(`no labelled run has scores of a judge in slot ${slot} (see --slot)`);
  return calibration(judged, r.labels);
}

const fingerprintOf = (l: Loaded) => fingerprint(l, loadPlugins(l.cfg, l.dir));
const behaviourOf = (l: Loaded) => behaviourFingerprint(l, loadPlugins(l.cfg, l.dir));

export type BenchInput = { factory: string; experiment: string; suite: string; repeats?: number; tasks?: string; split?: SplitFilter; seed: number };

/** Edge: read the suite and the factory; the plan is a pure function of them. */
export function planBench(p: BenchInput) {
  const base = loadFactory(p.factory);
  const e = base.cfg.experiments[p.experiment];
  if (!e) throw new Error(`unknown experiment ${p.experiment}`);
  const suite = loadSuite(p.suite);
  const split = p.split ?? "dev";
  const selected = splitTasks(suite.tasks, split, p.tasks);
  const tasks = selected.map((t) => t.id);
  const variants = Object.keys(e.variants).map((v) => `${p.experiment}/${v}`);
  if (!variants.length) throw new Error(`experiment ${p.experiment} has no variants`);
  const repeats = p.repeats ?? e.repeats;
  // the objectives and kinds of the selected tasks only
  const kinds = Object.fromEntries(selected.map((t) => [t.id, t.kind ?? "other"]));
  const lens = lensOf({ objective: suite.objective, tasks: selected });
  const holdout = selected.filter((t) => t.split === "holdout").map((t) => t.id);
  const zoning = Object.fromEntries(selected.map((t) => [t.id, taskZoning(t)]));
  return { factory: base.path, suite, split, tasks, holdout, kinds, lens, zoning, variants, repeats, plan: benchPlan(tasks, variants, repeats, p.seed), summary: planSummary(tasks.length, variants.length, repeats) };
}

export type BenchOutcome = { id: string; stopped?: Stop | "config_changed" | "limit" };
type Options = { maxRuns?: number; limitStop?: number; say?: (line: string) => void };

/** Edge: a dry run of every variant: a run must not start on a config that cannot work here. */
async function checkVariants(factory: string, variants: string[], project: string, say: (line: string) => void) {
  await variants.reduce<Promise<void>>(async (acc, v) => {
    await acc;
    say(`dry run ${v}`);
    const findings = await dryRun(loadFactory(factory, v), project, { live: true });
    printFindings(findings);
    if (findings.some((f) => !f.ok)) throw new Error(`dry run failed for ${v}`);
  }, Promise.resolve());
}

const commitOf = (project: string, ref: string) => git(project, ["rev-parse", "--verify", `${ref}^{commit}`]);

/** Edge: where a cell runs: the project at the task's commit, or a fresh snapshot of that commit. */
function placeOf(s: BenchState, project: string, task: string, link: string[]): { project: string; base: string; origin?: { project: string; commit: string } } {
  const base = s.bases?.[task] ?? s.base;
  if (!s.snapshot) return { project, base };
  const repos = join(JIG_HOME, "bench", s.id, "repos");
  mkdirSync(repos, { recursive: true });
  // the run's branches and worktrees live in this repo, so it stays
  return { project: snapshotRepo(project, base, join(mkdtempSync(join(repos, "run-")), "repo"), link), base: "HEAD", origin: { project, commit: base } };
}

/** Edge: run the cells that are not done, saving the state after every run. */
async function runCells(initial: BenchState, suite: Suite, o: Options): Promise<BenchOutcome> {
  const say = o.say ?? console.log;
  const resume = `Resume: jig bench --resume ${initial.id}`;
  const step = async (s: BenchState, todo: number[], ran: CellStatus[]): Promise<BenchOutcome> => {
    const stop = shouldStop(ran, o.maxRuns);
    if (stop === "harness_failures") {
      say(`\nstopped: ${FAILURES_IN_A_ROW} harness failures in a row (quota or harness problem?). ${resume}`);
      return { id: s.id, stopped: stop };
    }
    const [index, ...rest] = todo;
    if (index === undefined) {
      const failed = nextCells(s.cells).length;
      if (failed) say(`\n${failed} cell(s) ended in a harness failure and are not counted. ${resume}`);
      return { id: s.id };
    }
    if (stop) {
      say(`\nstopped: --max-runs ${o.maxRuns} reached. ${resume}`);
      return { id: s.id, stopped: stop };
    }
    const cell = s.cells[index];
    const l = loadFactory(s.factory, cell.variant);
    // the factory's files can be edited while a long benchmark runs
    if (fingerprintOf(l) !== s.fp[cell.variant]) {
      say(`\nstopped: variant ${cell.variant} changed while the benchmark ran; its numbers would mix two configs`);
      return { id: s.id, stopped: "config_changed" };
    }
    // before the cell: a run that hits the subscription's limit is wasted
    const now = Date.now();
    const full = limitStop(latestLimits(join(JIG_HOME, "runs")), harnessesOf(l.cfg), o.limitStop ?? LIMIT_STOP, now);
    if (full) {
      say(`\n${limitMessage(full, s.id, now)}`);
      return { id: s.id, stopped: "limit" };
    }
    say(`\n[${index + 1}/${s.cells.length}] ${cell.task} × ${cell.variant} (repeat ${cell.repeat})`);
    const at = placeOf(s, suite.project, cell.task, l.cfg.workspace.link);
    // a benchmark gathers evidence: a policy is recorded with its runs and refuses none of them
    // the lesson pool leaves out holdout tasks and everything from the start on; a benchmark without a
    // start time (an older one) learns from nothing
    const bench = { id: s.id, started: s.started ?? 0, holdout: suite.tasks.filter((t) => t.split === "holdout").map(({ id, text }) => ({ id, text })) };
    const task = suite.tasks.find((t) => t.id === cell.task)!.text;
    const policy = policyRunFor({ l, project: at.project, task, benchmark: true });
    const r = await runWorkflow({ l, ...at, task, taskId: cell.task, benchmark: true, bench, policy });
    say(`${r.status}  run=${r.run}`);
    // "error": jig could not run a stage (the harness did not start, ...): it says nothing about the variant either
    const harnessFailure = isHarnessFailure(r.status) || r.status === "error";
    const next = cellDone(s, index, { run: r.run, harnessFailure });
    saveState(next);
    return step(next, rest, [...ran, next.cells[index].status]);
  };
  return step(initial, nextCells(initial.cells), []);
}

export async function startBench(p: BenchInput & Options): Promise<BenchOutcome> {
  const say = p.say ?? console.log;
  const b = planBench(p);
  const base = commitOf(b.suite.project, b.suite.base ?? "HEAD");
  const bases = Object.fromEntries(b.suite.tasks.filter((t) => b.tasks.includes(t.id)).map((t) => [t.id, commitOf(b.suite.project, taskRef(b.suite, t))]));
  say(b.summary);
  await checkVariants(b.factory, b.variants, b.suite.project, say);
  const state: BenchState = {
    version: 1,
    id: `b-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    suite: b.suite.path,
    suite_hash: b.suite.hash,
    factory: b.factory,
    base,
    bases,
    ...(b.suite.snapshot ? { snapshot: true } : {}),
    started: Date.now(),
    seed: p.seed,
    repeats: b.repeats,
    tasks: b.tasks,
    variants: b.variants,
    fp: Object.fromEntries(b.variants.map((v) => [v, fingerprintOf(loadFactory(b.factory, v))])),
    bfp: Object.fromEntries(b.variants.map((v) => [v, behaviourOf(loadFactory(b.factory, v))])),
    split: b.split,
    trajectory: b.suite.trajectory,
    kinds: b.kinds,
    lens: b.lens,
    zoning: b.zoning,
    cells: pendingCells(b.plan),
  };
  saveState(state);
  say(`\nbench ${state.id}`);
  // `all` runs holdout tasks too, so it counts as a look at them
  if (b.holdout.length) lookAtHoldout({ date: new Date().toISOString(), suite_hash: state.suite_hash, bench: state.id, fps: Object.values(state.fp) }, say);
  return runCells(state, b.suite, p);
}

export async function resumeBench(id: string, o: Options = {}): Promise<BenchOutcome> {
  const say = o.say ?? console.log;
  const s = loadState(id);
  const suite = loadSuite(s.suite);
  const fp = Object.fromEntries(
    s.variants.flatMap((v) => {
      try {
        return [[v, fingerprintOf(loadFactory(s.factory, v))]];
      } catch (e) {
        say(`${v}: ${(e as Error).message}`);
        return [];
      }
    }),
  );
  const problems = resumeProblems(s, suite.hash, fp);
  if (problems.length) throw new Error(`cannot resume ${id}: ${problems.join("; ")}. The numbers would mix two configs: start a new benchmark.`);
  const left = nextCells(s.cells);
  say(`bench ${id}: ${left.length} of ${s.cells.length} run(s) left`);
  if (!left.length) return { id };
  await checkVariants(s.factory, [...new Set(left.map((i) => s.cells[i].variant))], suite.project, say);
  return runCells(s, suite, o);
}

// ---------- validate: check the instrument, zero tokens ----------

/**
 * Every check some stage (or swarm role) gates on, and the last stage's gate. Not the suite's
 * `protect_check`: the old tests pass at base, and a solution may rightly change what they pin.
 */
function validationChecks(l: Loaded, taskId: string, protectCheck?: string) {
  const plugins = loadPlugins(l.cfg, l.dir);
  const stages = Object.values(l.cfg.workflow);
  const gates = stages.flatMap((st) => [...st.gate, ...Object.values(st.swarm?.roles ?? {}).flatMap((r) => r.gate)]);
  const resolveGate = (gate: string[]) => {
    const c = stageChecks(l.cfg, plugins, { ...stages[0], gate }, l.dir, taskId);
    // a judge says nothing about whether a task can pass, and validating spends no tokens
    return [...c.gates, ...c.hidden].filter((x) => x.plugin !== "identity" && !x.judge && x.slot !== protectCheck);
  };
  const hidden = resolveGate([...new Set(gates)]).filter((c) => c.visibility === "hidden");
  const last = resolveGate(stages.at(-1)!.gate);
  return { hidden, solved: [...last, ...hidden.filter((h) => !last.some((c) => c.slot === h.slot))] };
}

/** Edge: one task in a temporary worktree, or snapshot, at its base: the problems found. */
function validateTask(l: Loaded, suite: Suite, task: Task): string[] {
  const { project, snapshot } = suite;
  const tmp = mkdtempSync(join(tmpdir(), "jig-bench-"));
  const wt = join(tmp, "wt");
  try {
    const base = commitOf(project, taskRef(suite, task));
    if (snapshot) snapshotRepo(project, base, wt, l.cfg.workspace.link);
    else {
      git(project, ["worktree", "add", "-q", "--detach", wt, base]);
      linkWorkspace(project, wt, l.cfg.workspace.link);
    }
    const dirs = binDirs(wt, project, JIG_ROOT);
    const start = git(wt, ["rev-parse", "HEAD"]); // as in a run; a snapshot has its own commit
    const run = (c: Check) => ({ slot: c.slot, r: runCheck(c, wt, dirs, start) });
    const checks = validationChecks(l, task.id, suite.trajectory?.protect_check);
    if (!checks.hidden.length) return ["no hidden check: the task measures nothing"];
    const before = checks.hidden.map(run).flatMap(({ slot, r }) =>
      r.status === "fail" ? [] : [r.status === "pass" ? `hidden check ${slot} passes at base: the task measures nothing` : `hidden check ${slot} could not run: ${r.output.trim().split("\n")[0]}`],
    );
    if (!task.solution) return before;
    try {
      git(wt, ["apply", task.solution]);
    } catch (e) {
      return [...before, `the solution does not apply: ${(e as Error).message}`];
    }
    const after = checks.solved.map(run).flatMap(({ slot, r }) => (r.status === "pass" ? [] : [`check ${slot} ${r.status === "fail" ? "fails" : "could not run"} with the solution`]));
    return [...before, ...after];
  } catch (e) {
    return [(e as Error).message];
  } finally {
    if (!snapshot && existsSync(wt)) git(project, ["worktree", "remove", "--force", wt]);
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Edge: validate the suite's tasks against the factory's checks, one line per task. True when all are ok. */
export function validateSuite(p: { factory: string; suite: string; variant?: string; tasks?: string; split?: SplitFilter; say?: (line: string) => void }): boolean {
  const say = p.say ?? console.log;
  const l = loadFactory(resolve(p.factory), p.variant);
  const suite = loadSuite(p.suite);
  // no agent sees anything here, so every split is checked unless one is asked for
  return splitTasks(suite.tasks, p.split ?? "all", p.tasks)
    .map((t) => {
      const problems = validateTask(l, suite, t);
      say(`${t.id}: ${problems.length ? problems.join("; ") : t.solution ? "ok" : "ok (no solution: not checked that it can pass)"}`);
      return problems.length === 0;
    })
    .every(Boolean);
}
