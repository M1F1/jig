// The project workspace (docs/specs/context.md, section 1): `$JIG_HOME/projects/<name>/`, a git repository
// in which every scan is a commit. Also how the other modules read it: through the functions exported here.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ContextData, contextSection } from "./answers.ts";
import { type Project, type ProjectServer, parseProject, renderProject, repoIdFor, serversOf, validName, workspaceDir } from "./project.ts";
import { type RepoInsights, buildInsights } from "./insights.ts";
import { type RepoMap, buildRepoMap } from "./map.ts";
import { type ProjectMap, insightsDiff, insightsSummary, mapDiff, renderInsights, renderMap, renderMermaid } from "./render.ts";
import { mentions, packageDeps, sameOrigin, sharedDirs } from "./relations.ts";
import { wikiPages } from "./wiki-read.ts";
import { entryPathsSection } from "./flows-render.ts";
import { flowSection, flowsOfRepo, readFlows, writeFlows } from "./flows-run.ts";
import { factsOf, gitOut, headFiles, headOf,mentionTexts, readText, repoProblem, repoRoot, reviewComments, trackedFiles } from "./scan-run.ts";

const FILES = { project: "project.yaml", map: "map.json", mapMd: "MAP.md", mermaid: "map.mmd", insights: "insights.json", insightsMd: "INSIGHTS.md" };

/** Edge: the workspace's own git, with a fixed author so that a scan commits on any machine. */
export const wsGit = (dir: string, args: string[]) => spawnSync("git", ["-c", "user.name=jig", "-c", "user.email=jig@localhost", "-c", "commit.gpgsign=false", "-C", dir, ...args], { encoding: "utf8" });

type Stored = { map: ProjectMap; insights: RepoInsights[] };

const readJson = <T>(file: string): T | undefined => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
};

/** Edge: a project's file, or why it cannot be read. */
export function readProject(dir: string): Project {
  const file = join(dir, FILES.project);
  if (!existsSync(file)) throw new Error(`no project at ${dir} (jig context onboard <name> <repo>...)`);
  const r = parseProject(readFileSync(file, "utf8"));
  if (!r.project) throw new Error(`${file}: ${r.problems.join("; ")}`);
  return r.project;
}

const stored = (dir: string): Stored | undefined => {
  const map = readJson<ProjectMap & { v: number }>(join(dir, FILES.map));
  const insights = readJson<{ v: number; repos: RepoInsights[] }>(join(dir, FILES.insights));
  return map && insights ? { map, insights: insights.repos } : undefined;
};

export type ScanOptions = { gh?: boolean; say?: (line: string) => void; now?: () => number };

/** Edge: the stacks of a workspace: the directories under stacks/ that have a stack.yaml. */
export function listStacks(dir: string): string[] {
  const root = join(dir, "stacks");
  return existsSync(root) ? readdirSync(root).filter((s) => existsSync(join(root, s, "stack.yaml"))).sort() : [];
}

/** Edge: write the stacks into the stored map, so that it lists a new one before the next scan. */
export function mapStacks(dir: string): void {
  const map = readJson<ProjectMap & { v: number }>(join(dir, FILES.map));
  if (!map) return;
  const next = { ...map, stacks: listStacks(dir) };
  writeFileSync(join(dir, FILES.map), `${JSON.stringify(next, null, 2)}\n`);
  // a stack adds services to the system graph
  const flows = readFlows(dir);
  const rewritten = flows ? writeFlows(dir, readProject(dir).repos, flows.repos) : undefined;
  writeFileSync(join(dir, FILES.mapMd), `${renderMap(next, flowSection(dir, rewritten))}\n`);
}

/** Edge: write MAP.md again from the stored map and flows (the wiki's flow pages are linked from it). */
export function writeMapMd(dir: string): void {
  const map = readJson<ProjectMap & { v: number }>(join(dir, FILES.map));
  if (map) writeFileSync(join(dir, FILES.mapMd), `${renderMap(map, flowSection(dir, readFlows(dir)))}\n`);
}

