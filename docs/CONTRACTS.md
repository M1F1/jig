# The contracts between jig's modules

jig's modules (`flow`, `context`, `trace`, `lab`, `cli`, and the UI) are joined by files, not by shared internals. This page lists each file that one module writes and another reads. The package `@jig/contracts` (`packages/contracts/`) holds the shared formats and the pure readers a UI needs.

| in `@jig/contracts` | what |
|---|---|
| `live.ts` | the live log: events, commands, readers and writers |
| `stats.ts` | the stats reducer over the live log |
| `trace-format.ts` | the condensed and the full agent update, merging them, and the names of the detail levels |
| `trace.ts` | the live events as steps, and what each detail level shows |
| `models.ts` | the models a run used: configured and reported per agent, per judge sample, per run |
| `limits.ts`, `limit-readings.ts` | subscription limits: reading them from updates, and the latest across runs |
| `machine.ts` | the machine's settings, and deleting old traces |
| `usage.ts` | live tokens: Claude Code's transcript lines into totals, the estimate without one, drift and formatting |
| `todos.ts` | the agent's todo list: reading plan updates and todo tools, the lists of a run, formatting |
| `subagents.ts` | the harness's subagents: Claude Code's meta files and transcript lines as updates, following their calls, the tree and formatting |
| `summary.ts` | the run summary: one run as a row of a history table |
| `run-files.ts` | `factory.json`, `graph.json`, `run.json` |
| `telemetry.ts` | the telemetry schema, sink and reader |
| `bench-state.ts` | the benchmarks on this machine, and which runs are theirs |
| `rpc.ts` | JSON-RPC over lines (ACP, MCP) |
| `util.ts` | `$JIG_HOME` and small helpers |
| `project-files.ts` | the types of `map.json`, `insights.json`, `flows.json`, wiki front matter and `stack.yaml` as served |
| `wiki-fresh.ts` | the wiki's page paths, front matter and freshness |
| `flows-layout.ts`, `flows-read.ts` | laying out a flow diagram; the graphs to draw, an element's details, the flows a change touched |
| `markdown.ts` | a safe subset of markdown as a tree of elements, never HTML |
| `context-calls.ts` | a run's `context__*` calls and changed files, from its live log |
| `project-api.ts` | what jig-ui's project routes answer |

All paths are under `$JIG_HOME` (default `~/.jig`). A run's directory is `runs/<run>/`.

**Privacy.** Only the telemetry file may leave the machine. Everything else here holds content or local paths.

**Compatibility.** Runs and benchmarks recorded by an older jig stay on disk. A reader treats a missing file or field as unknown, and ignores fields it does not know.

## The live log: `runs/<run>/live.ndjson` and `inbox.ndjson`

The events of a run, and the commands that steer it. The format and its versioning are in [LIVE.md](LIVE.md).

| file | written by | read by |
|---|---|---|
| `live.ndjson` | flow (the kernel and the MCP proxy) | flow, context (lessons), trace (outcomes), lab (benchmarks and their limit stop, recommendations, mining), cli (`watch`, `steer`, `stats`, `show`, `limits`, `acp`), ui |
| `inbox.ndjson` | cli (`watch`, `steer`), ui | flow |

**A file jig only reads.** Where the harness is Claude Code, **flow** tails its session transcript, `<CLAUDE_CONFIG_DIR or ~/.claude>/projects/<cwd with / and . as ->/<sessionId>.jsonl`, while a visit runs. From this file it takes only the usage numbers, message ids and model ids, and copies none of the text.

It also reads the session's subagents, `<the same path without .jsonl>/subagents/agent-<id>.meta.json` and `agent-<id>.jsonl`. From these it takes the type, description, model, tool call id, depth and usage, **and copies the conversation** (text, thinking, tool inputs and results) into the run's own log, as the main agent's already is. jig never writes to any of these files. Their formats are Claude Code's, not jig contracts.

In telemetry, `stage.end` has the optional `subagents` (their count), `subagent_tokens` and `subagent_types` (the count per type name, an identifier of at most 40 characters, at most 16 of them): never a description or any text.

