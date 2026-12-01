import { describe, expect, test } from "bun:test";
import { type StateCell, benchReport, parseSuite, patchPaths, suiteHash, zoningOf } from "../../src/lab/bench.ts";
import { type Factory, resolveFactory } from "../../src/flow/config.ts";
import {
  type Candidate, type EvidenceRun, OBSERVATIONAL, type Policy, benchSuggestion, configLacks, costLacks, coverage, evidenceZone, kindOf, measured, parsePolicy,
  pathsIn, policyHash, profile, reachable, recommend, renderPolicy, renderRecommendation, renderZones, runPolicy, selectEvidence, zoneOfPaths, zoneReport,
} from "../../src/lab/policy.ts";
import { TelemetryEvent } from "@jig/contracts/telemetry.ts";

const raw = (zones: Record<string, unknown>) => ({ version: 1, zones });
const policyOf = (zones: Record<string, unknown>): Policy => {
  const r = parsePolicy(raw(zones));
  if (!r.policy) throw new Error(r.problems.join("; "));
  return r.policy;
};
const problems = (zones: Record<string, unknown>) => parsePolicy(raw(zones)).problems.join("\n");

const POLICY = policyOf({
  core: {
    paths: ["src/billing/**", "src/auth/**"],
    objective: { metric: "pass", goal: "max", constraints: { escaped: { max: 0 } }, tiebreak: [{ metric: "cost_usd", goal: "min" }] },
    require: { slots: ["verification.security"], verdict: true },
    enforce: true,
    min_runs: 3,
  },
  default: { objective: { metric: "cost_usd", goal: "min", worst: 10, constraints: { pass: { min: 1 } } }, min_runs: 2 },
});
const [CORE, DEFAULT] = POLICY.zones;
const FILES = ["src/billing/invoice.ts", "src/auth/login.ts", "src/ui/button.ts", "README.md", "docs/a b.md"];

const factory = (workflow: Record<string, unknown>, slots: Record<string, unknown> = { security: { plugin: "command" } }, extra = {}): Factory => {
  const r = resolveFactory({ version: 1, slots: { verification: slots }, workflow, ...extra });
  if (!r.cfg || r.problems.length) throw new Error(r.problems.join("; "));
  return r.cfg;
};
const stage = (extra = {}) => ({ harness: "fake", prompt: "{task}", ...extra });
const SAFE = factory({ implement: stage({ gate: ["verification.security"], verdict: true }) });
const BARE = factory({ implement: stage() });

const run = (zone: string | undefined, metrics: Record<string, number> = {}, kind: EvidenceRun["kind"] = "feature", task = "t1"): EvidenceRun => ({
  ...(zone ? { zone } : {}), kind, task, metrics: { pass: 1, escaped: 0, cost_usd: 1, tokens: 100, ms: 1000, ...metrics },
});
const times = <T>(n: number, x: T) => Array.from({ length: n }, () => x);
const candidate = (variant: string, runs: EvidenceRun[], cfg = SAFE, stale = 0): Candidate => ({ factory: "/f.yaml", variant, fp: `fp-${variant}`, bfp: `bfp-${variant}`, topo: "t1", cfg, runs, stale });

