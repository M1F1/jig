// The project wiki's pages (docs/specs/context-wiki.md): front matter, citations and links, the lint,
// staleness from blobs, and the proposals agents file. Pure: the kernel (wiki-run.ts) reads the files and git.
import { posix } from "node:path";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { mermaidBlocks, parseMermaid } from "./mermaid.ts";

export const KINDS_OF_PAGE = ["overview", "repo", "part", "concept", "decision", "guide", "flow"] as const;
export type PageKind = (typeof KINDS_OF_PAGE)[number];
export const PAGE_LIMIT = 30 * 1024; // bytes
export const INDEX = "index.md";
export const PROPOSAL_LIMIT = 10 * 1024; // bytes of a proposal's text

const Source = z.union([
  z.object({ repo: z.string().min(1), path: z.string().min(1), blob: z.string().optional() }),
  z.object({ repo: z.string().min(1), commit: z.string().regex(/^[0-9a-f]{7,40}$/) }),
]);
export type Source = z.infer<typeof Source>;

const FrontMatter = z.object({
  title: z.string().min(1),
  kind: z.enum(KINDS_OF_PAGE),
  sources: z.array(Source).min(1),
  updated: z.string().optional(),
});
export type FrontMatter = z.infer<typeof FrontMatter>;

export type Page = { path: string /* relative to wiki/ */; text: string };

const FRONT = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/** Pure: a text's YAML front matter (every scalar a string) and what follows it; no data without front matter. */
export function splitFront(text: string): { data?: unknown; body: string } {
  const m = FRONT.exec(text);
  if (!m) return { body: text };
  try {
    return { data: parse(m[1], { schema: "failsafe" }), body: text.slice(m[0].length) };
  } catch {
    return { body: text.slice(m[0].length) };
  }
}

/** Pure: a page's front matter, or what is wrong with it. */
export function parsePage(text: string): { front?: FrontMatter; body: string; problems: string[] } {
  const { data, body } = splitFront(text);
  if (data === undefined || data === null || typeof data !== "object") return { body, problems: ["no front matter"] };
  const r = FrontMatter.safeParse(data);
  if (r.success) return { front: r.data, body, problems: [] };
  const d = data as { kind?: unknown; sources?: unknown };
  return {
    body,
    problems: [
      ...new Set(
        r.error.issues.map((i) => {
          const at = String(i.path[0] ?? "");
          if (at === "kind") return `unknown kind ${String(d.kind ?? "(none)")} (${KINDS_OF_PAGE.join(", ")})`;
          if (at === "sources" && (!Array.isArray(d.sources) || !d.sources.length)) return "no sources";
          return `front matter ${i.path.join(".") || "(root)"}: ${i.message}`;
        }),
      ),
    ],
  };
}

export const renderPage = (front: FrontMatter, body: string) => `---\n${stringify(front, { lineWidth: 0 })}---\n${body}`;

/** Pure: a text without fenced code blocks and inline code: what is in them is an example, not a claim. */
export function prose(text: string): string {
  let fence: string | undefined;
  return text
    .split("\n")
    .map((line) => {
      const mark = /^\s*(```|~~~)/.exec(line)?.[1];
      if (fence) {
        if (mark === fence) fence = undefined;
        return "";
      }
      if (mark) {
        fence = mark;
        return "";
      }
      return line.replace(/`[^`]*`/g, "``");
    })
    .join("\n");
}

export type Citation = { repo: string; path: string; line: number; end?: number } | { repo: string; commit: string };

/** Pure: the citations of a text: `[repo:path:line]` (or `line-line`) and `[repo@commit]`. */
export function citationsOf(text: string): Citation[] {
  return [...prose(text).matchAll(/\[([a-z][a-z0-9_-]*)(?::([^\]\s]+?):(\d+)(?:-(\d+))?|@([0-9a-f]{7,40}))\](?!\()/g)].map((m): Citation =>
    m[5] ? { repo: m[1], commit: m[5] } : { repo: m[1], path: m[2], line: Number(m[3]), ...(m[4] ? { end: Number(m[4]) } : {}) },
  );
}

/** Pure: the citations in the `%%` comments of a text's Mermaid diagrams (`prose` leaves code out, and a diagram is code). */
export const blockCitations = (text: string): Citation[] =>
  mermaidBlocks(text).flatMap((b) => citationsOf(b.text.split("\n").filter((l) => l.trim().startsWith("%%")).join("\n")));

/** Pure: every citation of a text: in the prose and in its diagrams. */
export const allCitations = (text: string): Citation[] => [...citationsOf(text), ...blockCitations(text)];

export const citationText = (c: Citation) => ("commit" in c ? `[${c.repo}@${c.commit}]` : `[${c.repo}:${c.path}:${c.line}${c.end ? `-${c.end}` : ""}]`);

/** Pure: the relative links of a page, as paths from wiki/ (anchors cut; web and mail links left out). */
export function linksOf(page: string, text: string): { href: string; target: string }[] {
  return [...prose(text).matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)].flatMap((m) => {
    const href = m[1];
    const file = href.split("#")[0];
    if (!file || /^[a-z][a-z0-9+.-]*:/i.test(href)) return [];
    return [{ href, target: file.startsWith("/") ? file : posix.normalize(posix.join(posix.dirname(page), file)) }];
  });
}

