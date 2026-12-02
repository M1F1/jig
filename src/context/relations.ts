// How the repos of a project relate (docs/specs/context.md, section 2): the same origin, shared
// directories that may have drifted, package dependencies and mentions. Pure.

export type Remote = { host: string; path: string };

/** Pure: a remote URL → host and path, without credentials, `.git` or a trailing slash. */
export function parseRemote(url: string): Remote | undefined {
  const u = url.trim();
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(u); // git@host:org/repo.git
  const std = /^[a-z+]+:\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(u);
  const m = std ?? scp;
  if (!m) return undefined;
  return { host: m[1].toLowerCase(), path: m[2].replace(/\/+$/, "").replace(/\.git$/, "") };
}

export type NamedRemote = Remote & { name?: string };

/**
 * Pure: configured remotes → the repo's remote (`origin` if it exists, else the first by name; none when that URL is
 * no host and path, such as a local directory) and all that are, `origin` first.
 */
export function remotesFrom(configured: { name: string; url: string }[]): { remote?: NamedRemote; remotes: NamedRemote[] } {
  const rank = (n: string) => (n === "origin" ? 0 : 1);
  const sorted = [...configured].sort((a, b) => rank(a.name) - rank(b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const parsed = sorted.map((c) => {
    const r = parseRemote(c.url);
    return r && { ...r, name: c.name };
  });
  return { remote: parsed[0], remotes: parsed.flatMap((r) => r ?? []) };
}

export type SameOrigin = { a: string; b: string; remote: string; aAhead: number; bAhead: number; differ: number; drifted: string[] };

const urlOf = (r: Remote) => `${r.host}/${r.path}`;

/**
 * Pure: pairs of repos that are clones of one remote (any remote of one is any remote of the other): how far apart
 * their histories are (commits one has and the other lacks) and which files differ between their HEADs
 * (`files`: path → blob hash; a file only one has differs too).
 */
export function sameOrigin(repos: { id: string; remotes?: Remote[]; hashes: ReadonlySet<string>; files?: ReadonlyMap<string, string> }[]): SameOrigin[] {
  return repos.flatMap((a, i) =>
    repos.slice(i + 1).flatMap((b): SameOrigin[] => {
      const theirs = new Set((b.remotes ?? []).map(urlOf));
      const shared = (a.remotes ?? []).map(urlOf).find((u) => theirs.has(u));
      if (!shared) return [];
      const only = (x: ReadonlySet<string>, y: ReadonlySet<string>) => [...x].filter((h) => !y.has(h)).length;
      const [fa, fb] = [a.files ?? new Map<string, string>(), b.files ?? new Map<string, string>()];
      const differing = [...new Set([...fa.keys(), ...fb.keys()])].filter((f) => fa.get(f) !== fb.get(f)).sort();
      return [{ a: a.id, b: b.id, remote: shared, aAhead: only(a.hashes, b.hashes), bAhead: only(b.hashes, a.hashes), differ: differing.length, drifted: differing.slice(0, 10) }];
    }),
  );
}

export type SharedDir = { a: string; b: string; dir: string; identical: number; differ: number; onlyA: number; onlyB: number; drifted: string[] };

// directories every project has: reporting one of them says nothing, its subdirectories do
const COMMON_DIRS = new Set(["src", "lib", "test", "tests", "docs", "scripts", "app", "pkg", "internal", "cmd", ".github"]);

const prefixes = (path: string) => path.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"));

/**
 * Pure: directories with the same relative path in two repos that hold at least one file of the same path
 * (`files`: path → blob hash). A directory every project has (src, tests, ...) is reported by its subdirectories.
 * Pairs that are clones of one remote are left to `sameOrigin`.
 */
export function sharedDirs(repos: { id: string; files: ReadonlyMap<string, string> }[], skip: (a: string, b: string) => boolean = () => false): SharedDir[] {
  return repos.flatMap((a, i) =>
    repos.slice(i + 1).flatMap((b): SharedDir[] => {
      if (skip(a.id, b.id)) return [];
      const common = [...a.files.keys()].filter((f) => b.files.has(f));
      const candidates = new Set(common.flatMap(prefixes));
      // the topmost candidate that is not a common directory name
      const top = [...candidates].filter((d) => !COMMON_DIRS.has(d) && !prefixes(`${d}/x`).slice(0, -1).some((p) => candidates.has(p) && !COMMON_DIRS.has(p)));
      return top.sort().map((dir) => {
        const inDir = (f: string) => f.startsWith(`${dir}/`);
        const fa = [...a.files.keys()].filter(inDir);
        const fb = [...b.files.keys()].filter(inDir);
        const both = fa.filter((f) => b.files.has(f));
        const differ = both.filter((f) => a.files.get(f) !== b.files.get(f));
        return { a: a.id, b: b.id, dir, identical: both.length - differ.length, differ: differ.length, onlyA: fa.length - both.length, onlyB: fb.length - both.length, drifted: differ.sort().slice(0, 10) };
      });
    }),
  );
}

export type Edge = { from: string; to: string; via: string };

const normal = (s: string) => s.toLowerCase().replace(/[-_.]+/g, "-");

/** Pure: repo `from` depends on a package `to` publishes (names compared the way pip and npm see them). */
export function packageDeps(repos: { id: string; publishes: string[]; depends: string[] }[]): Edge[] {
  return repos.flatMap((a) =>
    repos.filter((b) => b.id !== a.id).flatMap((b) => {
      const names = new Set(b.publishes.map(normal));
      const via = a.depends.find((d) => names.has(normal(d)));
      return via ? [{ from: a.id, to: b.id, via }] : [];
    }),
  );
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Pure: repo `from` names the package or remote of repo `to` in its docs or configs, where it does not already depend on it. */
export function mentions(
  repos: { id: string; publishes: string[]; remote?: Remote; texts: string[] }[],
  deps: Edge[],
): Edge[] {
  return repos.flatMap((a) =>
    repos.filter((b) => b.id !== a.id && !deps.some((d) => d.from === a.id && d.to === b.id)).flatMap((b) => {
      const needles = [...b.publishes.filter((n) => n.length >= 4), ...(b.remote ? [`${b.remote.host}/${b.remote.path}`] : [])];
      const via = needles.find((n) => a.texts.some((t) => new RegExp(`(?<![\\w-])${escapeRe(n)}(?![\\w-])`, "i").test(t)));
      return via ? [{ from: a.id, to: b.id, via }] : [];
    }),
  );
}
