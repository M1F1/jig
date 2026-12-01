// An LLM judge as a hidden check (docs/specs/judge.md): its params, the rubric, the prompt, the
// scores it may give, their aggregation into metrics, and the calibration against a person's grades.
// All of this is pure; the session that asks the judge is in judge-run.ts.
import { z } from "zod";
import type { ReportedModel } from "@jig/contracts/models.ts";
import { mean, total } from "./numbers.ts";

export const JUDGE = "judge";

export const JudgeParams = z
  .object({
    harness: z.string().min(1),
    options: z.record(z.string(), z.string()).default({}),
    billing: z.enum(["subscription", "api"]).default("subscription"),
    rubric: z.string().min(1),
    samples: z.number().int().min(1).max(5).default(1),
    pass_at: z.number().min(0).max(1).optional(),
    timeout_s: z.number().int().min(1).default(300),
  })
  .strict();
export type JudgeParams = z.infer<typeof JudgeParams>;

/** The params, as `jig plugins` lists them. */
export const JUDGE_PARAM_TYPES: Record<keyof JudgeParams, { type: string; default?: unknown }> = {
  harness: { type: "string" },
  options: { type: "object", default: {} },
  billing: { type: "string", default: "subscription" },
  rubric: { type: "string" },
  samples: { type: "number", default: 1 },
  pass_at: { type: "number" },
  timeout_s: { type: "number", default: 300 },
};

/** Pure: what is wrong with a slot bound to the judge. */
export function judgeSlotProblems(slot: string, ref: { params: Record<string, unknown>; visibility?: string }): string[] {
  const parsed = JudgeParams.safeParse(ref.params);
  return [
    ...(ref.params.session === "resume" ? [`slot ${slot}: a judge cannot resume a session: each sample is a new one`] : []),
    ...(ref.visibility === "agent" ? [`slot ${slot}: a judge cannot be visible to the agent (visibility: hidden or gate)`] : []),
    ...(parsed.success ? [] : parsed.error.issues.map((i) => `slot ${slot}: params.${i.path.join(".") || "(root)"}: ${i.message}`)),
  ];
}

// ---------- the rubric ----------

export type Criterion = { name: string; description: string };
export type Rubric = { text: string; criteria: Criterion[] };
export const MAX_CRITERIA = 10;
/** Metric names the judge uses itself. */
export const RESERVED_METRICS = ["score", "spread", "samples_ok", "judge_tokens", "judge_cost_usd"];

const NAME = /^[a-z][a-z0-9_]*$/;

/** Pure: the lines of the `## Criteria` section, or undefined without one. */
function criteriaLines(text: string): string[] | undefined {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^##\s+Criteria\s*$/.test(l));
  if (start < 0) return undefined;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^##?\s/.test(l));
  return end < 0 ? rest : rest.slice(0, end);
}

/** Pure: a rubric's criteria, or what is wrong with it. Indented lines continue the line before. */
export function parseRubric(text: string): { rubric: Rubric; problems: [] } | { rubric?: undefined; problems: string[] } {
  const lines = criteriaLines(text);
  if (!lines) return { problems: ["no `## Criteria` section"] };
  const items = lines.filter((l) => /^[-*]\s/.test(l)).map((l) => {
    const m = /^[-*]\s+(?:\*\*)?([^:*]+?)(?:\*\*)?\s*:(?:\*\*)?\s*(.*)$/.exec(l);
    return { line: l, name: m?.[1] ?? "", description: m?.[2].trim() ?? "" };
  });
  const names = items.map((i) => i.name);
  const problems = [
    ...items.flatMap((i) => {
      if (!NAME.test(i.name) || !i.description) return [`bad criterion line "${i.line}": needs \`- <name>: <description>\`, name [a-z][a-z0-9_]*`];
      return RESERVED_METRICS.includes(i.name) ? [`criterion ${i.name}: the name is reserved for a metric of the judge`] : [];
    }),
    ...[...new Set(names.filter((n, i) => n && names.indexOf(n) !== i))].map((n) => `criterion ${n} is listed twice`),
    ...(items.length === 0 ? ["`## Criteria` has no criterion"] : []),
    ...(items.length > MAX_CRITERIA ? [`${items.length} criteria, at most ${MAX_CRITERIA}`] : []),
  ];
  return problems.length ? { problems } : { rubric: { text, criteria: items.map(({ name, description }) => ({ name, description })) }, problems: [] };
}