/** Pure: the `##` sections of a body: the heading and what follows it, up to the next one (headings in code do not count). */
export function sectionsOf(body: string): { heading: string; text: string }[] {
  const bare = prose(body).split("\n");
  const lines = body.split("\n");
  const starts = bare.flatMap((l, i) => (/^## /.test(l) ? [i] : []));
  return starts.map((at, n) => ({ heading: lines[at].slice(3).trim(), text: lines.slice(at, starts[n + 1] ?? lines.length).join("\n") }));
}

/** What the lint and the staleness know of a repo at its scanned commit. */
export type RepoFacts = {
  files: Map<string, string>; // path → blob
  lines: Map<string, number>; // path → line count, of the cited files
  texts?: Map<string, string[]>; // path → its lines, of the cited files (a flow page's citations are checked against them)
  commits: Set<string>; // the cited commits that exist
};
export type Repos = Map<string, RepoFacts>;

export type Moved = { repo: string; path: string; why: "changed" | "gone" | "no blob" };

/** Pure: which sources of a page moved: a blob that differs from the file's at the scanned commit, or a file that is gone. */
export function movedSources(sources: Source[], repos: Repos): Moved[] {
  return sources.flatMap((s): Moved[] => {
    if (!("path" in s)) return [];
    const now = repos.get(s.repo)?.files.get(s.path);
    const why = now === undefined ? "gone" : s.blob === undefined ? "no blob" : now.startsWith(s.blob) ? undefined : "changed";
    return why ? [{ repo: s.repo, path: s.path, why }] : [];
  });
}

export const movedText = (m: Moved[]) => m.map((x) => `${x.repo}:${x.path} (${x.why})`).join(", ");

/** Pure: the stale pages, with what moved. */
export const stalePages = (pages: Page[], repos: Repos) =>
  pages.flatMap((p) => {
    const front = p.path === INDEX ? undefined : parsePage(p.text).front;
    const moved = front ? movedSources(front.sources, repos) : [];
    return moved.length ? [{ page: p.path, moved }] : [];
  });

export type Finding = { page: string; message: string };
export type Lint = { errors: Finding[]; warnings: Finding[] };

function sourceProblems(sources: Source[], repos: Repos): string[] {
  return sources.flatMap((s) => {
    const r = repos.get(s.repo);
    if (!r) return [`source repo ${s.repo} is not in the project`];
    if ("path" in s) return r.files.has(s.path) ? [] : [`source ${s.repo}:${s.path} does not exist at the scanned commit`];
    return r.commits.has(s.commit) ? [] : [`source ${s.repo}@${s.commit}: no such commit`];
  });
}

function citationProblems(text: string, repos: Repos): string[] {
  return citationsOf(text).flatMap((c) => {
    const bad = (why: string) => [`citation ${citationText(c)}: ${why}`];
    const r = repos.get(c.repo);
    if (!r) return bad("no such repo");
    if ("commit" in c) return r.commits.has(c.commit) ? [] : bad("no such commit");
    if (!r.files.has(c.path)) return bad("no such path at the scanned commit");
    const lines = r.lines.get(c.path) ?? 0;
    return c.line >= 1 && (c.end ?? c.line) >= c.line && (c.end ?? c.line) <= lines ? [] : bad(`the file has ${lines} line(s)`);
  });
}

const WORD = /[A-Za-z_][A-Za-z0-9_]{2,}/g;

/** Pure: a flow page's diagrams: what does not parse, each message or edge without a citation, and (as warnings) cited lines that no longer hold the call. */
function flowProblems(body: string, repos: Repos): { errors: string[]; warnings: string[] } {
  const blocks = mermaidBlocks(body);
  const errors: string[] = blocks.length ? [] : ["a flow page needs a Mermaid diagram (a sequenceDiagram or a flowchart)"];
  const warnings: string[] = [];
  for (const b of blocks) {
    const parsed = parseMermaid(b.text);
    for (const p of parsed.problems) errors.push(`diagram at line ${b.start + p.line - 1} does not parse: ${p.message}`);
    for (const st of parsed.statements) {
      const at = `diagram at line ${b.start + st.line - 1}`;
      const cites = st.cite ? citationsOf(st.cite) : [];
      if (!cites.length) {
        errors.push(`${at}: "${st.text.slice(0, 60)}" has no citation comment (a line %% [repo:path:line] right after it)`);
        continue;
      }
      errors.push(...citationProblems(st.cite!, repos).map((m) => `${at}: ${m}`));
      const words = [...new Set(st.text.toLowerCase().match(WORD) ?? [])];
      const stale = cites.filter((c) => {
        if ("commit" in c || !words.length) return false;
        const seen = repos.get(c.repo)?.texts?.get(c.path)?.slice(c.line - 1, c.end ?? c.line).join("\n").toLowerCase();
        return seen !== undefined && !words.some((w) => seen.includes(w));
      });
      for (const c of stale) warnings.push(`${at}: ${citationText(c)} no longer holds "${st.text.slice(0, 40)}": did the code move? re-cite`);
    }
  }
  return { errors, warnings };
}

/**
 * Pure: the wiki's lint. `index.md` is the list of pages, not a page: it needs no front matter and no citations.
 * With `scope` (the pages a run may write), what moved under a stale page outside it only warns.
 */
export function lintWiki(pages: Page[], repos: Repos, planned: string[] = [], scope?: string[]): Lint {
  const index = pages.find((p) => p.path === INDEX);
  const content = pages.filter((p) => p.path !== INDEX);
  const have = new Set(pages.map((p) => p.path));
  const listed = new Set(index ? linksOf(INDEX, index.text).map((l) => l.target) : []);
  const linked = new Set(content.flatMap((p) => linksOf(p.path, p.text).flatMap((l) => (l.target === p.path ? [] : [l.target]))));
  const stale = stalePages(content, repos);
  const errors: Finding[] = index ? [] : [{ page: INDEX, message: "the wiki has no index.md" }];
  const warnings: Finding[] = stale.map((s) => ({ page: s.page, message: `stale: ${movedText(s.moved)}` }));
  for (const p of content) {
    const { front, body, problems } = parsePage(p.text);
    const err = (message: string) => errors.push({ page: p.path, message });
    problems.forEach(err);
    const outside = scope && !scope.includes(p.path) && stale.some((s) => s.page === p.path);
    const flow = front?.kind === "flow" || p.path.startsWith("flows/") ? flowProblems(body, repos) : undefined;
    flow?.errors.forEach(err);
    flow?.warnings.forEach((message) => warnings.push({ page: p.path, message }));
    const moved = [...(front ? sourceProblems(front.sources, repos) : []), ...citationProblems(body, repos)];
    for (const message of new Set(moved)) (outside ? warnings : errors).push({ page: p.path, message });
    sectionsOf(body).filter((s) => !allCitations(s.text).length).forEach((s) => err(`section "${s.heading}" has no citation`));
    linksOf(p.path, p.text).filter((l) => !have.has(l.target)).forEach((l) => err(`dead link ${l.href}`));
    if (!listed.has(p.path)) err("not in index.md");
    if (Buffer.byteLength(p.text, "utf8") > PAGE_LIMIT) err(`over ${PAGE_LIMIT / 1024} KB`);
    if (p.path !== "overview.md" && !linked.has(p.path)) warnings.push({ page: p.path, message: "orphan: no other page links to it" });
  }
  if (index) linksOf(INDEX, index.text).filter((l) => !have.has(l.target)).forEach((l) => errors.push({ page: INDEX, message: `entry ${l.href} has no page` }));
  planned.filter((p) => !have.has(p)).forEach((p) => warnings.push({ page: p, message: "planned, and missing" }));
  return { errors, warnings };
}

export const findingText = (f: Finding) => `${f.page}: ${f.message}`;

// ---------- proposals (section 5) ----------

const PAGE_PATH = /^(overview\.md|(repos|concepts|decisions|guides|flows)\/[A-Za-z0-9][A-Za-z0-9._-]*\.md|parts\/[a-z][a-z0-9_-]*\/[A-Za-z0-9][A-Za-z0-9._-]*\.md)$/;
export const validPagePath = (path: string) => PAGE_PATH.test(path);

/** Pure: the kind of a page by where it lies. */
export function kindOfPath(path: string): PageKind {
  const dirs: Record<string, PageKind> = { repos: "repo", parts: "part", concepts: "concept", decisions: "decision", guides: "guide", flows: "flow" };
  return dirs[path.split("/")[0]] ?? "overview";
}

export type Proposal = { id: string; page: string; title: string; text: string; sources: Source[]; run: string; stage: string; created: string };

const ProposalFront = z.object({ page: z.string().refine(validPagePath), title: z.string().min(1), sources: z.array(Source).min(1), run: z.string(), stage: z.string(), created: z.string() });

/** Pure: the arguments of `context__wiki_propose` → a proposal, or what is wrong with them. */
export function makeProposal(args: unknown, repos: string[], meta: { id: string; run: string; stage: string; created: string }): { proposal?: Proposal; problems: string[] } {
  const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  const sources = z.array(Source).min(1).safeParse(a.sources);
  const title = typeof a.title === "string" ? a.title.trim().replace(/\s+/g, " ") : "";
  const text = typeof a.text === "string" ? a.text.trim() : "";
  const page = typeof a.page === "string" ? a.page : "";
  const problems = [
    ...(validPagePath(page) ? [] : ["page must be a wiki page path such as concepts/<slug>.md, guides/<slug>.md or repos/<repo>.md"]),
    ...(title && title.length <= 200 ? [] : ["title must be a short line"]),
    ...(text && Buffer.byteLength(text) <= PROPOSAL_LIMIT ? [] : [`text must be 1 to ${PROPOSAL_LIMIT} bytes`]),
    ...(sources.success ? sources.data.filter((s) => !repos.includes(s.repo)).map((s) => `source repo ${s.repo} is not one of: ${repos.join(", ")}`) : ["sources must be a list of {repo, path} or {repo, commit}"]),
  ];
  return problems.length || !sources.success ? { problems } : { proposal: { ...meta, page, title, text, sources: sources.data }, problems: [] };
}

export const renderProposal = ({ id, text, ...front }: Proposal) => `---\n${stringify(front, { lineWidth: 0 })}---\n${text}\n`;

export function parseProposal(id: string, file: string): Proposal | undefined {
  const { data, body } = splitFront(file);
  const r = ProposalFront.safeParse(data);
  return r.success ? { id, ...r.data, text: body.trim() } : undefined;
}

const sourceKey = (s: Source) => ("path" in s ? `${s.repo}:${s.path}` : `${s.repo}@${s.commit}`);

/** Pure: a proposal as a section. Its own headings go a level down, and it cites its sources when its text cites nothing. */
export function proposalSection(p: Proposal): string {
  const text = p.text.replace(/^#{1,2} /gm, "### ");
  const cited = citationsOf(text).length ? "" : `\n\nSources: ${p.sources.map((s) => citationText("path" in s ? { repo: s.repo, path: s.path, line: 1 } : s)).join(" ")}`;
  return `## ${p.title}\n\n${text}${cited}\n`;
}

/**
 * Pure: a page with a proposal added (a new page without `text`). A source the page had keeps its blob, so that
 * a stale page stays stale; a new one gets the blob of the scanned commit.
 */
export function addProposal(text: string | undefined, p: Proposal, repos: Repos, date: string): { text: string } | { problem: string } {
  const old = text === undefined ? undefined : parsePage(text);
  if (old && !old.front) return { problem: `${p.page}: ${old.problems.join("; ")}` };
  const had = old?.front?.sources ?? [];
  const keys = new Set(had.map(sourceKey));
  const added = p.sources
    .filter((s) => !keys.has(sourceKey(s)))
    .map((s): Source => {
      const blob = "path" in s ? repos.get(s.repo)?.files.get(s.path) : undefined;
      return "path" in s ? { repo: s.repo, path: s.path, ...(blob ? { blob } : {}) } : s;
    });
  const front: FrontMatter = { ...(old?.front ?? { title: p.title, kind: kindOfPath(p.page) }), sources: [...had, ...added], updated: date };
  const body = old ? `${old.body.trimEnd()}\n\n` : `\n# ${front.title}\n\n`;
  return { text: renderPage(front, `${body}${proposalSection(p)}`) };
}

/** Pure: index.md with a line for a page, when it has none. */
export function withIndexEntry(index: string | undefined, page: string, title: string): string {
  const text = index ?? "# Index\n";
  return linksOf(INDEX, text).some((l) => l.target === page) ? text : `${text.trimEnd()}\n\n- [${title.replace(/[[\]]/g, "")}](${page})\n`;
}

/** Pure: a page with the blobs of its sources as at the scanned commits, and `updated`. Unchanged without front matter. */
export function stampPage(text: string, repos: Repos, date: string): string {
  const { front, body } = parsePage(text);
  if (!front) return text;
  const sources = front.sources.map((s): Source => {
    const blob = "path" in s ? repos.get(s.repo)?.files.get(s.path) : undefined;
    return "path" in s && blob ? { repo: s.repo, path: s.path, blob } : s;
  });
  return renderPage({ ...front, sources, updated: date }, body);
}