/** Edge: scan the repos `rescan` names, reuse the stored scan of the others, relate them all, write the workspace and commit it. */
function scan(dir: string, project: Project, rescan: string[], o: ScanOptions): string[] {
  const say = o.say ?? (() => {});
  const now = Math.floor((o.now ?? Date.now)() / 1000);
  const prev = stored(dir);
  const changes: string[] = [];
  const results = project.repos.map((r) => {
    const old = prev && { map: prev.map.repos.find((x) => x.id === r.id), insights: prev.insights.find((x) => x.id === r.id) };
    if (!rescan.includes(r.id) && old?.map && old.insights) return { id: r.id, map: old.map, insights: old.insights, fresh: false };
    const facts = factsOf(r.path);
    const map = buildRepoMap(r.id, r.path, facts, now);
    const insights = buildInsights(r.id, facts, now);
    if (o.gh) {
      const got = reviewComments(r.path, r.id);
      if (got.hint) say(`hint: ${got.hint}`);
      insights.reviews = got.comments;
    } else if (old?.insights?.reviews) insights.reviews = old.insights.reviews; // kept from an earlier scan with --gh
    changes.push(...mapDiff(old?.map, map), ...insightsDiff(old?.insights, insights));
    return { id: r.id, map, insights, fresh: true };
  });

  const maps = results.map((r) => r.map);
  const info = project.repos.map((r) => {
    const map = maps.find((m) => m.id === r.id)!;
    return { id: r.id, map, remotes: map.remotes ?? (map.remote ? [map.remote] : []), files: trackedFiles(r.path), hashes: new Set((gitOut(r.path, ["rev-list", "HEAD"]) ?? "").split("\n").filter(Boolean)) };
  });
  const same = sameOrigin(project.repos.map((r) => ({ ...info.find((i) => i.id === r.id)!, files: headFiles(r.path) })));
  const dependsOn = packageDeps(maps);
  const scanned = Object.fromEntries(
    results.map((r) => [r.id, r.fresh ? new Date(now * 1000).toISOString() : (prev?.map.scanned?.[r.id] ?? new Date(now * 1000).toISOString())]),
  );
  const projectMap: ProjectMap = {
    name: project.name,
    repos: maps,
    sameOrigin: same,
    shared: sharedDirs(info, (a, b) => same.some((s) => (s.a === a && s.b === b) || (s.a === b && s.b === a))),
    dependsOn,
    mentions: mentions(
      project.repos.map((r) => ({ id: r.id, publishes: maps.find((m) => m.id === r.id)!.publishes, remote: maps.find((m) => m.id === r.id)!.remote, texts: mentionTexts(r.path, [...info.find((i) => i.id === r.id)!.files.keys()]) })),
      dependsOn,
    ),
    scanned,
  };
  const stacks = listStacks(dir);
  if (stacks.length) projectMap.stacks = stacks;
  const insights = results.map((r) => r.insights);
  const updated: Project = { ...project, repos: project.repos.map((r) => ({ ...r, commit: maps.find((m) => m.id === r.id)!.commit })) };

  mkdirSync(dir, { recursive: true });
  const put = (name: string, text: string) => writeFileSync(join(dir, name), text);
  const prevFlows = readFlows(dir);
  const flows = writeFlows(
    dir,
    project.repos,
    project.repos.map((r) => (rescan.includes(r.id) ? undefined : prevFlows?.repos.find((x) => x.id === r.id)) ?? flowsOfRepo(r.id, r.path)),
  );
  put(FILES.project, renderProject(updated));
  put(FILES.map, `${JSON.stringify({ v: 1, ...projectMap }, null, 2)}\n`);
  put(FILES.mapMd, `${renderMap(projectMap, flowSection(dir, flows))}\n`);
  put(FILES.mermaid, renderMermaid(projectMap));
  put(FILES.insights, `${JSON.stringify({ v: 1, repos: insights }, null, 2)}\n`);
  put(FILES.insightsMd, `${renderInsights(insights)}\n`);

  if (!existsSync(join(dir, ".git"))) wsGit(dir, ["init", "-q", "-b", "main"]);
  wsGit(dir, ["add", "-A"]);
  if (wsGit(dir, ["diff", "--cached", "--quiet"]).status !== 0) {
    const ids = results.filter((r) => r.fresh).map((r) => r.id).join(", ");
    const c = wsGit(dir, ["commit", "-q", "-m", `scan: ${ids}`]);
    if (c.status !== 0) throw new Error(`could not commit the workspace: ${c.stderr.trim()}`);
  }
  return changes;
}

/** Edge: `jig context onboard`: add repos to a project (made if new) and rescan all of them. Returns what changed. */
export function onboard(home: string, name: string, paths: string[], o: ScanOptions = {}): { dir: string; changes: string[] } {
  if (!validName(name)) throw new Error(`bad project name ${name} (lowercase letters, digits, - and _, starting with a letter)`);
  if (!paths.length && !existsSync(join(workspaceDir(home, name), FILES.project))) throw new Error("onboard needs at least one repo path");
  const dir = workspaceDir(home, name);
  const project = existsSync(join(dir, FILES.project)) ? readProject(dir) : { name, repos: [], mcp: {} };
  const problems = paths.flatMap((p) => repoProblem(p) ?? []);
  if (problems.length) throw new Error(problems.join("; "));
  const added = paths.map(repoRoot).reduce<Project["repos"]>(
    (repos, root) => (repos.some((r) => r.path === root) ? repos : [...repos, { id: repoIdFor(root, repos.map((r) => r.id)), path: root }]),
    project.repos,
  );
  const next = { ...project, repos: added };
  return { dir, changes: scan(dir, next, next.repos.map((r) => r.id), o) };
}

