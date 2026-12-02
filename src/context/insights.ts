// The insights of one repo (docs/specs/context.md, section 3): from the code and the history, each with its source. Pure.
import { type CoChange, type Fixes, type Hotspot, type People, type StaleDoc, cochange, fixes, hotspots, lastChange, people, staleDocs } from "./analysis.ts";
import { type Facts, bookkeepingOf } from "./map.ts";
import { markersOf } from "./markers.ts";

export const MARKER_LIMIT = 500;
const MAX_FILE_BYTES = 512 * 1024;

export type MarkerInsight = { tag: string; path: string; line: number; text: string; source: string };
export type ReviewComment = { pr: number; path?: string; line?: number; text: string; source: string };

export type RepoInsights = {
  id: string;
  commit: string;
  markers: MarkerInsight[];
  hotspots: Hotspot[]; // code
  docHotspots: Hotspot[];
  cochange: CoChange[]; // at least one file is code
  docCochange: CoChange[]; // two docs
  fixes: Fixes;
  people: People[];
  stale: StaleDoc[];
  reviews?: ReviewComment[]; // only with --gh
};

/** Pure: the marker comments of the tracked files, the most recently changed files first (by the file's last commit), at most 500. */
export function markerInsights(id: string, facts: Facts): MarkerInsight[] {
  const last = lastChange(facts.commits);
  return facts.files
    .flatMap((path) => {
      const text = facts.read(path);
      return text === undefined || text.length > MAX_FILE_BYTES ? [] : markersOf(path, text).map((m) => ({ ...m, path }));
    })
    .sort((a, b) => (last.get(b.path) ?? 0) - (last.get(a.path) ?? 0) || a.path.localeCompare(b.path) || a.line - b.line)
    .slice(0, MARKER_LIMIT)
    .map((m) => ({ tag: m.tag, path: m.path, line: m.line, text: m.text, source: `${id}:${m.path}:${m.line}` }));
}

/** Pure: all insights of a repo. */
export function buildInsights(id: string, facts: Facts, now: number): RepoInsights {
  const tracked = new Set(facts.files);
  const book = bookkeepingOf(facts);
  const hot = hotspots(facts.commits, now, tracked, book);
  const pairs = cochange(facts.commits, tracked, undefined, book);
  return {
    id,
    commit: facts.head,
    markers: markerInsights(id, facts),
    hotspots: hot.code,
    docHotspots: hot.docs,
    cochange: pairs.code,
    docCochange: pairs.docs,
    fixes: fixes(facts.commits),
    people: people(facts.commits),
    stale: staleDocs(facts.commits, now, tracked),
  };
}

export const INSIGHT_KINDS = ["marker", "hotspot", "dochotspot", "cochange", "docpair", "fix", "revert", "people", "stale", "review"] as const;
export type InsightKind = (typeof INSIGHT_KINDS)[number];

/** One insight as a line of text, with the path it is about (for filtering) and its source. */
export type Item = { kind: InsightKind; repo: string; path?: string; text: string; source: string };

/** Pure: every insight of a repo as items (one line each). */
export function itemsOf(i: RepoInsights): Item[] {
  const at = (s: string) => `${i.id}:${s}`;
  const hot = (kind: InsightKind) => (h: Hotspot): Item => ({ kind, repo: i.id, path: h.path, text: `${h.path}: ${h.recent} commits in the last 180 days, ${h.total} in all`, source: at(h.path) });
  const pair = (kind: InsightKind) => (c: CoChange): Item => ({ kind, repo: i.id, path: c.a, text: `${c.a} and ${c.b} changed together in ${c.together} commits (${c.aAlone} without ${c.b}, ${c.bAlone} without ${c.a})`, source: at(c.a) });
  return [
    ...i.markers.map((m): Item => ({ kind: "marker", repo: i.id, path: m.path, text: m.text, source: m.source })),
    ...i.hotspots.map(hot("hotspot")),
    ...(i.docHotspots ?? []).map(hot("dochotspot")),
    ...i.cochange.map(pair("cochange")),
    ...(i.docCochange ?? []).map(pair("docpair")),
    ...i.fixes.reverts.map((r): Item => ({ kind: "revert", repo: i.id, text: `revert: ${r.subject}`, source: `${i.id}@${r.hash.slice(0, 10)}` })),
    ...i.fixes.fixes.map((f): Item => ({ kind: "fix", repo: i.id, path: f.dir === "." ? undefined : `${f.dir}/`, text: `${f.dir}: ${f.fixes} fix commits of ${f.commits}`, source: at(f.dir) })),
    ...i.people.map((p): Item => ({ kind: "people", repo: i.id, path: p.dir === "." ? undefined : `${p.dir}/`, text: `${p.dir}: ${p.people} ${p.people === 1 ? "person" : "people"} committed, the top one wrote ${Math.round(p.topShare * 100)}%`, source: at(p.dir) })),
    ...i.stale.map((s): Item => ({ kind: "stale", repo: i.id, path: s.path, text: `${s.path}: not changed for over 90 days, ${s.codeChanged} file(s) next to it changed since`, source: at(s.path) })),
    ...(i.reviews ?? []).map((r): Item => ({ kind: "review", repo: i.id, path: r.path, text: `PR #${r.pr}: ${r.text}`, source: r.source })),
  ];
}
