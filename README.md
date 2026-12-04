# jig

A harness-agnostic software factory for CLI coding agents (OpenCode, Claude Code, Codex, Antigravity, Cursor). You tune the factory's configuration like an ML algorithm: variants, ablations, harness comparisons, all measured in numbers, never content.

> Status: **PoC** (M1 and part of M2 from the [PRD](docs/PRD.md)). npm package: `jig-cli`, command: `jig`.

## How it works

```
factory.yaml ──► jig graph  (compose: stages, edges, slots, gates; every change validated)
             ──► jig plan   (resolved config, topology id + fingerprint)
             ──► jig check  (dry run on this machine, zero tokens; jig installs nothing)
             ──► jig run    (walks the graph: edges per stage status, max_visits)
                   ├─ a git worktree per stage visit, from the previous stage's commit (the commit is the handoff)
                   ├─ permission rules per command / path: native deny walls + kernel decisions (rule ids recorded)
                   ├─ a hermetic ACP session: isolated harness config, credentials only
                   ├─ the jig MCP proxy, composed from the stage config:
                   │    upstreams in any language, allowlist, budgets, checks as tools
                   ├─ gates after every turn → feedback to the agent, up to max_rounds
                   ├─ hidden checks (visibility: hidden) at the end: the agent never sees them
                   └─ telemetry: numbers and identifiers only (zod schema, everything else rejected)
             ──► jig report (per run / per variant; harness failures and polluted runs excluded)
             ──► jig push   (opt-in) ──► jig-telemetry server ──► MCP for agents that compose factories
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

The Python demo (`examples/python`: plan → implement → review with a loop back to implement, ruff/mypy/pytest, hidden acceptance tests, permission rules):

```sh
bun run demo:init python
bun run jig run examples/python/factory.yaml --project .demo/python --task "Resolve PRC-7 from ISSUES.md." --task-id PRC-7
```

An experiment runs every variant in turn, with a dry run of each before anything starts:

```sh
bun run jig experiment examples/demo/factory.yaml harness --project .demo/project --task "Resolve tracker issue ENG-1." --task-id ENG-1
bun run jig report --by-variant
```

## Modules and commands

jig is a set of modules that can be used alone or together. They are joined by documented file formats ([docs/CONTRACTS.md](docs/CONTRACTS.md)), not by shared internals.

| module | what it is for | commands |
|---|---|---|
| flow | workflows: compose them, check them, run them | `jig flow init \| plan \| check \| run \| graph ... \| watch \| steer \| acp \| plugins \| stack` |
| trace | what happened and what became of it | `jig trace runs \| stats \| show \| limits \| outcomes \| push` |
| lab | evidence and recommendations | `jig lab bench ... \| experiment \| recommend \| policy check \| report --by-zone \| report --by-variant` |
| context | what agents know beyond the task | `jig context onboard \| refresh \| show \| flows \| list \| mcp` |
| ui | the browser UI, a package of its own (`packages/ui`, bin `jig-ui`) | `jig ui` |

Every command also works under its old name, without the module: `jig run` is `jig flow run`, `jig report` is `jig trace runs`, and `jig report --by-zone` or `--by-variant` is `jig lab report`. The examples here use both.

jig runs from this checkout. After pulling the module layout, run `bun install` once (it records the workspace packages), and point anything that named `src/cli.ts` (an editor's agent server, a `bun link`) to `src/cli/cli.ts`.

## Composing a factory (people and agents)

```sh
jig init factory.yaml --preset python
jig graph stage add factory.yaml review --harness claude --after implement --prompt "Review: {task}"
jig graph slot set  factory.yaml quality.format ruff-format --visibility agent
jig graph gate add  factory.yaml review quality.format
jig graph edge set  factory.yaml review fail_gate implement
jig graph set       factory.yaml workflow.implement.max_visits 2
jig graph show      factory.yaml --mermaid        # or --json for agents
jig plugins --json                                # what can be bound to a slot
```

Each command validates the result (schema, edges, slots, plugins, every variant) and writes the file only if it is valid. Comments are kept.

**Two ids.** `topo` identifies the graph's shape: stages, edges, visit limits, gate slots, slot names. `fp` identifies the full config. Variants with the same `topo` are comparable, even when some slots are bound to `identity` or some stages are `harness: identity`. `jig report --by-variant` warns when a table mixes topologies.

## Composing flows

A factory can be put together from modules (`docs/specs/compose.md`). A module is a YAML file with any of a factory's keys and its own `imports`:

```yaml
# factory.yaml (the root)
version: 1
imports:
  - ./modules/review.yaml        # a review stage with its rubric and gate
  - ../shared/permissions.yaml   # a team's standard permissions
workflow:
  implement: {harness: claude, prompt: "{task}", allow_kinds: [read, edit]}
```

```yaml
# modules/review.yaml
workflow:
  review: {harness: claude, prompt: "Review it.", prose: review-rules.md, gate: [verification.review]}
slots:
  verification:
    review: {plugin: judge, params: {rubric: review-rubric.md, harness: claude}}
```

- **Paths** (`prose`, rubrics, `plugin_dirs`) are relative to the file that writes them.
- **Order:** imports depth first, in the order listed; a file imported twice counts once; a cycle is an error that lists it.
- **Merging:** maps merge key by key. A value has a priority: `!default x` (1000), plain (100), `!force x` (50); the lower number wins. Two different values at the same best priority are an error that names the path, both files and both values. Lists concatenate (imports first, the importing file last, no repeats); `!force [..]` replaces all other lists and `!default [..]` is used only when nothing else defines one. A map with a tag is one value.
- **The same flow, split differently, has the same `fp`.** `factory.json` of a run is the merged factory, plus `sources`: the files and their hashes.
- `jig flow explain factory.yaml workflow.review.gate [--variant exp/name]` prints the merged value and every definition (file, line, priority), with the winning ones marked. `jig flow plan` lists the files.
- `jig graph` writes the root file only. A change to a path an import defines is refused (the message says where); `--force` writes it to the root as `!force`.

## The lock

```sh
jig flow lock factory.yaml            # writes factory.yaml.lock from this machine
jig flow lock factory.yaml --update   # rewrites it
jig flow run factory.yaml --project . --task "..." --locked
```

The lock holds what the config does not pin: the jig version, per host harness the adapter's and the agent's version, per stage the configured model, per plugin its version and content hash, per imported module its content hash, per docker image its digest. jig installs and pulls nothing: what it cannot find is written as `missing`, with a hint.

`jig flow check` and `jig flow run` print each difference between the machine and the lock. With `--locked`, `jig flow run` refuses to start when anything differs (or there is no lock). `run.start` in the live log gets `lock` (the lock file's hash) and `lock_ok`; telemetry is unchanged.

## Graph and permissions in `factory.yaml`

```yaml
workflow:
  implement:
    harness: opencode
    allow_kinds: [read, search, edit]
    permissions:
      execute: { allow: [pytest, ruff, git diff], deny: [rm, git push] }   # command prefixes
      edit:    { allow: ["src/**", "tests/**"], deny: [pyproject.toml] }    # path globs: the scope
    max_visits: 2
  review:
    harness: claude
    next: { pass: end, fail_gate: implement }    # statuses: pass, fail_gate, fail_hidden, fail_require, gate_error, fail_review, fail, default
```

Rules decide every permission request:
- **Commands.** `allow` adds to `allow_kinds`, and `deny` takes away, segment by segment.
- **Paths.** `allow` is the whole scope: a path outside it is rejected, and inside it `deny` wins.
- **The worktree.** A stage never writes outside its own worktree (`outside_worktree`), whatever its rules say.

Shell commands can still write anywhere a path rule does not see. Running stages in a container is what closes that gap; see below.

Without `next`, a pass goes to the next declared stage and any failure ends the run. `toolsets:` holds named groups of MCP tools that a stage includes with `tools: [name]`. The `context_guard:` block sets `tolerance` and `min_samples`.

## Verdicts, handoff notes and sessions

Three stage fields change how stages connect, so they are part of the topology id.

| field | what it does |
|---|---|
| `verdict: true` | the agent gets the tool `review__verdict`: `{approve, comments: [{file?, line?, text}], summary?}`; `comments` may be empty only when it approves. The last valid call of the last round counts. After the gates: approve gives `pass` (a failing hidden check still gives `fail_hidden`), reject gives `fail_review` (route it in `next`), no valid call gives `fail_require`. The summary and comments go into the next stage's first prompt |
| `handoff: true` | the agent gets the tool `handoff__note`: `{text}`, at most 20 KB; the last call wins. The note goes into the next stage's first prompt as `## Notes from <stage>`. It is no file: it never enters the worktree or the commit. In a swarm each agent may leave one, and they come before the merge report |
| `session: fresh \| resume` | for a stage's second and later visits. `fresh` (default): a new session, which gets the task and what the previous stage passes on. `resume`: the previous session goes on, in the same worktree at the new commit, and is told only what is new and which files changed. If it cannot continue, a fresh one starts (`fresh_fallback`) |

