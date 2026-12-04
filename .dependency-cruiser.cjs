// jig's architecture, checked by dependency-cruiser (`bun run arch`), like tach for Python.
//
// Layers (a layer imports only from layers below it; type-only imports are allowed across layers):
//
//   adapters    cli/{cli,acp,watch} · trace/{report,push} · lab/report · ui/{cli,ui}    people and editors
//   kernel      flow/{run,check,session,proxy,env,subtasks-check,snapshot,judge-run} ·  runs agents, git, processes
//               lab/{bench-run,bench-mine,policy-run} · context/lessons-run · trace/outcome-run
//   domain      flow/{config,graph,permissions,swarm,team,plugins,harness,runner,       pure rules over configs and logs
//               metrics,numbers,judge,review,fingerprint,run-policy,root} ·
//               context/{lessons,task-text} · trace/outcome · lab/{bench,mine,objective,policy} ·
//               cli/names · ui/{ui-data,options}
//   contracts   packages/contracts (live, stats, trace, limits, machine, ...)           formats and small helpers
//
// Modules (a DAG; type-only imports count):
//
//   contracts → nothing          context → contracts          flow → contracts, context
//   trace → contracts, flow      lab → contracts, flow, trace, context                  cli → all
//   packages/ui → contracts
const files = (dir, ...names) => `^${dir}/(${names.join("|")})\\.ts$`;
const any = (...paths) => paths.join("|");
const UI = "packages/ui/src";
const ADAPTERS = any(files("src/cli", "cli", "acp", "watch", "wiki", "stack"), files("src/trace", "report", "push"), files("src/lab", "report"), files(UI, "cli", "ui", "projects"));
const KERNEL = any(
  files("src/flow", "run", "check", "session", "proxy", "env", "subtasks-check", "snapshot", "judge-run", "lock-run", "stack-run", "usage-run"),
  files("src/lab", "bench-run", "bench-mine", "policy-run"),
  files("src/context", "lessons-run", "scan-run", "workspace-run", "mcp-run", "wiki-read", "wiki-run", "stack-init", "flows-run"),
  files("src/trace", "outcome-run"),
);
const DOMAIN = any(
  files("src/flow", "config", "compose", "lock", "graph", "permissions", "swarm", "team", "plugins", "harness", "runner", "metrics", "numbers", "judge", "review", "fingerprint", "run-policy", "root", "stack-plan"),
  files("src/context", "lessons", "task-text", "project", "commands", "markers", "analysis", "relations", "map", "insights", "render", "answers", "gates", "gitlog", "wiki", "wiki-plan", "stack", "stack-detect", "flows", "flows-extract", "flows-drivers", "flows-literals", "flows-render", "flows-plan", "mermaid"),
  files("src/trace", "outcome"),
  files("src/lab", "bench", "mine", "objective", "policy"),
  files("src/cli", "names"),
  files(UI, "ui-data", "options"),
);
const CONTRACTS = "^packages/contracts/";
const PURE = any(
  files("src/flow", "config", "compose", "lock", "graph", "permissions", "swarm", "team", "metrics", "numbers", "judge", "review", "run-policy", "root", "stack-plan"),
  files("src/context", "lessons", "task-text", "project", "commands", "markers", "analysis", "relations", "map", "insights", "render", "answers", "gates", "gitlog", "wiki", "wiki-plan", "stack", "stack-detect", "flows", "flows-extract", "flows-drivers", "flows-literals", "flows-render", "flows-plan", "mermaid"),
  files("src/trace", "outcome"),
  files("src/lab", "objective", "mine", "policy"),
  files("src/cli", "names"),
  files(UI, "ui-data", "options"),
  files("packages/contracts", "live", "telemetry", "stats", "summary", "run-files", "bench-state", "trace", "trace-format", "limits", "limit-readings", "machine", "models", "todos", "usage", "subagents", "project-files", "project-api", "wiki-fresh", "flows-layout", "flows-read", "context-calls", "markdown"),
);
const SHIPPED = "^(src|plugins|packages/contracts|packages/ui/src)/";
const value = { dependencyTypesNot: ["type-only"] };

