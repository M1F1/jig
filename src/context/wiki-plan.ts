// Compiling the wiki (docs/specs/context-wiki.md, section 2): the page plan, what an update compiles, the
// generated factory, its prose and task, and when the subscription limit says to wait. Pure.
import { isBookkeepingPath, isDoc } from "./analysis.ts";
import type { RepoInsights } from "./insights.ts";
import { agentDocs, languages } from "./map.ts";
import type { ProjectMap } from "./render.ts";
import { INDEX, type Moved, PAGE_LIMIT, type PageKind, movedText } from "./wiki.ts";
import { type Reading, percent } from "@jig/contracts/limits.ts";

export const PARTS_PER_REPO = 8;
export const MAX_PAGES = 40;
export const LIMIT_CEILING = 0.8;
const DOC_SOURCES = 12;
const HOT_SOURCES = 8;

export type TreeFile = { path: string; bytes: number };
export type PlannedPage = { page: string; kind: PageKind; repo?: string; dir?: string; sources: string[] /* repo:path */; commands: string[]; title?: string; facts?: string[] /* a flow page: what flows.json says of it */ };

const CONTAINERS = new Set(["packages", "apps", "crates", "services", "libs", "src"]);
const NOT_PARTS = new Set(["test", "tests", "docs", "doc", "examples", "example", "spike", "bench", "benchmarks", "fixtures"]);

const isCode = (path: string) => !isDoc(path) && !isBookkeepingPath(path) && languages([path]).length > 0;

/** Pure: the part a code file belongs to: a package or module of a container directory, else its top directory. */
export function partOf(path: string): string | undefined {
  const dirs = path.split("/").slice(0, -1);
  const [top, next] = dirs;
  if (!top || top.startsWith(".") || NOT_PARTS.has(top.toLowerCase())) return undefined;
  return CONTAINERS.has(top) && next ? `${top}/${next}` : top;
}

/** Pure: a repo's parts: the directories with the most code files, up to 8. */
export function partsOf(files: string[]): { dir: string; files: number }[] {
  const per = files.filter(isCode).reduce((m, f) => {
    const part = partOf(f);
    return part ? m.set(part, (m.get(part) ?? 0) + 1) : m;
  }, new Map<string, number>());
  return [...per].map(([dir, n]) => ({ dir, files: n })).sort((a, b) => b.files - a.files || a.dir.localeCompare(b.dir)).slice(0, PARTS_PER_REPO);
}

/** Pure: a repo's decision logs: each `DECISIONS.md`, and `docs/adr/` and `docs/decisions/` as one log each. */
export function decisionLogs(files: string[]): { name: string; files: string[] }[] {
  const logs = files.reduce((m, f) => {
    const dir = /^docs\/(adr|decisions)\//.exec(f)?.[1];
    const name = dir ? dir : /(^|\/)decisions\.md$/i.test(f) ? f.replace(/\/?decisions\.md$/i, "").replaceAll("/", "-") : undefined;
    return name === undefined ? m : m.set(name, [...(m.get(name) ?? []), f]);
  }, new Map<string, string[]>());
  return [...logs].map(([name, fs]) => ({ name, files: fs.sort() })).sort((a, b) => a.name.localeCompare(b.name));
}

const uniq = (xs: string[]) => [...new Set(xs)];