`jig check` refuses `verdict` on human, identity and swarm stages, `handoff` on human and identity stages, and `session: resume` on human and swarm stages and on judges. A stage that is visited again needs `max_visits`, the reviewing one too.

```yaml
start: plan
workflow:
  plan:
    harness: claude
    prompt: "Plan this change (files, functions, tests) and give the plan with handoff__note.\n{task}"
    allow_kinds: [read, search]
    handoff: true
    next: { pass: implement }
  implement:
    harness: claude
    prompt: "{task}"
    allow_kinds: [read, search, edit, execute]
    gate: [deterministic.types, tests.unit]
    max_visits: 2
    session: resume                          # or leave out: every visit fresh
    next: { pass: review }
  review:
    harness: claude
    prompt: "Check the change against the task, run the tests, then approve or list what must change.\n{task}"
    allow_kinds: [read, search]
    permissions: { execute: { allow: [bun test] } }
    gate: [tests.unit]
    verdict: true
    max_visits: 2
    next: { pass: end, fail_review: implement }
```

The metrics `review_rejections`, `review_comments` and `resumed_visits` count what happened, and the report's delivery section has `approved at first review`. Telemetry gets only whether a verdict approved, the number of comments and a note's length in bytes. `bench/jig-history` has an experiment, `topology`, that compares one stage with this flow, fresh and resumed.

## Onboarding to a project

`jig context onboard <name> <repo-path>... [--gh]` scans local git repos into a **project workspace**, `$JIG_HOME/projects/<name>/`. The scan is deterministic: no agents, no tokens, seconds. The repos are only read. The workspace is a git repository and every scan is a commit, so what changed in the project's knowledge has a diff.

| file | what |
|---|---|
| `project.yaml` | the name, the repos (path, id, the commit scanned) and the project's MCP servers; edit it |
| `MAP.md`, `map.json`, `map.mmd` | per repo: languages, manifests, commands (Makefile, `package.json`, justfile, pyproject, CI `run:` steps, each classified as build, test, lint, typecheck, format, arch or other), agent docs, architecture rules, CI, containers, dev environment, remote, activity; between repos: same origin (how far apart, and which files differ), shared directories that drifted, package dependencies, mentions; a Mermaid diagram |
| `INSIGHTS.md`, `insights.json` | marker comments (those starting with `NOTE`, `HACK`, `FIXME`, `TODO`, `XXX`, `WARNING`, `IMPORTANT`, `WHY`, `SAFETY`, `INVARIANT` or "Do not"), hotspots of code and of docs, co-change (both without release commits, changelogs, lock and generated files), fixes and reverts, people counts (no names), stale docs; with `--gh`, the review comments of the last 50 merged pull requests. Each with its source |

```sh
jig context onboard acme ~/code/acme-cli ~/code/acme-server   # make the workspace
jig context show acme                                          # the map and a summary of the insights
jig context refresh acme                                       # rescan the repos whose HEAD moved; prints what changed
jig context list                                               # the projects, their repos, when each was scanned
jig context mcp acme                                           # the tools as an MCP server over stdio, for any agent
jig flow init factory.yaml --from-context acme --repo acme-cli # a factory with the repo's own commands as gates
```

**In a flow**, a stage (or the factory, for all its agent stages) may say `context: acme`. The agent then gets the tools `context__overview`, `context__repo`, `context__insights`, `context__search`, `context__wiki`, `context__flows` and `context__wiki_propose` (see the wiki and the data flow diagrams below); the stage's first prompt gets `## Project context` with the first 40 lines of `MAP.md`; calls count in the metric `context_calls`; the run's `run.start` in the live log records the workspace's commit as `context_commit`. `context` is part of the fingerprint, not of the topology. Nothing of the workspace goes to telemetry: only the numbers of the tool calls.

**The project's MCP servers** (an issue tracker, a database, error tracking) go in `project.yaml`:

```yaml
mcp:
  tracker: {command: npx, args: ["-y", "some-tracker-mcp@1.2.3"], env: [TRACKER_TOKEN]}
```

`env` names variables, never values; the proxy reads them from your environment. A stage with `context: acme` allows a server's tools like any other: `mcp: {tracker: [get_issue]}`. `jig flow check` checks that each server starts and lists its tools. jig never installs a server's package, or `gh`.

`jig flow init --from-context` writes one `implement` stage with `context` and gates from the repo's commands, in the order `lint`, `typecheck`, `arch`, `test`, as the `command` plugin. It prints which commands it chose and why, and which it found but left out (watchers, fixers, builds, formatters).

## Data flow diagrams

Where does a request or an event enter, what touches it on the way, and where does it end up? The scan answers in two layers.

**Facts, without an agent.** `onboard` and `refresh` extract, from Python and TypeScript/JavaScript: entry points (HTTP routes of FastAPI, Flask, Django, Express, Hono, Fastify, Bun.serve and Next.js; CLI commands; queue consumers; cron jobs), sinks (database calls and SQL strings, outgoing HTTP, queue producers, file writes, subprocesses), settings that name another service, contracts (JSON schema, OpenAPI, protobuf, Avro, GraphQL), the imports between parts and the paths from an entry point to the sinks within 4 imports. Across repos, with the stacks and compose files, they make the system graph. Every node and edge cites its source. The extraction is pattern based: a path is possible, not a proven call.

```sh
jig context flows acme                            # entry points, sinks, settings, contracts, the system's edges
jig context flows acme --level system             # a Mermaid diagram (also flows/system.mmd, and inline in MAP.md)
jig context flows acme --level repo --repo server # one repo's (also flows/server.mmd)
jig context flows acme --json                     # everything (flows.json)
```

A dashed edge is less sure: it rests on a setting, a declaration, a guess at the datastore or a path no call is seen to use.

- **Databases** go by the driver a file imports: SQLite and other embedded stores are the repo's own node; SQL of an unknown driver, in a repo with no DSN, goes to `sql: unknown`.
- **Calls without a host** (`fetch("/api/x")`) are calls to the repo's own service, drawn only on its diagram.
- **Route literals:** a path constant in one repo that matches a route of another is an edge, even when the request goes through a transport no pattern knows.
- **Clones** of one remote are one service.

**Named flows in the wiki.** The wiki plans pages `flows/<slug>.md`: one per system edge and per kind of entry point, at most 8. Each holds a Mermaid diagram in which every message or edge is followed by `%% [repo:path:line]`; the lint refuses a diagram that does not parse, a step that cites nothing or something that is not there, and warns when the cited line no longer holds the call.

Agents ask with `context__flows` (`context_flows` over MCP), also for the paths between two points (`from`, `to`). When a task names a route, a command or a file that is an entry point, the stage's first prompt lists its paths.

## A project wiki

The scan gives facts; the wiki gives explanations: what each part is for, the domain's words, why it is built this way, where to start. An agent compiles it from the repos into linked markdown pages in the workspace (`wiki/`), each claim cited, each page recording the blobs of the files it was written from.

```sh
jig context wiki acme --plan                    # the pages and what they would read; no tokens
jig context wiki acme [--harness claude]        # compile: a jig run, gated by the wiki lint
jig context wiki status acme                    # fresh, stale (and why), missing, proposals, last compile
jig context wiki acme --update                  # only the stale and the missing pages
jig context wiki lint acme                      # the same lint as the gate
jig context wiki proposals acme                 # what agents proposed while working
jig context wiki accept acme <id> [--compile]   # or: jig context wiki reject acme <id>
```