describe("the policy file", () => {
  test("zones keep their order, with defaults", () => {
    expect(POLICY.zones.map((z) => z.name)).toEqual(["core", "default"]);
    const p = policyOf({ all: {} });
    expect(p.zones[0]).toMatchObject({ objective: { metric: "pass", goal: "max", worst: 0 }, require: { slots: [] }, enforce: false, min_runs: 5 });
  });

  test("rejects bad zone names, two fallbacks, a fallback before another zone, and unknown things", () => {
    expect(problems({ Core: {} })).toContain("a zone name must match");
    expect(problems({ a: {}, b: {} })).toContain("only one zone may have no paths (the fallback), not a, b");
    expect(problems({ rest: {}, core: { paths: ["x"] } })).toContain("zones.rest: only the last zone may have no paths");
    expect(problems({})).toContain("needs at least one zone");
    expect(problems({ a: { objective: { metric: "cost", goal: "min", worst: 1 } } })).toContain("not a metric");
    expect(problems({ a: { objective: { metric: "cost_usd", goal: "min" } } })).toContain("needs worst");
    expect(problems({ a: { require: { slots: ["security"] } } })).toContain("<group>.<name>");
    expect(problems({ a: { require: { verdict: false } } })).toContain("zones.a.require.verdict");
    expect(problems({ a: { paths: [] } })).toContain("zones.a.paths");
    expect(problems({ a: { colour: "red" } })).toContain("colour");
    expect(parsePolicy({ version: 2, zones: { a: {} } }).problems.join()).toContain("version");
  });

  test("the hash ignores the order of keys, not the order of zones", () => {
    const a = { paths: ["a/**"] };
    const b = { paths: ["b/**"] };
    expect(policyHash(policyOf({ a: { paths: ["a/**"], enforce: false }, b }))).toBe(policyHash(policyOf({ a, b })));
    expect(policyHash(policyOf({ b, a }))).not.toBe(policyHash(policyOf({ a, b })));
    expect(policyHash(POLICY)).toMatch(/^[0-9a-f]{12}$/);
  });

  test("coverage counts each file once", () => {
    expect(coverage(POLICY, FILES)).toEqual({ zones: [{ zone: "core", files: 2 }, { zone: "default", files: 3 }], unmatched: 0 });
    expect(coverage(policyOf({ core: { paths: ["src/auth/**"] } }), FILES).unmatched).toBe(4);
    const text = renderPolicy(POLICY, coverage(POLICY, FILES));
    expect(text).toContain("core  src/billing/** src/auth/**  files=2");
    expect(text).toContain("slots verification.security; a verdict (enforced)  min_runs: 3");
    expect(text).toContain("default  (fallback)  files=3");
  });
});

describe("a task's profile", () => {
  test("paths are the tokens that exist in the project", () => {
    expect(pathsIn("Change `src/billing/invoice.ts:12`, ./README.md and (src/ui/). Not src/none.ts, not ui.", FILES))
      .toEqual(["src/billing/invoice.ts", "README.md", "src/ui/"]);
    expect(pathsIn("see src/auth/login.ts. And src/auth/login.ts#L3-L9", FILES)).toEqual(["src/auth/login.ts"]);
    expect(pathsIn("the docs folder", FILES)).toEqual([]);
  });

  test("the first zone in the policy's order wins, else the fallback, else none", () => {
    expect(zoneOfPaths(POLICY, ["README.md", "src/auth/login.ts"])).toMatchObject({ zone: { name: "core" }, match: { path: "src/auth/login.ts", glob: "src/auth/**" } });
    expect(zoneOfPaths(POLICY, ["README.md"])).toEqual({ zone: DEFAULT });
    expect(zoneOfPaths(policyOf({ core: { paths: ["src/**"] } }), ["README.md"])).toEqual({});
    const ordered = policyOf({ wide: { paths: ["src/**"] }, narrow: { paths: ["src/auth/**"] } });
    expect(zoneOfPaths(ordered, ["src/auth/login.ts"]).zone?.name).toBe("wide");
  });

  test("words set the kind", () => {
    expect(["Fix the total", "it is broken", "a regression", "a bug"].map((t) => kindOf(t).kind)).toEqual(times(4, "bug"));
    expect(["Refactor it", "rename x", "Move the file"].map((t) => kindOf(t).kind)).toEqual(times(3, "refactor"));
    expect(kindOf("Add a prefix to the removed fixture")).toEqual({ kind: "feature" });
    expect(kindOf("rename it to fix the build")).toEqual({ kind: "bug", word: "fix" });
  });

  test("says why, takes the plan's paths, and hints win", () => {
    const p = profile("Fix src/ui/button.ts", POLICY, { files: FILES, plan: "Also src/auth/login.ts and src/ui/button.ts" });
    expect(p).toMatchObject({ zone: "core", kind: "bug", paths: ["src/ui/button.ts", "src/auth/login.ts"] });
    expect(p.why).toEqual({
      paths: [{ path: "src/ui/button.ts", from: "task" }, { path: "src/auth/login.ts", from: "plan" }],
      zone: { by: "path", match: { path: "src/auth/login.ts", glob: "src/auth/**" } },
      kind: { by: "word", word: "Fix" },
    });
    const hinted = profile("Fix src/auth/login.ts", POLICY, { files: FILES, paths: ["./src/ui/new.ts"], kind: "feature" });
    expect(hinted).toMatchObject({ zone: "default", kind: "feature", paths: ["src/ui/new.ts"], why: { zone: { by: "fallback" }, kind: { by: "--kind" } } });
    expect(profile("x", POLICY, { files: FILES, zone: "core" })).toMatchObject({ zone: "core", why: { zone: { by: "--zone" }, kind: { by: "default" } } });
    expect(() => profile("x", POLICY, { files: FILES, zone: "nope" })).toThrow("unknown zone nope (core, default)");
    const none = profile("x", policyOf({ core: { paths: ["src/**"] } }), { files: FILES });
    expect(none.zone).toBeUndefined();
    expect(none.why.zone).toEqual({ by: "none" });
  });
});