// ---------- the session ----------

export const SCORE_TOOL = "judge__score";
/** After a call that was not valid, the judge may call again this many times. */
export const SCORE_RETRIES = 3;
export const DIFF_LIMIT = 200 * 1024;

export type Scores = Record<string, number>;
export type Sample = { scores: Scores; reasons: Record<string, string> };

/** Pure: the input schema of judge__score. */
export const scoreSchema = (criteria: string[]) => ({
  type: "object",
  properties: {
    scores: { type: "object", properties: Object.fromEntries(criteria.map((c) => [c, { type: "integer", minimum: 1, maximum: 5 }])), required: criteria },
    reasons: { type: "object", properties: Object.fromEntries(criteria.map((c) => [c, { type: "string" }])) },
  },
  required: ["scores", "reasons"],
});

const record = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** Pure: the arguments of a judge__score call → the sample, or what is wrong with them. */
export function validateScores(args: unknown, criteria: string[]): { sample: Sample; problems: [] } | { sample?: undefined; problems: string[] } {
  const scores = record(record(args).scores);
  const reasons = record(record(args).reasons);
  const problems = criteria.flatMap((c) => {
    if (!Object.hasOwn(scores, c)) return [`missing score for ${c}`];
    const s = scores[c];
    return typeof s === "number" && Number.isInteger(s) && s >= 1 && s <= 5 ? [] : [`score for ${c} must be a whole number from 1 to 5, got ${JSON.stringify(s)}`];
  });
  if (problems.length) return { problems };
  return {
    sample: {
      scores: Object.fromEntries(criteria.map((c) => [c, scores[c] as number])),
      reasons: Object.fromEntries(criteria.flatMap((c) => (typeof reasons[c] === "string" ? [[c, reasons[c] as string]] : []))),
    },
    problems: [],
  };
}

/** Pure: the diff, cut at the limit (in bytes) with a note. */
export function cutDiff(diff: string, limit = DIFF_LIMIT): string {
  const bytes = Buffer.from(diff, "utf8");
  if (bytes.length <= limit) return diff;
  // a cut inside a character leaves a replacement character: drop it
  const head = bytes.subarray(0, limit).toString("utf8").replace(/�+$/, "");
  return `${head}\n\n[the diff is cut here: ${bytes.length} bytes, the first ${limit} shown; read the files for the rest]`;
}

/** The first line of every judge prompt. */
export const JUDGE_HEADER = "You are grading a change that someone else made.";

export const judgePrompt = (rubric: string, task: string, diff: string) =>
  [
    JUDGE_HEADER,
    `## Rubric\n${rubric.trim()}`,
    `## Task\n${task.trim()}`,
    `## Diff\n${diff.trim() ? cutDiff(diff) : "(the change is empty)"}`,
    `## Instruction\nRead what you need (you cannot change files or run commands), then call \`${SCORE_TOOL}\` once, with a score from 1 to 5 and a short reason for every criterion of the rubric.`,
  ].join("\n\n");

const CHANGING = ["edit", "delete", "move", "execute"];

/** Pure: whether the judge may do what it asks: read, search, think, and call its score tool. */
export function judgeAllows(toolCall: { kind?: string } | undefined): boolean {
  const kind = toolCall?.kind ?? "other";
  if (["read", "search", "think"].includes(kind)) return true;
  // an edit or a command that merely mentions the tool is not a call of it
  return !CHANGING.includes(kind) && JSON.stringify(toolCall ?? {}).includes(SCORE_TOOL);
}

// ---------- aggregation ----------

