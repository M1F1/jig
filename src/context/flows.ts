// How data flows through a project (docs/specs/context-flows.md, section 1): per repo, its entry points, sinks,
// settings, contracts and module graph with the paths from entry to sink; across repos, the system graph from the
// stacks, the settings and the contracts. Every node and edge names its sources. Pure: the kernel passes in the files.
import { partOf } from "./wiki-plan.ts";
import {
  type Contract, type Entry, type ServiceDecl, type Setting, type Sink,
  contractOf, extractFile, importsOf, isCodePath, isTestPath, manifestEntries, maybeContract, moduleIndex, resolveImport, schedulesOf, servicesOf, settingsOfEnvFile, settingsOfYaml,
} from "./flows-extract.ts";

export type { Contract, Entry, ServiceDecl, Setting, Sink } from "./flows-extract.ts";

export const MAX_HOPS = 4;
export const PATHS_PER_ENTRY = 10;
export const MAX_PATHS = 500;

export type FlowPath = { entry: string /* source of the entry */; sink: string /* source of the sink */; hops: number; via: string[] /* files, entry first */; reach: "imports" };
export type Modules = { parts: { id: string; files: number }[]; edges: { from: string; to: string; count: number }[]; groups: { name: string; parts: string[] }[] };
export type RepoFlows = { id: string; entries: Entry[]; sinks: Sink[]; settings: Setting[]; contracts: Contract[]; services: ServiceDecl[]; modules: Modules; paths: FlowPath[] };

export type NodeKind = "service" | "cli" | "store" | "broker" | "external";
export type SysNode = { id: string; label: string; kind: NodeKind; sources: string[] };
export type SysEdgeKind = "http" | "sql" | "queue" | "setting" | "depends";
export type SysEdge = { from: string; to: string; kind: SysEdgeKind; label: string; dashed?: boolean; contract?: string; sources: string[] };
export type System = { nodes: SysNode[]; edges: SysEdge[] };
export type Flows = { v: 1; repos: RepoFlows[]; system: System };

const uniq = <T>(xs: T[]) => [...new Set(xs)];
const byFileLine = (a: { file: string; line: number }, b: { file: string; line: number }) => a.file.localeCompare(b.file) || a.line - b.line;

// ---------- one repo ----------

const moduleOf = (path: string) => partOf(path) ?? (path.includes("/") ? path.split("/")[0] : ".");

/** Pure: the paths from each entry point to the sinks its file can reach over imports, within 4 hops (a file reaches itself in 0). */
export function pathsOf(entries: Pick<Entry, "file" | "source">[], sinks: Pick<Sink, "file" | "source">[], imports: Map<string, string[]>): FlowPath[] {
  const sinksIn = new Map<string, string[]>();
  for (const s of sinks) sinksIn.set(s.file, [...(sinksIn.get(s.file) ?? []), s.source]);
  const out: FlowPath[] = [];
  for (const e of entries) {
    const prev = new Map<string, string | undefined>([[e.file, undefined]]);
    const depth = new Map<string, number>([[e.file, 0]]);
    let level = [e.file];
    for (let h = 0; level.length; h++) {
      if (h >= MAX_HOPS) break;
      const next: string[] = [];
      for (const f of level)
        for (const t of imports.get(f) ?? []) {
          if (prev.has(t)) continue;
          prev.set(t, f);
          depth.set(t, h + 1);
          next.push(t);
        }
      level = next;
    }
    const reached = [...depth].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
    const found = reached.flatMap(([f, hops]) => (sinksIn.get(f) ?? []).map((sink) => ({ f, hops, sink })));
    for (const { f, hops, sink } of found.slice(0, PATHS_PER_ENTRY)) {
      const via: string[] = [];
      for (let at: string | undefined = f; at !== undefined; at = prev.get(at)) via.unshift(at);
      out.push({ entry: e.source, sink, hops, via, reach: "imports" });
    }
  }
  return out.slice(0, MAX_PATHS);
}

