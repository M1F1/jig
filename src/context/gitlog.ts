// Reading git's output for the scan (docs/specs/context.md). Pure: text in, facts out.
import { createHash } from "node:crypto";
import type { Commit } from "./analysis.ts";

/** The format asked of `git log`: a start mark, then hash, committer time, author email and subject, then the files. */
export const LOG_ARGS = ["log", "--no-renames", "--name-only", "-z", "--format=%x01%H%x02%ct%x02%ae%x02%s%x00"];

/** Pure: an author as an opaque id: counted, never shown. */
export const authorId = (email: string) => createHash("sha256").update(email.trim().toLowerCase()).digest("hex").slice(0, 10);

/** Pure: the output of `git log` with LOG_ARGS → commits, newest first as git prints them. */
export function parseLog(out: string): Commit[] {
  return out.split("\x01").flatMap((chunk): Commit[] => {
    if (!chunk) return [];
    const [head, ...files] = chunk.split("\0");
    const [hash, ts, email, ...subject] = head.split("\x02");
    const time = Number(ts);
    if (!hash || !Number.isFinite(time)) return [];
    return [{ hash, ts: time, author: authorId(email ?? ""), subject: subject.join("\x02"), files: files.map((f) => f.replace(/^\n+/, "")).filter(Boolean) }];
  });
}

export const REVIEW_PRS = 50;
export const REVIEW_LIMIT = 300;

/** Pure: the review comments of one pull request, as `gh api .../pulls/N/comments` returns them → insights with file and line. */
export function parseReviewComments(json: unknown, pr: number, repo: string): { pr: number; path?: string; line?: number; text: string; source: string }[] {
  if (!Array.isArray(json)) return [];
  return json.flatMap((c) => {
    const body = typeof c?.body === "string" ? c.body.trim().replace(/\s+/g, " ").slice(0, 500) : "";
    if (!body) return [];
    const path = typeof c.path === "string" ? c.path : undefined;
    const line = Number.isInteger(c.line) ? c.line : Number.isInteger(c.original_line) ? c.original_line : undefined;
    const where = path ? `${repo}:${path}${line === undefined ? "" : `:${line}`}` : repo;
    return [{ pr, ...(path ? { path } : {}), ...(line === undefined ? {} : { line }), text: body, source: `${where} (PR #${pr})` }];
  });
}

/** Pure: `git ls-files -s -z` → path → blob hash (submodules left out). */
export function parseLsFiles(out: string): Map<string, string> {
  return new Map(
    out.split("\0").flatMap((entry): [string, string][] => {
      const m = /^(\d+) ([0-9a-f]+) \d\t(.+)$/s.exec(entry);
      return m && m[1] !== "160000" ? [[m[3], m[2]]] : [];
    }),
  );
}
