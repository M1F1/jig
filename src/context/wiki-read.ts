// Reading the wiki's pages and what they cite (docs/specs/context-wiki.md): the workspace's markdown, and the
// repos' blobs at their scanned commits. The repos are only read.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Project } from "./project.ts";
import { gitOut } from "./scan-run.ts";
import { type Page, type Repos, allCitations, parsePage, stalePages } from "./wiki.ts";

export const wikiDir = (dir: string) => join(dir, "wiki");

/** Edge: the wiki's pages (proposals and dot files are not pages). */
export function readPages(dir: string): Page[] {
  const root = wikiDir(dir);
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => join(e.parentPath, e.name).slice(root.length + 1))
    .filter((p) => !p.startsWith("proposals/") && !p.split("/").some((s) => s.startsWith(".")))
    .sort()
    .map((path) => ({ path, text: readFileSync(join(root, path), "utf8") }));
}

export type Tree = { path: string; blob: string; bytes: number; mode: string }[];

/** Edge: the files of a commit's tree. */
export const treeOf = (repo: string, commit: string): Tree =>
  (gitOut(repo, ["ls-tree", "-r", "-l", "-z", "--full-tree", commit]) ?? "").split("\0").flatMap((e) => {
    const m = /^(\d+) blob ([0-9a-f]+) +(\d+)\t(.+)$/s.exec(e);
    return m ? [{ mode: m[1], blob: m[2], bytes: Number(m[3]), path: m[4] }] : [];
  });

export const treesOf = (project: Project) => new Map(project.repos.map((r) => [r.id, { repo: r, tree: treeOf(r.path, r.commit ?? "HEAD") }]));

export const lineCount = (text: string) => (text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0));

/** Edge: what the lint and the staleness need of the repos: blobs at the scanned commits, and what the pages cite. */
export function repoFacts(project: Project, pages: Page[]): Repos {
  const cites = pages.flatMap((p) => allCitations(p.text));
  const commits = [
    ...cites.flatMap((c) => ("commit" in c ? [c] : [])),
    ...pages.flatMap((p) => parsePage(p.text).front?.sources.flatMap((s) => ("commit" in s ? [s] : [])) ?? []),
  ];
  return new Map(
    [...treesOf(project)].map(([id, { repo, tree }]) => {
      const files = new Map(tree.map((f) => [f.path, f.blob]));
      const cited = new Set(cites.flatMap((c) => ("path" in c && c.repo === id && files.has(c.path) ? [c.path] : [])));
      const blobs = new Map([...cited].map((path) => [path, gitOut(repo.path, ["cat-file", "blob", files.get(path)!]) ?? ""]));
      return [
        id,
        {
          files,
          lines: new Map([...blobs].map(([path, text]) => [path, lineCount(text)])),
          texts: new Map([...blobs].map(([path, text]) => [path, text.split("\n")])),
          commits: new Set(commits.filter((c) => c.repo === id && gitOut(repo.path, ["cat-file", "-e", `${c.commit}^{commit}`]) !== undefined).map((c) => c.commit)),
        },
      ];
    }),
  );
}

/** Edge: the pages with what moved under each. */
export function wikiPages(dir: string, project: Project) {
  const pages = readPages(dir);
  const stale = new Map(pages.length ? stalePages(pages, repoFacts(project, pages)).map((s) => [s.page, s.moved]) : []);
  return pages.map((p) => ({ ...p, moved: stale.get(p.path) ?? [] }));
}
