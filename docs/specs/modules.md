# Spec: jig as composable modules, with the UI apart (`modules`)

Status: draft.

## Why

jig is now first of all an engineer's own SDLC tool. With it, a person:
- onboards to a project fast, with its **context**;
- builds a fitting **flow** for writing code;
- **traces** what happened, to know where things stand;
- and, on the side, uses a **lab** that says which flow works.

These should be modules a person can use alone or together, joined by documented file formats (the contracts), not by shared internals. The CLI is the core. The UI is a separate component that reads only the contracts, like any other UI would.

Today the code is split by layer only (contracts, domain, kernel, adapters), and the CLI is one flat list of commands. This spec adds the module split, the command namespaces and the separate UI package. It changes no behaviour.

## Modules

Directories under `src/`, each holding its own pure (domain) and kernel files:

| module | what it is for | files today |
|---|---|---|
| `src/flow/` | workflows: config, graph, checks, running agents, the proxy | config, graph, permissions, swarm, team, harness, runner, plugins, review, judge, fingerprint, metrics, run, check, session, proxy, env, subtasks-check, snapshot, judge-run |
| `src/context/` | what agents know beyond the task | lessons, lessons-run (more in `docs/specs/context.md`, later) |
| `src/trace/` | what happened and what became of it | stats, report, outcome, outcome-run, push |
| `src/lab/` | evidence and recommendations | bench, bench-run, bench-mine, mine, objective, numbers, policy, policy-run |
| `src/cli/` | the commands and editors | cli, acp, watch |

The placement above is a starting point. A file used by several modules goes to the lowest module that needs it. List the final placement in the deviations.

**Allowed imports between modules** (a DAG, enforced by `bun run arch` next to today's layer rules, which stay):
- `contracts` → nothing;
- `context` → contracts;
- `flow` → contracts, context;
- `trace` → contracts, flow;
- `lab` → contracts, flow, trace, context;
- `cli` → all.

Where code today breaks this, invert the dependency: the higher module passes a function or data in. The known breaks:
- `run` imports `policy` and `policy-run`. The CLI should compute the run's policy and recommendation and pass them into the run.
- `metrics` imports `numbers` (lab) and `stats`. Both are pure, so they can sit lower: `stats` goes to contracts (below), `numbers` to flow or contracts.
- `outcome-run` imports `bench` to tell benchmark runs apart. The benchmark state is a contract; reading which runs belong to a benchmark can sit in contracts.
- `report` imports `policy-run` and `run`. Its by-zone and by-variant parts move to lab.

## Contracts as a package

`packages/contracts/` is a workspace package, `@jig/contracts`. It holds:
- the formats: `live`, `telemetry`, `rpc`, `util`;
- the pure readers of the live log that a UI needs: the stats reducer and the run summary;
- what else the UI needs, if it depends only on contracts and types.

The root `package.json` declares the workspace (`"workspaces": ["packages/*"]`). The root stays the `jig-cli` package. Code imports `@jig/contracts/<file>`.

Document each file format a module writes and another reads in `docs/CONTRACTS.md`:
- the live log (it points to `docs/LIVE.md`);
- `run.json` and `factory.json` in a run's directory;
- `outcome.json`;
- the telemetry file;
- the benchmark state.

For each, say which module writes it and which modules read it.

## The UI as its own package

`packages/ui/` is a workspace package, `@jig/ui`, with a bin `jig-ui` (`--port`, `--open`, `--home` for `$JIG_HOME`). It holds today's `ui.ts` and `ui-data.ts`.
- It imports only `@jig/contracts` and its own files. It reads the run directories under `$JIG_HOME`; it never imports `src/`.
- The run graph on a run's page comes from `factory.json` as today. If drawing it needs a pure function of `flow` (`describe`), move that function to contracts, or have the kernel write `graph.json` beside `factory.json` at run start (documented in `docs/CONTRACTS.md`). With `graph.json`, an older run without it shows no graph and says why.
- `jig ui` stays a command: it starts `jig-ui` from the workspace, passing its flags.
- The rule "watch and ui read only the live contract" becomes: `packages/ui` imports nothing outside `packages/ui` and `@jig/contracts` (an arch rule).

## Command namespaces

```
jig flow    init | plan | check | run | graph ... | watch | steer | acp | plugins
jig trace   runs (today's report) | stats | outcomes | push
jig lab     bench ... | experiment | recommend | policy check | report --by-zone | report --by-variant
jig context (reserved; prints that it comes next)
jig ui
```

- **Every command of today stays,** with the same flags and output, as an alias of its new name. Scripts, tests, the README examples and the dogfood factory keep working. The help lists the new names, grouped, with a line saying the old names still work.
- `jig report --by-zone` and `--by-variant` move to `jig lab report`; plain `jig report` is `jig trace runs`.

## Not in this spec

- Imports, merge priorities and a lock file for factories. That is `docs/specs/compose.md`, next.
- The context module's features (onboarding, wiki, project MCPs).
- Publishing the packages.

## Tests

- All existing tests pass, moved with their code where their imports change. Tests that run `jig <old command>` keep the old names. Add one integration test per namespace that runs a new name, and one that compares its output with the old name's.
- An arch test: a fixture import that breaks the module DAG, and one from `packages/ui` into `src/`, are both reported by `bun run arch`.
- `packages/ui` has its own test: it serves a run page from a `$JIG_HOME` made in the test, with no import from `src/`.
- Update `AGENTS.md` (the architecture section), `.dependency-cruiser.cjs`, `stryker.config.json` (paths), the README and `factory/factory.yaml` (prose and paths) to the new layout.
- Keep `bun run verify` green. `bench/` task snapshots stay as they are (they point at old commits).
