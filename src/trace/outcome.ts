// What became of a run's change (docs/specs/outcomes.md): whether it landed on the target branch, how
// many of its lines were fixed or survived, reverts, CI, the metrics and the report. All of it is pure:
// git, `gh` and the files are in outcome-run.ts.
import type { Metrics } from "../flow/metrics.ts";
import { median, optional } from "../flow/numbers.ts";
import type { OutcomeFields } from "@jig/contracts/telemetry.ts";

export const DEFAULT_HORIZON_DAYS = 14;
export const DEFAULT_FIX_WINDOW_DAYS = 2;
export const DAY_MS = 86_400_000;

export type CiMode = "gh" | "none";
export type Ci = "pass" | "fail" | "none" | "unknown";
export type Landed = "merged" | "squashed" | "abandoned" | "pending";

/** How outcomes are judged. `target` absent: the branch of the project's main worktree. */
export type Settings = { target?: string; horizon: number; fix_window: number; ci: CiMode };
export type PolicyOutcomes = { target?: string; horizon_days?: number; fix_window_days?: number; ci?: CiMode };

/** Pure: the settings in effect: what was given, else the policy's, else the defaults. */
export function settingsOf(given: Partial<Settings>, policy: PolicyOutcomes = {}): Settings {
  const target = given.target ?? policy.target;
  return {
    ...(target === undefined ? {} : { target }),
    horizon: given.horizon ?? policy.horizon_days ?? DEFAULT_HORIZON_DAYS,
    fix_window: given.fix_window ?? policy.fix_window_days ?? DEFAULT_FIX_WINDOW_DAYS,
    ci: given.ci ?? policy.ci ?? "none",
  };
}

/** A run's `outcome.json`. Times are in ms; `commit` is the one that landed it (local only). */
export type Outcome = {
  run: string;
  landed: Landed;
  target: string;
  horizon: number; // days
  fix_window: number; // days
  evaluated_at: number;
  final: boolean;
  landed_at?: number;
  commit?: string;
  added?: number;
  fixed_hand?: number; // missing when `added` is 0, as are `fixed_jig` and `survival`
  fixed_jig?: number;
  survival?: number; // missing until the horizon has passed
  reverted?: boolean;
  ci?: Ci;
};

export const hasLanded = (o: Pick<Outcome, "landed">) => o.landed === "merged" || o.landed === "squashed";

// ---------- a run's commits, and who changed a line later ----------

export type Commit = { sha: string; parents: string[]; author: string; subject: string };

const JIG_SUBJECT = /^jig: .+ \((r[0-9a-z]+)\)$/;

/** Pure: the run a jig commit's subject names. */
export const runNamed = (subject: string) => JIG_SUBJECT.exec(subject)?.[1];

/**
 * Pure: where a run from before `base` was recorded started: the first parent of the oldest commit
 * that names it. `log` is the history of the run's last commit, newest first (topological).
 */
export const oldRunBase = (log: Pick<Commit, "parents" | "subject">[], run: string) => log.filter((c) => runNamed(c.subject) === run).at(-1)?.parents[0];

export type By = "run" | "jig" | "hand";

/** Pure: who made a commit, seen from a run whose commits are `own`. */
export function attribute(c: Pick<Commit, "sha" | "author" | "subject">, own: Set<string>): By {
  if (own.has(c.sha)) return "run";
  return c.author === "jig" && runNamed(c.subject) !== undefined ? "jig" : "hand";
}

/**
 * Pure: who a step of the target is attributed to, from the non-merge commits it brought that touch
 * the run's files: a person before jig. Nothing when only a merge itself changed them.
 */
export const stepAuthor = (who: By[]): By | undefined => (["hand", "jig", "run"] as const).find((b) => who.includes(b));

// ---------- lines ----------

/** One line as `git blame` knows it: the commit that wrote it, and where it was in that commit. */
export type BlameLine = { commit: string; file: string; line: number };

/** Pure: the records of `git blame --line-porcelain`. */
export function parseBlame(text: string): BlameLine[] {
  type State = { done: BlameLine[]; open?: { commit: string; line: number; file?: string } };
  return text.split("\n").reduce<State>(
    ({ done, open }, l) => {
      if (!open) {
        const head = /^([0-9a-f]{40,64}) (\d+) \d+/.exec(l);
        return { done, ...(head ? { open: { commit: head[1], line: Number(head[2]) } } : {}) };
      }
      // the line's content ends its record
      if (l.startsWith("\t")) {
        if (open.file !== undefined) done.push({ commit: open.commit, file: open.file, line: open.line });
        return { done };
      }
      return { done, open: l.startsWith("filename ") ? { ...open, file: l.slice("filename ".length) } : open };
    },
    { done: [] },
  ).done;
}

/** Pure: the identities of the lines the commits in `own` wrote. A line moved within its file keeps its own. */
export const linesOf = (blame: BlameLine[], own: Set<string>) => blame.filter((b) => own.has(b.commit)).map((b) => `${b.commit} ${b.line} ${b.file}`);