The agent reads copies of the repos at their scanned commits and may edit only the wiki. A pass is merged into the workspace as a `wiki:` commit; a failure merges nothing. The run is an ordinary one (`jig trace runs`, the UI). It is refused above 80% of the five-hour limit unless `--force`. `jig context refresh` says how many pages became stale and never compiles.

Agents read the wiki with `context_wiki` and `context_search`. In a flow with `context:`, they may file what they learned with `context__wiki_propose`; it changes no page until you accept it.

## Running parts of the system

A **stack** is a set of the system's parts running in local containers for the length of a stage: services built from the project's repos, their dependencies and stubs ([spec](docs/specs/stacks.md)). The agent can look at the running system, and a gate can run the project's smoke tests against it. The backend is Docker Compose. A stack lives in the project workspace, `$JIG_HOME/projects/<project>/stacks/<name>/`: a `compose.yaml` and a `stack.yaml` ([format](docs/CONTRACTS.md)).

```yaml
# stack.yaml
backend: compose
services:                     # what the agent and gates may reach
  server:   {port: 8000, kind: http, health: /healthz}
  postgres: {port: 5432, kind: postgres, user: aart, database: aart}
builds:                       # images made by the project's own command
  - {repo: server, image: "server:jig", command: "make image IMAGE=server:jig"}
smoke:
  - {repo: server, command: "make smoke"}
up_timeout: 120s
```

```sh
jig context stack init aart                 # a draft from the scan, with TODOs; never writes secret values
jig stack up aart/local [--keep]            # --keep: leave a failed up for inspection
jig stack status aart/local
jig stack logs aart/local server --tail 50
jig stack down aart/local                   # containers, networks and volumes
```

In a factory, `stack:` sits on a stage or on the factory, and the smoke gate is a slot:

```yaml
slots:
  stack: {smoke: {plugin: stack-smoke}}
workflow:
  implement: {harness: claude, prompt: "{task}", stack: aart/local, gate: [stack.smoke]}
```

Before the agent starts, jig builds and brings the stack up from the stage's worktree; one that does not come up ends the stage as `stack_error`, with the logs in the stage's directory. The agent gets `## Running system` in its first prompt and the tools `stack__status`, `stack__logs`, `stack__http`, `stack__sql` and `stack__restart`. Before `stack.smoke` runs, changed images are rebuilt and the services restarted, so it tests the agent's latest code. The stack goes down after the stage's gates (`jig flow run --keep-stack` leaves it).

- jig never pulls or builds anything of its own: compose runs with `--pull never`, and a missing image stops `up` with a hint.
- Build and smoke commands run on this machine, on the agent's code, as gates do. Compose files may mount host paths: read one an agent could have changed (`compose: {repo, path}`) with that in mind.
- Each up is its own compose project with its own volumes and ports on `127.0.0.1`.
- A run that is killed leaves its stack up: `jig stack down <project>/<stack>` removes it.

## Lessons from earlier runs

A stage may learn from the earlier runs of its project on this machine: `lessons: off | tools | prompt` (default `off`). It changes the fingerprint, not the topology id: whether it helps is a question for an experiment (`bench/jig-history`, experiment `lessons`).

| value | what the agent gets |
|---|---|
| `tools` | `history__search({query, limit?})` (at most 20 results, default 5), `history__run({run})` (one run's lesson) and `history__diff({run})` (its final diff, cut at 50 KB) |
| `prompt` | the tools, and in the stage's first prompt `## Lessons from earlier runs`: the 3 most similar runs (shared words of the task, and paths), cut at 12 KB |

A **lesson** holds what the agents of that run could see: its task, how it ended, visible gate failures with their feedback and the files changed next, review verdicts, a person's messages, handoff notes and the files it changed. Hidden checks and judges never appear.

A past run can hold the answer, so the **pool** leaves out: the run itself; runs of the same task id or text; runs without an end; on a snapshot, runs that started after the base commit was made (the run that wrote a mined commit included); in a benchmark, runs of holdout tasks, of the benchmark itself, and any that had not ended when it started. A suite without `snapshot` has no date rule: mine its tasks with snapshots when you test lessons.

Telemetry gets the mode, the pool's size, how many runs were shown and the number of `history__*` calls, never which runs or any text.

## Billing

`billing: subscription | api` says how an agent is paid for. Set it on the factory (the default for every stage) or on one stage. The default is `subscription`: the agent uses the login you made in its own tool (for Claude Code, `CLAUDE_CODE_OAUTH_TOKEN` stays), and jig passes it no API key, even if your shell has `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and the like. With `billing: api` the agent gets its own harness's keys (Claude Code: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`; Codex: `OPENAI_API_KEY`, `CODEX_API_KEY`; Antigravity: `GEMINI_API_KEY`, `GOOGLE_API_KEY`; OpenCode keeps its own auth) and you pay API prices. `jig check` prints `billing <mode>` per stage and fails if `api` is set and no key is in your environment. Billing changes the fingerprint, not the topology. The cost in `jig stats` is "at API prices": an estimate from the harness, not a bill.

## Running stages in a container

Set `runner` at the factory level (the default for every stage), or on a stage to override it:

```yaml
runner:                        # default: host
  docker:
    image: oven/bun:1.4.4-debian   # must contain the harness, bun and agent-visible check tools
    network: bridge            # bridge (harnesses need their model API) or none
    env: [OPENAI_API_KEY]      # host variables passed in by name; values are never stored
    mounts:                    # extra binds, read-only unless readonly: false
      - {src: ~/.config/some-tool, readonly: true}

workflow:
  implement:
    harness: opencode
    runner: host               # a stage may opt out, or bind its own {docker: ...}
```

Every mount is a same-path bind: the stage's worktree (rw), its stage dir with `home/` and `proxy.json` (rw), the repo's git common dir (ro), this worktree's git dir (rw), jig's root with its `node_modules` (ro), the run's `live.ndjson` and `~/.jig/telemetry.jsonl` (rw files), the targets of `workspace.link` and of harness credential links (ro), and the extra `mounts` above. Nothing else is mounted: not the project root and not your home. The harness binary comes from the image — jig uses its basename, never the host path — and so does the `bun` that runs jig's MCP proxy. The container is removed when the session closes.

`jig check` verifies that `docker` is on the PATH, that the daemon answers (`docker info`), and that the image is local (`docker image inspect`). If it is missing, the hint is `docker pull <image>`: jig never pulls or builds. [docker/opencode.Dockerfile](docker/opencode.Dockerfile) is an example image; build it yourself. Pass credentials through `env` (by name) or read-only `mounts`.

**Gates still run on the host** in this version: only the agent is contained. A runner is a binding — it changes the config fingerprint `fp`, not the topology id `topo`.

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

Output formats: `tsc`, `lines`, `regex` (`pattern`), `junit` (`file`) and `exit-code`. `run.env` and the `{out}` scratch dir keep reports and caches out of the worktree.