In telemetry, `stage.end` has the optional `todos_total` and `todos_done` (numbers only) of the visit's last todo list.

## The full trace: `runs/<run>/trace.ndjson`

The agents' updates in full: thoughts, messages, tool inputs and outputs. The format is in [LIVE.md](LIVE.md#the-full-trace-tracendjson).

Written by **flow** while the run is live. Deleted by **flow** when the run ends unless the run keeps it (`trace: keep`), and by **cli** and **ui** once it is older than `trace_keep_days`, when they list runs. Read by **cli** (`watch`, `trace show`) and **ui**. Nothing else may need it: what jig reads after a run is in the live log.

## The machine's settings: `config.yaml`

Written by a person, in `$JIG_HOME`. Optional.

| field | what |
|---|---|
| `trace` | `keep` or `live`: the default for runs on this machine. `jig flow run --trace` wins over the factory's `trace`, which wins over this |
| `trace_keep_days` | kept traces older than this many days (by their last write) are deleted by any command that lists runs |

Read by **flow** (a run does not start with a file that has a problem), **cli** and **ui**.

## `runs/<run>/factory.json`

Written by **flow** at run start: the config the run used, resolved, with the variant applied. Type: `FactoryJson`.

| field | what |
|---|---|
| `fp`, `topo` | the config's fingerprint and topology id |
| `variant` | the variant that was applied |
| `factory` | the path of the factory file |
| `config` | the resolved config, as `factory.yaml` is written (the merge of the factory and its imports) |
| `sources` | the files it was merged from, `[{file, hash}]` (file: relative to the root factory's directory); absent in older runs |

Read by **lab** (`recommend`: the behaviour fingerprint of a run that did not record one) and **ui** (the run summary and the run's page).

## `runs/<run>/graph.json`

Written by **flow** at run start, beside `factory.json`: the workflow as a graph. Type: `GraphJson`. It is what `jig graph show --json` prints for the run's config.

| field | what |
|---|---|
| `topo` | the topology id |
| `start` | the first stage |
| `stages` | `[{id, harness, ...}]` in declaration order; the other fields repeat the stage's settings |
| `edges` | `[{from, status, to, explicit}]`; `to` is a stage id or `end`. Default edges to `end` for failures are left out |

Read by **ui**, to draw the graph. A run recorded before jig wrote this file has none: the UI shows no graph and says why.

## `runs/<run>/run.json`

Written by **flow** when the run ends: `run`, `status`, `ms`, `fp`, `bfp`, `topo`, `variant`, `factory` (path), `project` (path), `base` (the commit the run started from) and `stages: [{id, visit, status, rounds, tokens, sha, branch, worktree, ...}]`. Type of the part other modules read: `RunJson`.

Read by **trace** (`outcomes`: the run's commits), **context** (lessons: the diff of an older run) and **lab** (through trace's list of the project's own runs).

## `runs/<run>/env.json`

Written by **flow** at run start: the environment (system, tool versions) and its hash `id`. Read by **ui**.

## `runs/<run>/outcome.json`

Written by **trace** (`jig trace outcomes`, and what refreshes outcomes before reading them): what became of the run's change. Type: `Outcome` in `src/trace/outcome.ts`; the fields are described in [specs/outcomes.md](specs/outcomes.md). It holds `final` once nothing about it can change.

Read by **trace** and **lab** (`recommend`, as evidence).

## The telemetry file: `telemetry.jsonl`

One record per line, numbers and identifiers only. The schema (`TelemetryEvent` in `telemetry.ts`) is strict: a record that does not fit is dropped, never written. Every record has `v`, `ts`, `run`, `source` and `span`.

Written by **flow** (the kernel and the MCP proxy) and **trace** (the `outcome` span). Read by **flow** (the context guard), **trace** (`trace runs`, `trace push`) and **lab** (benchmarks, recommendations, `lab report`).

## The benchmark state: `bench/<id>/state.json`

Written by **lab** (`jig lab bench`), rewritten after every cell. It holds the suite and factory paths and hashes, the variants with their fingerprints, and `cells`: one per planned run, with `task`, `variant`, `repeat`, `status`, `run` (the last attempt) and `failed` (the attempts the harness failed). The full type is `BenchState` in `src/lab/bench.ts`.

Read by **lab**. **trace** and **lab**'s zone report read through `bench-state.ts` only which runs belong to a benchmark (`cells[].run` and `cells[].failed`), to keep them apart from real work. `fp` and `cells` are the fields a reader outside the lab may count on.

## The project workspace: `projects/<name>/`

Written by **context** (`jig context onboard`, `jig context refresh`); a git repository in which every scan is a commit. Read by **flow** (a stage with `context: <name>`: its tools, the map in its first prompt, the project's MCP servers; the commit is recorded in `run.start` as `context_commit`) and by any MCP client (`jig context mcp`).

Read by **ui** too, only reading: the current workspace from disk, an older commit with `git show`. It reads `project.yaml`, `map.json`, `insights.json`, `flows.json`, `wiki/` (pages and proposals), `stacks/*/stack.yaml`, the up state `stacks/<compose project>/state.json` in `$JIG_HOME` (`id`, `project`, `stack`, `by`, `ports`, `def.services`), and the repos themselves (the tree and the cited lines at the scanned commits). It relies on the commit subjects `scan: …`, `proposals: <id>, …`, `proposal accepted: <id> …` and `proposal rejected: <id>`. A run belongs to a project by the `context` in its `factory.json` and the `context_commit` in its `run.start`.

| file | what |
|---|---|
| `project.yaml` | `name`, `repos: [{id, path, commit}]` (the commit scanned) and `mcp: {<server>: {command, args, env}}`. `env` lists variable names, never values. A person may edit it |
| `map.json` | `{v: 1, name, repos, sameOrigin, shared, dependsOn, mentions, scanned}`; per repo: `languages`, `manifests`, `commands` (`{name, run, kind, found}`; kind is build, test, lint, typecheck, format, arch or other), `docs`, `archRules`, `ci`, `containers`, `devEnv`, `remote` (host, path and name: `origin`, else the first) and `remotes` (all of them), `activity` (with the count of release commits, `releases`), `publishes`, `depends`. Type: `ProjectMap` in `src/context/render.ts` |
| `insights.json` | `{v: 1, repos: [{id, commit, markers, hotspots, docHotspots, cochange, docCochange, fixes, people, stale, reviews?}]}` (`hotspots` are code; `cochange` pairs have code in them; release commits and bookkeeping files are left out of all four). Every marker and review has a `source`. People are counts only. Type: `RepoInsights` in `src/context/insights.ts` |
| `MAP.md`, `INSIGHTS.md`, `map.mmd` | the same for people and agents; `map.mmd` is a Mermaid diagram; `MAP.md` ends with `## Data flow` (the system diagram, links to the others and to the flow pages) |
| `flows.json` | `{v: 1, repos: [{id, entries, sinks, settings, contracts, services, modules: {parts, edges, groups}, paths, literals?}], system: {nodes, edges}}`. A `db` sink may have `driver: {store, embedded?, name?}` (absent: unknown), an `http` sink `self: true` (a call without a host). A literal is `{path, file, line, source, uses: [{source, call?, method?}]}`. A node may have a `note`, an edge `confidence: "low"`. Clones of one remote are one node, `repo:<first id>`; an embedded store is `store:embedded:<repo>:<store>[:<file>]`, an unknown one `store:unknown:<repo>`. Every entry, sink, setting, contract, node and edge names its sources (`repo:path:line`, or `stack:<stack>/<file>:<line>`). A path is `{entry, sink, hops, via, reach: "imports"}`, `entry` and `sink` being sources. A node is `{id, label, kind: service\|cli\|store\|broker\|external, sources}`; an edge `{from, to, kind: http\|sql\|queue\|setting\|depends, label, dashed?, contract?, sources}`. Passwords in URLs are written as `***`. Types: `Flows` in `src/context/flows.ts` |
| `flows/system.mmd`, `flows/<repo>.mmd` | the same as Mermaid flowcharts (a repo's cut at 40 nodes), written anew by every scan and `stack init` |

The workspace stays on the machine. A run's stage reads a copy of it, `context.json` in the stage's directory (the proxy serves the `context__*` tools from it, also in a container).

### The wiki: `projects/<name>/wiki/`

Pages written by an agent in a run of `jig context wiki` (merged into the workspace as a `wiki:` commit with a `Jig-Run: <run>` trailer) and by `jig context wiki accept`. Written and read by **context**; served by the `context_wiki` and `context_search` tools; run by **cli** with **flow**.

A page `flows/<slug>.md` (kind `flow`) holds Mermaid diagrams in which each message or edge is followed by a line `%% [repo:path:line]`.

| path | what |
|---|---|
| `index.md` | every page as a relative link; no front matter |
| `overview.md`, `repos/<repo>.md`, `parts/<repo>/<part>.md`, `concepts/`, `decisions/`, `guides/<slug>.md`, `flows/<slug>.md` | the pages |
| `proposals/<id>.md` | a proposal waiting for a person |
| `.factory.yaml`, `.prose.md` | the compile's factory, written anew each time; not committed |

A page starts with front matter: `title`, `kind` (overview, repo, part, concept, decision, guide, flow), `sources` (`{repo, path, blob}` or `{repo, commit}`; `blob` is the file's git object id at the scanned commit, which is how staleness is told) and `updated`. Claims cite `[repo:path:line]`, `[repo:path:line-line]` or `[repo@commit]`.

A proposal's front matter is `page`, `title`, `sources`, `run`, `stage` and `created`; its body is the text. **flow**'s proxy writes it to `proposals/` in the stage's directory, and the kernel has **context** move it here and commit it.

`projects/<name>/.sources/` holds copies of the repos' files for a compile (not committed).

### Stacks: `projects/<name>/stacks/<stack>/`

Written by a person, or drafted by **context** (`jig context stack init`, committed as `stack: init <stack>`). Read by **flow** (a stage with `stack: <name>/<stack>`, `jig stack`, the fingerprint, the lock). `map.json` lists them as `stacks`.

`compose.yaml` is a plain Docker Compose file. `{worktree:<repo>}` stands for the stage's worktree when the stage works on that repo, else the repo's path (then mounted read only); `{workspace}` for the project workspace. jig runs a rewritten copy: ports on `127.0.0.1` chosen by the system, no `container_name`, no fixed volume or network names, no `build:`. `include`, `extends`, `network_mode: host` and external volumes or networks are refused.

`stack.yaml` (type: `StackDef` in `src/context/stack.ts`; unknown keys are refused):

| field | what |
|---|---|
| `backend` | `compose` (default, the only one) |
| `compose` | `{repo, path}`: use a repo's compose file instead of `compose.yaml` |
| `services` | `<service>: {port, kind, health?, user?, database?}`: what the agent and gates may reach. `port` is the container's; `kind` is `http`, `postgres` or `tcp`; `health` an HTTP path (http only); `user`, `database` for postgres (default `postgres`) |
| `builds` | `[{repo, image, command}]`: the project's own command that makes `image` |
| `smoke` | `[{repo, command}]`: smoke tests, run with `JIG_STACK_<SERVICE>_URL` in the environment |
| `up_timeout` | seconds, or `120s`, `2m` (default `120s`) |

An up in progress is **flow**'s own: `stacks/<compose project>/` holds `state.json` and the rewritten `compose.yaml`, until down. Inside a stage's directory, `stack-rpc/` carries the `stack__*` calls from the proxy (`<id>.req`) to the kernel and its answers (`<id>.res`).

## Files one module keeps for itself

`runs/<run>/diff.patch` (the run's final diff) is written by **context**: the kernel asks it to save the diff when a run ends. Read by **context** and by **ui**, which takes only the file names from its `diff --git` lines.
