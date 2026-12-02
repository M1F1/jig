// The map of one repo (docs/specs/context.md, section 2), built from facts the kernel read: tracked
// files, a way to read one, the remote and the commits. Pure: the same facts give the same map.
import { type Ci, type Command, type Kind, nodeManager, parseGitlabCi, parseJustfile, parseMakefile, parsePackageJson, parsePyproject, parseWorkflow } from "./commands.ts";
import { type Bookkeeping, type Commit, activity, isBookkeepingPath, isGeneratedText, isReleaseCommit } from "./analysis.ts";
import { type NamedRemote, remotesFrom } from "./relations.ts";

export type Facts = {
  head: string;
  branch?: string;
  files: string[]; // tracked, relative
  read: (path: string) => string | undefined; // a tracked text file, from the working tree
  toml: (text: string) => Record<string, unknown> | undefined;
  remotes?: { name: string; url: string }[]; // as configured
  commits: Commit[];
};

export type RepoMap = {
  id: string;
  path: string;
  commit: string;
  branch?: string;
  languages: { language: string; files: number }[];
  manifests: { file: string; manager: string }[];
  commands: Command[];
  docs: string[];
  archRules: string[];
  ci: Ci[];
  containers: string[];
  devEnv: string[];
  remote?: NamedRemote; // origin, else the first by name
  remotes?: NamedRemote[]; // all of them, origin first
  activity: { commits: number; releases?: number; first?: string; last?: string; active90: boolean };
  publishes: string[];
  depends: string[];
};

const LANGS: Record<string, string> = {
  py: "Python", ts: "TypeScript", tsx: "TypeScript", js: "JavaScript", jsx: "JavaScript", mjs: "JavaScript", cjs: "JavaScript", go: "Go", rs: "Rust",
  java: "Java", kt: "Kotlin", rb: "Ruby", php: "PHP", c: "C", h: "C", cc: "C++", cpp: "C++", hpp: "C++", cs: "C#", swift: "Swift", scala: "Scala",
  sh: "Shell", bash: "Shell", sql: "SQL", lua: "Lua", ex: "Elixir", exs: "Elixir", dart: "Dart", r: "R",
};

/** Pure: languages by the count of tracked files, the most files first. */
export function languages(files: string[]): { language: string; files: number }[] {
  const per = files.reduce((m, f) => {
    const l = LANGS[f.split(".").pop()?.toLowerCase() ?? ""];
    return l && f.includes(".") ? m.set(l, (m.get(l) ?? 0) + 1) : m;
  }, new Map<string, number>());
  return [...per.entries()].map(([language, n]) => ({ language, files: n })).sort((a, b) => b.files - a.files || a.language.localeCompare(b.language));
}

const DOCS = ["AGENTS.md", "CLAUDE.md", "llms.txt", "CONTRIBUTING.md", ".github/copilot-instructions.md"];
export const AGENT_DOC_PATTERNS = [...DOCS, ".cursor/rules/"];
const isDocPath = (f: string) => DOCS.includes(f) || f.startsWith(".cursor/rules/") || f === ".cursorrules";

/** Pure: the agent and contributor docs among the tracked files. */
export const agentDocs = (files: string[]) => files.filter(isDocPath).sort();

const ARCH = (f: string) => /(^|\/)(tach\.toml|\.dependency-cruiser\.[cm]?[jt]s|\.dependency-cruiser\.json|\.importlinter|import-linter\.[a-z]+)$/.test(f);
const CONTAINER = (f: string) =>
  /(^|\/)(Dockerfile[\w.-]*|docker-compose[\w.-]*\.ya?ml|compose[\w.-]*\.ya?ml|Chart\.yaml)$/.test(f) || /^(deploy|helm|k8s|kubernetes|charts)\//.test(f) || /(^|\/)(k8s|kubernetes)\/[^/]+\.ya?ml$/.test(f);
const DEV_ENV = (f: string) => ["flake.nix", ".tool-versions", ".python-version", ".nvmrc", ".node-version"].includes(f) || f.startsWith(".devcontainer/");
const WORKFLOW = (f: string) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f);

const GO_MANIFESTS: [RegExp, string][] = [
  [/(^|\/)Cargo\.toml$/, "cargo"], [/(^|\/)go\.mod$/, "go"], [/(^|\/)pom\.xml$/, "maven"], [/(^|\/)build\.gradle(\.kts)?$/, "gradle"],
];