/** Edge: `jig context refresh`: rescan the repos whose HEAD moved since their last scan. */
export function refresh(home: string, name: string, o: ScanOptions = {}): { dir: string; rescanned: string[]; changes: string[] } {
  const dir = workspaceDir(home, name);
  const project = readProject(dir);
  const bad = project.repos.flatMap((r) => repoProblem(r.path) ?? []);
  if (bad.length) throw new Error(bad.join("; "));
  const moved = project.repos.filter((r) => r.commit !== headOf(r.path)).map((r) => r.id);
  // a stored scan that is gone, or of an older shape, is a scan to do again
  const s = stored(dir);
  const had = readFlows(dir);
  const missing = project.repos.filter((r) => !s?.insights.find((i) => i.id === r.id)?.docHotspots || !had?.repos.some((x) => x.id === r.id)).map((r) => r.id);
  const rescanned = [...new Set([...moved, ...missing])];
  return { dir, rescanned, changes: rescanned.length ? scan(dir, project, rescanned, o) : [] };
}

/** Edge: the projects on this machine: name, and for each repo its path, commit and when it was scanned. */
export function listProjects(home: string): { name: string; repos: { id: string; path: string; commit?: string; scanned?: string }[] }[] {
  const root = join(home, "projects");
  if (!existsSync(root)) return [];
  return readdirSync(root).sort().flatMap((name) => {
    try {
      const dir = join(root, name);
      const project = readProject(dir);
      const scanned = stored(dir)?.map.scanned ?? {};
      return [{ name, repos: project.repos.map((r) => ({ ...r, scanned: scanned[r.id] })) }];
    } catch {
      return [];
    }
  });
}

/** Edge: `jig context show`: MAP.md and a summary of the insights. */
export function show(dir: string): { map: string; insights: string; stored: Stored } {
  readProject(dir);
  const s = stored(dir);
  if (!s) throw new Error(`${dir} has no scan: jig context refresh`);
  return { map: readFileSync(join(dir, FILES.mapMd), "utf8"), insights: insightsSummary(s.insights), stored: s };
}

// ---------- how the other modules read a workspace ----------

/** Edge: what the tools answer from: the workspace's files and the repos' agent docs. */
export function loadContext(dir: string): ContextData {
  const project = readProject(dir);
  const s = stored(dir);
  if (!s) throw new Error(`${dir} has no scan: jig context refresh`);
  const docs = s.map.repos.flatMap((m) => {
    const root = project.repos.find((r) => r.id === m.id)?.path;
    return root
      ? m.docs.flatMap((file) => {
          const text = readText(root, file);
          return text === undefined ? [] : [{ repo: m.id, file, text }];
        })
      : [];
  });
  const wiki = wikiPages(dir, project);
  const flows = readFlows(dir);
  return { mapMd: readFileSync(join(dir, FILES.mapMd), "utf8"), map: s.map, insights: s.insights, docs, ...(wiki.length ? { wiki } : {}), ...(flows ? { flows } : {}) };
}

/** Edge: the commit the workspace is at: what a run records as `context_commit`. */
export const workspaceCommit = (dir: string): string | undefined => {
  const r = wsGit(dir, ["rev-parse", "HEAD"]);
  return r.status === 0 ? r.stdout.trim() : undefined;
};

/** Edge: the section a stage's first prompt gets; undefined without a workspace. */
export function promptSection(dir: string, name: string, task?: string): string | undefined {
  const file = join(dir, FILES.mapMd);
  if (!existsSync(file)) return undefined;
  const overview = join(dir, "wiki", "overview.md");
  const wiki = existsSync(join(dir, "wiki", "index.md")) ? { overview: existsSync(overview) ? readFileSync(overview, "utf8") : "" } : undefined;
  const paths = task ? entryPathsSection(readFlows(dir), task) : undefined;
  return `${contextSection(name, readFileSync(file, "utf8"), wiki)}${paths ? `\n\n${paths}` : ""}`;
}

/** Edge: the project's MCP servers (empty without a workspace). */
export function projectServers(dir: string): ProjectServer[] {
  try {
    return serversOf(readProject(dir));
  } catch {
    return [];
  }
}

export const workspaceExists = (dir: string) => existsSync(join(dir, FILES.project)) && stored(dir) !== undefined;

/** Edge: the agent docs of a repo of the project, for `flow init`: the repo's map entry. */
export function repoOf(dir: string, id?: string): RepoMap {
  const s = stored(dir);
  if (!s) throw new Error(`${dir} has no scan: jig context refresh`);
  const ids = s.map.repos.map((r) => r.id);
  const repo = id === undefined ? (ids.length === 1 ? s.map.repos[0] : undefined) : s.map.repos.find((r) => r.id === id);
  if (!repo) throw new Error(id === undefined ? `the project has ${ids.length} repos: choose one with --repo (${ids.join(", ")})` : `no repo ${id} in the project (${ids.join(", ")})`);
  return repo;
}