describe("suites say where a task lies", () => {
  const patch = "diff --git a/src/auth/login.ts b/src/auth/session.ts\nrename\ndiff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n";

  test("a patch's paths, both names of a rename; a plain diff too", () => {
    expect(patchPaths(patch)).toEqual(["src/auth/login.ts", "src/auth/session.ts", "README.md"]);
    expect(patchPaths("--- a/x.ts\n+++ b/x.ts\n--- /dev/null\n+++ b/y.ts\n")).toEqual(["x.ts", "y.ts"]);
  });

  test("a task's own paths come before the solution's", () => {
    expect(zoningOf({}, patch).paths).toHaveLength(3);
    expect(zoningOf({ paths: ["a.ts"], zone: "core" }, patch)).toEqual({ paths: ["a.ts"], zone: "core" });
    expect(zoningOf({})).toEqual({});
  });

  test("the zone under the current policy; unknown when nothing says", () => {
    expect(evidenceZone(POLICY, { zone: "core", paths: ["README.md"] })).toBe("core");
    expect(evidenceZone(POLICY, { zone: "gone", paths: ["src/auth/x.ts"] })).toBe("core");
    expect(evidenceZone(POLICY, { paths: ["README.md"] })).toBe("default");
    expect(evidenceZone(POLICY, {})).toBeUndefined();
    expect(evidenceZone(POLICY, undefined)).toBeUndefined();
  });

  test("`paths` and `zone` are optional in a suite and not in its hash", () => {
    const task = { id: "a", text: "x" };
    const suite = parseSuite({ version: 1, project: "p", tasks: [{ ...task, paths: ["a.ts"], zone: "core" }] }).suite!;
    expect(suite.tasks[0]).toMatchObject({ paths: ["a.ts"], zone: "core" });
    expect(parseSuite({ version: 1, project: "p", tasks: [{ ...task, zone: "A B" }] }).problems).toHaveLength(1);
    expect(suiteHash(suite, [{ ...task, paths: ["a.ts"], zone: "core" }])).toBe(suiteHash(suite, [task]));
  });
});

describe("evidence", () => {
  const runs = [...times(2, run("core", {}, "bug")), ...times(2, run("core")), run("default"), run(undefined)];

  test("the narrowest level that has enough runs", () => {
    const at = (min: number) => selectEvidence(runs, { zone: "core", kind: "bug" }, min);
    expect([at(2).level, at(2).runs.length]).toEqual(["zone+kind", 2]);
    expect([at(3).level, at(3).runs.length]).toEqual(["zone", 4]);
    expect([at(5).level, at(5).runs.length]).toEqual(["all", 6]);
    expect([at(99).level, at(99).runs.length]).toEqual(["all", 6]);
  });
});