/** Pure: the pages the map and the insights ask for, in order (overview, repos, parts, decisions), at most `max`. */
export function planPages(map: ProjectMap, insights: RepoInsights[], trees: Map<string, TreeFile[]>, max = MAX_PAGES, flowPages: PlannedPage[] = []): PlannedPage[] {
  const per = map.repos.map((r) => {
    const files = (trees.get(r.id) ?? []).map((f) => f.path);
    const own = insights.find((i) => i.id === r.id);
    const has = new Set(files);
    const at = (paths: string[]) => uniq(paths).filter((p) => has.has(p)).map((p) => `${r.id}:${p}`);
    const docs = [...agentDocs(files), ...files.filter((f) => /^readme(\.[a-z]+)?$/i.test(f)), ...files.filter((f) => /^docs?\//i.test(f) && isDoc(f)).slice(0, DOC_SOURCES)];
    const near = (dir?: string) => {
      const inside = (p: string) => dir === undefined || p.startsWith(`${dir}/`);
      return [
        ...(own?.hotspots ?? []).map((h) => h.path).filter(inside).slice(0, HOT_SOURCES),
        ...(own?.markers ?? []).map((m) => m.path).filter(inside).slice(0, HOT_SOURCES),
      ];
    };
    const commands = uniq(r.commands.map((c) => c.run));
    const page = (path: string, kind: PageKind, sources: string[], dir?: string): PlannedPage => ({ page: path, kind, repo: r.id, ...(dir ? { dir } : {}), sources: at(sources), commands });
    return {
      repo: page(`repos/${r.id}.md`, "repo", [...docs, ...r.archRules, ...r.manifests.map((m) => m.file), ...near()]),
      parts: partsOf(files).map((p) => page(`parts/${r.id}/${p.dir.replaceAll("/", "-")}.md`, "part", [...docs, ...near(p.dir)], p.dir)),
      decisions: decisionLogs(files).map((d) => page(`decisions/${[r.id, d.name].filter(Boolean).join("-")}.md`, "decision", d.files)),
    };
  });
  const overview: PlannedPage = {
    page: "overview.md",
    kind: "overview",
    sources: uniq(per.flatMap((p) => p.repo.sources.filter((s) => /:(readme(\.[a-z]+)?|AGENTS\.md|CLAUDE\.md)$/i.test(s)))),
    commands: [],
  };
  return [overview, ...per.map((p) => p.repo), ...flowPages, ...per.flatMap((p) => p.parts), ...per.flatMap((p) => p.decisions)].slice(0, max);
}

/** Pure: what compiling the plan would read: pages, distinct source files and their bytes. */
export function estimate(plan: PlannedPage[], trees: Map<string, TreeFile[]>) {
  const size = new Map([...trees].flatMap(([repo, fs]) => fs.map((f): [string, number] => [`${repo}:${f.path}`, f.bytes])));
  const sources = uniq(plan.flatMap((p) => p.sources));
  return { pages: plan.length, files: sources.length, bytes: sources.reduce((a, s) => a + (size.get(s) ?? 0), 0) };
}

export function renderPlan(plan: PlannedPage[], e: ReturnType<typeof estimate>): string {
  return [...plan.map((p) => `  ${p.page}  (${p.sources.length} source file(s))`), `${e.pages} page(s), ${e.files} source file(s), ${e.bytes} bytes`].join("\n");
}

/** Pure: the page a name given with `--only` means. */
export const pageName = (name: string) => (name.endsWith(".md") ? name : `${name}.md`).replace(/^(\.\/)?(wiki\/)?/, "");

export type Target = { page: string; why: "new" | "stale" | "asked"; moved: Moved[]; plan?: PlannedPage };

/**
 * Pure: the pages a run compiles. An update takes the stale pages and the planned ones that are missing; else the
 * whole plan. `only` limits either to the named pages (a full compile may name a page outside the plan).
 */
export function targets(plan: PlannedPage[], existing: string[], stale: { page: string; moved: Moved[] }[], o: { update?: boolean; only?: string[] } = {}): Target[] {
  const only = o.only?.length ? o.only.map(pageName) : undefined;
  const planned = new Map(plan.map((p) => [p.page, p]));
  const have = new Set(existing);
  const target = (page: string): Target => {
    const moved = stale.find((s) => s.page === page)?.moved ?? [];
    const why = !have.has(page) ? "new" : moved.length ? "stale" : "asked";
    return { page, why, moved, ...(planned.has(page) ? { plan: planned.get(page) } : {}) };
  };
  const all = o.update ? uniq([...stale.map((s) => s.page), ...plan.map((p) => p.page).filter((p) => !have.has(p))]) : (only ?? plan.map((p) => p.page));
  return all.filter((p) => !only || only.includes(p)).map(target);
}

/** Pure: the factory (as a plain object to write as YAML) of one compile: one stage, gated by the wiki lint. */
export function wikiFactory(o: { harness: string; model?: string; workspace: string; prose: string; scope?: string[] }) {
  const edit = o.scope ? [...o.scope, INDEX].map((p) => `wiki/${p}`) : ["wiki/**"];
  return {
    version: 1,
    slots: { quality: { wiki: { plugin: "wiki-lint", visibility: "agent", params: { workspace: o.workspace, ...(o.scope ? { scope: o.scope } : {}) } } } },
    // the repos' files as scanned: copies, linked into the worktree and never committed
    workspace: { link: [".sources"] },
    workflow: {
      compile: {
        harness: o.harness,
        ...(o.model ? { options: { model: o.model } } : {}),
        prose: o.prose,
        prompt: "{task}",
        allow_kinds: ["read", "search", "edit"],
        permissions: { edit: { allow: edit, deny: ["wiki/proposals/**", "wiki/.*"] } },
        gate: ["quality.wiki"],
        max_rounds: 3,
        timeout_s: 3600,
      },
    },
  };
}

/** Pure: the rules every compile gets: the layout, the pages' form and the citation rule. */
export function wikiProse(name: string, repos: string[], maxPages: number): string {
  return `# Wiki compile: project ${name}

You write and keep the wiki of this project: linked markdown pages under \`wiki/\`, for people and agents who join it.
Change files under \`wiki/\` only. You have no shell.

## What to read
- \`MAP.md\` and \`INSIGHTS.md\` here: the scan's map and insights (also \`map.json\`, \`insights.json\`).
- The repos (${repos.join(", ")}) as scanned, read only: \`.sources/<repo>/\`.
- \`.sources/<repo>.files\`: every file with its blob id and line count. \`.sources/<repo>.log\`: its commits and their messages.

## Layout
- \`wiki/index.md\`: every page, grouped, one line each, as a relative link. You maintain it.
- \`wiki/overview.md\`: the system in a page: what it does, the repos, how they relate, where to start.
- \`wiki/repos/<repo>.md\`: the repo's architecture: its parts, how a request or command flows through it, its rules, how to build and test it.
- \`wiki/parts/<repo>/<part>.md\`: one significant part.
- \`wiki/concepts/<slug>.md\`: the domain's terms and ideas.
- \`wiki/decisions/<slug>.md\`: why it is built this way, from decision logs, ADRs, commit messages and review comments. Split a long log into pages.
- \`wiki/guides/<slug>.md\`: where to start for a kind of change.
- \`wiki/flows/<slug>.md\` (kind \`flow\`): how one kind of data moves: a short text (what the data is, its shape, who produces it, where it ends), then a Mermaid \`sequenceDiagram\` (or \`flowchart\`) of the steps, and the failure paths (retries, errors returned, dead letters) where the code has them. \`flows.json\` here holds the extracted facts (entry points, sinks, settings, contracts, the system's edges): start from them. Every message or edge in a diagram is followed by a line of its own, \`%% [repo:path:line]\`, citing the line that makes the call; an edge that is not in the facts needs that citation most.
Propose concept and guide pages yourself; keep the wiki to at most ${maxPages} pages.

## Every page but index.md
Starts with front matter:

\`\`\`yaml
---
title: A short title
kind: concept            # overview | repo | part | concept | decision | guide | flow
sources:                 # what the page was written from
  - {repo: <repo>, path: <path>, blob: <blob id from .sources/<repo>.files>}
  - {repo: <repo>, commit: <hash>}
updated: <today, YYYY-MM-DD>
---
\`\`\`

## Rules
- A claim that comes from a source cites it inline as \`[repo:path:line]\` or \`[repo@commit]\` (not inside backticks).
- Every section (a \`##\` heading and what follows it) has at least one citation.
- Pages link to each other with relative markdown links. Link each page from another one, not only from the index.
- A page is at most ${PAGE_LIMIT / 1024} KB. Write what you read in the sources; do not guess.

A lint checks all of this when you finish; its findings come back to you.
`;
}

const WHY = { new: "new: write it", stale: "stale: rewrite what its sources changed, and set `updated`", asked: "rewrite" };

/** Pure: the task of one compile: the pages, what to read for each, and for a stale one what changed. */
export function wikiTask(list: Target[], o: { diffs?: Map<string, string>; fold?: string } = {}): string {
  const pages = list.map((t) => {
    const lines = [
      `### wiki/${t.page} (${WHY[t.why]})`,
      ...(t.plan?.dir ? [`The directory ${t.plan.repo}:${t.plan.dir}.`] : []),
      ...(t.plan?.kind === "flow" ? [`A flow page (kind: flow)${t.plan.title ? `: ${t.plan.title}` : ""}.`, ...(t.plan.facts?.length ? [`Facts from flows.json (an edge that is not among them needs a citation to the line that makes the call):\n${t.plan.facts.map((f) => `- ${f}`).join("\n")}`] : [])] : []),
      ...(t.moved.length ? [`Moved: ${movedText(t.moved)}`] : []),
      ...(t.plan?.sources.length ? [`Read first: ${t.plan.sources.join(", ")}`] : []),
      ...(t.plan?.kind === "repo" && t.plan.commands.length ? [`Commands: ${t.plan.commands.slice(0, 20).map((c) => `\`${c}\``).join(", ")}`] : []),
      ...(o.diffs?.get(t.page) ? [`What changed in its sources:\n\n\`\`\`diff\n${o.diffs.get(t.page)}\n\`\`\``] : []),
    ];
    return lines.join("\n");
  });
  const head = o.fold
    ? `A section "${o.fold}" was added to the page below. Rewrite the page so that it is folded into the rest, keeping its claims and citations.`
    : "Compile these pages of the wiki, and keep wiki/index.md in step.";
  return [head, ...pages].join("\n\n");
}

/** Pure: why not to start now: the harness's five-hour window is above 80% and has not reset since the reading. */
export function limitRefusal(readings: Reading[], harness: string, now: number): string | undefined {
  const w = readings.find((r) => r.harness === harness.split("@")[0])?.windows.find((x) => x.name === "five_hour");
  return w && w.utilization > LIMIT_CEILING && (w.resets_at === undefined || w.resets_at > now)
    ? `the five-hour limit of ${harness} is at ${percent(w.utilization)} (above ${percent(LIMIT_CEILING)}): wait for its reset, or use --force`
    : undefined;
}
