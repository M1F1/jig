// What jig-ui shows of the project workspaces (docs/specs/ui-context.md), read from `$JIG_HOME` as the
// contracts describe it (docs/CONTRACTS.md). Everything here only reads: no scan, compile or stack runs.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { changedFiles, contextCalls, patchFiles } from "@jig/contracts/context-calls.ts";
import { touchedFlows } from "@jig/contracts/flows-read.ts";
import { type LiveEvent, liveFile, readLive, reduceState } from "@jig/contracts/live.ts";
import type { CommitEntry, PageEntry, PageView, ProjectRow, ProjectRun, ProjectView, ProposalView, RunContext, Up } from "@jig/contracts/project-api.ts";
import type { Flows, ProjectMap, RepoInsights, ServedStack } from "@jig/contracts/project-files.ts";
import type { FactoryJson } from "@jig/contracts/run-files.ts";
import { INDEX, cutFront, frontOf, movedSources, validPagePath } from "@jig/contracts/wiki-fresh.ts";

const PROJECT_NAME = /^[a-z][a-z0-9_-]*$/;
const COMMIT = /^[0-9a-f]{7,40}$/;
const RUN = /^r[0-9a-z]{1,40}$/;
const GIT_MS = 10_000;

/** Edge: git's output, or nothing when it fails or takes too long. */
function git(cwd: string, args: string[]): string | undefined {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: GIT_MS, maxBuffer: 1 << 27 });
  return r.status === 0 ? r.stdout : undefined;
}

const record = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(record) : []);
const yaml = (text: string | undefined): unknown => {
  try {
    return text === undefined ? undefined : Bun.YAML.parse(text);
  } catch {
    return undefined;
  }
};
const json = <T>(text: string | undefined): T | undefined => {
  try {
    return text === undefined ? undefined : (JSON.parse(text) as T);
  } catch {
    return undefined;
  }
};

/** A workspace as it is on disk, or as a commit has it. Paths are from the workspace; `list` gives the files under a directory. */
type Reader = { read: (path: string) => string | undefined; list: (dir: string) => string[] };

/** Edge: the files on disk. A link that leaves the workspace is not followed. */
function onDisk(dir: string): Reader {
  const inside = (path: string) => {
    try {
      return realpathSync(join(dir, path)).startsWith(`${realpathSync(dir)}${sep}`);
    } catch {
      return false;
    }
  };
  return {
    read: (path) => (inside(path) && lstatSync(join(dir, path)).isFile() ? readFileSync(join(dir, path), "utf8") : undefined),
    list: (under) =>
      inside(under)
        ? readdirSync(join(dir, under), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(dir.length + 1)).sort()
        : [],
  };
}

const atCommit = (dir: string, commit: string): Reader => ({
  read: (path) => git(dir, ["show", "--no-textconv", `${commit}:${path}`]),
  list: (under) => (git(dir, ["ls-tree", "-r", "-z", "--name-only", commit, "--", under]) ?? "").split("\0").filter(Boolean).sort(),
});

export type Workspace = { name: string; dir: string; commit: string; current: boolean; at: Reader };

const projectsDir = (home: string) => join(home, "projects");

/** Edge: the names of the workspaces. */
const projectNames = (home: string): string[] =>
  existsSync(projectsDir(home))
    ? readdirSync(projectsDir(home)).filter((n) => PROJECT_NAME.test(n) && existsSync(join(projectsDir(home), n, "project.yaml")) && existsSync(join(projectsDir(home), n, ".git"))).sort()
    : [];

/** Edge: a workspace at a commit (the current one without `at`); nothing for an unknown name or commit. */
export function workspace(home: string, name: string, at?: string): Workspace | undefined {
  if (!projectNames(home).includes(name)) return undefined;
  if (at !== undefined && !COMMIT.test(at)) return undefined;
  const dir = join(projectsDir(home), name);
  const head = git(dir, ["rev-parse", "--verify", "HEAD^{commit}"])?.trim();
  const commit = at === undefined ? head : git(dir, ["rev-parse", "--verify", "--quiet", `${at}^{commit}`])?.trim();
  if (!commit) return undefined;
  const current = commit === head;
  return { name, dir, commit, current, at: current ? onDisk(dir) : atCommit(dir, commit) };
}

