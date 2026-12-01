// What an agent may learn from earlier runs (docs/specs/lessons.md): the lesson of one run, which
// runs may be in the pool, which are similar to a task, and how both reach an agent. All of this is
// pure; reading the runs is in lessons-run.ts, the history__* tools are served by proxy.ts.
//
// The pool rules matter most: in a benchmark a past run can hold the answer.
import type { FileChange, LiveEvent } from "@jig/contracts/live.ts";
import { withInterface } from "./task-text.ts";

export const SHOWN_RUNS = 3;
export const SECTION_LIMIT = 12 * 1024; // bytes
export const DIFF_LIMIT = 50 * 1024; // bytes
export const FEEDBACK_LINES = 20;
export const SEARCH_DEFAULT = 5;
export const SEARCH_MAX = 20;

// ---------- a lesson ----------

export type ChangedFile = { path: string; added: number; deleted: number };
export type GateFailure = { stage: string; visit: number; round: number; slot: string; feedback: string; changed?: ChangedFile[] };
export type LessonVerdict = { stage: string; visit: number; approve: boolean; summary?: string; comments: { file?: string; line?: number; text: string }[] };

export type Lesson = {
  run: string;
  started: number;
  task: string;
  status: string; // as the agents saw it
  stages: string[];
  failures: GateFailure[];
  verdicts: LessonVerdict[];
  messages: { stage?: string; text: string }[]; // a person's
  notes: { stage: string; text: string }[];
  files: ChangedFile[];
};

type Of<K extends LiveEvent["e"]> = Extract<LiveEvent, { e: K }>;
const of = <K extends LiveEvent["e"]>(events: LiveEvent[], e: K) => events.filter((x): x is Of<K> => x.e === e);

/**
 * Pure: whether the agents of a run could see this gate's result. Hidden checks and shadow checks
 * never reach them; judges are left out whatever their visibility.
 */
const seen = (g: Of<"gate">) => g.visibility !== "hidden" && g.role !== "shadow" && g.plugin !== "judge";

// run statuses that say something the agents saw, when no gate or verdict of theirs is failing
const SEEN_STATUSES = ["stopped", "timeout", "agent_error", "refusal", "error", "fail_require", "fail_human", "fail_agent", "fail_merge"];

/**
 * Pure: the run's status as its agents saw it: the visible gate or verdict that failed last and was
 * never passed afterwards, else how the run broke off, else passed. A run that only a hidden check
 * or a judge failed reads as passed.
 */
function seenStatus(events: LiveEvent[]): string {
  const last = new Map<string, { at: number; failed?: string }>();
  events.forEach((e, at) => {
    if (e.e === "gate" && seen(e) && e.role !== "warn")
      last.set(`gate ${e.slot}`, { at, ...(e.status === "fail" || e.status === "error" ? { failed: `failed: gate ${e.slot} at ${e.stage}` } : {}) });
    if (e.e === "verdict") last.set(`verdict ${e.stage}`, { at, ...(e.approve ? {} : { failed: `failed: the review at ${e.stage} rejected the change` }) });
  });
  const open = [...last.values()].filter((x) => x.failed).sort((a, b) => b.at - a.at)[0];
  if (open?.failed) return open.failed;
  const status = of(events, "run.end")[0]?.status ?? "unfinished";
  return SEEN_STATUSES.includes(status) || status.startsWith("harness_") || status === "unfinished" ? `did not pass: ${status}` : "passed";
}

const fileOf = ({ path, added, deleted }: FileChange): ChangedFile => ({ path, added, deleted });

/** Pure: the files a run changed: its final diff, or (older logs) its stages' changes added up. */
function filesOf(events: LiveEvent[]): ChangedFile[] {
  const final = of(events, "run.end")[0]?.changes;
  if (final) return final.map(fileOf);
  // a swarm's own row holds the merged changes of its agents
  const all = of(events, "stage.end").filter((e) => !e.stage.includes("/")).flatMap((e) => e.changes ?? []);
  const merged = all.reduce((m, c) => {
    const prev = m.get(c.path);
    return m.set(c.path, { path: c.path, added: (prev?.added ?? 0) + c.added, deleted: (prev?.deleted ?? 0) + c.deleted });
  }, new Map<string, ChangedFile>());
  return [...merged.values()];
}

const firstLines = (text: string, n: number) => text.split("\n").slice(0, n).join("\n");