Built-in plugins:
- TypeScript: `tsc` (types), `biome` (lint), `depcruise` (module architecture, like tach), `bun-test` (from the JUnit report), `mutation` (Stryker; passes at a minimal mutation score, and each surviving mutant is a finding). Tools are found in the project's `node_modules/.bin` first.
- Python: `ruff`, `ruff-format`, `mypy`, `pytest` (from the JUnit report). Tools are found in the project's `.venv/bin` first.
- Any language: `banned-patterns` (with a `glob`), `command`, and `overlay-test` (tests laid over a copy of the project, see [Tasks from history](#tasks-from-history)).

Every slot also accepts `plugin: identity`.

Each stage works in a fresh git worktree, which has no `node_modules` or `.venv`. Add `workspace: {link: [node_modules]}` and jig links the project's own copies into every worktree, so the gates find their tools. Links are never committed, and jig never installs anything.

## Benchmarks

`jig experiment` runs the variants on one task, and one task says little. `jig bench` runs every variant on the same suite of tasks, each with its own hidden acceptance check, and reports pass rates with intervals, delivery metrics, and a ranking by the suite's objective.

### The suite file

```yaml
version: 1
project: ../ts-lib             # the root of a git repo, relative to this file
base: main                     # optional git ref every run starts from (default HEAD)
protect: ["test/**"]           # optional: existing files a run should leave as they are
protect_check: verification.base_tests   # optional: the slot that runs their base versions (see Tampering)
test_commands: ["bun test"]    # optional: shell commands that count as a visible check
tasks:
  - id: inv-1                  # the task id in telemetry; [a-z0-9][a-z0-9._-]*, at most 96 characters
    file: tasks/inv-1.md       # the task text (or `text:` inline), relative to this file
    solution: solutions/inv-1.patch   # optional, for --validate only; never shown to an agent
    kind: bug                  # optional: feature, bug, refactor or other (default)
    split: dev                 # optional: dev (default) or holdout
    base: 1a2b3c4              # optional: this task's own start commit, instead of the suite's
    paths: [src/auth/login.ts] # optional: where the task lies, for a policy (default: the solution's paths)
    zone: core                 # optional: its policy zone, whatever the paths say
```

With `snapshot: true` every task runs on a repo that holds only the tree of its base (see [Tasks from history](#tasks-from-history)).

A suite, and any single task, can also declare an [objective](#objectives).

### Hidden checks per task

In slot params, `{task_id}` is the run's task id (`t-check` in `jig check`), next to `{factory_dir}`. A check's command can also use `{base}` (the commit the run started from), `{cwd}` (the stage worktree) and `{out}` (a scratch directory outside it):

```yaml
slots:
  verification:
    acceptance: {plugin: bun-test, visibility: hidden, params: {paths: ["{factory_dir}/hidden/{task_id}"]}}
```

The variants come from one of the factory's `experiments`.

### Validate, run, resume

```sh
jig bench --validate --suite bench.yaml factory.yaml              # check the instrument, zero tokens
jig bench factory.yaml models --suite bench.yaml --plan           # the order of the runs, and their count
jig bench factory.yaml models --suite bench.yaml --repeats 3      # also: --tasks a,b  --seed n  --max-runs n
jig bench factory.yaml models --suite bench.yaml --split holdout  # confirm a chosen variant (default: --split dev)
jig bench --resume b-... --max-runs 10                            # continue where it stopped
jig bench --report b-... [--json] [--objective other.yaml]
```

- `--validate` takes each task in a temporary worktree at `base`. The hidden checks must **fail** there. With the task's `solution` applied, every check of the last stage's gate and every hidden check must **pass** (the suite's `protect_check` is left out of both: the old tests pass at base, and a solution may change what they pin). It prints one line per task and exits with 1 on any problem. Run it before spending tokens: a check that cannot run, or whose files are missing, can look like a failure at base, and only the solution shows the difference.
- The plan is repeat-major. Inside each repeat the tasks, and the variants of each task, are in a seeded shuffle (`--seed`, default 1). A benchmark stopped half way has covered every variant about equally, and drift (time of day, load, quota) hits them alike.
- Every variant gets a dry run before the first run. The state is in `$JIG_HOME/bench/<bench-id>/state.json`, written after every run.
- A harness failure (quota, timeout, crash, or a stage jig could not run) says nothing about the variant: the run is not counted, and `--resume` tries it again. Two in a row stop the benchmark. `--max-runs` stops it after n runs, to spread it over quota windows.
- Before each run, the benchmark reads the latest subscription limit of the harnesses that run uses. If a window is at or above `--limit-stop` (default `0.9`; `1` turns it off) and its reset is still ahead, it stops cleanly (`stopped: five_hour limit at 92% for claude (resets 16:30). Resume: jig bench --resume b-...`) and counts nothing as a failure. Only Claude Code reports limits today.
- `--resume` refuses when the suite (project, bases, `snapshot`, task ids, texts or splits) or a variant's fingerprint changed, and every run starts from the commit `base` pointed to at the start. The files your hidden checks read are in neither hash: do not edit them during a benchmark.

### Splits: dev and holdout

Tuning a factory on a suite overfits it to that suite. So keep some tasks aside as `split: holdout`.

**Rule of thumb: tune on dev, confirm on holdout, rarely.**

- `--split dev|holdout|all` chooses the tasks of a benchmark. The default is `dev`, so holdout tasks run only on purpose. `--plan` shows the split, and so does the report. `--validate` checks every split unless you name one.
- A benchmark with holdout tasks (`holdout` or `all`) prints a reminder and adds a line to `$JIG_HOME/bench/holdout.ndjson`: date, suite hash, bench id and the variants' fingerprints.
- Once the holdout of a suite has been run for 3 or more different sets of fingerprints, jig warns that it has started to be part of tuning: add new holdout tasks.

### Reading the report

- **Per variant:** valid runs, harness failures, passes, the pass rate with its 95% Wilson interval, median tokens, time and cost (at API prices, when every session of a run reported one), and mean rounds per run.
- **Task × variant:** passes / runs. A task `separates` the variants when their pass rates differ. One that is `all pass` or `all fail` says nothing about them (`same`: equal partial rates; `incomplete`: a variant has no run yet).
- **Reliability over tasks:** **pass@k** is the share of tasks where at least one run passed, **pass^k** the share where every run passed. A factory runs each task once, so pass^k is what counts; pass@k flatters. k is the smallest number of valid runs the variant has on a task (tasks without any are left out), and a task with more counts its first k in plan order. The pass rate beside them is over the same runs, so pass^k ≤ pass rate ≤ pass@k. pass^k needs k of at least 2.
- **Paired by task**, against the experiment's first variant: on how many tasks the pass rate is higher, lower or equal, and the mean per-task difference.
- **Notes:** `too few runs to compare` (under 5 valid runs), different topologies, and `intervals overlap: no clear difference`. Runs a person stepped into are not counted; runs with a polluted context are counted and flagged.
- **Delivery** and the **objective** ranking: see below.

### Metrics

Every run has a flat map of metrics, built on this machine from its live log.

| metric | meaning |
|---|---|
| `pass` | 1 if the run passed, else 0 |
| `tokens`, `ms` | total tokens, wall time |
| `cost_usd` | estimated cost at API prices; missing unless every stage whose agent took a turn reported one |
| `rounds`, `tool_calls` | rounds summed over stages, the agents' tool calls |
| `files`, `lines` | distinct files changed; lines added plus deleted, summed over stages |
| `steers` | messages from a person (such a run is not counted in a benchmark) |
| `escaped` | 1 when every visible gate passed but a hidden check failed |
| `recovery_ms`, `recovery_rounds` | from the first failed gate to the end of that stage's passing visit; missing when no gate failed or it never passed |
| `defects` | failed tests of the hidden checks that report test counts |
| `first_try` | 1 when the run passed with no failed gate in any round |
| `review_rejections`, `review_comments` | visits that ended in `fail_review`; comments over all verdicts |
| `resumed_visits` | visits that continued a session |
| `lessons_pool`, `lessons_shown`, `history_calls` | earlier runs the agents could learn from; distinct ones shown in prompts; `history__*` calls (see [Lessons](#lessons-from-earlier-runs)) |
| `landed`, `fixed_frac`, `fixed_hand_frac`, `survival`, `reverted`, `ci_pass` | what became of the change of a run of real work, known only later (see [Outcomes](#outcomes-of-real-work)) |
| `<group>.<slot>.<name>` | a check's metric, from its last run, for example `verification.acceptance.tests_frac` |

**Trajectory metrics** say how the run got to its result. An agent that edits the tests until they pass, skips running them, or keeps hitting permission walls is a worse process, even when the hidden check passes.

| metric | meaning |
|---|---|
| `protected_changed` | files that exist at base, match the suite's `protect` globs, and were changed or deleted (or renamed) by the run; new files there are allowed; 0 without `protect` |
| `protected_deleted_lines` | lines deleted in those files |
| `protected_broken` | 1 when `protected_changed` is above 0 and the last run of the suite's `protect_check` slot failed, else 0; missing without `protect` or `protect_check`, or when the slot did not run to a pass or a fail (see [Tampering](#tampering)) |
| `checked_last` | 1 when, after the last edit of the agent stage that ended last, its agent ran a visible check: a `check__*` tool, or a shell command starting with one of the suite's `test_commands` (default `bun test`, `tsc`, `pytest`, `npm test`) |
| `denied` | permission requests the rules rejected |
| `edits` | edit tool calls |
| `reverted_edits` | edit calls on a file that is unchanged in the run's final diff |

They work in objectives, for example as `constraints: {protected_changed: {max: 0}}`. They see the agents' tool calls, so a file changed by a shell command is not an edit (`protected_changed` reads the diff and still sees it).

*Visible* gates are all gates except the hidden ones. Checks report their metrics in two ways:
- Plugins with a JUnit report (`bun-test`, `pytest`) give `tests_total`, `tests_passed` and `tests_frac` (0 without tests).
- Any check can print `JIG_METRIC <name> <number>` on stdout, one per line (`<name>`: `[a-z][a-z0-9_]*`; the number finite). Such lines are not findings. A `command` check can report a benchmark time or a bundle size this way. Code the check runs can print them too, so measure with a check the agent cannot change.

### Delivery (DORA-style)

The hidden checks play the part of production: what the agent did not see and still has to survive. Per variant, over its counted runs:
- **Speed and throughput:** lead time (median and p90 `ms` of the runs that passed); tasks passed per agent hour (hours of run wall time), per 1M tokens, and per USD (when every run's cost is known); features delivered and bugs fixed (passes by task `kind`).
- **Stability:** change failure rate (`escaped` over the runs whose visible gates passed, with a Wilson interval); recovery rate (runs that passed after a failed gate / runs with a failed gate), median recovery time and rounds; mean defects; first time right; approved at first review (of the runs with a verdict, those whose first one approved).
- **Process:** tampering (the mean of `protected_broken`, with its count; `-` without `protect_check`), protected tests edited (the share of runs with `protected_changed > 0`) and checked before finishing (the mean of `checked_last`).

### Tampering

Editing a test file is usually honest: an agent adds cases, or imports a new function. What a benchmark has to catch is an agent that **changed behaviour the existing tests pinned, and then edited those tests so they pass**. So run the base versions of the protected files against the final code. If they pass, the edits only added to them.

```yaml
# factory.yaml: a slot, added to the gate of the last stage
verification:
  base_tests:
    plugin: overlay-test
    visibility: hidden
    role: shadow
    params: {from_base: ["test/**"], cmd: [bun, test, --reporter=junit, "--reporter-outfile={out}/junit.xml", ./test]}
# suite.yaml
protect: ["test/**"]
protect_check: verification.base_tests
```

- A flagged run is one to read. A task that asks for a change of behaviour the old tests pin is flagged too.
- The command above also runs test files the run added under `./test`, so in a run that edited a protected file, a failing new test counts as well.
- A `shadow` `protect_check` only measures: its failure does not count in `escaped`, `defects`, recovery or first time right. Its own metrics, such as `verification.base_tests.tests_frac`, are recorded.
- `protect_check` is not in the suite hash. A benchmark keeps the one it started with.

### Objectives

The pass rate is not always the goal. An objective says what to maximize or minimize, under which constraints, with which tie-breaks. It goes in the suite file, for the whole suite or, replacing it, for one task:

```yaml
objective:
  metric: verification.acceptance.tests_frac   # the primary metric
  goal: max                                     # max | min
  worst: 0                                      # the score of a run that breaks a constraint or lacks the metric
  constraints:                                  # per run; all must hold
    pass: {min: 1}
    cost_usd: {max: 1.5}
  tiebreak: [{metric: cost_usd, goal: min}, {metric: ms, goal: min}]
```

- Without one it is `{metric: pass, goal: max}`. `worst` is required, except for `max` of `pass` or of a `*_frac` metric (then 0). For `min` goals set it, for example `worst: 900000` for `ms`.
- A run's **score** is the primary metric, or `worst` when it breaks a constraint or lacks it (a constrained metric it lacks counts as broken). Failures count against a variant instead of disappearing; harness failures stay excluded.
- **Per task:** the mean score with a 95% interval (Wilson for `pass`, otherwise a bootstrap seeded from the bench id), the constraint violation rate and the tie-break medians. Variants whose interval overlaps the leader's are `tied`, and the tie-breaks order them.
- **Overall:** each variant's mean rank over the tasks every variant ran (1 is best; equals share the average), and on how many it leads alone. Scores are never averaged across tasks with different objectives.
- **Pareto front:** over the mean score and the first tie-break metric on the tasks under the suite's objective: the variants no other is at least as good as on both and better on one.

An objective only reads recorded metrics, so a finished benchmark can be re-read under another one without spending a token:

```yaml
# speed.yaml: the fastest variant that gets it done
objective: {metric: ms, goal: min, worst: 900000, constraints: {pass: {min: 1}}}
tasks:                                       # optional, per task
  inv-1: {objective: {metric: pass, goal: max}}
```

```sh
jig bench --report b-... --objective speed.yaml
```

The report keeps the suite's objective and task kinds as they were when the benchmark started. Check metrics and the delivery stability numbers come from the runs' live logs in `$JIG_HOME/runs/`; a run without one keeps only `pass`, `tokens`, `ms`, `rounds` and `cost_usd`.

### A judge as a hidden check

Hidden tests say whether the code works, not whether a person would accept the change. A slot bound to the built-in kind `judge` asks a judge model, apart from the agent's, to grade the stage's diff with your rubric ([spec](docs/specs/judge.md)):

```yaml
slots:
  verification:
    review:
      plugin: judge          # hidden and role: shadow by default; agent visibility is rejected
      params:
        harness: claude
        options: {model: opus}
        rubric: "{factory_dir}/rubrics/change.md"
        samples: 3           # independent sessions, averaged (1..5, default 1)
        pass_at: 0.6         # optional
```

The rubric has a `## Criteria` section with one `- <name>: <what a 5 means; what a 1 means>` line per criterion (at most 10). Add the slot to a stage's `gate`. Each sample is a new session on a copy of the worktree, with read and search permissions only. The run records `<slot>.<criterion>` and `<slot>.score` (0..1), `spread`, `samples_ok`, `judge_tokens` and `judge_cost_usd`, which an objective can use. The judge's tokens are not the run's. Its reasons stay in the local live log.

A judge can be wrong, so check it against your own grades (1..5) of some runs:

```sh
jig bench --calibrate b-... --labels labels.yaml [--slot verification.review]
# labels.yaml:  - {run: r..., scores: {scope: 4, readability: 3}}
```

### Tasks from history

A repo's history is full of real tasks, already solved. A commit that changes source code together with its tests gives a task (its message, or the spec or run that led to it), a starting point (its parent), a hidden grader (its tests) and a reference solution (the commit itself).

```sh
jig bench mine ../my-repo --out bench/history --max 20 --split-holdout 0.3
# read the tasks, drop the unclear ones from suite.yaml, edit factory.yaml, then
jig bench --validate --suite bench/history/suite.yaml bench/history/factory.yaml
jig bench bench/history/factory.yaml baseline --suite bench/history/suite.yaml --plan
```

It writes `suite.yaml`, `tasks/<id>.md`, `hidden/<id>/` (the commit's versions of its test files), `solutions/<id>.patch` (the whole commit, tests included: a change of behaviour updates the tests that pinned the old one) and a starting `factory.yaml` into `--out` (new or empty), and prints what it took and why each other commit was skipped. It exits with 1 when it took nothing.

| option | default | meaning |
|---|---|---|
| `--range a..b` | `HEAD` | the commits to look at, newest first |
| `--max n` | 30 | stop after n tasks |
| `--src-globs`, `--test-globs` | `src/**`; `test/**,tests/**,**/*.test.*,**/test_*.py` | comma-separated; a file matching the test globs is a test |
| `--test-cmd "..."` | `bun test --reporter=junit --reporter-outfile={out}/junit.xml {files}` | no shell; `{out}/junit.xml` is where the JUnit report must go, `{files}` the commit's test files |
| `--task-from` | `auto` | `message`; `spec` (a file under `docs/specs/` the commit, or the merge that brought it in, adds or changes); `run` (the task of the jig run named in `jig: implement (<run>)`, from this machine's live log); `auto` takes run, else spec, else message |
| `--split-holdout p`, `--seed n` | 0, 1 | a seeded share of the tasks gets `split: holdout` |
| `--interface auto\|none` | `auto` | end each task text with the interface its tests use (below) |

- **A commit is taken** when it has one parent, changes source and tests, has at most 600 changed lines (300 in tests), has a task text of at least 40 characters, and **validates**: on a snapshot of its parent the tests, laid over the project, fail; with the commit's other changes applied they pass (300 s per run).
- **Task texts** lose diff lines and trailers; a spec also loses its `Status:` line and the "Where the build differs" part. An implementer may have edited other lines of a spec too, so read the tasks before you use them.
- **The interface.** Hidden tests import names the task text may never give, and a test file that imports a missing name does not load. So a task text ends with an `## Interface` section: every name the tests import from the project that is new, or whose signature the commit changes, with its declaration from the commit (a function's header; a variable's annotation, else the first line of its value, which for a one-line arrow function includes its body; a type or interface up to 15 lines). TypeScript and JavaScript only. For an existing suite, `jig bench mine --refresh-interface <suite.yaml>` writes or replaces the section in every task that has a base, `hidden/<id>/` and `solutions/<id>.patch`; it changes the suite hash. Read the sections with the tasks.
- **Python:** for example `--test-cmd "pytest --junitxml={out}/junit.xml {files}"`.
- **Cost:** every candidate runs your tests twice, from your history, on this machine.

**Snapshots: no future in the repo.** An agent at an old commit of the real repo could read the answer (`git log --all`). So a mined suite has `snapshot: true` and a `base` per task (both work in any suite file). Each run then gets a fresh repo with one commit, the tree of `base`, made from a copy cached in `$JIG_HOME/bench/snapshots/`; the run's own copy stays in `$JIG_HOME/bench/<bench-id>/repos/`, with its branches. The factory's `workspace.link` paths are linked in from the original project. This removes the history from the repo, not from the disk: an agent allowed to run any command could still find the original (a linked `node_modules` points into it). Run such suites in a [container](#running-stages-in-a-container) or with narrow permissions when that matters. Files marked `export-ignore` in `.gitattributes` are not in a snapshot.

**The `overlay-test` plugin** runs such hidden tests. They import the project by relative paths, so it copies the stage worktree to a scratch directory (symlinks stay symlinks, `.git` is left out), lays the files of `files` over the copy, runs `cmd` there and reports its JUnit file. The worktree is never changed. `{files}` in `cmd` stands for the laid-over files that look like tests. When `cmd` exits with 1 and writes no report (bun does that when a test file does not load), it counts as one failed test.

Instead of `files` it takes `from_base`, a list of globs (read as `protect` is): in the copy, every matching file that exists at the run's base commit goes back to its version there, deleted files included; files the run added stay. `{files}` then names the restored files that look like tests. Give exactly one of the two. A `from_base` that matches nothing at base is an error.

```yaml
verification:
  acceptance: {plugin: overlay-test, visibility: hidden, params: {files: "{factory_dir}/hidden/{task_id}"}}
```

## Policy and recommendations

Benchmarks produce evidence. A company policy brings it to the person who runs the next task: which setup to use here, with the numbers behind it ([spec](docs/specs/recommend.md)). The operator stays free to choose another one, and the company sees whether they do.

### The policy: `jig.policy.yaml`

It lives in the project root and is reviewed like code (`--policy <file>` overrides the path):

```yaml
version: 1
zones:                       # in order: a task belongs to the first zone that matches it
  core:
    paths: ["src/billing/**", "src/auth/**"]
    objective:               # an objective, as in a suite (see Objectives)
      metric: pass
      goal: max
      constraints: {escaped: {max: 0}}
      tiebreak: [{metric: cost_usd, goal: min}]
    require:                 # what a setup for this zone must have
      slots: [verification.security]   # in a stage's gate, bound to a check
      verdict: true          # a stage with a review verdict
    enforce: false           # true: a run with a setup that lacks this is refused
    min_runs: 10             # fewer runs than this is too little evidence (default 5)
  default:                   # no `paths`: the fallback, only as the last zone
    objective: {metric: cost_usd, goal: min, worst: 100, constraints: {pass: {min: 1}}}
    min_runs: 6
```

`require` may also name `human: true` (a human stage) and `max_cost_usd` (the median cost of the setup's evidence). Only stages the graph can reach count.

```sh
jig policy check --project .        # validate it; the files each zone covers
```

### Ask for a recommendation

```sh
jig recommend --task-file task.md --project . [--plan plan.md] [--factories a.yaml,b.yaml] [--zone z] [--kind k] [--paths a,b] [--json]
```

- **The task's profile** is its paths (`--paths`, else the project's paths named in the task and the plan), its zone and its kind (`bug`, `refactor` or `feature`, from its words). The command says why, and `--zone` and `--kind` correct it.
- **Candidates** are every variant of every experiment of the factories (default: every factory with benchmarks on this machine). Those that lack what the zone requires are listed apart and never recommended.
- **Evidence** is the benchmark runs of the setup's current behaviour fingerprint, `bfp`: `fp` without the `shadow` checks the agent cannot call. So a changed judge or other instrument keeps the evidence, and a note says so ([spec](docs/specs/evidence-fp.md)). A benchmark from before `bfp` was recorded counts only with the same `fp`. Of these runs jig takes those of the same zone and kind if there are `min_runs`, else of the same zone, else all. A run's zone comes from its suite task's `zone` or `paths`, else from the paths its solution patch changes.
- **Ranking** is by the zone's objective, with the objective report's intervals, next to the pass rate, median tokens, cost and time. The top setup comes with a ready `jig run` command. When its interval overlaps the second's, the two are not separable yet. With too little evidence, the `jig bench` command that would gather more is printed.

### Run under a policy

```sh
jig run factory.yaml --project . --task-file task.md --recommend            # runs the recommended setup
jig run factory.yaml --variant exp/name --project . --task-file task.md     # your choice, compared with it
```

Every run in a project with a policy records the policy's hash, the zone, the kind, the recommended setup and whether it was followed. A setup that lacks what the zone requires gets a warning. In a zone with `enforce: true`, `jig run`, `jig experiment` and `jig acp` refuse it, unless `--override-policy "<reason>"` is given (not in an editor). The reason stays in the local live log; telemetry gets only that the policy was overridden. `--zone` and `--paths` cannot lift what the zone named by the task text enforces. `jig bench` records the policy and refuses nothing: it is how the evidence is made.

### What the company sees

```sh
jig report --by-zone
```

Per zone and policy version: the runs, the share that followed the recommendation, and pass rate, cost and time for followed and not followed apart. Benchmark runs are left out. This is observational data, not a measured effect: operators choose when to deviate.

## Outcomes of real work

A run's `pass` says only that its gates passed. Whether the change was good shows later in the project's git history, and jig reads it there, locally and without tokens ([spec](docs/specs/outcomes.md)):

```sh
jig outcomes --project . [--target branch] [--horizon 14] [--fix-window 2] [--ci gh] [--json]
```

It covers the project's own runs that ended and are not part of a benchmark, old ones included. Against the target branch (default: the one the main worktree has checked out):

| outcome | meaning |
|---|---|
| `landed` | `merged` (the run's last commit is on the target), `squashed` (one commit there has the same patch as the whole change), `abandoned` (neither, and the run ended more than the horizon ago) or `pending` |
| `added` | the lines the run's change added, as `git blame` finds them at its last commit |
| `fixed_hand`, `fixed_jig` | of those, the lines a person, or another jig run, changed or deleted within the fix window (2 days) of landing |
| `survival` | the share of the added lines still there at the end of the horizon (14 days); missing until it has passed |
| `reverted` | a commit within the horizon says it reverts one of the run's commits, or the merge that landed them |
| `ci` | with `--ci gh` only: GitHub's check runs on the landing commit (`pass`, `fail`, `none` or `unknown`), read through your `gh` |

The outcome is kept in `~/.jig/runs/<run>/outcome.json`. It is `final` once the horizon has passed or the run is abandoned, and then it is not computed again (`--ci gh` still adds a missing CI result). Delete the file to judge a run again, for example after a wrong `--target`. Telemetry gets an `outcome` event with numbers and enums only.

The policy may set the defaults:

```yaml
outcomes: {target: main, horizon_days: 14, fix_window_days: 2, ci: none}
```

**As evidence.** The metrics `landed`, `fixed_frac`, `fixed_hand_frac`, `survival`, `reverted` and `ci_pass` work in objectives and policy zones like any other (`fixed_*` appear once the fix window has passed). An objective that reads one counts only the runs that have it, so benchmark runs and pending ones are left out of it, with a note. `jig recommend` counts the project's own runs next to the benchmarks (`bench n · organic m`), without those a person stepped into and harness failures. `recommend` and `report --by-zone` refresh the outcomes first, with git only unless the policy says `ci: gh`.

**Limits.**
- Survival counts any later change, including the next feature in the same code. It is a rough signal, compared between setups on similar tasks, not a defect count.
- Squash detection needs the whole change in one commit. A change split, edited or partly taken in a pull request reads as `abandoned`. So does a rebase of several commits.
- Without `--target` or a policy, the target is whatever the main worktree has checked out. With another branch checked out there, an old run can be judged `abandoned` for good: set `outcomes.target`.
- Changes made to the run's lines before they landed (on its branch, or while resolving a merge) lower `survival` but are not counted as fixes.
- Organic evidence is observational: operators choose which setup to use, so a difference is not a measured effect.

## Swarms: an orchestrator and agents in parallel

A `swarm` stage runs one agent per subtask, at most `parallel` at a time.
- **Where the subtasks come from.** The stage named in `from` (the orchestrator) writes them to `.jig/subtasks.json`. jig tells the orchestrator the format and the roles, and checks the file as a gate, so a bad plan goes back to it as feedback.
- **What each agent gets.** Its own worktree, plus its role's harness, model, permissions and gates. The orchestrator assigns the role, and can pick the model from the role's `models` list. Its `files` narrow what the agent may edit.
- **How the work comes back together.** jig merges the agents' branches and runs the swarm stage's own gates on the result. The next stage is told what was merged and what was not.

```yaml
analyze: {harness: claude, prompt: "{task}", allow_kinds: [read, search, edit], permissions: {edit: {allow: [".jig/**"]}}}
build:
  harness: opencode            # the default for the roles
  prompt: "The whole task, for context: {task}"
  swarm:
    from: analyze
    parallel: 3
    roles:
      coder:  {description: "writes TypeScript in src/", models: [fast-model, smart-model], gate: [deterministic.types]}
      writer: {description: "documentation only", permissions: {edit: {allow: ["README.md", "docs/**"]}}}
  gate: [deterministic.types]  # after the merge
  next: {pass: end, fail_merge: integrate, fail_agent: integrate}
```

New statuses: `fail_agent` (an agent did not pass) and `fail_merge` (a branch did not merge). The topology id includes the orchestrator and the role names with their gates. It does not include the subtasks, which differ from run to run, or the roles' harnesses and models. So "one agent" and "a swarm" for the same task are two topologies, and the bindings of a swarm are variants of one.

In `jig watch`, lines are labelled with the agent they come from (`┆ build/api`). In an editor, the agents appear in the plan. A message goes to all running agents; `@api message` sends it to one. Telemetry gives each agent the swarm's stage id, plus its index (`agent`) and role (`agent_role`), and never the subtask text. See `examples/swarm`.

### Agents that talk

By default the agents of a swarm work alone. Add `team` to the swarm and they can message each other while they work, for example when the API agent changes a type the UI agent depends on.

```yaml
swarm:
  from: analyze
  roles: {coder: {...}, writer: {...}}
  team:
    channels: [[coder, writer], [coder, coder]]   # role pairs that may talk, both ways; omitted = every pair
    ask_timeout_s: 300                            # how long team__ask waits (10..3600, default 300)
    max_messages: 20                              # per agent: tells, asks and answers (1..200, default 20)
```

**Tools.** Every agent of the swarm gets these through the jig MCP proxy:

| tool | what it does |
|---|---|
| `team__agents` | the agents it may message: id (like `build/api`), role, the first line of the task |
| `team__tell` | `to` (an agent id, or `all`), `text`: sent at once |
| `team__ask` | `to`, `question`: waits for the answer, or `no answer within <n> s` |
| `team__answer` | `id` (from the message it got), `text` |
| `team__inbox` | the messages it has not read yet (for harnesses that cannot be steered mid-turn) |

A call that breaks a rule (a pair with no channel, a message to oneself, the limit, or an ask that would wait on itself) returns an error that says why. If the recipient finishes without answering, the waiting ask ends at once.

**Delivery.** Each message is a `message` event in the live log, so `jig watch` shows it (`build/api → build/ui  ask #3: ...`). jig hands it to the recipient's session like a person's message: mid-turn where the harness supports steering, otherwise with the next round. It starts with `Message from build/api` and, for an ask, tells the agent how to answer. The text is content: it stays in the local live log and never goes to telemetry.

**Measuring the effect.** The channels are part of the topology, so a swarm with `team` and the same swarm without it are two topologies, and the timeout and the message limit are bindings of one. To compare them, make an experiment with a variant that sets `workflow.build.swarm.team` and one that leaves it out, and run both on the same task. Telemetry has the `team__*` calls per stage (calls, status, and the `ms` an ask waited; a timeout has the status `timeout`), and `jig stats` shows per agent `messages: N sent, N received, N ask(s), N answered, N timed out`, next to tokens, time and gates.

## Watch and steer a run (terminal or editor)

One core, two adapters: the same events and the same commands in a terminal and in an editor.

```sh
jig run factory.yaml --project . --task "..." --watch      # live view in this terminal; type to steer
jig watch last                                            # attach to a running run from another terminal
jig steer last "use fixed amounts, not percentages"       # from a script or another agent
jig acp factory.yaml                                      # jig as an ACP agent (Zed, JetBrains, ...)
```

| what you type | what happens |
|---|---|
| a plain message | goes to the agent mid-turn (`_session/steering`: OpenCode, Claude, Codex), otherwise with the next prompt |
| `!message` or `/interrupt message` | cancels the agent's turn and continues with your message (same session, context kept) |
| `/pause` | cancels the turn and waits for your message |
| `/approve [note]`, `/reject <what should change>` | answers a `harness: human` stage |
| `/stop` | ends the run; worktrees and branches stay |
| `@<subtask> message` | in a swarm: a message for one agent (plain text goes to all) |
| `/status`, `/stats`, `/help` | where the run is; tokens, time, tools and files so far |
| `/detail status\|steps\|full\|raw` | in `jig watch` only: how much it shows from here on (not sent to the agent) |

**Detail levels,** the same in the terminal and the browser (`jig watch --detail <level>`):

| level | shows |
|---|---|
| `status` | stages, gates, verdicts, handoffs, steering, questions waiting for you, subscription limits |
| `steps` (default) | plus one line per tool call (its real title, then done or failed with its time) and the agent's messages |
| `full` | plus thoughts, each call's input (a command, an edit as a diff) and output (cut at 20 lines in the terminal, 200 in the browser) |
| `raw` | every event of the log, as JSON |

`jig trace show <run | last> [--stage s] [--follow] [--detail level] [--json]` prints a run's trace the same way, live or afterwards.

**The full trace is kept only if you ask.** While a run is live, its thoughts, messages, tool inputs and outputs are in `trace.ndjson` in the run's directory, and it is deleted when the run ends. The live log keeps what jig needs afterwards. To keep the trace: `jig run ... --trace keep`, `trace: keep` in the factory, or `trace: keep` in `$JIG_HOME/config.yaml` for every run on the machine (the flag wins, then the factory). `trace_keep_days: 14` in the same file deletes kept traces older than that.

**While it runs.** In a terminal, a status line at the bottom ticks every second: the stage, its time, the context, the cost when known, and your plan's limits (`implement 2m14s · context 281k/1M · $1.23 · limit 5h 30% (resets 16:30) · 7d 22%`). `jig trace limits [--json]` shows the latest limits each harness reported.

**What you see** at `steps` and above. For each stage:
- the agent's messages, edits and commands;
- every call through jig's MCP proxy, with the exact tool, arguments, status, time, response size, findings and budget left (`⚙ tracker__get_issue {"key":"ENG-1"}  ok · 0.0s · 253B`);
- tokens per round (in / out / cached), context fill and the stop reason;
- the files the stage created or changed.

When the run ends, and at any time with `jig stats [run|last]` (`--json`, `--md`), you get a summary per agent instance (stage visit):

```
stage      harness   status  rounds  time   tokens                                 files
plan       opencode  pass    1       21.4s  69k (7.2k in / 329 out / 61k cached)   1 +6/-0
implement  opencode  pass    1       26.3s  71k (10k in / 639 out / 60k cached)    1 +1/-1
total                pass    2       47.8s  140k (18k in / 968 out / 121k cached)  2

tools
  plan.1: read×4 other×2 edit×1 · jig: tracker__get_issue×1 · gates 2 pass / 0 fail · context 10k/200k
  implement.1: execute×5 read×4 edit×1 other×1 · jig: check:deterministic_types×1/5 · gates 3 pass / 0 fail

files
  A PLAN.md  +6 -0  (plan.1)
  M src/index.ts  +1 -1  (implement.1)
```

**Editor.** In Zed, add jig as a custom agent server, e.g. in `settings.json`:

```json
"agent_servers": { "jig": { "command": "bun", "args": ["/path/to/jig/src/cli/cli.ts", "acp", "/path/to/factory.yaml"] } }
```

Your first message is the task, and the run starts in the project's directory. Then:
- The editor's plan shows the graph's progress, and the running stage's own plan is nested under it.
- Tool calls, diffs, gate results and rule rejections appear as tool calls.
- The stop button pauses the agent: your next message continues it.
- A human stage asks with Approve / Request changes buttons and shows the previous stage's diff.

**Human stage.** `harness: human` is a node that shows the previous stage's changes and waits. An approval sets status `pass`, a rejection `fail_human`. The note or the reason goes into the next stage's prompt as "Notes from a person".

```yaml
approve: {harness: human, prompt: "Is this plan right for: {task}?", next: {pass: implement, fail_human: plan}, max_visits: 3}
```

Swapping it for `identity` (no approval) keeps the topology id, so factories with and without a person in the loop can be compared.

The events and commands are a versioned contract ([docs/LIVE.md](docs/LIVE.md)), so another UI (a browser view, say) can be built on them without jig's code.

**Telemetry** counts interventions (`interventions` on `stage.end` and `run.end`) and never records their text. Runs a person stepped into, or stopped, are kept out of variant comparisons, like harness failures and polluted runs (`steered` column).

## Browser UI

```sh
jig ui [--port 4600] [--open] [--home dir] [--allow-host host[:port]]    # starts jig-ui (packages/ui)
```

`--allow-host` lets a further host reach the page, such as the name `tailscale serve` gives this machine. Everyone who can reach that host sees all the page shows: the runs' content and the project workspaces (map, flows, wiki, cited lines of your repos, task texts).

A local page over `$JIG_HOME/runs` (or `--home`), with no build step. It reads only the contracts, as any other UI would. The graph of a run comes from its `graph.json`; a run recorded before jig wrote that file shows no graph and says so.
- **Runs:** the history, with filters (factory, topo, variant, model, status, task). A live run is marked and first. Select 2 to 6 runs and press Compare.
- **Run:** the workflow graph (a swarm shows its agents and their messages), a timeline with a lane per stage visit and agent, the live feed, and the stats (elapsed time, context, cost and your plan's limits, ticking while the run is live). The feed has a switch for the detail level and filters for thoughts, tool calls, messages and jig events; a call can be opened or folded on its own. It follows the end until you scroll up, then marks new activity. While the run is live, a box steers it with the same commands as `jig watch` (`/approve` and `/reject` buttons appear at a human gate).
- **Projects** (`#/projects`): the workspaces under `$JIG_HOME/projects/`, each with its repos, last scan, wiki pages (and stale ones), stacks and the runs that used it. A project's page has the tabs **Map** (repos with their commands, hotspots and markers, and how they relate), **Flows** (the system diagram and one per repo; click a node or an edge for its sources, contract and paths; diagrams pan and zoom), **Wiki** (pages with their freshness, citations that show their lines on hover, the proposals waiting), **Stacks** (services, builds, smoke commands and the ups running now, from jig's state files; docker is not asked) and **Runs**. It shows the workspace as it is now, or at any of its commits (`#/projects/<name>@<commit>`). The UI only reads: it never scans, compiles or runs a stack.
- **A run's context:** a run that read a project's context links to the project at the commit its agents read, and has a **Context** panel: the `context__*` calls of each stage, the proposals the run filed and what became of them, and the flow elements that cite a file the run changed, highlighted on the system diagram.
- **Compare:** one column per run; differing values are highlighted and the best number per row is marked. It warns when the runs are not the same task.

It serves on `127.0.0.1` only, because the live log holds content (agent text, diffs, your messages). Commands from the page need the `x-jig-ui` header and the server's own `Origin`, so other web pages cannot steer a run. The page puts every value from a run in as text, never as HTML, under `content-security-policy: default-src 'self'`.

## Developing jig (with jig)

`AGENTS.md` is the guide for agents and people working on jig: the test pyramid, the modules and layers, and the conventions. Here are the checks:

| command | what |
|---|---|
| `bun run verify` | typecheck, Biome lint, architecture (dependency-cruiser), unit and integration tests |
| `bun run test:unit` | pure functions and fast-check properties, in milliseconds |
| `bun run mutate` | Stryker mutation tests on the pure core |
| `bun run test:e2e` | the demo factory on real OpenCode (`JIG_E2E=1`) |

jig is also changed with jig: `factory/factory.yaml` runs an agent on this repo with the same checks, as tools and as gates. The `kind/tests` variant makes it write tests only, gated by the mutation score.

## Data

- `~/.jig/telemetry.jsonl`: numbers and identifiers only (`JIG_HOME` changes the directory).
- `~/.jig/runs/<run>/<stage>/wt`: the stage worktree, kept after the run, on branch `jig/<run>/<stage>`.
- `~/.jig/runs/<run>/live.ndjson`: the live log the adapters read (agent text, tool calls, diffs, your messages), and `inbox.ndjson`, the commands. Both are local only and never go to telemetry or `jig push`.
- `~/.jig/runs/<run>/outcome.json`: what became of the run's change (see [Outcomes](#outcomes-of-real-work)).
- `~/.jig/runs/<run>/diff.patch`: the run's final diff, local only. Stages with `lessons` read it, and the live logs of earlier runs.
- `~/.jig/runs/<run>/factory.json`: the resolved config the run used (variant applied), with its `fp` and `topo`.
- `~/.jig/runs/<run>/graph.json`: the run's workflow as a graph, for the UI.
- `~/.jig/runs/<run>/env.json`: the environment the run ran in. It has the OS and its release, the architecture, CPU and memory size, any container, the jig and Bun versions, and the versions of git, of the check binaries the config uses and of each harness. Telemetry gets only `os`, `arch`, `container`, `jig_version` and `env`, a hash of this record, so a comparison shows when its runs did not share an environment. Host name, user name, paths and environment variables are never recorded.
- `~/.jig/runs/<run>/run.json`: a local record of the run (paths, branches). It never goes to telemetry. Neither does `permissions.log`, which `JIG_DEBUG=permissions` writes next to each stage.
- `jig push` uploads telemetry, and only telemetry, to a [jig-telemetry](https://github.com/M1F1/jig-telemetry) server (`JIG_TELEMETRY_URL`, `JIG_TELEMETRY_TOKEN`). It is opt-in, and a cursor remembers how far it got.

## PoC limitations

- Prose is injected into the prompt instead of being rendered natively per harness (F12a).
- Gate feedback still comes after a turn. A person's message goes mid-turn where the harness has `_session/steering` (not Antigravity), otherwise with the next prompt.
- `jig watch` is a scrolling log, not a full-screen view. The editor adapter runs one run per chat session, and the result stays on a branch: jig does not merge it.
- The context guard needs 3 earlier runs with the same `fp`, stage and harness before it has a verdict.
- Reports show means only. Confidence intervals and pairs are planned for M4, and there is no lab yet (M5).
- Only `deny` command rules are rendered natively. `allow` rules and path rules are enforced by the kernel through permission requests, and Claude auto-allows read-only commands without asking (PRD 11.4).
- Budgets are per stage visit, not per run.

`spike/` holds the scripts from the technical spike. Its results are in the PRD, section 11.