/** Edge: the workspace's commits, the newest first. */
export const commits = (w: Workspace): CommitEntry[] =>
  (git(w.dir, ["log", "-n", "200", "--format=%H%x09%cI%x09%s"]) ?? "").split("\n").filter(Boolean).map((l) => {
    const [commit, ts, ...subject] = l.split("\t");
    return { commit, ts, subject: subject.join("\t") };
  });

type Repo = { id: string; path: string; commit: string };

/** The repos of the workspace, each with its scanned commit (HEAD without one). */
const reposOf = (w: Workspace): Repo[] =>
  list(record(yaml(w.at.read("project.yaml"))).repos).flatMap((r) =>
    typeof r.id === "string" && typeof r.path === "string" ? [{ id: r.id, path: r.path, commit: COMMIT.test(String(r.commit)) ? String(r.commit) : "HEAD" }] : [],
  );

/** Edge: the files (path → blob) of each repo at its scanned commit. The repos are only read. */
const repoFiles = (repos: Repo[]) =>
  new Map(
    repos.map((r) => {
      const entries = (git(r.path, ["ls-tree", "-r", "-z", "--full-tree", r.commit]) ?? "").split("\0").flatMap((e): [string, string][] => {
        const m = /^\d+ blob ([0-9a-f]+)\t(.+)$/s.exec(e);
        return m ? [[m[2], m[1]]] : [];
      });
      return [r.id, { files: new Map(entries) }];
    }),
  );

const frontFrom = (text: string) => frontOf(yaml(cutFront(text).yaml));

function pages(w: Workspace, repos: Repo[]): PageEntry[] {
  const paths = w.at.list("wiki").map((p) => p.slice("wiki/".length)).filter(validPagePath);
  const files = paths.length ? repoFiles(repos) : new Map();
  return paths.map((path) => {
    const front = frontFrom(w.at.read(`wiki/${path}`) ?? "");
    return { path, title: front?.title ?? path, kind: front?.kind ?? "", moved: front ? movedSources(front.sources, files) : [] };
  });
}

function proposalFrom(id: string, text: string, state: ProposalView["state"]): ProposalView {
  const { yaml: front, body } = cutFront(text);
  const d = record(yaml(front));
  const field = (k: string) => String(d[k] ?? "");
  return { id, page: field("page"), title: field("title"), text: body.trim(), run: field("run"), stage: field("stage"), state };
}

const waitingProposals = (w: Workspace) =>
  w.at.list("wiki/proposals").flatMap((path) => {
    const id = /^wiki\/proposals\/(p[a-z0-9]+)\.md$/.exec(path)?.[1];
    const text = id ? w.at.read(path) : undefined;
    return id && text !== undefined ? [proposalFrom(id, text, "waiting")] : [];
  });

/** Edge: every proposal a run filed, with what became of it, from the workspace's history. */
function runProposals(dir: string, run: string): ProposalView[] {
  const log = (git(dir, ["log", "--format=%H%x09%s"]) ?? "").split("\n").map((l) => {
    const [commit, subject = ""] = l.split("\t");
    return { commit, subject };
  });
  const decided = new Map(
    log.flatMap(({ subject }) => {
      const m = /^proposal (accepted|rejected): (p[a-z0-9]+)/.exec(subject);
      return m ? [[m[2], m[1] as "accepted" | "rejected"] as const] : [];
    }),
  );
  return log
    .flatMap(({ commit, subject }) => (subject.startsWith("proposals: ") ? subject.slice(11).split(", ").filter((id) => /^p[a-z0-9]+$/.test(id)).map((id) => ({ commit, id })) : []))
    .reverse()
    .flatMap(({ commit, id }) => {
      const text = git(dir, ["show", "--no-textconv", `${commit}:wiki/proposals/${id}.md`]);
      const p = text === undefined ? undefined : proposalFrom(id, text, decided.get(id) ?? "waiting");
      return p?.run === run ? [p] : [];
    });
}

