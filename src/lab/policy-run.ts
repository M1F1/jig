// The kernel side of a company policy (docs/specs/recommend.md): read the policy, the project's files,
// this machine's benchmarks and the project's own runs, and hand them to the pure rules in policy.ts.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import { type BenchState, type Suite, type Task, type Zoning, loadSuite, metricsOf, runNumbers, zoningOf } from "./bench.ts";
import { Factory, type Loaded, loadFactory, topology } from "../flow/config.ts";
import { behaviourFingerprint, fingerprint } from "../flow/fingerprint.ts";
import { benchStates } from "@jig/contracts/bench-state.ts";
import { readLive } from "@jig/contracts/live.ts";
import { isHarnessFailure, runRecord } from "../flow/metrics.ts";
import { outcomeMetrics } from "../trace/outcome.ts";
import { type OrganicRun, organicRuns, readOutcome } from "../trace/outcome-run.ts";
import { loadPlugins } from "../flow/plugins.ts";
import {
  type Candidate, type EvidenceRun, type Hashes, type Hints, type KnownSuite, POLICY_FILE, type Policy, type Profile, type Recommendation, type RunPolicy,
  benchSuggestion, command, evidenceZone, kindOf, measured, parsePolicy, policyHash, profile, recommend, runPolicy, zoneNamed,
} from "./policy.ts";
import { TELEMETRY, readEvents } from "@jig/contracts/telemetry.ts";
import { JIG_HOME, git, sha } from "@jig/contracts/util.ts";

/** Edge: read a policy file. Throws with every problem found. */
export function loadPolicy(path: string): Policy {
  const reject = (problems: string[]): never => {
    throw new Error(`policy ${path}: ${problems.join("; ")}`);
  };
  if (!existsSync(path)) return reject(["not found"]);
  const raw = (() => {
    try {
      return parse(readFileSync(path, "utf8")) as unknown;
    } catch (e) {
      return reject([(e as Error).message]);
    }
  })();
  const r = parsePolicy(raw);
  return r.policy ?? reject(r.problems);
}

/** Edge: the root of the project's repo, or the directory itself outside one. */
export function projectRoot(dir: string): string {
  try {
    return git(resolve(dir), ["rev-parse", "--show-toplevel"]);
  } catch {
    return resolve(dir);
  }
}

/** Edge: the policy file in effect: `file`, else the project's own when it has one. */
export function policyPath(project: string, file?: string): string | undefined {
  if (file !== undefined) return resolve(file);
  const own = join(projectRoot(project), POLICY_FILE);
  return existsSync(own) ? own : undefined;
}

/** Edge: the files git tracks in the project. */
export const projectFiles = (project: string) => git(projectRoot(project), ["ls-files", "-z"]).split("\0").filter(Boolean);

/** Edge: a task's zoning, with its solution patch read. */
export const taskZoning = (t: Task): Zoning => zoningOf(t, t.solution && existsSync(t.solution) ? readFileSync(t.solution, "utf8") : undefined);

const trySuite = (path: string): Suite | undefined => {
  try {
    return loadSuite(path);
  } catch {
    return undefined; // moved or broken since: the state's own zoning is used
  }
};

/**
 * Edge: the behaviour fingerprint of an organic run: as recorded, else computed from its saved config,
 * which is trusted only while that config, with today's files and jig, still has the run's `fp`.
 */
function behaviourOf(r: OrganicRun): string | undefined {
  if (r.record.bfp) return r.record.bfp;
  try {
    const saved = JSON.parse(readFileSync(join(r.dir, "factory.json"), "utf8")) as { config: unknown };
    const l: Loaded = { cfg: Factory.parse(saved.config), dir: dirname(r.record.factory), path: r.record.factory, variant: r.record.variant };
    const plugins = loadPlugins(l.cfg, l.dir);
    return fingerprint(l, plugins) === r.record.fp ? behaviourFingerprint(l, plugins) : undefined;
  } catch {
    return undefined;
  }
}