/** Pure: the lesson of a run from its live events; nothing without a `run.start`. */
export function lessonOf(events: LiveEvent[]): Lesson | undefined {
  const start = of(events, "run.start")[0];
  if (!start) return undefined;
  const turns = of(events, "turn");
  const failures = of(events, "gate")
    .filter((g) => seen(g) && g.status === "fail")
    .map(({ stage, visit, round, slot, text }): GateFailure => {
      const changed = turns.find((t) => t.stage === stage && t.visit === visit && t.round === round + 1)?.changes;
      return { stage, visit, round, slot, feedback: firstLines(text ?? "", FEEDBACK_LINES), ...(changed ? { changed: changed.map(fileOf) } : {}) };
    });
  return {
    run: start.run,
    started: start.ts ?? 0,
    task: start.task,
    status: seenStatus(events),
    stages: [...new Set(of(events, "stage.start").map((e) => e.stage))],
    failures,
    verdicts: of(events, "verdict").map(({ stage, visit, approve, summary, comments }) => ({ stage, visit, approve, ...(summary ? { summary } : {}), comments })),
    messages: events.flatMap((e) =>
      (e.e === "steer" && e.from === undefined) || (e.e === "answer" && e.text) ? [{ ...(e.stage ? { stage: e.stage } : {}), text: e.text! }] : [],
    ),
    notes: of(events, "handoff").map(({ stage, text }) => ({ stage, text })),
    files: filesOf(events),
  };
}

// ---------- the pool ----------

/** What the pool rules know about an earlier run. `project` is the original repo, also for a run on a snapshot. */
export type Candidate = { run: string; taskId: string; task: string; project: string; bench?: string; started: number; ended?: number };

/** Pure: a run as a candidate for the pool; nothing without a `run.start`. */
export function candidateOf(events: LiveEvent[]): Candidate | undefined {
  const start = of(events, "run.start")[0];
  if (!start) return undefined;
  const end = of(events, "run.end")[0];
  return {
    run: start.run, taskId: start.task_id ?? "", task: start.task, project: start.origin ?? start.project, started: start.ts ?? 0,
    ...(start.bench ? { bench: start.bench } : {}), ...(end ? { ended: end.ts ?? 0 } : {}),
  };
}

export type PoolContext = {
  project: string; // the real path of the original repo
  before?: number; // a run on a snapshot: the base commit's committer date, in ms
  bench?: { id: string; started: number; holdout: { id: string; text: string }[] };
};

/** Pure: a task text as the pool compares it: without jig's interface section, layout aside. */
const sameText = (text: string) => withInterface(text, undefined).replace(/\s+/g, " ").trim();

/** Pure: whether an earlier run may be in the pool of this run. */
export function poolFilter(run: { run: string; taskId: string; task: string }, c: Candidate, context: PoolContext): boolean {
  if (c.project !== context.project || c.ended === undefined) return false;
  if (c.run === run.run) return false;
  const text = sameText(c.task);
  if (c.taskId === run.taskId || text === sameText(run.task)) return false;
  // nothing from the task's future, the run that wrote the commit included
  if (context.before !== undefined && c.started >= context.before) return false;
  const bench = context.bench;
  if (!bench) return true;
  if (bench.holdout.some((t) => t.id === c.taskId || sameText(t.text) === text)) return false;
  // frozen at the start: a run still going then would join the pool between two cells
  return c.bench !== bench.id && c.started < bench.started && c.ended <= bench.started;
}

// ---------- similarity ----------

const STOP_WORDS = new Set(
  (
    "the and for are but not you all any can had her was one our out has him his how its may new now old see two way who did get got let put say she too use " +
    "that this these those with from into onto when then than them they their there here what which while where will would should could must shall have been being " +
    "also only each every other some such more most very just like make makes made does done about after before again over under between because both"
  ).split(" "),
);

/** Pure: the words of a text that say what it is about: lowercased, 3 letters or more, no stop words. */
export const wordsOf = (text: string): Set<string> => new Set((text.toLowerCase().match(/\p{L}{3,}/gu) ?? []).filter((w) => !STOP_WORDS.has(w)));