describe("require", () => {
  test("slots in a gate, bound to a check, in a stage the run can enter", () => {
    const require = { slots: ["verification.security"] };
    expect(configLacks(SAFE, require)).toEqual([]);
    expect(configLacks(BARE, require)).toEqual(["slot verification.security in a stage's gate"]);
    expect(configLacks(factory({ implement: stage({ gate: ["verification.security"] }) }, { security: { plugin: "identity" } }), require))
      .toEqual(["slot verification.security bound to a check (it is identity)"]);
    const unused = factory({ implement: stage({ next: "end" }), audit: stage({ gate: ["verification.security"], verdict: true }) });
    expect(reachable(unused)).toEqual(["implement"]);
    expect(configLacks(unused, { slots: ["verification.security"], verdict: true })).toHaveLength(2);
    const routed = factory({ implement: stage({ next: { fail_gate: "audit", pass: "end" } }), audit: stage({ gate: ["verification.security"] }) });
    expect(configLacks(routed, require)).toEqual([]);
    const swarm = factory({
      plan: stage(),
      build: stage({ swarm: { from: "plan", roles: { api: { gate: ["verification.security"] } } } }),
    });
    expect(configLacks(swarm, require)).toEqual([]);
  });

  test("a verdict and a human stage", () => {
    expect(configLacks(BARE, { slots: [], verdict: true })).toEqual(["a stage with a review verdict"]);
    expect(configLacks(BARE, { slots: [], human: true })).toEqual(["a human stage"]);
    const approved = factory({ implement: stage(), approve: { harness: "human", prompt: "ok?" } });
    expect(configLacks(approved, { slots: [], human: true })).toEqual([]);
  });

  test("the median cost, which must be known", () => {
    const runs = [run("core", { cost_usd: 1 }), run("core", { cost_usd: 2 }), run("core", { cost_usd: 9 })];
    expect(costLacks({ slots: [], max_cost_usd: 2 }, runs)).toEqual([]);
    expect(costLacks({ slots: [], max_cost_usd: 1.5 }, runs)).toEqual(["a median cost of at most $1.5 (it is $2.0000)"]);
    expect(costLacks({ slots: [], max_cost_usd: 1.5 }, [])).toEqual(["a median cost of at most $1.5 (no cost evidence)"]);
    expect(costLacks({ slots: [] }, [])).toEqual([]);
  });
});