/** A module may import its own files and those of the modules named: everything else in src/ and packages/ is forbidden. */
const moduleRule = (name, ...allowed) => ({
  name: `module-${name}`,
  severity: "error",
  comment: `The module ${name} imports only: ${[name, ...allowed].join(", ")} (docs/specs/modules.md).`,
  from: { path: `^src/${name}/` },
  to: { path: "^(src|packages)/", pathNot: any(`^src/${name}/`, ...allowed.map((m) => (m === "contracts" ? CONTRACTS : `^src/${m}/`))) },
});

module.exports = {
  forbidden: [
    { name: "no-circular", severity: "error", comment: "Imports form a DAG.", from: {}, to: { circular: true, ...value } },

    { name: "module-contracts", severity: "error", comment: "The contracts depend on nothing else of jig.", from: { path: CONTRACTS }, to: { path: "^(src|packages|plugins|scripts|test)/", pathNot: CONTRACTS } },
    moduleRule("context", "contracts"),
    moduleRule("flow", "contracts", "context"),
    moduleRule("trace", "contracts", "flow"),
    moduleRule("lab", "contracts", "flow", "trace", "context"),
    moduleRule("cli", "contracts", "context", "flow", "trace", "lab"),
    { name: "ui-only-contracts", severity: "error", comment: "The UI reads only the contracts, like any other UI: nothing outside packages/ui and @jig/contracts.", from: { path: "^packages/ui/" }, to: { pathNot: "^packages/(ui|contracts)/", dependencyTypesNot: ["core"], path: "^(src|packages|plugins|scripts|test|node_modules)/" } },
    { name: "watch-only-live", severity: "error", comment: "jig watch reads the live contract, its pure readers (stats, trace, limits), like any other UI.", from: { path: files("src/cli", "watch") }, to: { path: "^(src|packages)/", pathNot: files("packages/contracts", "live", "stats", "trace", "trace-format", "limits", "limit-readings", "models", "todos", "usage", "subagents") } },

    { name: "domain-not-kernel", severity: "error", comment: "Domain rules stay pure: they do not run agents or processes.", from: { path: DOMAIN }, to: { path: any(KERNEL, ADAPTERS), ...value } },
    { name: "contracts-are-leaves", severity: "error", comment: "The contracts are the lowest layer.", from: { path: CONTRACTS }, to: { path: any(DOMAIN, KERNEL, ADAPTERS), ...value } },
    { name: "kernel-not-adapters", severity: "error", comment: "The kernel does not know who watches it: adapters use the live contract.", from: { path: KERNEL }, to: { path: ADAPTERS, ...value } },
    { name: "pure-no-process", severity: "error", comment: "Pure files do not spawn processes.", from: { path: PURE }, to: { path: "^(node:)?child_process$" } },
    { name: "src-not-test", severity: "error", comment: "Shipped code does not import tests.", from: { path: SHIPPED }, to: { path: "(^|/)test/" } },
    { name: "no-dev-deps-shipped", severity: "error", comment: "What ships (src, packages, plugins) uses dependencies, not devDependencies.", from: { path: SHIPPED }, to: { dependencyTypes: ["npm-dev"], ...value } },
    { name: "no-unknown-deps", severity: "error", comment: "Every package imported is declared in package.json.", from: {}, to: { dependencyTypes: ["npm-no-pkg", "npm-unknown", "unknown", "undetermined"] } },
    { name: "no-orphans", severity: "warn", comment: "A file nothing imports is dead code or an entry point.", from: { orphan: true, path: "^(src|packages)/", pathNot: any(files("src/cli", "cli"), files("src/flow", "subtasks-check"), files(UI, "cli")) }, to: {} },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: { path: "^packages/ui/static/(app|feed|diagram|project)\\.js$" }, // the browser's own scripts: they import by URL
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.json" },
    enhancedResolveOptions: { extensions: [".ts", ".js"] },
  },
};