/** Edge: this machine's benchmarks, their suites, the project's organic runs and the run numbers, read once. */
function evidenceStore(project: string) {
  const states = benchStates<BenchState>();
  const suites = new Map([...new Set(states.map((s) => s.suite))].map((path) => [path, trySuite(path)] as const));
  const organic = organicRuns(projectRoot(project)).map((r) => ({ ...r, bfp: behaviourOf(r) }));
  const ids = [...states.flatMap((s) => s.cells.flatMap((c) => (c.run ? [c.run] : []))), ...organic.map((r) => r.run)];
  const numbers = new Map(runNumbers(readEvents(TELEMETRY), ids).map((r) => [r.run, r]));
  /** The suite as it is now says where its tasks lie, while it still holds the same tasks. */
  const zoningIn = (s: BenchState, task: string) => {
    const suite = suites.get(s.suite);
    const now = suite?.hash === s.suite_hash ? suite.tasks.find((t) => t.id === task) : undefined;
    return now ? taskZoning(now) : s.zoning?.[task];
  };
  /** The runs of a setup: those of its current behaviour, and how many measured another one. */
  const runsOf = (policy: Policy, factory: string, variant: string, now: Hashes): { runs: EvidenceRun[]; stale: number } => {
    const own = states
      .filter((s) => resolve(s.factory) === factory)
      .flatMap((s) => s.cells.filter((c) => c.variant === variant && c.status === "done").map((c) => ({ s, c })));
    // as in a benchmark's report, runs a person stepped into are not counted
    const counted = own.flatMap(({ s, c }) => {
      const r = numbers.get(c.run!);
      return r && !r.steered ? [{ s, c, r }] : [];
    });
    const current = counted.flatMap((x) => {
      const how = measured(x.s, variant, now);
      return how === "stale" ? [] : [{ ...x, how }];
    });
    const bench = current.map(({ s, c, r, how }): EvidenceRun => {
      const record = runRecord(readLive(join(JIG_HOME, "runs", r.run)), s.trajectory);
      const zone = evidenceZone(policy, zoningIn(s, c.task));
      return {
        ...(zone ? { zone } : {}), kind: s.kinds?.[c.task] ?? "other", task: c.task, metrics: metricsOf(record ? { ...r, record } : r),
        ...(how === "other_shadow" ? { other_shadow: true as const } : {}),
      };
    });
    const real = organicOf(policy, factory, variant, now);
    return { stale: counted.length - current.length + real.stale, runs: [...bench, ...real.runs] };
  };
  /** The project's real work with this setup, with what became of each change so far. */
  const organicOf = (policy: Policy, factory: string, variant: string, now: Hashes): { runs: EvidenceRun[]; stale: number } => {
    // as in a benchmark: neither harness failures nor runs a person stepped into
    const counted = organic.flatMap((o) => {
      const r = numbers.get(o.run);
      const own = resolve(o.record.factory) === factory && o.record.variant === variant;
      return own && r && !r.steered && !isHarnessFailure(r.status) && r.status !== "error" ? [{ o, r }] : [];
    });
    const current = counted.flatMap(({ o, r }) => {
      const how = measured({ fp: { [variant]: o.record.fp }, ...(o.bfp ? { bfp: { [variant]: o.bfp } } : {}) }, variant, now);
      return how === "stale" ? [] : [{ o, r, how }];
    });
    return {
      stale: counted.length - current.length,
      runs: current.map(({ o, r, how }): EvidenceRun => {
        const record = runRecord(o.events);
        const outcome = readOutcome(o.dir);
        // the zone the run recorded, else where its changes lie; likewise its kind, else what its task says
        const zone = evidenceZone(policy, { ...(o.start.zone ? { zone: o.start.zone } : {}), paths: o.end.changes?.map((c) => c.path) ?? [] });
        const kind = (["feature", "bug", "refactor"] as const).find((k) => k === o.start.kind) ?? kindOf(o.start.task).kind;
        return {
          source: "organic", ...(zone ? { zone } : {}), kind, task: o.start.task_id ?? o.run,
          metrics: { ...metricsOf(record ? { ...r, record } : r), ...(outcome ? outcomeMetrics(outcome) : {}) },
          ...(how === "other_shadow" ? { other_shadow: true as const } : {}),
        };
      }),
    };
  };
  const factories = [...new Set([...states.map((s) => resolve(s.factory)), ...organic.map((r) => resolve(r.record.factory))])];
  /** The variants real work ran a factory with: `base` is in no experiment. */
  const ranVariants = (factory: string) => organic.filter((o) => resolve(o.record.factory) === factory).map((o) => o.record.variant);
  return { states, suites, runsOf, ranVariants, factories };
}
type Store = ReturnType<typeof evidenceStore>;

/** Edge: one setup with its evidence. */
function candidate(store: Store, policy: Policy, l: Loaded): Candidate {
  const plugins = loadPlugins(l.cfg, l.dir);
  const now = { fp: fingerprint(l, plugins), bfp: behaviourFingerprint(l, plugins) };
  return { factory: l.path, variant: l.variant, ...now, topo: topology(l.cfg), cfg: l.cfg, ...store.runsOf(policy, l.path, l.variant, now) };
}

/** Edge: every variant of every experiment of the factories, and those the project's runs used; what cannot be loaded is a problem, not an error. */
function candidatesOf(store: Store, policy: Policy, factories: string[]) {
  const attempt = <T>(what: string, f: () => T): { value?: T; problem?: string } => {
    try {
      return { value: f() };
    } catch (e) {
      return { problem: `${what}: ${(e as Error).message}` };
    }
  };
  const loaded = [...new Set(factories.map((f) => resolve(f)))].flatMap((factory) => {
    const variants = attempt(factory, () => Object.entries(loadFactory(factory).cfg.experiments).flatMap(([e, x]) => Object.keys(x.variants).map((v) => `${e}/${v}`)));
    if (!variants.value) return [{ value: undefined, problem: variants.problem }];
    return [...new Set([...variants.value, ...store.ranVariants(factory)])].map((v) => attempt(`${factory} ${v}`, () => candidate(store, policy, loadFactory(factory, v))));
  });
  return {
    candidates: loaded.flatMap((x) => (x.value ? [x.value] : [])),
    problems: loaded.flatMap((x) => (x.problem ? [x.problem] : [])),
  };
}