describe("recommend", () => {
  const good = candidate("e/good", times(8, run("core")));
  const bad = candidate("e/bad", times(8, run("core", { pass: 0 })));

  test("ranks by the zone's objective, with the objective's numbers", () => {
    const r = recommend(POLICY, { zone: "core", kind: "feature" }, [bad, good], 1);
    expect(r.ranked.map((x) => [x.rank, x.variant, x.score, x.runs, x.level, x.pass_rate])).toEqual([
      [1, "e/good", 1, 8, "zone+kind", 1], [2, "e/bad", 0, 8, "zone+kind", 0],
    ]);
    expect(r.recommended?.variant).toBe("e/good");
    expect(r).toMatchObject({ zone: "core", too_little: false, not_separable: false, min_runs: 3, notes: [] });
    // the same runs as the objective report of a benchmark
    const cells: StateCell[] = good.runs.map((_, i) => ({ task: "t1", variant: "e/good", repeat: i + 1, status: "done", run: `r${i}`, failed: [] }));
    const report = benchReport(cells, cells.map((c) => ({ run: c.run!, status: "pass", tokens: 100, ms: 1000, rounds: 1 })), { variants: ["e/good"], tasks: ["t1"] });
    expect(r.ranked[0].interval).toEqual(report.objective.tasks[0].variants[0].interval!);
  });

  test("another zone, another objective, another winner", () => {
    const cheap = candidate("e/cheap", times(4, run("default", { cost_usd: 0.5, escaped: 1 })));
    const dear = candidate("e/dear", times(4, run("default", { cost_usd: 2 })));
    expect(recommend(POLICY, { zone: "default", kind: "feature" }, [dear, cheap], 1).recommended?.variant).toBe("e/cheap");
    expect(recommend(POLICY, { zone: "core", kind: "feature" }, [dear, cheap], 1).recommended?.variant).toBe("e/dear");
  });

  test("of setups tied by overlapping intervals, the better mean is recommended, and they are flagged", () => {
    // pass rates 2/3 and 1/3: the intervals overlap, the means differ
    const worse = candidate("e/worse", [run("core"), run("core", { pass: 0 }), run("core", { pass: 0 })]);
    const better = candidate("e/better", [run("core"), run("core"), run("core", { pass: 0 })]);
    const r = recommend(POLICY, { zone: "core", kind: "feature" }, [worse, better], 1);
    expect(r.ranked.map((x) => x.variant)).toEqual(["e/better", "e/worse"]);
    expect(r).toMatchObject({ recommended: { variant: "e/better" }, not_separable: true });
  });

  test("flags intervals that overlap, and too little evidence", () => {
    const one = candidate("e/one", [run("core")]);
    const r = recommend(POLICY, { zone: "core", kind: "feature" }, [one, candidate("e/two", [run("core", { cost_usd: 2 })])], 1);
    expect(r).toMatchObject({ too_little: true, not_separable: true });
    expect(r.recommended?.variant).toBe("e/one");
    const text = renderRecommendation(profile("x", POLICY, { files: [] }), r, { run: "jig run f", bench: "jig bench f" });
    expect(text).toContain("recommended: /f.yaml e/one  (too little evidence: 1 run(s), 3 needed)");
    expect(text).toContain("not separable yet");
    expect(text).toContain("to gather the missing runs:\n  jig bench f");
  });

  test("lists apart what is refused, changed or never benchmarked", () => {
    const lacking = candidate("e/lacking", times(8, run("core")), BARE);
    const changed = candidate("e/changed", [], SAFE, 4);
    const fresh = candidate("e/fresh", []);
    const partly = candidate("e/partly", times(3, run("core", { pass: 0 }, "feature", "t2")), SAFE, 2);
    const r = recommend(POLICY, { zone: "core", kind: "feature" }, [lacking, changed, fresh, good, partly], 1);
    expect(r.ranked.map((x) => x.variant)).toEqual(["e/good", "e/partly"]);
    expect(r.refused.map((x) => [x.variant, x.lacks.length, x.median_cost_usd])).toEqual([["e/lacking", 2, 1]]);
    expect(r.unproven.map((x) => [x.variant, x.stale])).toEqual([["e/changed", 4], ["e/fresh", 0]]);
    expect(r.notes.join("\n")).toContain("cover");
    expect(r.notes).toContain("/f.yaml e/partly: 2 run(s) of an earlier config are not counted");
    const text = renderRecommendation(profile("x", POLICY, { files: [] }), r, {}, ["/g.yaml: broken"]);
    expect(text).toContain("e/changed: changed since its 4 run(s)");
    expect(text).toContain("e/fresh: never benchmarked");
    expect(text).toContain("e/lacking: lacks slot verification.security in a stage's gate, a stage with a review verdict");
    expect(text).toContain("/g.yaml: broken");
  });

  test("a cost limit refuses a setup with evidence, and no zone means no recommendation", () => {
    const limited = policyOf({ all: { require: { max_cost_usd: 1 }, min_runs: 1 } });
    const r = recommend(limited, { zone: "all", kind: "bug" }, [candidate("e/dear", [run("all", { cost_usd: 3 })]), candidate("e/new", [])], 1);
    expect([r.recommended, r.refused.map((x) => x.variant), r.unproven.map((x) => x.variant)]).toEqual([undefined, ["e/dear"], ["e/new"]]);
    expect(r.notes.join()).toContain("no recommendation");
    const none = recommend(limited, { kind: "bug" }, [good], 1);
    expect([none.zone, none.ranked, none.notes.length]).toEqual([undefined, [], 1]);
  });

  test("the bench command: the zone's dev tasks, this project's suite first", () => {
    const suite = (path: string, here: boolean, factories: string[], zone = "core") => ({
      path, here, factories, tasks: [{ id: "a", zone, split: "dev" }, { id: "b", zone, split: "dev" }, { id: "h", zone, split: "holdout" }, { id: "d", zone: "default", split: "dev" }],
    });
    const setup = { factory: "/f.yaml", variant: "exp/v" };
    expect(benchSuggestion(setup, "core", 5, [suite("/used.yaml", false, ["/f.yaml"]), suite("/my suite.yaml", true, [])]))
      .toBe("jig bench /f.yaml exp --suite '/my suite.yaml' --tasks a,b --repeats 3");
    expect(benchSuggestion(setup, "core", 1, [suite("/other.yaml", false, []), suite("/used.yaml", false, ["/f.yaml"])])).toContain("/used.yaml --tasks a,b --repeats 1");
    expect(benchSuggestion(setup, "core", 1, [suite("/s.yaml", true, [], "elsewhere")])).toBeUndefined();
  });
});