function stacks(w: Workspace): ServedStack[] {
  const names = w.at.list("stacks").flatMap((p) => /^stacks\/([a-z][a-z0-9_-]*)\/stack\.yaml$/.exec(p)?.[1] ?? []);
  return names.map((name) => {
    const parsed = yaml(w.at.read(`stacks/${name}/stack.yaml`));
    const d = record(parsed);
    const compose = record(d.compose);
    return {
      name,
      services: Object.fromEntries(Object.entries(record(d.services)).map(([s, v]) => [s, record(v)])),
      builds: list(d.builds).map((b) => ({ repo: String(b.repo), image: String(b.image), command: String(b.command) })),
      smoke: list(d.smoke).map((s) => ({ repo: String(s.repo), command: String(s.command) })),
      ...(compose.repo === undefined ? {} : { compose: { repo: String(compose.repo), path: String(compose.path) } }),
      ...(parsed === undefined ? { problem: "stack.yaml cannot be read" } : {}),
    };
  });
}

/** Edge: the ups of a project, from the state files `jig stack status` reads. Docker is not asked. */
function upsOf(home: string, project: string): Up[] {
  const root = join(home, "stacks");
  if (!existsSync(root)) return [];
  return readdirSync(root).sort().flatMap((id) => {
    const s = record(json(readText(join(root, id, "state.json"))));
    if (s.project !== project) return [];
    const ports = record(s.ports);
    const services = Object.entries(record(record(s.def).services)).map(([name, v]) => {
      const service = record(v);
      const at = `127.0.0.1:${ports[name] ?? service.port}`;
      const address = service.kind === "postgres" ? `postgres://${service.user ?? "postgres"}@${at}/${service.database ?? "postgres"}` : `${service.kind === "http" ? "http" : "tcp"}://${at}`;
      return { name, address };
    });
    return [{ id: String(s.id ?? id), stack: String(s.stack ?? ""), by: String(s.by ?? ""), services }];
  });
}

/** Pure: the project a run's factory names as its context. */
function contextNameOf(factory: FactoryJson | undefined): string | undefined {
  const config = record(factory?.config);
  const named = [...Object.values(record(config.workflow)).map((s) => record(s).context), config.context];
  return named.find((n): n is string => typeof n === "string");
}

const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : undefined);
const factoryOf = (runDir: string) => json<FactoryJson>(readText(join(runDir, "factory.json")));

type Started = Extract<LiveEvent, { e: "run.start" }>;
const startOf = (events: LiveEvent[]) => events.find((e): e is Started => e.e === "run.start");

/** Edge: the runs that read a project's context, with the project each names. */
function contextRuns(home: string): (ProjectRun & { project: string })[] {
  const root = join(home, "runs");
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((id) => RUN.test(id) && existsSync(liveFile(join(root, id))))
    .flatMap((id) => {
      const project = contextNameOf(factoryOf(join(root, id)));
      if (!project) return [];
      const events = readLive(join(root, id));
      const start = startOf(events);
      if (!start?.context_commit) return [];
      const status = events.reduce(reduceState, { stages: {} }).ended ?? "live";
      return [{ project, id, status, task: start.task, ...(start.ts === undefined ? {} : { start: start.ts }), context_commit: start.context_commit }];
    })
    .sort((a, b) => (b.start ?? 0) - (a.start ?? 0));
}

/** Edge: one row per workspace. */
export function projectRows(home: string): ProjectRow[] {
  const runs = contextRuns(home);
  return projectNames(home).flatMap((name) => {
    const w = workspace(home, name);
    if (!w) return [];
    const repos = reposOf(w);
    const found = pages(w, repos);
    const scanned = git(w.dir, ["log", "-1", "--grep=^scan:", "--format=%cI"])?.trim();
    return [{ name, repos: repos.map((r) => r.id), ...(scanned ? { scanned } : {}), pages: found.length, stale: found.filter((p) => p.moved.length).length, stacks: stacks(w).map((s) => s.name), runs: runs.filter((r) => r.project === name).length }];
  });
}

