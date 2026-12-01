// A company policy and setup recommendations (docs/specs/recommend.md): the policy file, a task's
// profile, the evidence of a setup, what a zone requires, the ranking, what a run records and what
// the company sees. All of it is pure; the files and benchmark states are read in policy-run.ts.
import { z } from "zod";
import { MIN_RUNS, type RunNumbers, ZONE_NAME, type Zoning } from "./bench.ts";
import { type Factory, STAGE_STATUSES, isHumanStage, isIdentityStage, nextStage, slotRef } from "./config.ts";
import { type Metrics, OUTCOME_METRICS, type TaskKind } from "./metrics.ts";
import { type Interval, median, optional, overlap, wilson } from "./numbers.ts";
import { DEFAULT_OBJECTIVE, Objective, objectiveLine, rank, standing } from "./objective.ts";
import { globToRegex } from "./permissions.ts";
import type { TelemetryEvent } from "./telemetry.ts";
import { canonical, sha, short } from "./util.ts";

export const POLICY_FILE = "jig.policy.yaml";

// ---------- the policy ----------

const Require = z
  .object({
    slots: z.array(z.string().regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, "must be a slot, <group>.<name>")).default([]),
    verdict: z.literal(true).optional(),
    human: z.literal(true).optional(),
    max_cost_usd: z.number().positive().optional(),
  })
  .strict();
export type Require = z.infer<typeof Require>;

const Zone = z
  .object({
    paths: z.array(z.string().min(1)).min(1).optional(), // absent: the fallback
    objective: Objective.default(DEFAULT_OBJECTIVE),
    require: Require.default({ slots: [] }),
    enforce: z.boolean().default(false),
    min_runs: z.number().int().min(1).default(MIN_RUNS),
  })
  .strict();

// defaults of `jig outcomes` (docs/specs/outcomes.md)
const Outcomes = z
  .object({
    target: z.string().min(1).optional(), horizon_days: z.number().positive().optional(), fix_window_days: z.number().positive().optional(),
    ci: z.enum(["gh", "none"]).optional(),
  })
  .strict();

const PolicyFile = z.object({ version: z.literal(1), zones: z.record(z.string(), Zone), outcomes: Outcomes.optional() }).strict();

export type NamedZone = z.infer<typeof Zone> & { name: string };
/** `zones` are in the file's order: a task belongs to the first one that matches it. */
export type Policy = { version: 1; zones: NamedZone[]; outcomes?: z.infer<typeof Outcomes> };

/** Pure: parsed YAML → the policy, or the list of problems. */
export function parsePolicy(raw: unknown): { policy: Policy; problems: [] } | { policy?: undefined; problems: string[] } {
  const r = PolicyFile.safeParse(raw);
  if (!r.success) return { problems: r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) };
  const zones = Object.entries(r.data.zones).map(([name, zone]): NamedZone => ({ name, ...zone }));
  const fallbacks = zones.filter((z) => !z.paths).map((z) => z.name);
  const problems = [
    ...(zones.length ? [] : ["zones: needs at least one zone"]),
    ...zones.filter((z) => !ZONE_NAME.test(z.name)).map((z) => `zones.${z.name}: a zone name must match [a-z][a-z0-9_-]* (at most 64 characters)`),
    ...(fallbacks.length > 1 ? [`zones: only one zone may have no paths (the fallback), not ${fallbacks.join(", ")}`] : []),
    ...(fallbacks.length === 1 && zones.at(-1)!.paths ? [`zones.${fallbacks[0]}: only the last zone may have no paths`] : []),
  ];
  const { outcomes } = r.data;
  return problems.length ? { problems } : { policy: { version: 1, zones, ...(outcomes ? { outcomes } : {}) }, problems: [] };
}

/** Pure: identifies the version in effect: comments and formatting do not change it, the zones' order does. */
export const policyHash = (p: Policy) => sha(canonical(p)).slice(0, 12);

export const zoneNamed = (p: Policy, name: string | undefined) => p.zones.find((z) => z.name === name);

export type PathMatch = { path: string; glob: string };