describe("runs that know their recommendation", () => {
  const at = { zone: "core", kind: "bug" as const };
  const judge = (extra: Partial<Parameters<typeof runPolicy>[0]> = {}) =>
    runPolicy({ policy: POLICY, profile: at, setup: { bfp: "abc", cfg: SAFE, runs: [] }, ...extra });
  const recommended = { factory: "/f.yaml", variant: "e/v", fp: "full", bfp: "abc", topo: "t1" };

  test("followed is whether the behaviour fingerprint is the recommended one; absent without a recommendation", () => {
    expect(judge({ recommended }).telemetry).toEqual({ policy: policyHash(POLICY), zone: "core", kind: "bug", followed: true });
    expect(judge({ recommended: { ...recommended, bfp: "other" } }).telemetry.followed).toBe(false);
    // the recommended setup's full fingerprint does not matter
    expect(judge({ recommended: { ...recommended, fp: "abc", bfp: "full" } }).telemetry.followed).toBe(false);
    expect(judge({ recommended }).live.recommended).toEqual({ factory: "/f.yaml", variant: "e/v" });
    expect("followed" in judge().telemetry).toBe(false);
  });

  test("an enforced zone refuses what lacks, unless a reason overrides it; the reason stays local", () => {
    const lacking = { setup: { bfp: "abc", cfg: BARE, runs: [] } };
    expect(judge(lacking).refusal).toContain("zone core requires slot verification.security");
    expect(judge(lacking).telemetry.overridden).toBeUndefined();
    expect(judge({ ...lacking, override: "  " }).refusal).toBeDefined();
    const over = judge({ ...lacking, override: " urgent fix " });
    expect(over.refusal).toBeUndefined();
    expect(over.lacks).toHaveLength(1);
    expect(over.live.override).toBe("urgent fix");
    expect(over.telemetry.overridden).toBe(true);
    expect(JSON.stringify(over.telemetry)).not.toContain("urgent");
    // nothing to override
    expect(judge({ override: "why not" }).telemetry.overridden).toBeUndefined();
    expect(judge({ override: "why not" }).live.override).toBeUndefined();
  });

  test("a zone that does not enforce only warns", () => {
    const soft = policyOf({ all: { require: { verdict: true } } });
    const r = runPolicy({ policy: soft, profile: { zone: "all", kind: "bug" }, setup: { bfp: "x", cfg: BARE, runs: [] } });
    expect([r.refusal, r.lacks]).toEqual([undefined, ["zone all requires a stage with a review verdict"]]);
  });

  test("hints cannot lift the zone the task text names", () => {
    const r = judge({ profile: { zone: "default", kind: "bug" }, named: "core", setup: { bfp: "abc", cfg: BARE, runs: [] } });
    expect(r.refusal).toContain("zone core requires");
    expect(r.telemetry.zone).toBe("default");
  });

  test("telemetry accepts the fields and nothing like a reason or a path", () => {
    const start = { v: 1, ts: 1, run: "r1", variant: "base", fp: "abc", task: "t", source: "kernel", span: "run.start", stages_total: 1 };
    const fields = judge({ recommended, setup: { bfp: "abc", cfg: BARE, runs: [] }, override: "x" }).telemetry;
    expect(TelemetryEvent.safeParse({ ...start, ...fields }).success).toBe(true);
    expect(TelemetryEvent.safeParse({ ...start, override: "x" }).success).toBe(false);
    expect(TelemetryEvent.safeParse({ ...start, zone: "src/billing" }).success).toBe(false);
  });
});