const flowsAt = (w: Workspace): Flows | undefined => {
  const f = json<Flows>(w.at.read("flows.json"));
  return f?.v === 1 && Array.isArray(f.repos) && f.system ? f : undefined;
};

/** Edge: everything the project page shows, at the workspace's commit. */
export function projectView(home: string, w: Workspace): ProjectView {
  const repos = reposOf(w);
  const map = json<ProjectMap>(w.at.read("map.json"));
  const flows = flowsAt(w);
  const index = w.at.read(`wiki/${INDEX}`);
  return {
    name: w.name,
    commit: w.commit,
    current: w.current,
    repos: repos.map((r) => r.id),
    ...(map ? { map } : {}),
    insights: json<{ repos: RepoInsights[] }>(w.at.read("insights.json"))?.repos ?? [],
    ...(flows ? { flows } : {}),
    stacks: stacks(w),
    ups: upsOf(home, w.name),
    wiki: { ...(index === undefined ? {} : { index }), pages: pages(w, repos), proposals: waitingProposals(w) },
    runs: contextRuns(home).filter((r) => r.project === w.name).map(({ project: _, ...r }) => r),
  };
}

const CITE = /\[([a-z][a-z0-9_-]*):([^\]\s]+?):(\d+)(?:-(\d+))?\](?!\()/g;
const CITE_LINES = 8;

/** Edge: the lines each citation of a page names, from the repos at their scanned commits. */
function citedLines(repos: Repo[], text: string): Record<string, string> {
  const files = new Map<string, string[] | undefined>();
  return Object.fromEntries(
    [...text.matchAll(CITE)].slice(0, 200).flatMap((m): [string, string][] => {
      const [all, id, path, from, to] = m;
      const repo = repos.find((r) => r.id === id);
      if (!repo) return [];
      const key = `${id}:${path}`;
      if (!files.has(key)) files.set(key, git(repo.path, ["cat-file", "blob", `${repo.commit}:${path}`])?.split("\n"));
      const start = Number(from);
      const lines = files.get(key)?.slice(start - 1, Math.min(Number(to ?? from), start + CITE_LINES - 1));
      return lines?.length ? [[all.slice(1, -1), lines.join("\n").slice(0, 1000)]] : [];
    }),
  );
}

/** Edge: a page of the wiki; nothing for a path outside its layout or a page that is not there. */
export function pageView(w: Workspace, path: string): PageView | undefined {
  if (path !== INDEX && !validPagePath(path)) return undefined;
  const text = w.at.read(`wiki/${path}`);
  if (text === undefined) return undefined;
  const front = path === INDEX ? undefined : frontFrom(text);
  const repos = reposOf(w);
  return { path, text, ...(front ? { front } : {}), moved: front ? movedSources(front.sources, repoFiles(repos)) : [], cites: citedLines(repos, text) };
}

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** Edge: what a run did with its context, and which flows its change touched; nothing for a run without one. */
export function runContext(home: string, runDir: string, run: string): RunContext | undefined {
  const events = readLive(runDir);
  const start = startOf(events);
  const project = contextNameOf(factoryOf(runDir));
  if (!start?.context_commit || !project) return undefined;
  const w = workspace(home, project, start.context_commit);
  if (!w) return undefined;
  const patch = readText(join(runDir, "diff.patch"));
  const changed = patch === undefined ? changedFiles(events) : { files: patchFiles(patch), from: "diff" as const };
  const ran = real(start.origin ?? start.project);
  const repo = reposOf(w).find((r) => real(r.path) === ran)?.id;
  const flows = flowsAt(w);
  return {
    project,
    commit: w.commit,
    calls: contextCalls(events),
    proposals: runProposals(w.dir, run),
    ...(repo ? { repo } : {}),
    changed,
    touched: flows && repo ? touchedFlows(flows, repo, changed.files) : [],
    ...(flows ? { system: flows.system } : {}),
  };
}