const firstMatch = (globs: string[], paths: string[]): PathMatch | undefined =>
  globs.flatMap((glob) => paths.filter((path) => globToRegex(glob).test(path)).map((path) => ({ path, glob })))[0];

/** Pure: the first zone whose globs match any of the paths (with what matched), else the fallback. */
export function zoneOfPaths(p: Policy, paths: string[]): { zone?: NamedZone; match?: PathMatch } {
  const matched = p.zones.flatMap((zone) => {
    const match = firstMatch(zone.paths ?? [], paths);
    return match ? [{ zone, match }] : [];
  })[0];
  if (matched) return matched;
  const fallback = p.zones.find((z) => !z.paths);
  return fallback ? { zone: fallback } : {};
}

/** Pure: how many of a project's files each zone covers, and how many none does. */
export function coverage(p: Policy, files: string[]): { zones: { zone: string; files: number }[]; unmatched: number } {
  const names = files.map((f) => zoneOfPaths(p, [f]).zone?.name);
  return { zones: p.zones.map((z) => ({ zone: z.name, files: names.filter((n) => n === z.name).length })), unmatched: names.filter((n) => n === undefined).length };
}

// ---------- a task's profile ----------

export type Hints = {
  files: string[]; // the project's files, relative to its root
  plan?: string;
  paths?: string[];
  zone?: string;
  kind?: TaskKind;
};

export type PathSource = "task" | "plan" | "--paths";
export type Profile = {
  zone?: string;
  kind: TaskKind;
  paths: string[];
  why: {
    paths: { path: string; from: PathSource }[];
    zone: { by: "path"; match: PathMatch } | { by: "fallback" | "--zone" | "none" };
    kind: { by: "word"; word: string } | { by: "default" | "--kind" };
  };
};

