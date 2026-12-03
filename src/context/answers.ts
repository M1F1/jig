// What the context tools answer (docs/specs/context.md, section 4), and the prompt section. Pure:
// the kernel reads the workspace's files and passes them in.
import type { Flows } from "./flows.ts";
import { factsLines, pathsBetween, renderRepo as renderRepoFlow, renderSystem, systemLines } from "./flows-render.ts";
import { INSIGHT_KINDS, type RepoInsights, itemsOf } from "./insights.ts";
import { type ProjectMap, renderRepo } from "./render.ts";
import { INDEX, type Moved, movedText, sectionsOf, splitFront } from "./wiki.ts";

export const OVERVIEW_LIMIT = 8 * 1024; // bytes
export const PROMPT_LINES = 40;
export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 100;

export const OVERVIEW_PROMPT_LINES = 10;

/** What the tools read: the workspace's files, the repos' agent docs and the wiki's pages with what moved under each. */
export type ContextData = { mapMd: string; map: ProjectMap; insights: RepoInsights[]; docs: { repo: string; file: string; text: string }[]; wiki?: { path: string; text: string; moved: Moved[] }[]; flows?: Flows };

const str = { type: "string" };
const lim = { type: "integer", minimum: 1, maximum: MAX_LIMIT };

/** The tools, by their short name; a server prefixes them (`context_` standalone, `context__` in a flow). */
const DEFS = [
  { name: "overview", description: "The project's map: its repos, how they relate, how to build, test and check each one. Cut at 8 KB.", inputSchema: { type: "object", properties: {} } },
  { name: "repo", description: "One repo's map entry: languages, manifests, commands, docs, CI, containers.", inputSchema: { type: "object", properties: { repo: str }, required: ["repo"] } },
  {
    name: "insights",
    description: `Insights from the code and history, each with its source: ${INSIGHT_KINDS.join(", ")}. Filter by repo, path prefix and kind.`,
    inputSchema: { type: "object", properties: { repo: str, path: str, kind: { type: "string", enum: [...INSIGHT_KINDS] }, limit: lim } },
  },
  { name: "search", description: "Whole-word search over the map, the insights, the repos' agent docs and the project's wiki.", inputSchema: { type: "object", properties: { query: str, limit: lim }, required: ["query"] } },
  { name: "wiki", description: "A page of the project's wiki by its path (such as overview.md), with whether it is still fresh; without a page, the index.", inputSchema: { type: "object", properties: { page: str } } },
  {
    name: "flows",
    description: "How data flows through the project: entry points (routes, commands, consumers, jobs), sinks (databases, outgoing calls, queues, files), settings and contracts, each with its source. level system or repo gives a Mermaid diagram; from and to (an entry point or sink, by name or file) give the possible paths between them (over imports, not proven calls).",
    inputSchema: { type: "object", properties: { repo: str, level: { type: "string", enum: ["system", "repo"] }, from: str, to: str } },
  },
] as const;

/** A flow's agent may also file what it learned: a person decides (`jig context wiki accept`). */
const PROPOSE = {
  name: "wiki_propose",
  description: "Propose something you learned for the project's wiki (why a test is flaky, what a module requires). It edits no page: a person accepts or rejects it. `sources` is a list of {repo, path} or {repo, commit}; cite in `text` as [repo:path:line].",
  inputSchema: { type: "object", properties: { page: str, title: str, text: str, sources: { type: "array", items: { type: "object", properties: { repo: str, path: str, commit: str }, required: ["repo"] } } }, required: ["page", "title", "text", "sources"] },
} as const;

export const SHORT_NAMES = DEFS.map((d) => d.name);

/** Pure: the tool definitions with a name prefix. */
export const contextTools = (prefix: string) => DEFS.map((d) => ({ ...d, name: `${prefix}${d.name}` }));
/** Pure: the tools a flow's agent gets: those, and the one that proposes. */
export const flowTools = () => [...DEFS, PROPOSE].map((d) => ({ ...d, name: `${FLOW_PREFIX}${d.name}` }));
/** Pure: the tool names a flow's agent sees. */
export const contextToolNames = () => flowTools().map((t) => t.name);
export const FLOW_PREFIX = "context__";
export const MCP_PREFIX = "context_";