/** model: as the judge reported it, else the one it was configured with (`configured`). */
export type JudgeUsage = { turned: boolean; tokens?: number; cost?: number; model?: { id: string; configured?: true } };
/** Pure: the model of a judge sample: the one the harness reported most, else the configured one (marked). */
export const judgeModel = (reported: ReportedModel[], configured?: string): JudgeUsage["model"] => {
  const top = reported.reduce<ReportedModel | undefined>((best, m) => (best && best.updates >= m.updates ? best : m), undefined);
  return top ? { id: top.id } : configured && /^[A-Za-z0-9_.:@+\-[\]]{1,96}$/.test(configured) ? { id: configured, configured: true } : undefined;
};

/** What one judge session gave: scores, or why it gave none. */
export type SampleResult = JudgeUsage & ({ sample: Sample; error?: undefined } | { sample?: undefined; error: string });

export type Verdict = { status: "pass" | "fail" | "error"; metrics: Record<string, number> };

/** Pure: 1..5 → 0..1. */
export const unit = (s: number) => (s - 1) / 4;

/** Pure: tokens and cost of the samples. Unknown unless every session that took a turn reported them. */
export function usageMetrics(samples: JudgeUsage[]): Record<string, number> {
  const turned = samples.filter((s) => s.turned);
  const sum = (key: "tokens" | "cost") => (turned.length && turned.every((s) => s[key] !== undefined) ? total(turned.map((s) => s[key]!)) : undefined);
  const tokens = sum("tokens");
  const cost = sum("cost");
  return { ...(tokens === undefined ? {} : { judge_tokens: tokens }), ...(cost === undefined ? {} : { judge_cost_usd: cost }) };
}

/** Pure: the samples of one check → its status and metrics. */
export function aggregate(samples: SampleResult[], criteria: string[], passAt?: number): Verdict {
  const ok = samples.flatMap((s) => (s.sample ? [s.sample.scores] : []));
  const usage = usageMetrics(samples);
  if (!ok.length) return { status: "error", metrics: { samples_ok: 0, ...usage } };
  const per = criteria.map((c) => {
    const xs = ok.map((s) => unit(s[c]));
    return { name: c, mean: mean(xs)!, range: Math.max(...xs) - Math.min(...xs) };
  });
  const score = mean(per.map((p) => p.mean))!;
  return {
    // the tolerance: a mean of exactly pass_at must not fail by a rounding error
    status: passAt !== undefined && score < passAt - 1e-9 ? "fail" : "pass",
    metrics: {
      ...Object.fromEntries(per.map((p) => [p.name, p.mean])),
      score,
      spread: Math.max(...per.map((p) => p.range)),
      samples_ok: ok.length,
      ...usage,
    },
  };
}

const short = (x: number) => String(Number(x.toFixed(3)));

/** Pure: the lines of a judge's result (scores and errors, never the reasons). */
export function verdictLines(v: Verdict, samples: SampleResult[], criteria: string[], passAt?: number): string[] {
  const { score } = v.metrics;
  return [
    ...(score === undefined ? ["no sample of the judge succeeded"] : [`score ${short(score)}${passAt === undefined ? "" : ` (pass at ${passAt})`}`]),
    ...criteria.flatMap((c) => (v.metrics[c] === undefined ? [] : [`${c} ${short(v.metrics[c])}`])),
    ...samples.flatMap((s, i) => (s.error === undefined ? [] : [`sample ${i + 1}: ${s.error}`])),
  ];
}

// ---------- calibration ----------

export const MIN_LABELS = 8;
export const DISAGREEMENT = 2;

/** One run's grades, on the 1..5 scale. */
export type Graded = { run: string; scores: Scores };

const Labels = z.array(z.object({ run: z.string().min(1), scores: z.record(z.string().regex(NAME), z.number().min(1).max(5)) }).strict()).min(1);

