# jig

A harness-agnostic software factory for CLI coding agents (OpenCode, Claude Code, Codex, Antigravity, Cursor). You tune the factory's configuration like an ML algorithm: variants, ablations, harness comparisons, all measured in numbers, never content.

> Status: **PoC** (M1 and part of M2 from the [PRD](docs/PRD.md)). npm package: `jig-cli`, command: `jig`.

## How it works

```
factory.yaml ──► jig plan   (resolved config + fingerprint)
             ──► jig check  (dry run on this machine, zero tokens; jig installs nothing)
             ──► jig run    (stage by stage)
                   ├─ a git worktree per stage, from the previous stage's commit (the commit is the handoff)
                   ├─ a hermetic ACP session: isolated harness config, credentials only
                   ├─ the jig MCP proxy, composed from the stage config:
                   │    upstreams in any language, allowlist, budgets, checks as tools
                   ├─ gates after every turn → feedback to the agent, up to max_rounds
                   ├─ hidden checks (visibility: hidden) at the end: the agent never sees them
                   └─ telemetry: numbers and identifiers only (zod schema, everything else rejected)
             ──► jig report (per run / per variant)
```

The kernel never calls an LLM, has no tool loop of its own, and does not manage the agent's context (PRD 5.1). The code is functional: decisions (permissions, gate verdicts, turn statistics) are pure functions of data, and IO stays at the edges.

## Quick start

```sh
bun install                      # harnesses (OpenCode v2, claude-agent-acp, codex-acp) are pinned in devDependencies
bun run demo:init                # .demo/project: a tiny TS project with a type error
bun run jig check examples/demo/factory.yaml --project .demo/project
bun run jig run examples/demo/factory.yaml --project .demo/project --task "Resolve tracker issue ENG-1." --task-id ENG-1
bun run jig report
```

An experiment runs every variant in turn, with a dry run of each before anything starts:

```sh
bun run jig experiment examples/demo/factory.yaml harness --project .demo/project --task "Resolve tracker issue ENG-1." --task-id ENG-1
bun run jig report --by-variant
```

## Demo (`examples/demo`)

| Stage | Harness | Tools | Gates |
|---|---|---|---|
| `plan` | OpenCode | `tracker__get_issue`, `tracker__search_issues` (a Python MCP server; `delete_issue` is never exposed) | sources untouched, `PLAN.md` exists, `require: tracker__get_issue` |
| `implement` | OpenCode (variants: Claude / Codex / Antigravity / Cursor) | `check__deterministic_types` (tsc as a tool) | tsc, banned-patterns, a **hidden** result test |

Experiments: `harness` (5 harnesses for the implement stage) and `banned_ablation` (`banned=identity`).

## Plugins

A manifest is `plugins/<id>/plugin.yaml` with:
- `requires`: only checked, with an install hint;
- `run.cmd`;
- `output.format`: `tsc`, `lines` or `exit-code`;
- defaults for `role` (block/warn/shadow), `visibility` (agent/gate/hidden) and `renderer` (raw/top_n/summary).

Built-in plugins are `tsc`, `banned-patterns` and `command`. Every slot also accepts `plugin: identity`.

## Data

- `~/.jig/telemetry.jsonl`: numbers and identifiers only (`JIG_HOME` changes the directory).
- `~/.jig/runs/<run>/<stage>/wt`: the stage worktree, kept after the run, on branch `jig/<run>/<stage>`.
- `~/.jig/runs/<run>/run.json`: a local record of the run (paths, branches). It never goes to telemetry.

## PoC limitations

- The workflow is linear, with no graph or conditional edges.
- Prose is injected into the prompt instead of being rendered natively per harness (F12a).
- Feedback comes only after a turn; there is no `_session/steering` yet.
- There is no context guard yet. `context_used` is collected.
- Reports show means only. Confidence intervals and pairs are planned for M4, and there is no lab yet (M5).
- Permissions are per tool kind (`allow_kinds`). Native per-command rules work in all harnesses (PRD 11.4), but are not rendered from `factory.yaml` yet.

`spike/` holds the scripts from the technical spike. Its results are in the PRD, section 11.
