// jig's module architecture, checked by dependency-cruiser (`bun run arch`), like tach for Python.
//
//   adapters    cli · acp · watch · report · push          people and editors
//   kernel      run · check · session · proxy · env ·      runs agents, git, processes
//               bench-run · bench-mine · snapshot · judge-run ·
//               policy-run · lessons-run · outcome-run
//   domain      config · graph · permissions · swarm ·     pure rules over configs and logs
//               stats · plugins · harness · runner · bench ·
//               metrics · objective · numbers · mine · judge · review ·
//               fingerprint · policy · lessons · outcome
//   contracts   live · telemetry · rpc · util              formats and small helpers
//
// A layer imports only from layers below it. Type-only imports are allowed across layers.
const layer = (...names) => `^src/(${names.join("|")})\\.ts$`;
const ADAPTERS = layer("cli", "acp", "watch", "ui", "report", "push");
const KERNEL = layer("run", "check", "session", "proxy", "env", "subtasks-check", "bench-run", "bench-mine", "snapshot", "judge-run", "policy-run", "lessons-run", "outcome-run");
const DOMAIN = layer("config", "graph", "permissions", "swarm", "team", "stats", "ui-data", "plugins", "harness", "runner", "bench", "metrics", "objective", "numbers", "mine", "judge", "review", "fingerprint", "policy", "lessons", "outcome");
const CONTRACTS = layer("live", "telemetry", "rpc", "util");
const value = { dependencyTypesNot: ["type-only"] };

module.exports = {
  forbidden: [
    { name: "no-circular", severity: "error", comment: "Modules form a DAG.", from: {}, to: { circular: true, ...value } },
    { name: "domain-not-kernel", severity: "error", comment: "Domain rules stay pure: they do not run agents or processes.", from: { path: DOMAIN }, to: { path: [KERNEL, ADAPTERS], ...value } },
    { name: "contracts-are-leaves", severity: "error", comment: "Contracts (live, telemetry, rpc, util) depend on nothing in jig above them.", from: { path: CONTRACTS }, to: { path: [DOMAIN, KERNEL, ADAPTERS], ...value } },
    { name: "kernel-not-adapters", severity: "error", comment: "The kernel does not know who watches it: adapters use the live contract.", from: { path: KERNEL }, to: { path: ADAPTERS, ...value } },
    { name: "watch-only-live", severity: "error", comment: "jig watch and jig ui read the live contract, the stats reducer and their own pure data, like any other UI.", from: { path: layer("watch", "ui") }, to: { path: "^src/", pathNot: layer("watch", "ui", "live", "stats", "ui-data"), ...value } },
    { name: "pure-no-process", severity: "error", comment: "Pure modules do not spawn processes.", from: { path: layer("config", "graph", "permissions", "swarm", "team", "stats", "ui-data", "live", "telemetry", "metrics", "objective", "numbers", "mine", "judge", "review", "policy", "lessons", "outcome") }, to: { path: "^(node:)?child_process$" } },
    { name: "src-not-test", severity: "error", comment: "Shipped code does not import tests.", from: { path: "^(src|plugins)/" }, to: { path: "^test/" } },
    { name: "no-dev-deps-shipped", severity: "error", comment: "What ships (src, plugins) uses dependencies, not devDependencies.", from: { path: "^(src|plugins)/" }, to: { dependencyTypes: ["npm-dev"], ...value } },
    { name: "no-unknown-deps", severity: "error", comment: "Every package imported is declared in package.json.", from: {}, to: { dependencyTypes: ["npm-no-pkg", "npm-unknown", "unknown", "undetermined"] } },
    { name: "no-orphans", severity: "warn", comment: "A module nothing imports is dead code or an entry point.", from: { orphan: true, path: "^src/", pathNot: layer("cli", "subtasks-check") }, to: {} },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.json" },
    enhancedResolveOptions: { extensions: [".ts", ".js"] },
  },
};