describe("jig report --by-zone", () => {
  const start = (id: string, extra: object) =>
    ({ v: 1, ts: 1, run: id, variant: "base", fp: "f", task: "t", source: "kernel", span: "run.start", stages_total: 1, ...extra }) as Extract<TelemetryEvent, { span: "run.start" }>;
  const numbers = (id: string, status: string, ms: number, cost?: number) => ({ run: id, status, tokens: 1, ms, rounds: 1, ...(cost === undefined ? {} : { cost }) });

  test("per zone and policy version, followed and not followed apart", () => {
    const under = { policy: "p1", zone: "core" };
    const rows = zoneReport(
      [start("a", { ...under, followed: true }), start("b", { ...under, followed: false, overridden: true }), start("c", { ...under, followed: true }),
        start("d", under), start("e", { policy: "p2" }), start("f", {}), start("g", under)],
      [numbers("a", "pass", 1000, 1), numbers("b", "fail_gate", 3000, 4), numbers("c", "fail_gate", 3000, 3), numbers("d", "pass", 10), numbers("e", "pass", 5), numbers("f", "pass", 5)],
    );
    expect(rows.map((r) => [r.zone, r.policy, r.runs])).toEqual([["-", "p2", 1], ["core", "p1", 4]]);
    expect(rows[1]).toMatchObject({
      advised: 3, followed_share: 2 / 3, overridden: 1,
      followed: { runs: 2, passes: 1, pass_rate: 0.5, median_cost_usd: 2, median_ms: 2000 },
      not_followed: { runs: 1, passes: 0, pass_rate: 0 },
      no_recommendation: { runs: 1, pass_rate: 1 },
    });
    expect(rows[0].followed_share).toBeUndefined();
    const text = renderZones(rows);
    expect(text).toContain(OBSERVATIONAL);
    expect(text).toContain("67%");
    expect(renderZones([])).toBe("no finished run under a policy");
  });

  test("the zones are the policy's", () => {
    expect([CORE.name, DEFAULT.name]).toEqual(["core", "default"]);
  });
});

describe("evidence across a change of the shadow checks", () => {
  const now = { fp: "f2", bfp: "b" };
  const state = (fp: string, bfp?: string) => ({ fp: { "e/v": fp }, ...(bfp === undefined ? {} : { bfp: { "e/v": bfp } }) });

  test("with bfp in the state, the behaviour decides", () => {
    expect(measured(state("f2", "b"), "e/v", now)).toBe("same");
    expect(measured(state("f1", "b"), "e/v", now)).toBe("other_shadow");
    expect(measured(state("f1", "a"), "e/v", now)).toBe("stale");
    expect(measured(state("f2", "a"), "e/v", now)).toBe("stale");
  });

  test("a state without bfp, or without it for the variant, compares fp", () => {
    expect(measured(state("f2"), "e/v", now)).toBe("same");
    expect(measured(state("f1"), "e/v", now)).toBe("stale");
    // an fp that happens to equal today's bfp is not the behaviour
    expect(measured(state("b"), "e/v", now)).toBe("stale");
    expect(measured({ fp: { "e/v": "f2" }, bfp: {} }, "e/v", now)).toBe("same");
    expect(measured(state("f2", "b"), "e/other", now)).toBe("stale");
  });

  const note = (variant: string, n: number) => `/f.yaml ${variant}: ${n} run(s) measured with other shadow checks; their metrics from those checks may be missing`;
  const old = (zone: string): EvidenceRun => ({ ...run(zone), other_shadow: true });

  test("the notes count the runs of the evidence used, for ranked and refused setups", () => {
    const runs = [old("default"), old("default"), run("default"), old("core")];
    // the zone has enough runs: the one of another zone is not used, so not counted
    expect(recommend(POLICY, { zone: "default", kind: "feature" }, [candidate("e/a", runs)], 1).notes).toContain(note("e/a", 2));
    const refused = recommend(POLICY, { zone: "core", kind: "feature" }, [candidate("e/b", [old("core")], BARE)], 1);
    expect(refused.refused).toHaveLength(1);
    expect(refused.notes).toContain(note("e/b", 1));
  });

  test("no note when every run had the same checks", () => {
    const r = recommend(POLICY, { zone: "default", kind: "feature" }, [candidate("e/a", [run("default")])], 1);
    expect(r.notes.join()).not.toContain("shadow");
  });
});