/** Pure: the ISO date (UTC) of a time in seconds. */
export const isoDate = (s: number) => new Date(s * 1000).toISOString().slice(0, 10);

/** Pure: which paths of a repo are bookkeeping: by name, or a tracked file whose first line names it generated. */
export function bookkeepingOf(facts: Pick<Facts, "files" | "read">): Bookkeeping {
  const generated = new Set(facts.files.filter((f) => !isBookkeepingPath(f) && isGeneratedText(facts.read(f) ?? "")));
  return (path) => generated.has(path) || isBookkeepingPath(path);
}

/** Pure: the whole map of one repo. */
export function buildRepoMap(id: string, path: string, facts: Facts, now: number): RepoMap {
  const { files, read } = facts;
  const has = (f: string) => files.includes(f);
  const rootNames = files.filter((f) => !f.includes("/"));
  const manager = nodeManager(rootNames);
  const manifests: RepoMap["manifests"] = [];
  const commands: Command[] = [];
  const publishes: string[] = [];
  const depends: string[] = [];

  files.filter((f) => /(^|\/)package\.json$/.test(f) && !f.includes("node_modules/")).forEach((f) => {
    const text = read(f);
    if (text === undefined) return;
    const p = parsePackageJson(text, manager, f);
    manifests.push({ file: f, manager });
    // scripts of nested packages run from there: only the root's are commands of the repo
    if (f === "package.json") commands.push(...p.commands);
    if (p.name) publishes.push(p.name);
    depends.push(...p.depends);
  });
  files.filter((f) => /(^|\/)pyproject\.toml$/.test(f)).forEach((f) => {
    const text = read(f);
    const t = text === undefined ? undefined : facts.toml(text);
    if (!t) return;
    const p = parsePyproject(t, rootNames, f);
    manifests.push({ file: f, manager: p.manager });
    if (f === "pyproject.toml") commands.push(...p.commands);
    if (p.name) publishes.push(p.name);
    depends.push(...p.depends);
  });
  GO_MANIFESTS.forEach(([re, mgr]) => files.filter((f) => re.test(f)).forEach((f) => manifests.push({ file: f, manager: mgr })));
  files.filter((f) => /(^|\/)(requirements[\w.-]*\.txt|setup\.py|setup\.cfg)$/.test(f)).forEach((f) => manifests.push({ file: f, manager: "pip" }));

  const makefile = ["Makefile", "makefile", "GNUmakefile"].find(has);
  if (makefile) commands.push(...parseMakefile(read(makefile) ?? "", (p) => (has(p) ? read(p) : undefined), makefile));
  const just = ["justfile", "Justfile", ".justfile"].find(has);
  if (just) commands.push(...parseJustfile(read(just) ?? "", just));

  const workflows = files.filter(WORKFLOW).sort().map((f) => parseWorkflow(read(f) ?? "", f));
  const gitlab = has(".gitlab-ci.yml") ? [parseGitlabCi(read(".gitlab-ci.yml") ?? "")] : [];
  const ci = [...workflows, ...gitlab];
  commands.push(...ci.flatMap((c) => c.commands));

  const dates = activity(facts.commits, now);
  const book = bookkeepingOf(facts);
  const releases = facts.commits.filter((c) => isReleaseCommit(c, book)).length;
  const { remote, remotes } = remotesFrom(facts.remotes ?? []);
  return {
    id,
    path,
    commit: facts.head,
    ...(facts.branch ? { branch: facts.branch } : {}),
    languages: languages(files),
    manifests,
    commands,
    docs: agentDocs(files),
    archRules: files.filter(ARCH).sort(),
    ci: ci.map((c) => c.ci),
    containers: files.filter(CONTAINER).sort(),
    devEnv: files.filter(DEV_ENV).sort(),
    ...(remote ? { remote } : {}),
    ...(remotes.length ? { remotes } : {}),
    activity: { commits: dates.commits, releases,...(dates.first !== undefined ? { first: isoDate(dates.first) } : {}), ...(dates.last !== undefined ? { last: isoDate(dates.last) } : {}), active90: dates.active90 },
    publishes: [...new Set(publishes)],
    depends: [...new Set(depends)],
  };
}

/** Pure: the commands of one kind, in the order they were found. */
export const ofKind = (m: Pick<RepoMap, "commands">, kind: Kind) => m.commands.filter((c) => c.kind === kind);