/** Pure: the repo paths a text names: words with a `/` in them (URLs left out). */
export const pathsIn = (text: string): Set<string> =>
  new Set((text.match(/(?<![\w./:@-])(?:\.\/)?(?:[\w@.-]+\/)+[\w@-][\w@.-]*/g) ?? []).map((p) => p.replace(/^\.\//, "").replace(/\.+$/, "")));

/** Pure: the Jaccard overlap of two sets; 0 when both are empty. */
export function jaccard(a: Set<string>, b: Set<string>): number {
  const both = [...a].filter((x) => b.has(x)).length;
  const all = a.size + b.size - both;
  return all ? both / all : 0;
}

export type Comparable = { run: string; started: number; task: string; files: { path: string }[] };

/** Pure: the candidates, the most similar to the task first; ties go to the newer run. */
export function similar<T extends Comparable>(task: string, candidates: T[]): T[] {
  const words = wordsOf(task);
  const paths = pathsIn(task);
  return candidates
    .map((c) => ({ c, score: jaccard(words, wordsOf(c.task)) + 2 * jaccard(paths, new Set(c.files.map((f) => f.path))) }))
    .sort((a, b) => b.score - a.score || b.c.started - a.c.started || b.c.run.localeCompare(a.c.run))
    .map((x) => x.c);
}

// ---------- text ----------

const bytes = (s: string) => Buffer.byteLength(s, "utf8");

/** Pure: a text of at most `limit` bytes, the note about the cut included; characters stay whole. */
export function cut(text: string, limit: number, note: string): string {
  if (bytes(text) <= limit) return text;
  const room = Math.max(0, limit - bytes(note));
  // a character cut in two decodes to U+FFFD, which is dropped
  return `${Buffer.from(text, "utf8").subarray(0, room).toString("utf8").replace(/�+$/, "")}${note}`;
}

export const cutDiff = (diff: string) => cut(diff, DIFF_LIMIT, `\n… the diff is cut at ${DIFF_LIMIT / 1024} KB`);

const indent = (s: string) => s.trim().replaceAll("\n", "\n  ");
const fileLine = (f: ChangedFile) => `${f.path} (+${f.added} −${f.deleted})`;
const list = (title: string, items: string[]) => (items.length ? [`${title}:\n${items.map((i) => `- ${i}`).join("\n")}`] : []);

const failureText = (f: GateFailure) =>
  [
    `gate ${f.slot} failed at ${f.stage} (visit ${f.visit}, round ${f.round}):`,
    indent(f.feedback),
    ...(f.changed ? [`changed in the next round: ${f.changed.map(fileLine).join(", ") || "nothing"}`] : []),
  ].join("\n  ");

const verdictText = (v: LessonVerdict) =>
  [
    `${v.stage} (visit ${v.visit}) ${v.approve ? "approved" : "rejected"}${v.summary ? `: ${indent(v.summary)}` : ""}`,
    ...v.comments.map((c) => `- ${c.file ? `${c.file}${c.line === undefined ? "" : `:${c.line}`}: ` : ""}${indent(c.text).replaceAll("\n", "\n  ")}`),
  ].join("\n  ");

const TASK_LINES = 20;

/** Pure: a lesson as text. `taskLines` shortens the task. */
export function renderLesson(l: Lesson, taskLines = Number.POSITIVE_INFINITY): string {
  const all = l.task.trim().split("\n");
  const task = all.length > taskLines ? [...all.slice(0, taskLines), "…"] : all;
  return [
    `### Run ${l.run}: ${l.status}`,
    `Task:\n${task.map((x) => `> ${x}`).join("\n")}`,
    ...list("Files changed", l.files.map(fileLine)),
    ...list("Failed checks", l.failures.map(failureText)),
    ...list("Reviews", l.verdicts.map(verdictText)),
    ...list("Messages from a person", l.messages.map((m) => `${m.stage ? `at ${m.stage}: ` : ""}${indent(m.text)}`)),
    ...list("Notes between stages", l.notes.map((n) => `from ${n.stage}: ${indent(n.text)}`)),
  ].join("\n\n");
}

const SECTION_HEAD =
  "## Lessons from earlier runs\nThese runs of this project had similar tasks. Their code may have changed since. `history__run` and `history__diff` tell more.";

/** Pure: each size's share of `total`: the small ones take what they need, the rest split what is left. */
function shares(sizes: number[], total: number): number[] {
  const order = sizes.map((size, i) => ({ size, i })).sort((a, b) => a.size - b.size);
  const out = sizes.map(() => 0);
  order.reduce((left, { size, i }, n) => {
    out[i] = Math.min(size, Math.floor(left / (order.length - n)));
    return left - out[i];
  }, total);
  return out;
}

/**
 * Pure: the prompt section for the most similar runs, at most 12 KB in all, and the runs it shows.
 * A long lesson is cut so that the others still fit. Nothing without a run.
 */
export function lessonsSection(task: string, pool: Lesson[]): { text?: string; shown: string[] } {
  const best = similar(task, pool).slice(0, SHOWN_RUNS);
  if (!best.length) return { shown: [] };
  const texts = best.map((l) => renderLesson(l, TASK_LINES));
  const separators = 2 * texts.length; // the blank line before each lesson
  const room = shares(texts.map(bytes), SECTION_LIMIT - bytes(SECTION_HEAD) - separators);
  return { text: [SECTION_HEAD, ...texts.map((t, i) => cut(t, room[i], "\n… cut"))].join("\n\n"), shown: best.map((l) => l.run) };
}

// ---------- the history__* tools ----------

/** A run of the pool as the proxy serves it. */
export type PoolEntry = Lesson & { diff?: string };

const str = { type: "string" };
const RUN_SCHEMA = { type: "object", properties: { run: str }, required: ["run"] };

export const HISTORY_TOOLS = [
  {
    name: "history__search",
    description: "Find earlier runs of this project that match words of the query in their task text or the paths they changed.",
    inputSchema: { type: "object", properties: { query: str, limit: { type: "integer", minimum: 1, maximum: SEARCH_MAX } }, required: ["query"] },
  },
  { name: "history__run", description: "The lesson of one earlier run: its task, failed checks, reviews, messages, notes and changed files.", inputSchema: RUN_SCHEMA },
  { name: "history__diff", description: "The final diff of one earlier run.", inputSchema: RUN_SCHEMA },
];

export const historyToolNames = () => HISTORY_TOOLS.map((t) => t.name);

export type HistoryTool = "search" | "run" | "diff";
export type HistoryCall = { tool: "search"; query: string; limit: number } | { tool: "run" | "diff"; run: string };

/** Pure: the arguments of a history__* call → the call, or what is wrong with them. */
export function validateHistory(tool: string, args: unknown): { call: HistoryCall; problems: [] } | { call?: undefined; problems: string[] } {
  const a = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  const filled = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
  if (tool === "run" || tool === "diff") return filled(a.run) ? { call: { tool, run: a.run.trim() }, problems: [] } : { problems: ["run must be a run id"] };
  if (tool !== "search") return { problems: [`unknown history tool ${tool}`] };
  const limit = a.limit ?? SEARCH_DEFAULT;
  const whole = typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= SEARCH_MAX;
  if (filled(a.query) && whole) return { call: { tool, query: a.query, limit }, problems: [] };
  return { problems: [...(filled(a.query) ? [] : ["query must be a non-empty string"]), ...(whole ? [] : [`limit must be a whole number from 1 to ${SEARCH_MAX}`])] };
}

/** Pure: the words of a search query; a word may be part of a path (`run.ts`). */
const termsOf = (query: string) => [
  ...new Set(
    query.toLowerCase().split(/[\s,;:()"'`]+/).map((t) => t.replace(/^\.+|\.+$/g, "")).filter((t) => t.length >= 2 && !STOP_WORDS.has(t)),
  ),
];

/** Pure: the runs that match words of the query, the most matches first, then the newer. */
export function search<T extends Comparable>(query: string, pool: T[], limit: number): T[] {
  const terms = termsOf(query);
  return pool
    .map((c) => {
      const words = new Set(c.task.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []);
      const paths = c.files.map((f) => f.path.toLowerCase());
      return { c, hits: terms.filter((t) => words.has(t) || paths.some((p) => p.includes(t))).length };
    })
    .filter((x) => x.hits > 0)
    .sort((a, b) => b.hits - a.hits || b.c.started - a.c.started || b.c.run.localeCompare(a.c.run))
    .slice(0, limit)
    .map((x) => x.c);
}

const MAX_FIRST_LINE = 200;

const resultText = (l: Lesson) =>
  [
    `- ${l.run}: ${(l.task.trim().split("\n")[0] ?? "").slice(0, MAX_FIRST_LINE)}`,
    `status: ${l.status}`,
    `stages: ${l.stages.join(", ") || "none"}`,
    `files: ${l.files.map(fileLine).join(", ") || "none"}`,
  ].join("\n  ");

/** Pure: the answer to a history__* call. Only runs of the pool can be asked for. */
export function answerHistory(pool: PoolEntry[], tool: string, args: unknown): { ok: boolean; text: string } {
  const { call, problems } = validateHistory(tool, args);
  if (!call) return { ok: false, text: `${problems.join("; ")}. Call history__${tool} again.` };
  if (call.tool === "search") {
    const found = search(call.query, pool, call.limit);
    return { ok: true, text: found.length ? found.map(resultText).join("\n") : "no earlier run matches" };
  }
  const entry = pool.find((l) => l.run === call.run);
  if (!entry) return { ok: false, text: `no earlier run ${call.run} here: history__search finds the ones there are` };
  if (call.tool === "run") return { ok: true, text: renderLesson(entry) };
  return { ok: true, text: entry.diff === undefined ? "no diff is available for this run" : entry.diff === "" ? "the run changed nothing" : cutDiff(entry.diff) };
}