const cut = (text: string, bytes: number) => {
  const b = Buffer.from(text, "utf8");
  return b.length <= bytes ? text : `${b.subarray(0, bytes).toString("utf8").replace(/�$/, "")}\n[cut at ${bytes / 1024} KB]`;
};

const words = (q: string) => [...new Set(q.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [])];
const hits = (line: string, ws: string[]) => {
  const have = new Set(line.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []);
  return ws.filter((w) => have.has(w)).length;
};

const limitOf = (v: unknown, fallback: number): number | undefined =>
  v === undefined ? fallback : typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= MAX_LIMIT ? v : undefined;

export type Answer = { ok: boolean; text: string };

/** Pure: the answer to a call of a context tool (by its short name). Bad arguments are an answer that says what is wrong. */
export function answerContext(d: ContextData, tool: string, args: unknown): Answer {
  const a = (args && typeof args === "object" && !Array.isArray(args) ? args : {}) as Record<string, unknown>;
  const bad = (why: string) => ({ ok: false, text: `${why}. Call the tool again.` });
  switch (tool) {
    case "overview":
      return { ok: true, text: cut(d.mapMd, OVERVIEW_LIMIT) };
    case "repo": {
      const r = d.map.repos.find((x) => x.id === a.repo);
      return r ? { ok: true, text: renderRepo(r).join("\n") } : bad(`repo must be one of: ${d.map.repos.map((x) => x.id).join(", ")}`);
    }
    case "insights": {
      const limit = limitOf(a.limit, DEFAULT_LIMIT);
      if (limit === undefined) return bad(`limit must be a whole number from 1 to ${MAX_LIMIT}`);
      if (a.kind !== undefined && !INSIGHT_KINDS.includes(a.kind as never)) return bad(`kind must be one of: ${INSIGHT_KINDS.join(", ")}`);
      if (a.repo !== undefined && !d.insights.some((i) => i.id === a.repo)) return bad(`repo must be one of: ${d.insights.map((i) => i.id).join(", ")}`);
      const items = d.insights
        .filter((i) => a.repo === undefined || i.id === a.repo)
        .flatMap(itemsOf)
        .filter((x) => (a.kind === undefined || x.kind === a.kind) && (typeof a.path !== "string" || (x.path?.startsWith(a.path) ?? false)));
      const shown = items.slice(0, limit).map((x) => `- [${x.kind}] ${x.text} — ${x.source}`);
      return { ok: true, text: items.length ? [...shown, ...(items.length > limit ? [`(${items.length - limit} more: raise limit, or filter by path or kind)`] : [])].join("\n") : "no insight matches" };
    }
    case "search": {
      const ws = typeof a.query === "string" ? words(a.query) : [];
      if (!ws.length) return bad("query must hold a word");
      const limit = limitOf(a.limit, 10);
      if (limit === undefined) return bad(`limit must be a whole number from 1 to ${MAX_LIMIT}`);
      type Hit = { n: number; text: string };
      const found: Hit[] = [
        ...d.mapMd.split("\n").map((l) => ({ n: hits(l, ws), text: `map: ${l.trim()}` })),
        ...d.insights.flatMap(itemsOf).map((x) => ({ n: hits(x.text, ws), text: `[${x.kind}] ${x.text} — ${x.source}` })),
        ...d.docs.flatMap((x) => x.text.split("\n").map((l, i) => ({ n: hits(l, ws), text: `doc ${x.repo}:${x.file}:${i + 1}: ${l.trim()}` }))),
        ...(d.wiki ?? []).flatMap((p) => {
          const { body } = splitFront(p.text);
          const first = body.search(/^## /m);
          const parts = [{ heading: "", text: first < 0 ? body : body.slice(0, first) }, ...sectionsOf(body)];
          const note = p.moved.length ? " (stale)" : "";
          return parts.flatMap((s) => s.text.split("\n").map((l) => ({ n: hits(l, ws), text: `wiki ${p.path}${s.heading ? ` § ${s.heading}` : ""}${note}: ${l.trim()}` })));
        }),
      ].filter((h) => h.n > 0);
      const best = found.map((h, i) => ({ ...h, i })).sort((x, y) => y.n - x.n || x.i - y.i).slice(0, limit);
      return { ok: true, text: best.length ? best.map((h) => h.text.slice(0, 400)).join("\n") : "nothing found" };
    }
    case "wiki": {
      if (!d.wiki?.length) return { ok: true, text: "the project has no wiki yet (jig context wiki)" };
      const path = typeof a.page === "string" && a.page ? a.page.replace(/^(\.\/)?(wiki\/)?/, "") : INDEX;
      const page = d.wiki.find((p) => p.path === path || p.path === `${path}.md`);
      if (!page) return bad(`page must be one of: ${d.wiki.map((p) => p.path).join(", ")}`);
      const freshness = page.path === INDEX ? "" : page.moved.length ? `[stale: its sources moved: ${movedText(page.moved)}]\n\n` : "[fresh]\n\n";
      return { ok: true, text: `${freshness}${page.text}` };
    }
    case "flows":
      return answerFlows(d.flows, a);
    default:
      return bad(`unknown context tool ${tool}`);
  }
}

export const FLOWS_LIMIT = 8 * 1024; // bytes

/** Pure: the answer of `context_flows` (also what `jig context flows` prints): the facts, a level's diagram, or the paths between two points. */
export function answerFlows(flows: Flows | undefined, a: Record<string, unknown>): Answer {
  const bad = (why: string) => ({ ok: false, text: `${why}. Call the tool again.` });
  if (!flows) return { ok: true, text: "the project has no flow facts yet (jig context refresh)" };
  const ids = flows.repos.map((r) => r.id);
  if (a.repo !== undefined && !ids.includes(a.repo as string)) return bad(`repo must be one of: ${ids.join(", ")}`);
  if (a.level !== undefined && a.level !== "system" && a.level !== "repo") return bad("level must be system or repo");
  for (const k of ["from", "to"] as const) if (a[k] !== undefined && (typeof a[k] !== "string" || !(a[k] as string).trim())) return bad(`${k} must be the name or file of an entry point or sink`);
  const repo = a.repo as string | undefined;
  const from = a.from as string | undefined;
  const to = a.to as string | undefined;
  if (from !== undefined || to !== undefined) {
    const lines = pathsBetween(flows, { repo, from, to });
    return { ok: true, text: lines.length ? cut(lines.join("\n"), FLOWS_LIMIT) : "no path found between them (the extraction follows imports within 4 hops; try without from or to for the facts)" };
  }
  if (a.level === "system") return { ok: true, text: cut(renderSystem(flows), FLOWS_LIMIT) };
  if (a.level === "repo") {
    const r = flows.repos.find((x) => x.id === repo) ?? (flows.repos.length === 1 ? flows.repos[0] : undefined);
    return r ? { ok: true, text: cut(renderRepoFlow(r), FLOWS_LIMIT) } : bad(`level repo needs repo: one of ${ids.join(", ")}`);
  }
  const mine = flows.repos.filter((r) => repo === undefined || r.id === repo);
  const text = [...(repo === undefined ? ["# System", "", ...(systemLines(flows).length ? systemLines(flows) : ["no edge between services was found"]), ""] : []), ...mine.flatMap((r) => [...factsLines(r), ""])].join("\n");
  return { ok: true, text: cut(text.trimEnd(), FLOWS_LIMIT) };
}

/** Pure: the section a stage's first prompt gets: the first 40 lines of MAP.md and a line naming the tools. */
export function contextSection(name: string, mapMd: string, wiki?: { overview: string }): string {
  const lines = mapMd.split("\n");
  const head = lines.slice(0, PROMPT_LINES).join("\n").trimEnd();
  const more = lines.length > PROMPT_LINES ? "\n[the map goes on: context__overview]" : "";
  const first = wiki ? splitFront(wiki.overview).body.trim().split("\n").slice(0, OVERVIEW_PROMPT_LINES).join("\n").trimEnd() : "";
  const about = wiki ? `\n\nThe project has a wiki: context__wiki gives its index, or a page by its path.${first ? ` Its overview begins:\n\n${first}` : ""}` : "";
  return `## Project context\n\nThe project is \`${name}\`. Its map:\n\n${head}${more}${about}\n\nTools for more: ${contextToolNames().join(", ")}.`;
}