const trimToken = (t: string) =>
  t
    .replace(/(#L\d+(-L?\d+)?|(:\d+)+)?[.:!?]*$/, "") // a line number, and the sentence's punctuation
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "");

/** Pure: the tokens of a text that look like paths and exist in the project; a directory ends in "/". */
export function pathsIn(text: string, files: string[]): string[] {
  const known = new Set(files);
  const dirs = new Set(files.flatMap((f) => f.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"))));
  const found = text.split(/[\s`'"()[\]{}<>,;|*]+/).flatMap((raw) => {
    if (!/[./]/.test(raw)) return []; // a plain word, even when a directory has that name
    const t = trimToken(raw);
    return known.has(t) ? [t] : dirs.has(t) ? [`${t}/`] : [];
  });
  return [...new Set(found)];
}

const KIND_WORDS: [TaskKind, RegExp][] = [
  ["bug", /\b(fix(es|ed|ing)?|bugs?|broken|regressions?)\b/i],
  ["refactor", /\b(refactor(s|ed|ing)?|renam(e|es|ed|ing)|mov(e|es|ed|ing))\b/i],
];

/** Pure: the kind of a task from its words (a bug word counts before a refactoring word). */
export function kindOf(text: string): { kind: TaskKind; word?: string } {
  const found = KIND_WORDS.flatMap(([kind, words]) => {
    const word = words.exec(text)?.[0];
    return word ? [{ kind, word }] : [];
  })[0];
  return found ?? { kind: "feature" };
}

/** Pure: the zone, kind and paths of a task, and why. Hints win over what the text says. */
export function profile(text: string, policy: Policy, hints: Hints): Profile {
  if (hints.zone !== undefined && !zoneNamed(policy, hints.zone)) throw new Error(`unknown zone ${hints.zone} (${policy.zones.map((z) => z.name).join(", ")})`);
  const inTask = pathsIn(text, hints.files);
  const found: Profile["why"]["paths"] = hints.paths
    ? hints.paths.map((path) => ({ path: path.replace(/^(\.\/)+/, ""), from: "--paths" }))
    : [
        ...inTask.map((path) => ({ path, from: "task" as const })),
        ...pathsIn(hints.plan ?? "", hints.files).filter((p) => !inTask.includes(p)).map((path) => ({ path, from: "plan" as const })),
      ];
  const paths = found.map((f) => f.path);
  const matched = zoneOfPaths(policy, paths);
  const zone = hints.zone ?? matched.zone?.name;
  const { kind, word } = kindOf(text);
  return {
    ...(zone === undefined ? {} : { zone }),
    kind: hints.kind ?? kind,
    paths,
    why: {
      paths: found,
      zone: hints.zone !== undefined ? { by: "--zone" } : matched.match ? { by: "path", match: matched.match } : { by: matched.zone ? "fallback" : "none" },
      kind: hints.kind ? { by: "--kind" } : word ? { by: "word", word } : { by: "default" },
    },
  };
}

// ---------- evidence ----------

/** Pure: the zone of a benchmark task under this policy; unknown when nothing says where the task lies. */
export function evidenceZone(policy: Policy, z: Zoning | undefined): string | undefined {
  if (z?.zone !== undefined && zoneNamed(policy, z.zone)) return z.zone;
  return z?.paths?.length ? zoneOfPaths(policy, z.paths).zone?.name : undefined;
}

/** One counted run of a setup: a benchmark's, or one of the project's real work. */
export type EvidenceRun = {
  source?: "organic"; // absent: a benchmark's
  zone?: string; kind: TaskKind; task: string; metrics: Metrics;
  other_shadow?: true; // measured with other shadow checks than the setup has now
};

/** A setup's two hashes: `fp`, the full config, and `bfp`, its behaviour without the shadow checks. */
export type Hashes = { fp: string; bfp: string };

/**
 * Pure: how a benchmark's runs of a variant relate to the setup as it is now. They count when the
 * behaviour is the same; a state from before `bfp` was recorded counts only with the same `fp`.
 */
export function measured(state: { fp: Record<string, string>; bfp?: Record<string, string> }, variant: string, now: Hashes): "same" | "other_shadow" | "stale" {
  const behaviour = state.bfp?.[variant];
  const same = state.fp[variant] === now.fp;
  if (behaviour === undefined) return same ? "same" : "stale";
  if (behaviour !== now.bfp) return "stale";
  return same ? "same" : "other_shadow";
}

export const LEVELS = ["zone+kind", "zone", "all"] as const;
export type Level = (typeof LEVELS)[number];

/** Pure: the narrowest level with `minRuns` runs; "all" when none has them. */
export function selectEvidence(runs: EvidenceRun[], at: { zone: string; kind: TaskKind }, minRuns: number): { level: Level; runs: EvidenceRun[] } {
  const zone = runs.filter((r) => r.zone === at.zone);
  const both = zone.filter((r) => r.kind === at.kind);
  if (both.length >= minRuns) return { level: "zone+kind", runs: both };
  return zone.length >= minRuns ? { level: "zone", runs: zone } : { level: "all", runs };
}

// ---------- what a zone requires ----------

/** Pure: the stages an edge can lead to, from the start. A variant may declare stages it never enters. */
export function reachable(cfg: Factory): string[] {
  const walk = (seen: string[], id: string): string[] =>
    id === "end" || seen.includes(id) || !cfg.workflow[id] ? seen : STAGE_STATUSES.reduce((acc, s) => walk(acc, nextStage(cfg, id, s)), [...seen, id]);
  return walk([], cfg.start ?? Object.keys(cfg.workflow)[0]);
}

/** Pure: what the config lacks of what the zone requires (`max_cost_usd` is about evidence: see costLacks). */
export function configLacks(cfg: Factory, require: Require): string[] {
  const stages = reachable(cfg).map((id) => cfg.workflow[id]);
  const agents = stages.filter((s) => !isIdentityStage(s));
  const gates = new Set(agents.flatMap((s) => [...s.gate, ...Object.values(s.swarm?.roles ?? {}).flatMap((r) => r.gate)]));
  return [
    ...require.slots.flatMap((slot) => {
      if (!gates.has(slot)) return [`slot ${slot} in a stage's gate`];
      return slotRef(cfg, slot)?.plugin === "identity" ? [`slot ${slot} bound to a check (it is identity)`] : [];
    }),
    ...(require.verdict && !agents.some((s) => s.verdict) ? ["a stage with a review verdict"] : []),
    ...(require.human && !stages.some(isHumanStage) ? ["a human stage"] : []),
  ];
}

const medianOf = (runs: EvidenceRun[], name: string) => median(runs.flatMap((r) => (r.metrics[name] === undefined ? [] : [r.metrics[name]])));

/** Pure: whether the evidence's median cost is within the zone's limit. A cost nobody knows is not shown to be. */
export function costLacks(require: Require, runs: EvidenceRun[]): string[] {
  const max = require.max_cost_usd;
  if (max === undefined) return [];
  const cost = medianOf(runs, "cost_usd");
  if (cost === undefined) return [`a median cost of at most $${max} (no cost evidence)`];
  return cost > max ? [`a median cost of at most $${max} (it is $${cost.toFixed(4)})`] : [];
}

/** Pure: everything a setup lacks for a task of this zone and kind. */
export const lacksOf = (zone: NamedZone, kind: TaskKind, cfg: Factory, runs: EvidenceRun[]) => [
  ...configLacks(cfg, zone.require),
  ...costLacks(zone.require, selectEvidence(runs, { zone: zone.name, kind }, zone.min_runs).runs),
];

// ---------- ranking ----------

export type Setup = Hashes & { factory: string; variant: string; topo: string };
/** Runs per source. */
export type Sources = { bench: number; organic: number };

export type Candidate = Setup & {
  cfg: Factory;
  runs: EvidenceRun[]; // of the setup's behaviour as it is now (see `measured`)
  stale: number; // runs that do not count: they measured another config
};

export type Row = Setup & {
  level: Level; runs: number; stale: number; tasks: string[];
  sources: Sources;
  observational?: true; // its evidence is organic only
  rank?: number; score?: number; interval?: Interval; violation_rate?: number;
  pass_rate?: number; pass_interval?: Interval;
  median_tokens?: number; median_cost_usd?: number; median_ms?: number;
};

export type Recommendation = {
  zone?: string;
  kind: TaskKind;
  objective?: string;
  min_runs?: number;
  ranked: Row[]; // setups with evidence that have what the zone requires, best first
  refused: (Row & { lacks: string[] })[]; // never recommended
  // eligible, without evidence; `stale` > 0: the config changed since its runs; `unscored` > 0: its runs lack the objective's outcome metrics
  unproven: (Setup & { stale: number; unscored: number })[];
  recommended?: Row;
  too_little: boolean; // the recommended setup has fewer than min_runs runs
  not_separable: boolean; // its interval overlaps the second's
  notes: string[];
};

const setupOf = ({ factory, variant, fp, bfp, topo }: Setup): Setup => ({ factory, variant, fp, bfp, topo });

const sourcesOf = (runs: EvidenceRun[]): Sources => {
  const organic = runs.filter((r) => r.source === "organic").length;
  return { bench: runs.length - organic, organic };
};

/**
 * Pure: the outcome metrics an objective reads. They are known only for real work, and only later: a
 * run without them is left out of such an objective's evidence rather than scored as its worst.
 */
const outcomesRead = (o: Objective) => [o.metric, ...Object.keys(o.constraints)].filter((m) => (OUTCOME_METRICS as readonly string[]).includes(m));

export const MIXED_SOURCES = "the evidence mixes benchmarks and real work: `pass` means the visible gates for an organic run and every gate for a benchmark run";

/** Pure: the candidates ranked by the zone's objective over their evidence. `seed` seeds the bootstrap. */
export function recommend(policy: Policy, task: { zone?: string; kind: TaskKind }, candidates: Candidate[], seed: number): Recommendation {
  const zone = zoneNamed(policy, task.zone);
  const none = { kind: task.kind, ranked: [], refused: [], unproven: [], too_little: false, not_separable: false };
  if (!zone) return { ...none, notes: ["no zone matches this task and the policy has no fallback zone: no recommendation"] };
  const needed = outcomesRead(zone.objective);
  const judged = candidates.map((c, i) => {
    const scorable = c.runs.filter((r) => needed.every((m) => r.metrics[m] !== undefined));
    const unscored = c.runs.length - scorable.length;
    const evidence = selectEvidence(scorable, { zone: zone.name, kind: task.kind }, zone.min_runs);
    const sources = sourcesOf(evidence.runs);
    const s = standing(zone.objective, String(i), evidence.runs, seed);
    const passes = evidence.runs.filter((r) => r.metrics.pass === 1).length;
    const n = evidence.runs.length;
    const row: Row = {
      ...setupOf(c), level: evidence.level, runs: n, stale: c.stale, tasks: [...new Set(evidence.runs.map((r) => r.task))].sort(),
      sources, ...(sources.organic && !sources.bench ? { observational: true as const } : {}),
      ...optional("score", s.mean), ...(s.interval ? { interval: s.interval } : {}), ...optional("violation_rate", s.violation_rate),
      ...(n ? { pass_rate: passes / n, pass_interval: wilson(passes, n) } : {}),
      ...optional("median_tokens", medianOf(evidence.runs, "tokens")),
      ...optional("median_cost_usd", medianOf(evidence.runs, "cost_usd")),
      ...optional("median_ms", medianOf(evidence.runs, "ms")),
    };
    // a setup without evidence is not refused for its unknown cost: it has no evidence
    const lacks = [...configLacks(c.cfg, zone.require), ...(n ? costLacks(zone.require, evidence.runs) : [])];
    return { row, standing: s, lacks, unscored, otherShadow: evidence.runs.filter((r) => r.other_shadow).length };
  });
  const eligible = judged.filter((j) => !j.lacks.length);
  // setups of one rank (tied: their intervals overlap) are ordered by their mean score, so the one
  // recommended is the better estimate; `not_separable` still says the difference is not shown
  const better = (a: Row, b: Row) => (a.score === undefined || b.score === undefined ? 0 : zone.objective.goal === "max" ? b.score - a.score : a.score - b.score);
  const ranked = rank(zone.objective, eligible.filter((j) => j.row.runs).map((j) => j.standing))
    .map((s) => ({ ...judged[Number(s.variant)].row, rank: s.rank! }))
    .sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || better(a, b));
  const [top, second] = ranked;
  const tasks = new Set(ranked.map((r) => r.tasks.join(" ")));
  return {
    ...none,
    zone: zone.name,
    objective: objectiveLine(zone.objective),
    min_runs: zone.min_runs,
    ranked,
    refused: judged.filter((j) => j.lacks.length).map((j) => ({ ...j.row, lacks: j.lacks })),
    unproven: eligible.filter((j) => !j.row.runs).map((j) => ({ ...setupOf(j.row), stale: j.row.stale, unscored: j.unscored })),
    ...(top ? { recommended: top } : {}),
    too_little: !!top && top.runs < zone.min_runs,
    not_separable: !!second && overlap(top.interval!, second.interval!),
    notes: [
      ...(top ? [] : ["no setup has both the evidence and what the zone requires: no recommendation"]),
      ...(tasks.size > 1 ? ["the setups' evidence covers different tasks: a setup measured on easier tasks looks better"] : []),
      ...(ranked.some((r) => r.sources.bench) && ranked.some((r) => r.sources.organic) ? [MIXED_SOURCES] : []),
      ...judged
        .filter((j) => j.unscored)
        .map((j) => `${setupName(j.row)}: ${j.unscored} run(s) without ${needed.join(", ")} are not evidence for this objective`),
      ...ranked.filter((r) => r.stale).map((r) => `${setupName(r)}: ${r.stale} run(s) of an earlier config are not counted`),
      ...judged
        .filter((j) => j.otherShadow)
        .map((j) => `${setupName(j.row)}: ${j.otherShadow} run(s) measured with other shadow checks; their metrics from those checks may be missing`),
    ],
  };
}

// ---------- too little evidence ----------

export type KnownSuite = {
  path: string;
  here: boolean; // its project is this one
  factories: string[]; // those that were benchmarked on it
  tasks: { id: string; zone?: string; split: string }[];
};

const quote = (s: string) => (/^[A-Za-z0-9_./:=,@+-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);
/** Pure: arguments as one shell command line. */
export const command = (args: string[]) => args.map(quote).join(" ");

/**
 * Pure: the `jig bench` command that gathers a setup's missing runs in a zone, on the best suite that
 * has dev tasks of that zone: one of this project first, then one the factory has run. Nothing without one.
 */
export function benchSuggestion(setup: Pick<Setup, "factory" | "variant">, zone: string, missing: number, suites: KnownSuite[]): string | undefined {
  const usable = suites
    .map((s) => ({ ...s, ids: s.tasks.filter((t) => t.zone === zone && t.split === "dev").map((t) => t.id) }))
    .filter((s) => s.ids.length);
  const score = (s: KnownSuite) => Number(s.here) * 2 + Number(s.factories.includes(setup.factory));
  const best = [...usable].sort((a, b) => score(b) - score(a))[0];
  if (!best) return undefined;
  const repeats = Math.max(1, Math.ceil(missing / best.ids.length));
  return command(["jig", "bench", setup.factory, setup.variant.split("/")[0], "--suite", best.path, "--tasks", best.ids.join(","), "--repeats", String(repeats)]);
}

// ---------- runs that know their recommendation ----------

export type PolicyFields = { policy: string; zone?: string; kind: TaskKind; followed?: boolean };
export type RunPolicy = {
  lacks: string[]; // per zone, what the setup lacks of what it requires: a warning
  refusal?: string; // why the run must not start
  telemetry: PolicyFields & { overridden?: true };
  live: PolicyFields & { recommended?: { factory: string; variant: string }; override?: string }; // the reason is content: local only
};

/**
 * Pure: what a run records and whether it may start. It is judged in the profile's zone and in
 * `named`, the zone a path in the task text leads to: hints cannot lift what that zone enforces.
 */
export function runPolicy(p: {
  policy: Policy;
  profile: Pick<Profile, "zone" | "kind">;
  named?: string;
  setup: { bfp: string; cfg: Factory; runs: EvidenceRun[] };
  recommended?: Setup;
  override?: string;
}): RunPolicy {
  const zones = [...new Set([p.profile.zone, p.named])].flatMap((name) => zoneNamed(p.policy, name) ?? []);
  const wanting = zones
    .map((zone) => ({ zone, lacks: lacksOf(zone, p.profile.kind, p.setup.cfg, p.setup.runs) }))
    .filter((j) => j.lacks.length);
  const described = (j: (typeof wanting)[number]) => `zone ${j.zone.name} requires ${j.lacks.join(", ")}`;
  const enforced = wanting.filter((j) => j.zone.enforce);
  const reason = p.override?.trim();
  const fields: PolicyFields = {
    policy: policyHash(p.policy),
    ...(p.profile.zone === undefined ? {} : { zone: p.profile.zone }),
    kind: p.profile.kind,
    ...(p.recommended ? { followed: p.setup.bfp === p.recommended.bfp } : {}),
  };
  const overridden = enforced.length > 0 && !!reason;
  return {
    lacks: wanting.map(described),
    ...(enforced.length && !reason
      ? { refusal: `the policy refuses this setup: ${enforced.map(described).join("; ")}. Choose another setup, or give --override-policy "<reason>"` }
      : {}),
    telemetry: { ...fields, ...(overridden ? { overridden: true as const } : {}) },
    live: {
      ...fields,
      ...(p.recommended ? { recommended: { factory: p.recommended.factory, variant: p.recommended.variant } } : {}),
      ...(overridden ? { override: reason } : {}),
    },
  };
}

// ---------- what the company sees ----------

export type Group = { runs: number; passes: number; pass_rate?: number; median_cost_usd?: number; median_ms?: number };
export type ZoneRow = {
  zone: string; policy: string; runs: number;
  advised: number; // runs that had a recommendation
  followed_share?: number; // of those
  overridden: number;
  followed: Group; not_followed: Group; no_recommendation: Group;
};

const groupOf = (runs: RunNumbers[]): Group => {
  const passes = runs.filter((r) => r.status === "pass").length;
  return {
    runs: runs.length, passes,
    ...optional("pass_rate", runs.length ? passes / runs.length : undefined),
    ...optional("median_cost_usd", median(runs.flatMap((r) => (r.cost === undefined ? [] : [r.cost])))),
    ...optional("median_ms", median(runs.map((r) => r.ms))),
  };
};

type RunStart = Extract<TelemetryEvent, { span: "run.start" }>;

/** Pure: the finished runs under a policy, per zone and policy version. `starts` are their run.start spans. */
export function zoneReport(starts: RunStart[], runs: RunNumbers[]): ZoneRow[] {
  const byId = new Map(runs.map((r) => [r.run, r]));
  const rows = starts.flatMap((s) => {
    const numbers = byId.get(s.run);
    return s.policy && numbers ? [{ ...s, policy: s.policy, zone: s.zone ?? "-", numbers }] : [];
  });
  const key = (r: (typeof rows)[number]) => `${r.zone} ${r.policy}`;
  return [...new Set(rows.map(key))].sort().map((k) => {
    const own = rows.filter((r) => key(r) === k);
    const where = (followed: boolean | undefined) => groupOf(own.filter((r) => r.followed === followed).map((r) => r.numbers));
    const advised = own.filter((r) => r.followed !== undefined).length;
    return {
      zone: own[0].zone, policy: own[0].policy, runs: own.length, advised,
      ...optional("followed_share", advised ? own.filter((r) => r.followed).length / advised : undefined),
      overridden: own.filter((r) => r.overridden).length,
      followed: where(true), not_followed: where(false), no_recommendation: where(undefined),
    };
  });
}

export const OBSERVATIONAL = "observational: operators choose when to deviate, so the difference between followed and not followed is not a measured effect";

// ---------- rendering ----------

const pad = (rows: string[][]) => {
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => `  ${r.map((c, i) => c.padEnd(w[i])).join("  ").trimEnd()}`);
};
const known = (x: number | undefined, f: (x: number) => string) => (x === undefined ? "-" : f(x));
const percent = (x: number) => `${Math.round(x * 100)}%`;
const value = (x: number) => String(Number(x.toPrecision(4)));
const usd = (x: number) => `$${x.toFixed(4)}`;
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const tokens = (x: number) => short(Math.round(x));
const range = (i: Interval | undefined, f: (x: number) => string) => (i ? `${f(i[0])}–${f(i[1])}` : "-");

const sourceCounts = (s: Sources) => `bench ${s.bench} · organic ${s.organic}`;

export const setupName = (s: Pick<Setup, "factory" | "variant">) => `${s.factory} ${s.variant}`;

/** Pure: the zones of a policy, for `jig policy check`. */
export function renderPolicy(p: Policy, covered?: ReturnType<typeof coverage>): string {
  return [
    `policy ${policyHash(p)}`,
    ...p.zones.flatMap((z) => {
      const r = z.require;
      const requires = [
        ...(r.slots.length ? [`slots ${r.slots.join(", ")}`] : []), ...(r.verdict ? ["a verdict"] : []), ...(r.human ? ["a human stage"] : []),
        ...(r.max_cost_usd === undefined ? [] : [`cost ≤ $${r.max_cost_usd}`]),
      ];
      const files = covered?.zones.find((c) => c.zone === z.name)?.files;
      return [
        `${z.name}${z.paths ? `  ${z.paths.join(" ")}` : "  (fallback)"}${files === undefined ? "" : `  files=${files}`}`,
        `  objective: ${objectiveLine(z.objective)}`,
        `  require: ${requires.join("; ") || "-"}${z.enforce ? " (enforced)" : ""}  min_runs: ${z.min_runs}`,
      ];
    }),
    ...(covered ? [`files in no zone: ${covered.unmatched}`] : []),
  ].join("\n");
}

/** Pure: a profile and why it is what it is. */
export function renderProfile(p: Profile): string[] {
  const { zone, kind } = p.why;
  const zoneWhy =
    zone.by === "path" ? `${zone.match.path} matches ${zone.match.glob}`
      : zone.by === "--zone" ? "--zone"
        : zone.by === "fallback" ? "the fallback: no path matches another zone"
          : "no path matches a zone, and there is no fallback";
  return [
    `zone: ${p.zone ?? "-"}  (${zoneWhy})`,
    `kind: ${p.kind}  (${kind.by === "word" ? `the word "${kind.word}"` : kind.by === "--kind" ? "--kind" : "no bug or refactoring word"})`,
    `paths: ${p.why.paths.map((x) => `${x.path} (${x.from})`).join(", ") || "-"}`,
  ];
}

export type Commands = { run?: string; bench?: string };

/** Pure: a recommendation as plain text. `problems` are the candidates that could not be loaded. */
export function renderRecommendation(profile: Profile, r: Recommendation, commands: Commands = {}, problems: string[] = []): string {
  const table = r.ranked.length
    ? pad([
        ["rank", "setup", "evidence", "runs", "score(mean)", "95% interval", "pass rate", "95% interval", "tokens(median)", "cost(median)", "time(median)", "violations"],
        ...r.ranked.map((x) => [
          known(x.rank, String), `${setupName(x)}${x.observational ? " (observational)" : ""}`, x.level, sourceCounts(x.sources), known(x.score, value), range(x.interval, value),
          known(x.pass_rate, percent), range(x.pass_interval, percent), known(x.median_tokens, tokens), known(x.median_cost_usd, usd),
          known(x.median_ms, seconds), known(x.violation_rate, percent),
        ]),
      ])
    : [];
  const refused = r.refused.map(
    (x) => `  ${setupName(x)}: lacks ${x.lacks.join(", ")}  (runs ${sourceCounts(x.sources)}${x.observational ? ", observational" : ""}; per task: tokens ${known(x.median_tokens, tokens)}, cost ${known(x.median_cost_usd, usd)})`,
  );
  const why = (x: Recommendation["unproven"][number]) =>
    x.unscored
      ? `none of its ${x.unscored} run(s) has the objective's outcome metrics`
      : x.stale ? `changed since its ${x.stale} run(s): they measured another config` : "never benchmarked";
  const unproven = r.unproven.map((x) => `  ${setupName(x)}: ${why(x)}`);
  const top = r.recommended;
  return [
    ...renderProfile(profile),
    ...(r.objective ? [`objective: ${r.objective}`] : []),
    ...(table.length ? ["", ...table] : []),
    ...(refused.length ? ["", "not recommended: they lack what the zone requires", ...refused] : []),
    ...(unproven.length ? ["", "no evidence", ...unproven] : []),
    ...(problems.length ? ["", "could not be read", ...problems.map((p) => `  ${p}`)] : []),
    ...(top ? ["", `recommended: ${setupName(top)}${r.too_little ? `  (too little evidence: ${top.runs} run(s), ${r.min_runs} needed)` : ""}`] : []),
    ...(r.not_separable ? ["the first two are not separable yet: their intervals overlap"] : []),
    ...(r.ranked.some((x) => x.observational) ? ["observational: operators chose when to use such a setup, so a difference is not a measured effect"] : []),
    ...(commands.run ? [`  ${commands.run}`] : []),
    ...(commands.bench ? ["to gather the missing runs:", `  ${commands.bench}`] : []),
    ...(r.notes.length ? ["", ...r.notes] : []),
  ].join("\n");
}

/** Pure: `jig report --by-zone`. */
export function renderZones(rows: ZoneRow[]): string {
  if (!rows.length) return "no finished run under a policy";
  const groups = [["followed", "followed"], ["not followed", "not_followed"], ["no recommendation", "no_recommendation"]] as const;
  return [
    ...pad([
      ["zone", "policy", "runs", "followed", "overridden", "group", "group runs", "pass rate", "cost(median)", "time(median)"],
      ...rows.flatMap((r) =>
        groups
          .filter(([, key]) => r[key].runs)
          .map(([label, key], i) => {
            const g = r[key];
            const head = i ? ["", "", "", "", ""] : [r.zone, r.policy, String(r.runs), known(r.followed_share, percent), String(r.overridden)];
            return [...head, label, String(g.runs), known(g.pass_rate, percent), known(g.median_cost_usd, usd), known(g.median_ms, seconds)];
          }),
      ),
    ]),
    "",
    OBSERVATIONAL,
  ].join("\n");
}