/** Pure: groups from an architecture tool's layers (`tach.toml`, import-linter's `.importlinter`), by the parts they name. */
export function groupsOf(parts: string[], configs: { file: string; text: string }[]): { name: string; parts: string[] }[] {
  const match = (name: string) => {
    const n = name.replace(/\./g, "/").replace(/^\/+|\/+$/g, "");
    return parts.filter((p) => p === n || p.endsWith(`/${n}`) || n.startsWith(`${p}/`) || p.split("/").pop() === n.split("/")[0]);
  };
  const found = configs.flatMap(({ file, text }) => {
    if (file.endsWith("tach.toml")) {
      return text.split(/^\[\[modules\]\]/m).slice(1).flatMap((chunk) => {
        const path = /^\s*path\s*=\s*["']([^"']+)["']/m.exec(chunk)?.[1];
        const layer = /^\s*layer\s*=\s*["']([^"']+)["']/m.exec(chunk)?.[1];
        return path && layer ? [{ name: layer, parts: match(path) }] : [];
      });
    }
    if (/\.importlinter$|import-linter\./.test(file)) {
      return [...text.matchAll(/^layers\s*=\s*\n((?:[ \t]+\S.*\n?)+)/gm)].flatMap((m) =>
        m[1].split("\n").map((l) => l.trim().replace(/[|:]/g, "").trim()).filter(Boolean).map((l) => ({ name: l.split(".").pop()!, parts: match(l) })),
      );
    }
    return [];
  });
  const merged = new Map<string, string[]>();
  for (const g of found) merged.set(g.name, uniq([...(merged.get(g.name) ?? []), ...g.parts]));
  return [...merged].map(([name, ps]) => ({ name, parts: ps.sort() })).filter((g) => g.parts.length).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Pure: everything flows says of one repo, from its tracked files and a way to read one. Tests, fixtures and vendored
 * code are left out; so is every language but Python and TypeScript/JavaScript (they have only the system level).
 */
export function repoFlows(id: string, files: string[], read: (path: string) => string | undefined): RepoFlows {
  const entries: Entry[] = [];
  const sinks: Sink[] = [];
  const settings: Setting[] = [];
  const contracts: Contract[] = [];
  const services: ServiceDecl[] = [];
  const configs: { file: string; text: string }[] = [];
  const code = files.filter((f) => isCodePath(f) && !isTestPath(f));
  const texts = new Map<string, string>();
  const fileSet = new Set(files);
  const src = (file: string, line: number) => `${id}:${file}:${line}`;

  for (const f of files) {
    const isCode = isCodePath(f) && !isTestPath(f);
    const base = f.split("/").pop() ?? f;
    const wantsText = isCode || /\.ya?ml$/.test(f) || base === "pyproject.toml" || base === "package.json" || /\.env/.test(base) || maybeContract(f) || /(^|\/)(tach\.toml|\.importlinter|import-linter\.\w+)$/.test(f);
    if (!wantsText) continue;
    if (!isCode && isTestPath(f) && !/\.ya?ml$/.test(f)) continue;
    const text = read(f);
    if (text === undefined) continue;
    if (isCode) {
      texts.set(f, text);
      const x = extractFile(id, f, text);
      entries.push(...x.entries);
      sinks.push(...x.sinks);
      settings.push(...x.settings);
    }
    entries.push(...manifestEntries(id, f, text), ...schedulesOf(id, f, text));
    settings.push(...settingsOfEnvFile(id, f, text), ...settingsOfYaml(id, f, text));
    services.push(...servicesOf(`repo:${id}`, f, text, src).map((s) => ({ ...s, ...(s.build && !s.origin.endsWith(":ci") ? { repo: id } : {}) })));
    const c = maybeContract(f) ? contractOf(id, f, text) : undefined;
    if (c) contracts.push(c);
    if (/(^|\/)(tach\.toml|\.importlinter|import-linter\.\w+)$/.test(f)) configs.push({ file: f, text });
  }

  // the code that reads a contract: it names the file
  for (const c of contracts) {
    const name = c.file.split("/").pop()!;
    c.readers = code.flatMap((f) => (texts.get(f) ?? "").split("\n").flatMap((l, i) => (l.includes(name) ? [src(f, i + 1)] : []))).slice(0, 5);
  }

  const index = moduleIndex(code);
  const codeSet = new Set(code);
  const imports = new Map<string, string[]>();
  for (const f of code) imports.set(f, uniq((importsOf(f, texts.get(f) ?? "").flatMap((s) => resolveImport(f, s, fileSet, index) ?? [])).filter((t) => codeSet.has(t) && t !== f)));

  const partFiles = new Map<string, number>();
  for (const f of code) partFiles.set(moduleOf(f), (partFiles.get(moduleOf(f)) ?? 0) + 1);
  const edgeCount = new Map<string, number>();
  for (const [from, tos] of imports) for (const to of tos) if (moduleOf(from) !== moduleOf(to)) edgeCount.set(`${moduleOf(from)}\0${moduleOf(to)}`, (edgeCount.get(`${moduleOf(from)}\0${moduleOf(to)}`) ?? 0) + 1);
  const parts = [...partFiles].map(([pid, n]) => ({ id: pid, files: n })).sort((a, b) => a.id.localeCompare(b.id));

  const order = <T extends { file: string; line: number }>(xs: T[]) => [...xs].sort(byFileLine);
  const uniqBy = <T extends { source: string }>(xs: T[], key: (x: T) => string) => [...new Map(xs.map((x) => [key(x), x])).values()];
  const e = uniqBy(order(entries), (x) => `${x.source}|${x.name}`);
  const s = uniqBy(order(sinks), (x) => `${x.source}|${x.name}`);
  return {
    id, entries: e, sinks: s,
    settings: uniqBy(order(settings), (x) => `${x.source}|${x.name}`),
    contracts: contracts.sort((a, b) => a.file.localeCompare(b.file)),
    services,
    modules: {
      parts,
      edges: [...edgeCount].map(([k, count]) => ({ from: k.split("\0")[0], to: k.split("\0")[1], count })).sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to)),
      groups: groupsOf(parts.map((p) => p.id), configs),
    },
    paths: pathsOf(e, s, imports),
  };
}

