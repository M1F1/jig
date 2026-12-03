// The wiki's kernel (docs/specs/context-wiki.md): the lint and status of a project's wiki, the copies of the
// repos a compile reads, merging its branch into the workspace, and the proposals. The repos are only read.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import type { Project } from "./project.ts";
import { gitOut } from "./scan-run.ts";
import { INDEX, type Lint, type Moved, type Page, type Proposal, addProposal, lintWiki, parsePage, parseProposal, stalePages, stampPage, withIndexEntry } from "./wiki.ts";
import { MAX_PAGES, type PlannedPage, type Target, type TreeFile, planPages, targets, wikiFactory, wikiProse, wikiTask } from "./wiki-plan.ts";
import { type Tree, lineCount, readPages, repoFacts, treesOf, wikiDir, wikiPages } from "./wiki-read.ts";
import { readProject, show, writeMapMd, wsGit } from "./workspace-run.ts";
import { planFlowPages } from "./flows-plan.ts";
import { readFlows } from "./flows-run.ts";

const proposalsDir = (dir: string) => join(wikiDir(dir), "proposals");
const IGNORED = [".sources/", "wiki/.factory.yaml", "wiki/.prose.md"];
const DIFF_PER_FILE = 4000;
const DIFF_PER_PAGE = 12_000;
const COPY_LIMIT = 1 << 20;
const LOG_COMMITS = 1000;

const today = () => new Date().toISOString().slice(0, 10);

/** Edge: the plan of a project's wiki, with the files it is made from. */
export function wikiPlan(dir: string, max = MAX_PAGES): { plan: PlannedPage[]; trees: Map<string, TreeFile[]> } {
  const project = readProject(dir);
  const { stored } = show(dir);
  const trees = new Map([...treesOf(project)].map(([id, t]) => [id, t.tree.map((f) => ({ path: f.path, bytes: f.bytes }))]));
  const flows = readFlows(dir);
  return { plan: planPages(stored.map, stored.insights, trees, max, flows ? planFlowPages(flows, trees) : []), trees };
}

/** Edge: the lint of the wiki in `wikiAt` (the workspace, or a worktree of it) against the repos of the workspace `dir`. */
export function lintAt(dir: string, wikiAt: string = dir, scope?: string[]): Lint {
  const pages = readPages(wikiAt);
  return lintWiki(pages, repoFacts(readProject(dir), pages), wikiPlan(dir).plan.map((p) => p.page), scope);
}

export type WikiStatus = {
  pages: { page: string; stale: boolean; moved: Moved[] }[];
  missing: string[];
  proposals: { id: string; page: string; title: string }[];
  compiled?: { at: string; run: string };
};

/** Edge: `jig context wiki status`. */
export function wikiStatus(dir: string): WikiStatus {
  const pages = wikiPages(dir, readProject(dir)).filter((p) => p.path !== INDEX);
  const have = new Set(pages.map((p) => p.path));
  const log = wsGit(dir, ["log", "-1", "--grep=^Jig-Run: ", "--format=%cI%n%B"]).stdout ?? "";
  const run = /^Jig-Run: (\S+)$/m.exec(log)?.[1];
  return {
    pages: pages.map((p) => ({ page: p.path, stale: p.moved.length > 0, moved: p.moved })),
    missing: wikiPlan(dir).plan.map((p) => p.page).filter((p) => !have.has(p)),
    proposals: listProposals(dir).map((p) => ({ id: p.id, page: p.page, title: p.title })),
    ...(run ? { compiled: { at: log.split("\n")[0], run } } : {}),
  };
}

/** Edge: commit some paths of the workspace; nothing when they did not change. */
function commit(dir: string, paths: string[], message: string) {
  wsGit(dir, ["add", "-A", "--", ...paths]);
  if (wsGit(dir, ["diff", "--cached", "--quiet", "--", ...paths]).status === 0) return;
  const c = wsGit(dir, ["commit", "-q", "-m", message, "--", ...paths]);
  if (c.status !== 0) throw new Error(`could not commit the workspace: ${c.stderr.trim()}`);
}