/** Pure: parsed YAML of a labels file → the grades, or the list of problems. */
export function parseLabels(raw: unknown): { labels: Graded[]; problems: [] } | { labels?: undefined; problems: string[] } {
  const r = Labels.safeParse(raw);
  if (!r.success) return { problems: r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) };
  const runs = r.data.map((l) => l.run);
  const twice = [...new Set(runs.filter((x, i) => runs.indexOf(x) !== i))];
  return twice.length ? { problems: twice.map((x) => `run ${x} is labelled twice`) } : { labels: r.data, problems: [] };
}

/** Pure: a run's judge grades on the 1..5 scale, from its metrics (`<slot>.<criterion>`, 0..1). */
export function judgedFrom(run: string, metrics: Record<string, number>, slot: string): Graded {
  const scores = Object.entries(metrics).flatMap(([name, v]) => {
    const criterion = name.startsWith(`${slot}.`) ? name.slice(slot.length + 1) : undefined;
    return criterion === undefined || RESERVED_METRICS.includes(criterion) ? [] : [[criterion, 1 + 4 * v] as const];
  });
  return { run, scores: Object.fromEntries(scores) };
}

/** Pure: ranks from 1; equal values share the average rank. */
export const ranks = (xs: number[]) => xs.map((x) => xs.filter((y) => y < x).length + (xs.filter((y) => y === x).length + 1) / 2);

/** Pure: Spearman's rank correlation; undefined with fewer than 2 points or a constant side. */
export function spearman(a: number[], b: number[]): number | undefined {
  if (a.length < 2 || a.length !== b.length) return undefined;
  const centred = (xs: number[]) => {
    const r = ranks(xs);
    const m = mean(r)!;
    return r.map((x) => x - m);
  };
  const [x, y] = [centred(a), centred(b)];
  const dot = (p: number[], q: number[]) => total(p.map((v, i) => v * q[i]));
  const d = Math.sqrt(dot(x, x) * dot(y, y));
  return d === 0 ? undefined : Math.max(-1, Math.min(1, dot(x, y) / d));
}

export type CriterionCalibration = {
  criterion: string;
  runs: number; // labelled runs the judge also graded
  too_few: boolean;
  mae?: number; // on the 1..5 scale
  spearman?: number;
  disagreements: { run: string; judge: number; person: number }[]; // 2 or more apart
};

/** Pure: per criterion of the labels, how far the judge is from the person. */
export function calibration(judged: Graded[], labels: Graded[]): CriterionCalibration[] {
  const byRun = new Map(judged.map((j) => [j.run, j.scores]));
  const criteria = [...new Set(labels.flatMap((l) => Object.keys(l.scores)))];
  return criteria.map((criterion) => {
    const pairs = labels.flatMap(({ run, scores }) => {
      const [judge, person] = [byRun.get(run)?.[criterion], scores[criterion]];
      return judge === undefined || person === undefined ? [] : [{ run, judge, person }];
    });
    const tooFew = pairs.length < MIN_LABELS;
    const mae = tooFew ? undefined : mean(pairs.map((p) => Math.abs(p.judge - p.person)));
    const rho = tooFew ? undefined : spearman(pairs.map((p) => p.judge), pairs.map((p) => p.person));
    return {
      criterion, runs: pairs.length, too_few: tooFew,
      ...(mae === undefined ? {} : { mae }),
      ...(rho === undefined ? {} : { spearman: rho }),
      disagreements: pairs.filter((p) => Math.abs(p.judge - p.person) >= DISAGREEMENT - 1e-9),
    };
  });
}

/** Pure: the calibration as text for a terminal. */
export function renderCalibration(rows: CriterionCalibration[]): string {
  return rows
    .flatMap((r) => [
      `${r.criterion}: ${r.runs} labelled run(s)`,
      r.too_few
        ? `  too few labels (${MIN_LABELS} needed)`
        : `  mean absolute error ${r.mae!.toFixed(2)} (1..5 scale), Spearman ${r.spearman === undefined ? "- (no variation)" : r.spearman.toFixed(2)}`,
      ...r.disagreements.map((d) => `  differs: ${d.run}  judge ${short(d.judge)}, person ${short(d.person)}`),
    ])
    .join("\n");
}
