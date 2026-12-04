// The formats of a project workspace as a reader needs them (docs/CONTRACTS.md): map.json, insights.json,
// flows.json, a wiki page's front matter and stack.yaml as served. Types only; `src/context` writes them.

// ---------- map.json ----------

export type Kind = "build" | "test" | "lint" | "typecheck" | "format" | "arch" | "other";
/** `run` is what to type; `name` what the project calls it; `found` where (file, and line where cheap). */
export type Command = { name: string; run: string; kind: Kind; found: string };
export type Ci = { file: string; triggers: string[]; jobs: string[] };

export type Remote = { host: string; path: string };
export type NamedRemote = Remote & { name?: string };
export type SameOrigin = { a: string; b: string; remote: string; aAhead: number; bAhead: number; differ: number; drifted: string[] };
export type SharedDir = { a: string; b: string; dir: string; identical: number; differ: number; onlyA: number; onlyB: number; drifted: string[] };
export type Edge = { from: string; to: string; via: string };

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

export type ProjectMap = { name: string; repos: RepoMap[]; sameOrigin: SameOrigin[]; shared: SharedDir[]; dependsOn: Edge[]; mentions: Edge[]; scanned?: Record<string, string> /* repo id → when it was scanned (ISO time) */; stacks?: string[] /* docs/specs/stacks.md */ };

// ---------- insights.json ----------

export type Hotspot = { path: string; recent: number; total: number };
export type CoChange = { a: string; b: string; together: number; aAlone: number; bAlone: number };
export type Fixes = { reverts: { hash: string; subject: string }[]; fixes: { dir: string; fixes: number; commits: number }[]; fixCommits: number };
export type People = { dir: string; people: number; topShare: number };
export type StaleDoc = { path: string; last: number; codeChanged: number };
export type MarkerInsight = { tag: string; path: string; line: number; text: string; source: string };
export type ReviewComment = { pr: number; path?: string; line?: number; text: string; source: string };

export type RepoInsights = {
  id: string;
  commit: string;
  markers: MarkerInsight[];
  hotspots: Hotspot[]; // code
  docHotspots: Hotspot[];
  cochange: CoChange[]; // at least one file is code
  docCochange: CoChange[]; // two docs
  fixes: Fixes;
  people: People[];
  stale: StaleDoc[];
  reviews?: ReviewComment[]; // only with --gh
};

// ---------- flows.json ----------

export type Driver = { store: "sqlite" | "duckdb" | "leveldb" | "lmdb" | "postgres" | "mysql"; embedded?: true; name?: string /* the embedded store's file */ };
export type Confidence = "low";
export type Entry = {
  kind: "entry"; entry: "http" | "cli" | "consumer" | "schedule"; name: string; framework: string;
  file: string; line: number; source: string; method?: string; path?: string; topic?: string; confidence?: Confidence;
};
export type Sink = {
  kind: "sink"; sink: "db" | "http" | "produce" | "file" | "process"; name: string; lib?: string;
  file: string; line: number; source: string; method?: string; path?: string; url?: string; setting?: string; topic?: string; verb?: string; confidence?: Confidence;
  driver?: Driver /* a db sink's; absent when unknown */; self?: true /* a call without a host: to the repo's own service */;
};
export type Setting = { name: string; kind: "url" | "dsn"; value?: string; file: string; line: number; source: string };
export type Contract = { file: string; kind: "jsonschema" | "openapi" | "protobuf" | "avro" | "graphql"; source: string; routes?: { method: string; path: string }[]; readers: string[] };
export type ServiceDecl = {
  origin: string; name: string; image?: string; kind?: "http" | "postgres" | "tcp"; build?: boolean; repo?: string;
  env: Record<string, string>; dependsOn: string[]; mounts: string[]; source: string;
};
export type LiteralUse = { source: string; call?: true; method?: string };
export type RouteLiteral = { path: string; file: string; line: number; source: string; uses: LiteralUse[] };

export type FlowPath = { entry: string /* source of the entry */; sink: string /* source of the sink */; hops: number; via: string[] /* files, entry first */; reach: "imports" };
export type Modules = { parts: { id: string; files: number }[]; edges: { from: string; to: string; count: number }[]; groups: { name: string; parts: string[] }[] };
export type RepoFlows = { id: string; entries: Entry[]; sinks: Sink[]; settings: Setting[]; contracts: Contract[]; services: ServiceDecl[]; modules: Modules; paths: FlowPath[]; literals?: RouteLiteral[] };

export type NodeKind = "service" | "cli" | "store" | "broker" | "external";
export type SysNode = { id: string; label: string; kind: NodeKind; sources: string[]; note?: string };
export type SysEdgeKind = "http" | "sql" | "queue" | "setting" | "depends";
export type SysEdge = { from: string; to: string; kind: SysEdgeKind; label: string; dashed?: boolean; confidence?: "low"; contract?: string; sources: string[] };
export type System = { nodes: SysNode[]; edges: SysEdge[] };
export type Flows = { v: 1; repos: RepoFlows[]; system: System };

// ---------- the wiki and stacks ----------

export type WikiSource = { repo: string; path: string; blob?: string } | { repo: string; commit: string };
export type WikiFront = { title: string; kind: string; sources: WikiSource[]; updated?: string };

export type ServedService = { port?: number; kind?: string; health?: string; user?: string; database?: string };
export type ServedStack = {
  name: string;
  services: Record<string, ServedService>;
  builds: { repo: string; image: string; command: string }[];
  smoke: { repo: string; command: string }[];
  compose?: { repo: string; path: string };
  problem?: string;
};