/** One commit of the target after the landing that touched the run's files: the run's lines it left. */
export type Step = { by: By | undefined; lines: Set<string> };

/**
 * Pure: of the run's lines (`added`) present at the landing, those gone after the last step, by who
 * made the step they went missing in for good.
 */
export function fixedLines(added: Set<string>, atLanding: Set<string>, steps: Step[]): { hand: number; jig: number } {
  const gone = [...atLanding].filter((l) => added.has(l)).flatMap((l) => {
    const kept = steps.reduce((last, s, i) => (s.lines.has(l) ? i : last), -1);
    const by = kept === steps.length - 1 ? undefined : steps[kept + 1]?.by;
    return by ? [by] : [];
  });
  return { hand: gone.filter((b) => b === "hand").length, jig: gone.filter((b) => b === "jig").length };
}

/** Pure: how many of the run's lines are among `now`. */
export const surviving = (added: Set<string>, now: Set<string>) => [...added].filter((l) => now.has(l)).length;

/**
 * Pure: what became of a landed change's lines: how many it added, how many were fixed, and the share
 * that survives. `steps` are those inside the fix window, `atHorizon` the lines at its end, given only
 * once it has passed. A change that added nothing has neither a fix count nor a share.
 */
export function lineOutcome(added: Set<string>, atLanding: Set<string>, steps: Step[], atHorizon: Set<string> | undefined): Pick<Outcome, "added" | "fixed_hand" | "fixed_jig" | "survival"> & { added: number } {
  if (!added.size) return { added: 0 };
  const fixed = fixedLines(added, atLanding, steps);
  return {
    added: added.size, fixed_hand: fixed.hand, fixed_jig: fixed.jig,
    ...(atHorizon ? { survival: surviving(added, atHorizon) / added.size } : {}),
  };
}

// ---------- landing ----------

/** A commit on the target's first-parent line; `at` is its commit time in ms. */
export type Mainline = { sha: string; at: number };

/**
 * Pure: the commit that landed a change: the first one on the target's first-parent line (given newest
 * first) among `containing`, the commit itself and its descendants.
 */
export const landingOf = (line: Mainline[], containing: Set<string>): Mainline | undefined => line.filter((c) => containing.has(c.sha)).at(-1);

/** Pure: the commits after the landing up to the last one made by `until`, oldest first. */
export function through(line: Mainline[], landing: string, until: number): Mainline[] {
  const at = line.findIndex((c) => c.sha === landing);
  const after = line.slice(0, Math.max(0, at)).reverse();
  return after.slice(0, after.reduce((n, c, i) => (c.at <= until ? i + 1 : n), 0));
}

/**
 * Pure: whether a run's change landed. `merged` and `squashed` are the commits that landed it (as is,
 * or as one commit with the same patch id); without either it is abandoned once the run is old.
 */
export function classify(p: { merged?: Mainline; squashed?: Mainline; ended: number; now: number; horizon: number }): { landed: Landed; at?: Mainline } {
  if (p.merged) return { landed: "merged", at: p.merged };
  if (p.squashed) return { landed: "squashed", at: p.squashed };
  return { landed: p.now - p.ended > p.horizon * DAY_MS ? "abandoned" : "pending" };
}

/** Pure: whether `days` have passed since `from`. */
export const passed = (from: number, days: number, now: number) => now >= from + days * DAY_MS;

/** Pure: whether an outcome will not change any more. */
export const isFinal = (landed: Landed, landedAt: number | undefined, horizon: number, now: number) =>
  landed === "abandoned" || (landedAt !== undefined && passed(landedAt, horizon, now));

/** Pure: whether a commit message reverts one of the commits. */
export const isReverted = (messages: string[], commits: string[]) =>
  messages.some((m) => [...m.matchAll(/This reverts commit ([0-9a-f]{7,64})/g)].some(([, sha]) => commits.some((c) => c.startsWith(sha))));

// ---------- CI ----------

type CheckRuns = { total_count?: number; check_runs?: { status?: string; conclusion?: string | null }[] };

const GOOD = ["success", "neutral", "skipped"];

/** Pure: the conclusion of GitHub's check runs of a commit. One still running, or not all listed, is not a pass. */
export function ciConclusion(payload: unknown): Ci {
  const { check_runs: runs, total_count: total } = (payload ?? {}) as CheckRuns;
  if (!Array.isArray(runs)) return "unknown";
  if (runs.some((r) => r.status === "completed" && !GOOD.includes(r.conclusion ?? ""))) return "fail";
  if (runs.some((r) => r.status !== "completed") || (total ?? 0) > runs.length) return "unknown";
  return runs.length ? "pass" : "none";
}

/** Pure: `owner/repo` of a GitHub remote's URL. */
export const githubRepo = (url: string) => /^(?:(?:https?|ssh|git):\/\/(?:[^@/]+@)?|[^@/:]+@)github\.com(?::\d+)?[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url.trim())?.[1];