/** Edge: the regular files of a repo's tree, written under `to`. Links are left out: none can lead back to a repo. */
function copyTree(repo: string, tree: Tree, to: string): Map<string, number> {
  const files = tree.filter((f) => (f.mode === "100644" || f.mode === "100755") && f.bytes <= COPY_LIMIT);
  const r = spawnSync("git", ["-C", repo, "cat-file", "--batch"], { input: files.map((f) => `${f.blob}\n`).join(""), maxBuffer: 1 << 29 });
  if (r.status !== 0) throw new Error(`could not read the files of ${repo}`);
  const out = r.stdout;
  const lines = new Map<string, number>();
  let at = 0;
  for (const f of files) {
    const start = out.indexOf("\n", at) + 1;
    const size = Number(out.subarray(at, start - 1).toString().split(" ")[2]);
    const content = out.subarray(start, start + size);
    at = start + size + 1;
    mkdirSync(dirname(join(to, f.path)), { recursive: true });
    writeFileSync(join(to, f.path), content);
    lines.set(f.path, content.includes(0) ? 0 : lineCount(content.toString("utf8")));
  }
  return lines;
}

/** Edge: `.sources/` of the workspace: each repo as scanned, with its files' blobs and its commit messages. */
function writeSources(dir: string, project: Project) {
  const root = join(dir, ".sources");
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  for (const [id, { repo, tree }] of treesOf(project)) {
    mkdirSync(join(root, id));
    const lines = copyTree(repo.path, tree, join(root, id));
    writeFileSync(join(root, `${id}.files`), tree.map((f) => `${f.blob} ${lines.get(f.path) ?? "-"} ${f.path}`).join("\n"));
    writeFileSync(join(root, `${id}.log`), gitOut(repo.path, ["log", `--max-count=${LOG_COMMITS}`, "--date=short", "--format=%h %ad %s%n%b", repo.commit ?? "HEAD"]) ?? "");
  }
}

