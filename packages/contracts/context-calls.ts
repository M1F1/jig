// What a run did with its project's context (docs/specs/ui-context.md, section 2): the context__* calls in
// its live log, and the files it changed. Pure.
import type { LiveEvent } from "./live.ts";
import { INDEX, validPagePath } from "./wiki-fresh.ts";

export type Reached = { page?: string; flow?: string; file?: string; repo?: string; query?: string };
export type ContextCall = { stage: string; visit: number; tool: string; status: string; args?: string; reached: Reached; ts?: number };

const FIELDS = ["page", "repo", "path", "from", "to", "level", "query", "kind", "title"];

/** Pure: the arguments the live log holds (JSON, cut when long) → the string fields that can still be read. */
export function argsOf(args: string | undefined): Record<string, string> {
  if (!args) return {};
  try {
    const parsed = JSON.parse(args) as Record<string, unknown>;
    return Object.fromEntries(FIELDS.flatMap((k) => (typeof parsed?.[k] === "string" ? [[k, parsed[k] as string]] : [])));
  } catch {
    return Object.fromEntries(FIELDS.flatMap((k) => {
      const m = new RegExp(`"${k}":"((?:[^"\\\\]|\\\\.)*)"`).exec(args);
      return m ? [[k, m[1]]] : [];
    }));
  }
}

/** Pure: a page as the wiki tool reads its argument. */
function pageOf(name: string | undefined): string | undefined {
  const path = name ? name.replace(/^(\.\/)?(wiki\/)?/, "") : INDEX;
  const full = path.endsWith(".md") ? path : `${path}.md`;
  return full === INDEX || validPagePath(full) ? full : undefined;
}

const defined = (r: Reached): Reached => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined));

/** Pure: what a call reached: a page, a flow, a file. */
export function reachedBy(tool: string, args: Record<string, string>): Reached {
  switch (tool) {
    case "wiki":
    case "wiki_propose":
      return defined({ page: pageOf(args.page) });
    case "flows": {
      const between = args.from || args.to ? `${args.from ?? "any"} → ${args.to ?? "any"}` : undefined;
      const level = args.level === "repo" ? (args.repo ?? "repo") : args.level === "system" ? "system" : (args.repo ?? "system");
      return defined({ repo: args.repo, flow: between ?? level });
    }
    case "overview":
      return { file: "MAP.md" };
    case "repo":
      return defined({ repo: args.repo });
    case "insights":
      return defined({ repo: args.repo, file: args.path });
    case "search":
      return defined({ query: args.query });
    default:
      return {};
  }
}

/** Pure: the context__* calls of a run, in order. */
export const contextCalls = (events: LiveEvent[]): ContextCall[] =>
  events.flatMap((e): ContextCall[] =>
    e.e === "tool" && e.server === "context"
      ? [{ stage: e.stage, visit: e.visit, tool: e.tool, status: e.status, ...(e.args ? { args: e.args } : {}), reached: reachedBy(e.tool, argsOf(e.args)), ...(e.ts === undefined ? {} : { ts: e.ts }) }]
      : [],
  );

/** Pure: the files a unified diff names, both sides of a rename. */
export function patchFiles(patch: string): string[] {
  const files = patch.split("\n").flatMap((l) => {
    const git = /^diff --git a\/(.+) b\/(.+)$/.exec(l);
    return git ? [git[1], git[2]] : [];
  });
  return [...new Set(files)].sort();
}

/** Pure: a path the agent named → from the repo's root: inside the run's worktree, or relative already. */
function relativeOf(run: string, path: string): string | undefined {
  if (!path.startsWith("/")) return path.replace(/^\.\//, "");
  const at = path.indexOf(`/runs/${run}/`);
  const wt = at < 0 ? -1 : path.indexOf("/wt/", at);
  return wt < 0 ? undefined : path.slice(wt + 4);
}

/** Pure: the files a run changed: its final changes once it ended, else what its agents edited so far. */
export function changedFiles(events: LiveEvent[]): { files: string[]; from: "run" | "live" } {
  const end = events.flatMap((e) => (e.e === "run.end" && e.changes ? [e.changes] : [])).at(-1);
  if (end) return { files: [...new Set(end.map((c) => c.path))].sort(), from: "run" };
  const run = events.flatMap((e) => (e.e === "run.start" ? [e.run] : []))[0] ?? "";
  const files = events.flatMap((e) => {
    if (e.e === "turn" || e.e === "stage.end") return (e.changes ?? []).map((c) => c.path);
    if (e.e !== "agent" || !["edit", "delete", "move"].includes(e.update?.kind)) return [];
    const full = [...(e.update.locations ?? []), ...(Array.isArray(e.update.content) ? e.update.content : [])];
    const named: unknown[] = e.update.jig?.paths ?? full.map((x: { path?: unknown }) => x?.path);
    return named.flatMap((p) => (typeof p === "string" ? (relativeOf(run, p) ?? []) : []));
  });
  return { files: [...new Set(files)].sort(), from: "live" };
}
