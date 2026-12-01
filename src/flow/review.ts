// How stages talk to each other beyond their commits (docs/specs/topologies.md): a review's verdict,
// a handoff note, and what a resumed session is told. All of this is pure; the tools that receive the
// calls are in proxy.ts, and the run walk that passes the text on is in run.ts.
import type { ReviewComment } from "@jig/contracts/live.ts";

export type { ReviewComment };

export const VERDICT_TOOL = "review__verdict";
export const NOTE_TOOL = "handoff__note";
export const NOTE_LIMIT = 20 * 1024; // bytes

export type Verdict = { approve: boolean; comments: ReviewComment[]; summary?: string };

const str = { type: "string" };

/** Pure: the input schema of review__verdict. */
export const verdictSchema = {
  type: "object",
  properties: {
    approve: { type: "boolean" },
    comments: { type: "array", items: { type: "object", properties: { file: str, line: { type: "integer", minimum: 1 }, text: str }, required: ["text"] } },
    summary: str,
  },
  required: ["approve", "comments"],
};

/** Pure: the input schema of handoff__note. */
export const noteSchema = { type: "object", properties: { text: str }, required: ["text"] };

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const record = (v: unknown): Record<string, unknown> => (isObject(v) ? v : {});
const filled = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const given = (v: unknown) => v !== undefined && v !== null;

function commentProblems(c: unknown, i: number): string[] {
  const at = `comments[${i}]`;
  if (!isObject(c)) return [`${at} must be an object {file?, line?, text}`];
  return [
    ...(filled(c.text) ? [] : [`${at}.text must be a non-empty string`]),
    ...(!given(c.file) || typeof c.file === "string" ? [] : [`${at}.file must be a string`]),
    ...(!given(c.line) || (Number.isInteger(c.line) && (c.line as number) >= 1) ? [] : [`${at}.line must be a whole number from 1`]),
  ];
}

const comment = (c: Record<string, unknown>): ReviewComment => ({
  ...(filled(c.file) ? { file: c.file } : {}),
  ...(typeof c.line === "number" ? { line: c.line } : {}),
  text: c.text as string,
});

/** Pure: the arguments of a review__verdict call → the verdict, or what is wrong with them. */
export function validateVerdict(args: unknown): { verdict: Verdict; problems: [] } | { verdict?: undefined; problems: string[] } {
  const a = record(args);
  const list = a.comments ?? [];
  const comments = Array.isArray(list) ? list : [];
  const problems = [
    ...(typeof a.approve === "boolean" ? [] : ["approve must be true or false"]),
    ...(Array.isArray(list) ? comments.flatMap(commentProblems) : ["comments must be a list"]),
    ...(!given(a.summary) || typeof a.summary === "string" ? [] : ["summary must be a string"]),
    ...(a.approve === false && Array.isArray(list) && !comments.length ? ["comments may be empty only when approve is true: say what must change"] : []),
  ];
  if (problems.length) return { problems };
  return {
    verdict: { approve: a.approve as boolean, comments: (comments as Record<string, unknown>[]).map(comment), ...(filled(a.summary) ? { summary: a.summary } : {}) },
    problems: [],
  };
}

/** Pure: a note's size, as telemetry records it. */
export const noteBytes = (text: string) => Buffer.byteLength(text, "utf8");

/** Pure: the arguments of a handoff__note call → the note, or what is wrong with them. */
export function validateNote(args: unknown): { text: string; problems: [] } | { text?: undefined; problems: string[] } {
  const { text } = record(args);
  if (!filled(text)) return { problems: ["text must be a non-empty string"] };
  const bytes = noteBytes(text);
  return bytes > NOTE_LIMIT ? { problems: [`text is ${bytes} bytes, at most ${NOTE_LIMIT}`] } : { text, problems: [] };
}

// ---------- prompts ----------

/** Pure: the sections of a prompt, empty ones left out. */
export const sections = (parts: (string | undefined)[]) => parts.filter(Boolean).join("\n\n");

export const noteSection = (stage: string, text: string) => `## Notes from ${stage}\n${text.trim()}`;

const indent = (s: string) => s.trim().replaceAll("\n", "\n  ");
const where = (c: ReviewComment) => {
  const at = c.file ? `${c.file}${c.line === undefined ? "" : `:${c.line}`}` : c.line === undefined ? "" : `line ${c.line}`;
  return at ? `${at}: ` : "";
};

export function reviewSection(stage: string, visit: number, v: Verdict): string {
  const body = sections([v.summary?.trim(), v.comments.map((c) => `- ${where(c)}${indent(c.text)}`).join("\n")]);
  return `## Review from ${stage} (visit ${visit})\n${body || (v.approve ? "Approved, without comments." : "")}`;
}

/** Pure: what a stage tells the next one: its note, then the swarm's report, then its review. */
export const handoffText = (p: { stage: string; visit: number; note?: string; report?: string; verdict?: Verdict }) =>
  sections([p.note && noteSection(p.stage, p.note), p.report, p.verdict && reviewSection(p.stage, p.visit, p.verdict)]);

/**
 * Pure: the one prompt of a resumed visit. The session already has the task: it gets what earlier
 * stages and the person say now, and which files changed since its last turn.
 */
export const resumePrompt = (p: { changed: string[]; handoff?: string; notes?: string }) =>
  sections([
    p.handoff,
    p.notes,
    p.changed.length ? `Files changed since your last turn: ${p.changed.join(", ")}` : undefined,
    "Continue with the task you were given, taking this into account.",
  ]);