// ---------- metrics and telemetry ----------

/** Pure: the metrics of an outcome. One is missing where it does not apply, or is not known yet. */
export function outcomeMetrics(o: Outcome): Metrics {
  if (o.landed === "pending") return {};
  if (!hasLanded(o)) return { landed: 0 };
  // a fix count is only a share of the window once the window has passed
  const counted = o.added && o.landed_at !== undefined && passed(o.landed_at, o.fix_window, o.evaluated_at);
  return {
    landed: 1,
    ...(counted && o.fixed_hand !== undefined && o.fixed_jig !== undefined
      ? { fixed_frac: (o.fixed_hand + o.fixed_jig) / o.added!, fixed_hand_frac: o.fixed_hand / o.added! }
      : {}),
    ...optional("survival", o.survival),
    ...(o.reverted === undefined ? {} : { reverted: Number(o.reverted) }),
    ...(o.ci === "pass" || o.ci === "fail" ? { ci_pass: Number(o.ci === "pass") } : {}),
  };
}

/** Pure: what telemetry gets of an outcome: no paths, messages or shas. */
export const spanOf = (o: Outcome): OutcomeFields => ({
  landed: o.landed,
  final: o.final,
  horizon_days: o.horizon,
  ...(o.added === undefined ? {} : { added: o.added }),
  ...(o.fixed_hand === undefined ? {} : { fixed_hand: o.fixed_hand }),
  ...(o.fixed_jig === undefined ? {} : { fixed_jig: o.fixed_jig }),
  ...(o.survival === undefined ? {} : { survival: o.survival }),
  ...(o.reverted === undefined ? {} : { reverted: o.reverted }),
  ...(o.ci === undefined ? {} : { ci: o.ci }),
});

// ---------- the report ----------

/** One organic run with its outcome. The task is content: shown here, never recorded elsewhere. */
export type OutcomeRow = { started: number; task: string; factory: string; variant: string; topo: string; outcome: Outcome };

export type SetupOutcomes = { factory: string; variant: string; topo: string; runs: number; landed_share?: number; fixed_median?: number; survival_median?: number };

/** Pure: the outcomes per setup. The landed share is over the runs no longer pending. */
export function bySetup(rows: OutcomeRow[]): SetupOutcomes[] {
  const key = (r: OutcomeRow) => JSON.stringify([r.factory, r.variant, r.topo]);
  return [...new Set(rows.map(key))].sort().map((k) => {
    const own = rows.filter((r) => key(r) === k);
    const metrics = own.map((r) => outcomeMetrics(r.outcome));
    const values = (name: string) => metrics.flatMap((m) => (m[name] === undefined ? [] : [m[name]]));
    const landed = values("landed");
    const { factory, variant, topo } = own[0];
    return {
      factory, variant, topo, runs: own.length,
      ...optional("landed_share", landed.length ? landed.filter((x) => x === 1).length / landed.length : undefined),
      ...optional("fixed_median", median(values("fixed_frac"))),
      ...optional("survival_median", median(values("survival"))),
    };
  });
}

const pad = (rows: string[][]) => {
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => `  ${r.map((c, i) => c.padEnd(w[i])).join("  ").trimEnd()}`);
};
const known = (x: number | undefined, f: (x: number) => string = String) => (x === undefined ? "-" : f(x));
const percent = (x: number) => `${Math.round(x * 100)}%`;

/** Pure: the first line of a task, cut to `max` characters. */
export const taskLine = (task: string, max = 40) => [...(task.trim().split("\n")[0] ?? "")].slice(0, max).join("").trimEnd();

/** Pure: `jig outcomes`. */
export function renderOutcomes(rows: OutcomeRow[]): string {
  if (!rows.length) return "no run with a change to follow in this project";
  const table = pad([
    ["run", "date", "task", "setup", "landed", "added", "fixed hand/jig", "survival", "reverted", "ci"],
    ...rows.map(({ started, task, factory, variant, outcome: o }) => [
      o.run, new Date(started).toISOString().slice(0, 10), taskLine(task), `${factory} ${variant}`, o.landed, known(o.added),
      o.fixed_hand === undefined ? "-" : `${o.fixed_hand}/${o.fixed_jig}`,
      o.survival !== undefined ? percent(o.survival) : o.landed === "pending" || (hasLanded(o) && !o.final) ? "pending" : "-",
      o.reverted === undefined ? "-" : o.reverted ? "yes" : "no",
      o.ci ?? "-",
    ]),
  ]);
  const setups = pad([
    ["setup", "topo", "runs", "landed", "fixed(median)", "survival(median)"],
    ...bySetup(rows).map((s) => [`${s.factory} ${s.variant}`, s.topo, String(s.runs), known(s.landed_share, percent), known(s.fixed_median, percent), known(s.survival_median, percent)]),
  ]);
  return [...table, "", "per setup", ...setups].join("\n");
}