// ---------- the system ----------

const STORE = /\b(postgres(ql)?|mysql|mariadb|mongo(db)?|redis|sqlite|cassandra|clickhouse|elasticsearch|timescale|cockroach|dynamodb)\b/i;
const BROKER = /\b(kafka|redpanda|rabbitmq|nats|activemq|localstack|sqs)\b/i;
const LOCAL = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\])$/;
const BROKER_OF: Record<string, RegExp> = { kafka: /kafka|redpanda/i, rabbitmq: /rabbit/i, sqs: /sqs|localstack/i, redis: /redis/i, nats: /nats/i };

const hostOf = (url: string): string | undefined => /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?(\[[^\]]*\]|[^:/?#]*)/i.exec(url)?.[1];

const norm = (p: string) =>
  p.split(/[?#]/)[0].replace(/\/+$/, "").split("/").map((s) => (/^(\{[^}]*\}|:\w+|<[^>]*>|\[[^\]]*\])$/.test(s) ? "*" : s)).join("/") || "/";

/** Pure: whether a request path reaches a route (`{id}`, `:id`, `<id>` match any segment; a route under a prefix the call carries matches by its end). */
export function routeMatches(route: string, call: string): boolean {
  const r = norm(route).split("/").filter(Boolean);
  const c = norm(call).split("/").filter(Boolean);
  if (!r.length) return !c.length;
  if (r.length > c.length) return false;
  const tail = c.slice(c.length - r.length);
  return r.every((s, i) => s === "*" || tail[i] === "*" || s === tail[i]);
}

const methodsAgree = (a?: string, b?: string) => !a || !b || a === "ANY" || b === "ANY" || a === b;

/** Pure: a service's own kind: a datastore, a broker or an application. */
const classify = (d: ServiceDecl): "store" | "broker" | "app" => {
  const text = `${d.image ?? ""} ${d.kind === "postgres" ? "postgres" : ""}`;
  return d.kind === "postgres" || (STORE.test(text) && !BROKER.test(text)) ? "store" : BROKER.test(text) ? "broker" : "app";
};

export type StackInput = { name: string; services: ServiceDecl[] };

/** Pure: the system graph from the repos' flows and the services declared by stacks, compose files and CI. */
export function systemGraph(repos: RepoFlows[], stacks: StackInput[] = []): System {
  const nodes = new Map<string, SysNode>();
  const edges = new Map<string, SysEdge>();
  const addNode = (n: SysNode) => {
    const old = nodes.get(n.id);
    nodes.set(n.id, old ? { ...old, sources: uniq([...old.sources, ...n.sources]) } : { ...n, sources: uniq(n.sources) });
  };
  const addEdge = (e: SysEdge) => {
    if (e.from === e.to || !e.sources.length) return;
    const key = `${e.from}>${e.to}>${e.kind}${e.kind === "http" ? `>${e.label}` : ""}`;
    const old = edges.get(key);
    if (!old) return void edges.set(key, { ...e, sources: uniq(e.sources) });
    edges.set(key, { ...old, dashed: old.dashed && e.dashed ? true : undefined, contract: old.contract ?? e.contract, sources: uniq([...old.sources, ...e.sources]) });
  };

  // services: stacks first, then compose files and CI of the repos; the first of a name wins
  const decls = [...stacks.flatMap((s) => s.services), ...repos.flatMap((r) => r.services)];
  const unique = decls.filter((d, i) => decls.findIndex((x) => x.name === d.name) === i);
  const repoIds = repos.map((r) => r.id);
  const ownerOf = (d: ServiceDecl): string | undefined => {
    if (d.repo) return d.repo;
    const mounted = repoIds.find((id) => d.mounts.some((m) => m.includes(`{worktree:${id}}`)) || Object.values(d.env).some((v) => v.includes(`{worktree:${id}}`)));
    if (mounted) return mounted;
    if (classify(d) !== "app") return undefined;
    const words = (s: string) => s.toLowerCase().split(/[-_.]/);
    const exact = repoIds.filter((id) => id === d.name);
    const part = repoIds.filter((id) => words(id).includes(d.name.toLowerCase()));
    return exact.length === 1 ? exact[0] : part.length === 1 ? part[0] : undefined;
  };
  const owner = new Map(unique.map((d) => [d.name, ownerOf(d)]));
  const idOfDecl = (d: ServiceDecl) => {
    const kind = classify(d);
    const own = owner.get(d.name);
    return kind === "store" ? `store:${d.name}` : kind === "broker" ? `broker:${d.name}` : own ? `repo:${own}` : `svc:${d.name}`;
  };
  const declNode = new Map(unique.map((d) => [d.name, idOfDecl(d)]));
  for (const d of unique) {
    const kind = classify(d);
    const own = owner.get(d.name);
    if (kind === "app" && own) continue; // the repo's own node says it
    addNode({ id: idOfDecl(d), label: `${d.name}${d.image && kind !== "app" ? ` (${d.image.split("/").pop()})` : ""}`, kind: kind === "app" ? "service" : kind, sources: [d.source] });
  }

  // repos: a node when they take or send data, or run as a service
  const repoNode = (r: RepoFlows) => `repo:${r.id}`;
  for (const r of repos) {
    const sources = [...r.entries, ...r.sinks].map((x) => x.source).slice(0, 3);
    const mapped = unique.filter((d) => owner.get(d.name) === r.id && classify(d) === "app").map((d) => d.source);
    if (!sources.length && !mapped.length) continue;
    const kinds = new Set(r.entries.map((e) => e.entry));
    addNode({ id: repoNode(r), label: r.id, kind: kinds.has("cli") && !kinds.has("http") && !kinds.has("consumer") && !mapped.length ? "cli" : "service", sources: [...sources, ...mapped].slice(0, 5) });
  }

  // a host in a URL → the node it names (a service of a stack, a repo by its id)
  const nodeOfHost = (host: string | undefined): string | undefined => {
    if (!host || LOCAL.test(host)) return undefined;
    const d = declNode.get(host) ?? declNode.get(host.split(".")[0]);
    return d ?? (repoIds.includes(host) ? `repo:${host}` : undefined);
  };
  const settingValue = (r: RepoFlows, name: string): { value?: string; source: string } | undefined => {
    const s = r.settings.find((x) => x.name === name && x.value);
    if (s) return { value: s.value, source: s.source };
    const own = unique.find((d) => owner.get(d.name) === r.id && d.env[name] !== undefined);
    return own ? { value: own.env[name], source: own.source } : undefined;
  };
  const contractFor = (a: RepoFlows, b: RepoFlows, method: string | undefined, path: string | undefined): string | undefined => {
    const shared = a.contracts.find((c) => b.contracts.some((o) => o.file === c.file));
    const routed = [...a.contracts, ...b.contracts].find((c) => path && c.routes?.some((x) => routeMatches(x.path, path) && methodsAgree(x.method, method)));
    return (routed ?? shared)?.file;
  };
  const storeFor = (host: string | undefined, scheme: string, source: string): string => {
    const d = nodeOfHost(host);
    if (d?.startsWith("store:")) return d;
    const id = `store:${scheme}`;
    addNode({ id, label: scheme, kind: "store", sources: [source] });
    return id;
  };

  const external = new Map<string, string[]>();
  for (const a of repos) {
    if (!nodes.has(repoNode(a))) continue;
    // HTTP calls: matched to a route of another repo, or to a service by the host that its URL names
    for (const s of a.sinks.filter((x) => x.sink === "http")) {
      const matches = s.path ? repos.filter((b) => b.id !== a.id && nodes.has(repoNode(b))).flatMap((b) => b.entries.filter((e) => e.entry === "http" && e.path && routeMatches(e.path, s.path!) && methodsAgree(e.method, s.method)).map((e) => ({ b, e }))) : [];
      const set = s.setting ? settingValue(a, s.setting) : undefined;
      const host = hostOf(s.url ?? set?.value ?? "");
      const viaHost = nodeOfHost(host);
      const label = `HTTP ${[s.method, s.path].filter(Boolean).join(" ")}`.trim();
      const sources = [s.source, ...(set ? [set.source] : [])];
      const hit = matches.filter((m) => !viaHost || viaHost === repoNode(m.b));
      if (hit.length) hit.forEach(({ b, e }) => addEdge({ from: repoNode(a), to: repoNode(b), kind: "http", label, ...(contractFor(a, b, s.method, s.path) ? { contract: contractFor(a, b, s.method, s.path) } : {}), sources: [...sources, e.source] }));
      else if (viaHost) addEdge({ from: repoNode(a), to: viaHost, kind: "http", label: `${label}${s.setting ? ` via ${s.setting}` : ""}`, dashed: true, sources });
      else if (host && !LOCAL.test(host) && !set) external.set(host, [...(external.get(host) ?? []), s.source]);
      else if (host && !LOCAL.test(host)) external.set(host, [...(external.get(host) ?? []), ...sources]);
    }
    // queues: producers and consumers meet at a broker
    const brokerFor = (client: string, sources: string[]) => {
      const d = unique.find((x) => classify(x) === "broker" && BROKER_OF[client]?.test(`${x.image ?? ""} ${x.name}`));
      const id = d ? idOfDecl(d) : `broker:${client}`;
      addNode({ id, label: d ? `${d.name} (${d.image?.split("/").pop() ?? client})` : client, kind: "broker", sources: d ? [d.source] : sources.slice(0, 3) });
      return id;
    };
    for (const lib of uniq(a.sinks.filter((x) => x.sink === "produce").map((x) => x.lib!))) {
      const mine = a.sinks.filter((x) => x.sink === "produce" && x.lib === lib);
      addEdge({ from: repoNode(a), to: brokerFor(lib, mine.map((x) => x.source)), kind: "queue", label: `${lib} publish ${uniq(mine.map((x) => x.topic)).join(", ")}`, sources: mine.map((x) => x.source) });
    }
    for (const lib of uniq(a.entries.filter((x) => x.entry === "consumer").map((x) => x.framework))) {
      const mine = a.entries.filter((x) => x.entry === "consumer" && x.framework === lib);
      addEdge({ from: brokerFor(lib, mine.map((x) => x.source)), to: repoNode(a), kind: "queue", label: `${lib} consume ${uniq(mine.map((x) => x.topic)).join(", ")}`, sources: mine.map((x) => x.source) });
    }
    // databases: the DSNs the repo reads name them; else the one datastore there is
    const dsns = a.settings.filter((x) => x.kind === "dsn" && x.value);
    const dbSinks = a.sinks.filter((x) => x.sink === "db");
    const verbs = uniq(dbSinks.map((x) => x.verb).filter((v): v is string => !!v)).sort();
    const sqlLabel = `SQL${verbs.length ? ` ${verbs.join(", ")}` : ""}`;
    for (const d of dsns) {
      const scheme = /^([a-z]+)/i.exec(d.value!)?.[1].replace(/ql$/, "") ?? "db";
      const target = storeFor(hostOf(d.value!), scheme, d.source);
      addEdge({ from: repoNode(a), to: target, kind: dbSinks.length ? "sql" : "setting", label: dbSinks.length ? sqlLabel : `setting ${d.name}`, ...(dbSinks.length ? {} : { dashed: true }), sources: [...dbSinks.map((x) => x.source), d.source] });
    }
    if (dbSinks.length && !dsns.length) {
      const stores = [...nodes.values()].filter((n) => n.kind === "store");
      if (stores.length === 1) addEdge({ from: repoNode(a), to: stores[0].id, kind: "sql", label: sqlLabel, dashed: true, sources: dbSinks.map((x) => x.source) });
    }
    // URL settings that no call explains
    for (const st of a.settings.filter((x) => x.kind === "url" && x.value)) {
      const to = nodeOfHost(hostOf(st.value!));
      if (to) addEdge({ from: repoNode(a), to, kind: "setting", label: `setting ${st.name}`, dashed: true, sources: [st.source] });
    }
  }
  for (const [host, sources] of [...external].sort((x, y) => x[0].localeCompare(y[0]))) {
    addNode({ id: `ext:${host}`, label: host, kind: "external", sources: sources.slice(0, 3) });
    for (const a of repos) {
      const mine = a.sinks.filter((x) => x.sink === "http" && sources.includes(x.source));
      if (mine.length) addEdge({ from: repoNode(a), to: `ext:${host}`, kind: "http", label: `HTTP ${uniq(mine.map((x) => [x.method, x.path].filter(Boolean).join(" "))).join(", ")}`.trim(), sources: mine.map((x) => x.source) });
    }
  }
  // what the services themselves say: environment URLs between them, and depends_on
  for (const d of unique) {
    const from = idOfDecl(d);
    for (const [name, value] of Object.entries(d.env)) {
      const to = nodeOfHost(hostOf(value));
      if (to && to !== from) {
        const store = to.startsWith("store:");
        addEdge({ from, to, kind: store ? "sql" : "setting", label: store ? `SQL (${name})` : `HTTP (${name})`, dashed: !store || undefined, sources: [d.source] });
      }
    }
    for (const dep of d.dependsOn) {
      const to = declNode.get(dep);
      if (to && to !== from) addEdge({ from, to, kind: "depends", label: "starts after", dashed: true, sources: [d.source] });
    }
  }
  // depends_on and setting edges say nothing when a better edge joins the same two nodes
  const all = [...edges.values()];
  const weak = (e: SysEdge) => e.kind === "depends" || e.kind === "setting";
  const kept = all.filter((e) => !weak(e) || !all.some((o) => o !== e && o.from === e.from && o.to === e.to && !weak(o)));
  return {
    nodes: [...nodes.values()].sort((a, b) => a.id.localeCompare(b.id)),
    edges: kept.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || a.label.localeCompare(b.label)),
  };
}
