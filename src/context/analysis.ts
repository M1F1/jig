// Insights from git facts (docs/specs/context.md, section 3): hotspots, co-change, fixes and reverts,
// people counts and stale docs. Pure: a list of commits in, numbers and paths out.

/** One commit as the scan reads it: `author` is an opaque id (never shown), `ts` in seconds. */
export type Commit = { hash: string; ts: number; author: string; subject: string; files: string[] };

const DAY = 86_400;
export const HOTSPOT_DAYS = 180;
export const HOTSPOTS = 30;
export const COCHANGE_MIN = 5;
export const COCHANGE_MAX_FILES = 30; // a commit touching more files (a rename, a format) says nothing about coupling
export const COCHANGE_LIMIT = 50;
export const STALE_DAYS = 90;

export const topDir = (path: string) => (path.includes("/") ? path.slice(0, path.indexOf("/")) : ".");

export type Hotspot = { path: string; recent: number; total: number };
export type CoChange = { a: string; b: string; together: number; aAlone: number; bAlone: number };
export type Fixes = { reverts: { hash: string; subject: string }[]; fixes: { dir: string; fixes: number; commits: number }[]; fixCommits: number };
export type People = { dir: string; people: number; topShare: number };
export type StaleDoc = { path: string; last: number; codeChanged: number };

const count = <K>(items: K[]) => items.reduce((m, k) => m.set(k, (m.get(k) ?? 0) + 1), new Map<K, number>());

/** Pure: files by commits in the last 180 days and in all history; the top 30. Only files in `tracked` (when given). */
export function hotspots(commits: Commit[], now: number, tracked?: Set<string>): Hotspot[] {
  const keep = (f: string) => !tracked || tracked.has(f);
  const total = count(commits.flatMap((c) => c.files.filter(keep)));
  const recent = count(commits.filter((c) => c.ts >= now - HOTSPOT_DAYS * DAY).flatMap((c) => c.files.filter(keep)));
  return [...total.entries()]
    .map(([path, t]) => ({ path, recent: recent.get(path) ?? 0, total: t }))
    .sort((x, y) => y.recent - x.recent || y.total - x.total || x.path.localeCompare(y.path))
    .slice(0, HOTSPOTS);
}

/** Pure: pairs of files changed together in at least 5 commits, with how often each changes without the other. */
export function cochange(commits: Commit[], tracked?: Set<string>, min = COCHANGE_MIN): CoChange[] {
  const keep = (f: string) => !tracked || tracked.has(f);
  const per = count(commits.flatMap((c) => c.files.filter(keep)));
  const pairs = count(
    commits.flatMap((c) => {
      const fs = [...new Set(c.files.filter(keep))].sort();
      return fs.length < 2 || fs.length > COCHANGE_MAX_FILES ? [] : fs.flatMap((a, i) => fs.slice(i + 1).map((b) => `${a}\0${b}`));
    }),
  );
  return [...pairs.entries()]
    .filter(([, n]) => n >= min)
    .map(([k, together]) => {
      const [a, b] = k.split("\0");
      return { a, b, together, aAlone: per.get(a)! - together, bAlone: per.get(b)! - together };
    })
    .sort((x, y) => y.together - x.together || x.a.localeCompare(y.a) || x.b.localeCompare(y.b))
    .slice(0, COCHANGE_LIMIT);
}

/** Pure: a commit that reverts another. */
export const isRevert = (subject: string) => /^revert\b/i.test(subject.trim());
const isFix = (subject: string) => /\bfix/i.test(subject);

/** Pure: reverts, and the commits with `fix` in the subject grouped by top-level directory (a commit counts once per directory). */
export function fixes(commits: Commit[]): Fixes {
  const fixed = commits.filter((c) => isFix(c.subject) && !isRevert(c.subject));
  const dirs = (c: Commit) => [...new Set(c.files.map(topDir))];
  const fixesPer = count(fixed.flatMap(dirs));
  const commitsPer = count(commits.flatMap(dirs));
  return {
    reverts: commits.filter((c) => isRevert(c.subject)).map((c) => ({ hash: c.hash, subject: c.subject })),
    fixes: [...fixesPer.entries()].map(([dir, n]) => ({ dir, fixes: n, commits: commitsPer.get(dir) ?? n })).sort((a, b) => b.fixes - a.fixes || a.dir.localeCompare(b.dir)),
    fixCommits: fixed.length,
  };
}

/** Pure: per top-level directory, how many people committed and the top committer's share (counts only). */
export function people(commits: Commit[]): People[] {
  const byDir = new Map<string, string[]>();
  commits.forEach((c) => [...new Set(c.files.map(topDir))].forEach((d) => byDir.set(d, [...(byDir.get(d) ?? []), c.author])));
  return [...byDir.entries()]
    .map(([dir, authors]) => {
      const per = count(authors);
      return { dir, people: per.size, topShare: Math.round((Math.max(...per.values()) / authors.length) * 100) / 100 };
    })
    .sort((a, b) => a.dir.localeCompare(b.dir));
}

const DOC = /\.(md|mdx|rst|adoc|txt)$/i;
export const isDoc = (path: string) => DOC.test(path);
const dirOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".");

/** Pure: the last change of each file, in seconds. */
export function lastChange(commits: Commit[]): Map<string, number> {
  return commits.reduce((m, c) => c.files.reduce((mm, f) => mm.set(f, Math.max(mm.get(f) ?? 0, c.ts)), m), new Map<string, number>());
}

/** Pure: docs whose last change is older than 90 days while code in the same directory changed since. */
export function staleDocs(commits: Commit[], now: number, tracked?: Set<string>): StaleDoc[] {
  const last = lastChange(commits);
  const files = [...last.entries()].filter(([f]) => !tracked || tracked.has(f));
  return files
    .filter(([f, ts]) => isDoc(f) && ts < now - STALE_DAYS * DAY)
    .flatMap(([path, ts]) => {
      const sibling = files.filter(([f, t]) => !isDoc(f) && dirOf(f) === dirOf(path) && t > ts);
      return sibling.length ? [{ path, last: ts, codeChanged: sibling.length }] : [];
    })
    .sort((a, b) => b.codeChanged - a.codeChanged || a.path.localeCompare(b.path));
}

/** Pure: commits, first and last commit date (seconds), and whether any commit is from the last 90 days. */
export function activity(commits: Commit[], now: number) {
  const ts = commits.map((c) => c.ts);
  const last = ts.length ? Math.max(...ts) : undefined;
  return { commits: commits.length, first: ts.length ? Math.min(...ts) : undefined, last, active90: last !== undefined && last >= now - 90 * DAY };
}
