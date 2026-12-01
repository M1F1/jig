# Working on jig (for agents and people)

jig is a harness-agnostic software factory: it runs coding agents (OpenCode, Claude Code, Codex,
Cursor, ...) over ACP through a workflow of stages with gates, and measures every run. This repo is
also built with jig: `factory/factory.yaml` is the factory jig uses on itself.

## Check your change

```sh
bun run verify       # typecheck, lint, architecture, unit and integration tests (all must pass)
bun run test:unit    # the fast loop: pure functions only, ~0.1 s
bun run mutate       # mutation tests on the pure core (slow; report in .stryker/report.html)
bun run test:e2e     # a real OpenCode run of the demo (slow, spends tokens; on request only)
```

## The test pyramid

| layer | where | what | rule |
|---|---|---|---|
| unit | `test/unit` | pure functions, properties (fast-check) | no processes, no git, no agents; milliseconds |
| integration | `test/integration` | the kernel with the scripted agent (`test/fake-agent.ts`), git worktrees, the proxy, check plugins | seconds; no network, no real harness |
| e2e | `test/e2e` | a real harness on the demo factory | opt-in (`JIG_E2E=1`) |

New logic goes into a pure function with unit tests (examples and, for invariants, a property in
`test/unit/properties.test.ts`). The integration test only shows that the parts are wired together.
Mutation testing (`bun run mutate`) tells you if the unit tests would notice a broken line.

## Architecture (enforced: `bun run arch`, rules in `.dependency-cruiser.cjs`)

```
adapters    cli · acp · watch · report · push         people and editors
kernel      run · check · session · proxy · env ·     runs agents, git, processes
            bench-run · bench-mine · snapshot · judge-run ·
            policy-run · lessons-run · outcome-run
domain      config · graph · permissions · swarm ·    pure rules over configs and logs
            stats · plugins · harness · runner · bench ·
            metrics · objective · numbers · mine · judge · review ·
            fingerprint · policy · lessons · outcome
contracts   live · telemetry · rpc · util             formats and small helpers
```

A layer imports only from the layers below it. `jig watch` reads only the live contract
(`docs/LIVE.md`), like any other UI would.

## Conventions

- Functional TypeScript. No classes; use pure functions, closures and reductions over event logs. Keep side effects at the edges, and label them in a comment (`Edge:`).
- Everything in the repo is in English.
- Telemetry carries only numbers and identifiers, never content (prompts, code, paths, task text). The schema in `src/telemetry.ts` rejects anything else. Content stays in the local live log.
- jig never installs anything. It checks for what is needed and prints a hint.
- Dependencies are pinned to exact versions, published at least two weeks earlier.
- Lint is Biome (`biome.json`). `any` is allowed only at protocol boundaries (ACP, JSON-RPC), which are listed there.
