// A wiki's layout and freshness (docs/CONTRACTS.md): which paths are pages, and which sources of a page
// moved since it was written. Pure.
import type { WikiFront, WikiSource } from "./project-files.ts";

export const INDEX = "index.md";

const PAGE_PATH = /^(overview\.md|(repos|concepts|decisions|guides|flows)\/[A-Za-z0-9][A-Za-z0-9._-]*\.md|parts\/[a-z][a-z0-9_-]*\/[A-Za-z0-9][A-Za-z0-9._-]*\.md)$/;
/** Pure: whether a path from wiki/ is a page of the wiki's layout (the index is not one of them). */
export const validPagePath = (path: string) => PAGE_PATH.test(path);

export type Moved = { repo: string; path: string; why: "changed" | "gone" | "no blob" };

/** Pure: which sources of a page moved: a blob that differs from the file's at the scanned commit, or a file that is gone. `repos`: repo → its files (path → blob). */
export function movedSources(sources: WikiSource[], repos: ReadonlyMap<string, { files: ReadonlyMap<string, string> }>): Moved[] {
  return sources.flatMap((s): Moved[] => {
    if (!("path" in s)) return [];
    const now = repos.get(s.repo)?.files.get(s.path);
    const why = now === undefined ? "gone" : s.blob === undefined ? "no blob" : now.startsWith(s.blob) ? undefined : "changed";
    return why ? [{ repo: s.repo, path: s.path, why }] : [];
  });
}

export const movedText = (m: Moved[]) => m.map((x) => `${x.repo}:${x.path} (${x.why})`).join(", ");

const FRONT = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
/** Pure: a text's front matter (still YAML) and what follows it. */
export function cutFront(text: string): { yaml?: string; body: string } {
  const m = FRONT.exec(text);
  return m ? { yaml: m[1], body: text.slice(m[0].length) } : { body: text };
}

/** Pure: front matter as a YAML parser gives it → its fields as strings; nothing without a title. */
export function frontOf(data: unknown): WikiFront | undefined {
  const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  if (d.title === undefined || d.title === null) return undefined;
  const sources = (Array.isArray(d.sources) ? d.sources : []).flatMap((x): WikiSource[] => {
    const s = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
    if (s.repo === undefined) return [];
    if (s.path !== undefined) return [{ repo: String(s.repo), path: String(s.path), ...(s.blob === undefined ? {} : { blob: String(s.blob) }) }];
    return s.commit === undefined ? [] : [{ repo: String(s.repo), commit: String(s.commit) }];
  });
  return { title: String(d.title), kind: String(d.kind ?? ""), sources, ...(d.updated === undefined ? {} : { updated: String(d.updated) }) };
}