const seedOf = (policy: Policy) => Number.parseInt(sha(policyHash(policy)).slice(0, 8), 16);

export type TaskInput = { policy: Policy; project: string; task: string; plan?: string; paths?: string[]; zone?: string; kind?: Hints["kind"] };

const profileOf = (t: TaskInput, files: string[]) => profile(t.task, t.policy, { files, plan: t.plan, paths: t.paths, zone: t.zone, kind: t.kind });

export type Advice = { profile: Profile; recommendation: Recommendation; problems: string[]; bench?: string };

/** Edge: the command that gathers the runs the best setup (or, without one, an unproven one) still needs. */
function gather(store: Store, t: TaskInput, r: Recommendation): string | undefined {
  const setup = r.recommended ? (r.too_little ? r.recommended : undefined) : r.unproven[0];
  const zone = zoneNamed(t.policy, r.zone);
  if (!setup || !zone) return undefined;
  const real = (path: string) => (existsSync(path) ? realpathSync(path) : path);
  const here = real(projectRoot(t.project));
  const known = [...store.suites].flatMap(([path, suite]): KnownSuite[] => {
    if (!suite) return [];
    return [{
      path,
      here: real(suite.project) === here,
      factories: store.states.filter((s) => s.suite === path).map((s) => resolve(s.factory)),
      tasks: suite.tasks.map((x) => ({ id: x.id, split: x.split ?? "dev", zone: evidenceZone(t.policy, taskZoning(x)) })),
    }];
  });
  const inZone = store.runsOf(t.policy, setup.factory, setup.variant, setup).runs.filter((x) => x.zone === zone.name).length;
  return benchSuggestion(setup, zone.name, Math.max(1, zone.min_runs - inZone), known);
}

function adviceFrom(store: Store, t: TaskInput, p: Profile, factories: string[]) {
  const { candidates, problems } = candidatesOf(store, t.policy, factories);
  const recommendation = recommend(t.policy, p, candidates, seedOf(t.policy));
  const bench = gather(store, t, recommendation);
  const advice: Advice = { profile: p, recommendation, problems, ...(bench ? { bench } : {}) };
  return { advice, candidates };
}

/** Edge: the recommendation for a task. Candidates come from `factories`, else every factory with evidence. */
export function advise(t: TaskInput & { factories?: string[] }): Advice {
  const store = evidenceStore(t.project);
  return adviceFrom(store, t, profileOf(t, projectFiles(t.project)), t.factories ?? store.factories).advice;
}

/** A task under a policy, ready to judge any setup by. */
export type PolicyContext = { advice: Advice; judge: (l: Loaded, override?: string) => RunPolicy };

/** Edge: read the evidence once; `judge` then says what a run of a setup records and whether it may start. */
export function policyContext(t: TaskInput & { factory: string }): PolicyContext {
  const store = evidenceStore(t.project);
  const files = projectFiles(t.project);
  const p = profileOf(t, files);
  // the zone the task text itself leads to, whatever the hints say
  const text = profile(t.task, t.policy, { files });
  const named = text.why.zone.by === "path" ? text.zone : undefined;
  // the run's recommendation is over every factory with evidence, and the one given
  const { advice, candidates } = adviceFrom(store, t, p, [...store.factories, t.factory]);
  return {
    advice,
    judge: (l, override) => {
      const setup = candidate(store, t.policy, l);
      // the same behaviour under another name has the same evidence
      const runs = setup.runs.length ? setup.runs : (candidates.find((c) => c.bfp === setup.bfp && c.runs.length)?.runs ?? []);
      return runPolicy({ policy: t.policy, profile: p, named, setup: { bfp: setup.bfp, cfg: l.cfg, runs }, recommended: advice.recommendation.recommended, override });
    },
  };
}

/**
 * Edge: what a run records under its project's policy; null without one. A benchmark never fails on a
 * policy: one it cannot read is only reported.
 */
export function policyRunFor(p: { l: Loaded; project: string; task: string; benchmark?: boolean }): RunPolicy | null {
  try {
    const path = policyPath(p.project);
    if (!path) return null;
    return policyContext({ policy: loadPolicy(path), project: p.project, task: p.task, factory: p.l.path }).judge(p.l);
  } catch (e) {
    if (!p.benchmark) throw e;
    console.error(`jig: the policy is not recorded: ${(e as Error).message}`);
    return null;
  }
}

/** Pure: the ready `jig run` command of a recommendation. */
export const runCommand = (setup: { factory: string; variant: string }, args: string[]) => command(["jig", "run", setup.factory, "--variant", setup.variant, ...args]);