/** Edge: for a stale page, how its sources changed since the blobs it was written from. */
function diffsOf(project: Project, pages: Page[], list: Target[]): Map<string, string> {
  const facts = repoFacts(project, pages);
  return new Map(
    list.filter((t) => t.why === "stale").map((t): [string, string] => {
      const front = parsePage(pages.find((p) => p.path === t.page)!.text).front!;
      const diffs = front.sources.flatMap((s) => {
        if (!("path" in s) || !s.blob || !t.moved.some((m) => m.repo === s.repo && m.path === s.path)) return [];
        const repo = project.repos.find((r) => r.id === s.repo);
        const now = facts.get(s.repo)?.files.get(s.path);
        if (!repo || !now) return [`${s.repo}:${s.path} is gone`];
        const d = gitOut(repo.path, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", s.blob, now]);
        return [`--- ${s.repo}:${s.path}\n${d === undefined ? "(the old content is gone)" : d.slice(d.indexOf("@@")).slice(0, DIFF_PER_FILE)}`];
      });
      return [t.page, diffs.join("\n").slice(0, DIFF_PER_PAGE)];
    }),
  );
}

export type CompileOptions = { harness?: string; model?: string; update?: boolean; only?: string[]; maxPages?: number; fold?: string };
export type Compile = { factory: string; task: string; targets: Target[] };

/**
 * Edge: ready a compile: the copies of the repos, the factory and its prose in the workspace, and the task.
 * Nothing when there is no page to compile.
 */
export function prepareCompile(dir: string, o: CompileOptions = {}): Compile | undefined {
  const project = readProject(dir);
  const pages = readPages(dir);
  const max = o.maxPages ?? MAX_PAGES;
  const stale = stalePages(pages, repoFacts(project, pages));
  const list = targets(wikiPlan(dir, max).plan, pages.map((p) => p.path), stale, { update: o.update, only: o.only });
  if (!list.length) return undefined;
  const ignore = join(dir, ".gitignore");
  const had = existsSync(ignore) ? readFileSync(ignore, "utf8").split("\n").filter(Boolean) : [];
  writeFileSync(ignore, `${[...new Set([...had, ...IGNORED])].join("\n")}\n`);
  commit(dir, [".gitignore"], "workspace: ignore the compile's files");
  writeSources(dir, project);
  mkdirSync(wikiDir(dir), { recursive: true });
  const scope = o.update || o.only?.length ? list.map((t) => t.page) : undefined;
  const factory = join(wikiDir(dir), ".factory.yaml");
  writeFileSync(join(wikiDir(dir), ".prose.md"), wikiProse(project.name, project.repos.map((r) => r.id), max));
  writeFileSync(factory, stringify(wikiFactory({ harness: o.harness ?? "claude", model: o.model, workspace: dir, prose: ".prose.md", scope })));
  return { factory, task: wikiTask(list, { diffs: diffsOf(project, pages, list), fold: o.fold }), targets: list };
}

export type Merged = { added: string[]; changed: string[] };

/**
 * Edge: merge a passed compile's branch into the workspace, as a `wiki:` commit. The pages it wrote get the blobs
 * of the scanned commits first. A branch that changed anything but pages is refused.
 */
export function mergeCompile(dir: string, run: string, branch: string, worktree: string): Merged {
  const base = wsGit(dir, ["merge-base", "HEAD", branch]).stdout.trim();
  const changedSince = (filter: string) =>
    (wsGit(dir, ["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", `--diff-filter=${filter}`, base, branch]).stdout ?? "").split("\n").filter(Boolean);
  const all = changedSince("AMDT");
  const outside = all.filter((f) => !f.startsWith("wiki/") || f.startsWith("wiki/proposals/") || !f.endsWith(".md"));
  if (outside.length) throw new Error(`the compile changed files that are no wiki pages (${outside.slice(0, 5).join(", ")}): nothing is merged; its branch is ${branch}`);
  const added = changedSince("A").map((f) => f.slice("wiki/".length));
  const changed = changedSince("MDT").map((f) => f.slice("wiki/".length));
  if (!all.length) return { added, changed };

  const written = readPages(worktree).filter((p) => p.path !== INDEX && [...added, ...changed].includes(p.path));
  const facts = repoFacts(readProject(dir), written);
  written.forEach((p) => writeFileSync(join(wikiDir(worktree), p.path), stampPage(p.text, facts, today())));
  commit(worktree, ["wiki"], "jig: wiki blobs");

  const what = [...(added.length ? [`added ${added.join(", ")}`] : []), ...(changed.length ? [`changed ${changed.join(", ")}`] : [])].join("; ");
  const m = wsGit(dir, ["merge", "--no-ff", "-q", "-m", `wiki: ${what}`, "-m", `Jig-Run: ${run}`, branch]);
  if (m.status !== 0) {
    wsGit(dir, ["merge", "--abort"]);
    throw new Error(`could not merge ${branch} into the workspace: ${(m.stderr || m.stdout).trim()}`);
  }
  // MAP.md links the flow pages
  if ([...added, ...changed].some((f) => f.startsWith("flows/"))) {
    writeMapMd(dir);
    commit(dir, ["MAP.md"], "map: flow pages");
  }
  return { added, changed };
}

// ---------- proposals ----------

/** Edge: the proposals waiting, oldest first. */
export function listProposals(dir: string): Proposal[] {
  const root = proposalsDir(dir);
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .flatMap((f) => parseProposal(f.slice(0, -3), readFileSync(join(root, f), "utf8")) ?? []);
}

/** Edge: move the proposals a session's proxy wrote in `from` into the workspace, and commit them. */
export function fileProposals(dir: string, from: string): string[] {
  if (!existsSync(from)) return [];
  const files = readdirSync(from).filter((f) => /^p[a-z0-9]+\.md$/.test(f));
  if (!files.length) return [];
  mkdirSync(proposalsDir(dir), { recursive: true });
  files.forEach((f) => {
    writeFileSync(join(proposalsDir(dir), f), readFileSync(join(from, f)));
    rmSync(join(from, f));
  });
  const ids = files.map((f) => f.slice(0, -3));
  commit(dir, files.map((f) => `wiki/proposals/${f}`), `proposals: ${ids.join(", ")}`);
  return ids;
}

function proposal(dir: string, id: string): Proposal {
  const p = listProposals(dir).find((x) => x.id === id);
  if (!p) throw new Error(`no proposal ${id} (jig context wiki proposals <name>)`);
  return p;
}

/** Edge: add a proposal to its page (or make the page), delete it and commit. */
export function acceptProposal(dir: string, id: string): Proposal {
  const p = proposal(dir, id);
  const pages = readPages(dir);
  const next = addProposal(pages.find((x) => x.path === p.page)?.text, p, repoFacts(readProject(dir), pages), today());
  if ("problem" in next) throw new Error(next.problem);
  const file = join(wikiDir(dir), p.page);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, next.text);
  writeFileSync(join(wikiDir(dir), INDEX), withIndexEntry(pages.find((x) => x.path === INDEX)?.text, p.page, p.title));
  rmSync(join(proposalsDir(dir), `${id}.md`));
  commit(dir, [`wiki/${p.page}`, `wiki/${INDEX}`, `wiki/proposals/${id}.md`], `proposal accepted: ${id} into ${p.page}`);
  return p;
}

/** Edge: delete a proposal and commit. */
export function rejectProposal(dir: string, id: string): Proposal {
  const p = proposal(dir, id);
  rmSync(join(proposalsDir(dir), `${id}.md`));
  commit(dir, [`wiki/proposals/${id}.md`], `proposal rejected: ${id}`);
  return p;
}
