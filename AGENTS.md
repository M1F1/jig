# Working on jig (for agents and people)

jig is a harness-agnostic software factory: it runs coding agents (OpenCode, Claude Code, Codex,
Cursor, ...) over ACP through a workflow of stages with gates, and measures every run. This repo is
also built with jig: `factory/factory.yaml` is the factory jig uses on itself.

## Check your change

```sh
bun run verify       # typecheck, lint, architecture, unit and integration tests (all must pass)
bun run test:unit    # the fast loop: pure functions only, ~0.5 s
bun run mutate       # mutation tests on the pure core (slow; report in .stryker/report.html)
bun run test:e2e     # a real OpenCode run of the demo (slow, spends tokens; on request only)
```

## The test pyramid

| layer | where | what | rule |
|---|---|---|---|
| unit | `test/unit` | pure functions, properties (fast-check) | no processes, no git, no agents; milliseconds |
| integration | `test/integration`, `packages/ui/test` | the kernel with the scripted agent (`test/fake-agent.ts`), git worktrees, the proxy, check plugins; the UI over run directories it writes itself | seconds; no network beyond localhost, no real harness |
| e2e | `test/e2e` | a real harness on the demo factory | opt-in (`JIG_E2E=1`) |

New logic goes into a pure function with unit tests (examples and, for invariants, a property in
`test/unit/properties.test.ts`). The integration test only shows that the parts are wired together.
Mutation testing (`bun run mutate`) tells you if the unit tests would notice a broken line.
`packages/ui/test` imports nothing from `src/`.

## Architecture (enforced: `bun run arch`, rules in `.dependency-cruiser.cjs`)

### Modules

jig is a set of modules joined by file formats ([docs/CONTRACTS.md](docs/CONTRACTS.md)), not by shared internals.

| module | what it is for | imports |
|---|---|---|
| `packages/contracts` (`@jig/contracts`) | file formats and the pure readers a UI needs | nothing of jig |
| `src/context` | what agents know beyond the task | contracts |
| `src/flow` | workflows: config, graph, checks, running agents, the proxy | contracts, context |
| `src/trace` | what happened and what became of it | contracts, flow |
| `src/lab` | evidence and recommendations | contracts, flow, trace, context |
| `src/cli` | the commands and editors | all of `src` and contracts |
| `packages/ui` (`@jig/ui`, bin `jig-ui`) | the browser UI | contracts |

Module rules count type-only imports too. Where a lower module needs something from a higher one, the
higher one passes it in (a run's policy is judged by the caller and given to `runWorkflow`). A file
used by several modules goes to the lowest one that needs it.

`@jig/contracts/<file>.ts` resolves through `paths` in `tsconfig.json`, so a worktree whose
`node_modules` links to another checkout still reads its own contracts.

### Layers

```
adapters    cli · wiki (cli) · acp · watch · trace/report · lab/report · push · ui server    people and editors
kernel      run · check · session · proxy · env · snapshot · judge-run ·        runs agents, git, processes
            lock-run · subtasks-check · bench-run · bench-mine · policy-run ·
            lessons-run · outcome-run · scan-run · workspace-run · mcp-run ·
            wiki-read · wiki-run · flows-run
domain      config · compose · lock · graph · permissions · swarm · team · plugins · harness ·   pure rules over configs and logs
            runner · metrics · numbers · judge · review · fingerprint ·
            run-policy · root · lessons · task-text · outcome · bench · mine ·
            objective · policy · names · ui-data · project · commands · markers ·
            analysis · relations · map · insights · render · answers · gates · gitlog ·
            wiki (context) · wiki-plan · flows · flows-extract · flows-render · flows-plan · mermaid
contracts   live · stats · summary · trace · trace-format · limits ·            formats and small helpers
            limit-readings · models · machine · telemetry · run-files · bench-state ·
            rpc · util
```

A layer imports only from the layers below it (type-only imports are allowed). `jig watch` reads only
the live contract (`docs/LIVE.md`) and its pure readers (stats, trace, limits); `packages/ui` imports nothing outside
itself and `@jig/contracts`, like any other UI would. A new file is added to its layer in
`.dependency-cruiser.cjs`.

### Commands

Commands are named `jig <module> <command>`; the table of names is in `src/cli/names.ts`. Every older
name (`jig run`, `jig report`, ...) keeps working with the same flags and output.

## Conventions

- Functional TypeScript. No classes; use pure functions, closures and reductions over event logs. Keep side effects at the edges, and label them in a comment (`Edge:`).
- Everything in the repo is in English.
- Telemetry carries only numbers and identifiers, never content (prompts, code, paths, task text). The schema in `packages/contracts/telemetry.ts` rejects anything else. Content stays in the local live log.
- jig never installs anything. It checks for what is needed and prints a hint.
- Dependencies are pinned to exact versions, published at least two weeks earlier.
- Lint is Biome (`biome.json`). `any` is allowed only at protocol boundaries (ACP, JSON-RPC), which are listed there.
