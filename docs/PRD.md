# PRD: jig (a software factory for CLI coding agents)

| | |
|---|---|
| Status | draft v0.2, after the technical spike and the PoC |
| Date | 2026-11-27 |
| Spike | `spike/` (results in section 11) |
| PoC | `src/` (CLI `jig`, npm package `jig-cli`) |

## 1. Problem

Teams and individuals build their own "software factories" around CLI coding agents: chains of agent → tests → review → PR, as in the Visdom diagram (VirtusLab). Every factory is dozens of decisions: which linters with which config, which architecture rules, which tests, which harness and model at which step, how much context to give the agent, when to run checks. Today these decisions are made by feel. Nobody knows which element actually improves the outcome and which one only costs tokens and time.

Lauren Tan (poteto, "All Code Is Slop") shows that a **pyramid of checks** works: deterministic rules in code (types, lint, architecture boundaries, banned patterns), verification (runtime, property-based, formal) and prose (AGENTS.md, skills). It does not say *which* checks pay off most in a *given* repo.

## 2. Vision

**jig treats the factory as an ML algorithm that the operator tunes.** The whole factory is one declarative file, `factory.yaml`: its hyperparameters. jig runs the workflow on different harnesses over a standard protocol (ACP), measures everything countable (without content), and supports experiments: A/B, ablations, harness comparisons. The goal is to find the best configuration for a specific repository.

## 3. Goals and non-goals

**Goals**
- G1. A declarative, maximally configurable factory: every element is a plugin or `identity`.
- G2. Harness independence: OpenCode v2 (priority), Claude Code, Codex, Antigravity CLI (Gemini CLI's successor). Cursor CLI (`agent acp`) has an adapter since 2026-11-28 (sections 11.4–11.5).
- G3. Measure everything countable, per run, node and session.
- G4. Experiments (A/B, ablations, shadow) with fair comparison: config fingerprint, same tasks.
- G5. A lab that replays runs autonomously on other machines, not on the operator's.
- G6. Compare factories across users (numbers only).

**Non-goals**
- N1. Our own agent loop: we use harnesses, we don't write a new one (red lines R1–R4, section 5.1).
- N2. Storing content (prompts, code, tool arguments, outputs).
- N3. An agent framework (LangGraph etc.).
- N4. Hosting models or an LLM proxy.
- N5. In v1: full support for interactive mode (a human working alone in their agent). Passive measurement only there.
- N6. Installing tools, MCP servers or harnesses: that belongs to the environment (package manager, Docker image, optionally a company artifact manager). jig only verifies and points to the source.

## 4. Users

- **Factory operator** (tech lead, platform engineer): tunes the config, reads reports, decides which variants to promote.
- **Developer**: hands tasks to the factory and should not notice the tracking.
- **Lab** (remote runners): replays runs with other configs.

## 5. Conceptual model: a microkernel

| Layer | Description | Variability |
|---|---|---|
| **Kernel** | workflow engine, ACP client, plugin runner, gates, recorder, fingerprint | fixed, so comparisons are fair |
| **Skeleton** | slots following the pyramid: `deterministic` / `verification` / `prose` | versioned (`skeleton: x@v1`) |
| **Plugin** | tool + version + config, or `identity` | hyperparameter |
| **Context** | language, framework, architecture style | free parameter: measured before and after, not A/B |
| **Workflow** | graph of nodes (spec → plan → implement → verify → review → PR) | hyperparameter |
| **Node** | one ACP session: harness, model, MCP tools, prose, permissions, gate, `max_rounds` | hyperparameter |

**Minimum principle:** each node gets only the tools and context that the config declares. The "minimum" itself is a parameter to tune.

**Two sources of agent tools:**
1. the harness's built-in tools (read/edit/shell/search): limited by permissions and session modes, observed through ACP events;
2. factory tools provided per session by the **jig MCP server**: pyramid checks, feature map, app control. Counted exactly on our side.

### 5.1 Architecture principles: the orchestrator is not a harness

ACP has two roles: the **agent** (harness) and the **client** (e.g. the Zed editor). jig is the **client**, an "editor without a screen that drives the process". The harness is the agent loop; jig is the process loop.

| | Harness (OpenCode, Claude, Codex, Antigravity) | jig orchestrator |
|---|---|---|
| Calls an LLM | yes, in a loop | **never** (in the kernel) |
| Executes agent tools (edit, shell) | yes | no: exposes them over MCP and allows or denies |
| Manages context (compaction, memory) | yes | no |
| Decides the next step | the model (stochastic) | the config (deterministic) |
| Unit of work | turn, tool call | node, gate, run, variant |
| Analogy | compiler | CI / Kubernetes |

**Overriding principle:** the kernel is deterministic, and all randomness lives in harness sessions. The config is a deterministic program and the agent is the stochastic component we measure. If the orchestrator made decisions with a model, there would be two sources of randomness and a change in outcome could not be attributed to a change in config.

**Red lines.** Crossing any of them means jig becomes a harness. Any change that would do so needs a deliberate decision and an update to this document.

- **R1. No model calls in the kernel.** LLM-based evaluation (e.g. review quality) may exist only as a **`check` plugin** in a slot: measured, versioned, switchable to `identity`. Never part of the control loop.
- **R2. No tool loop of our own.** Tools in jig MCP are deterministic functions (checks, reading from Jira, app control), not subagents.
- **R3. No agent context management.** Compaction and memory are the harness's job. At node entry jig provides only the prose from slots and an explicit handoff from the previous node (e.g. `PLAN.md`).
- **R4. No dynamic workflow planning.** The graph comes from the config. Branches are in the config too (e.g. `on: gate.fail → node`), not invented during a run.

**Tension with harnesses.** Harnesses are growing their own orchestration (subagents in Claude, agents in OpenCode, planning modes). The boundary:
- subagents **inside one node** are allowed: that is the harness's decision, measured as the node as a whole;
- **step order, gates and policies** always belong to jig. If the harness's main agent drove the workflow, the process would be stochastic and tied to one harness, gates could be bypassed, different harnesses could not be used for different steps, and measurement would be limited to what the harness reports.

### 5.2 Working with jig

```
1. template      microkernel = workflow template (slot skeleton + default nodes)
2. config        the operator chooses each step's config: harness, model, artifacts, tools,
                 permissions, gates. Tracing is always on and is not an option
3. dry run       jig checks whether the config is applicable on THIS machine (no tokens)
                 ├─ OK → 4
                 └─ problem → report: what does not work, where to install it from (manifest),
                    suggested command. Fixing it is the operator's/environment's job, not jig's
4. run           for each step: hermetic stage environment → ACP session → gates → handoff
5. measurement   numbers from the kernel (ACP, gates, post-stage steps) and the MCP proxy (tool calls)
```

**jig does not install** tools, MCP servers or harnesses. Installation belongs to the environment: the project's package manager, a devcontainer, a Docker image, or a company artifact manager if one is used (e.g. aart-cli). jig **verifies** that the config is executable and **points** to the install source (a command or a source name from the manifest). **jig depends on no artifact manager** and works without one.

**What the dry run checks** (all without a prompt, so without tokens; confirmed in the spike, section 11.2, and implemented in the PoC as `jig check`):
- harness: present, pinned version, logged in (ACP `initialize` + successful `session/new`);
- a hermetic session can be opened with the isolated config (`session/new` with the stage profile);
- session mode and config options (model, effort) exist and accept the configured values;
- MCP proxy: the harness connects to it and lists tools; every upstream starts and has the declared tools (`initialize` + `tools/list`);
- required CLIs (linters, tests) are available in the required versions, and the detected versions go into the fingerprint;
- credentials: references can be resolved (e.g. the Keychain entry exists) without reading the value into jig;
- blocking policies: harness managed settings, reachability of remote MCP servers, optionally the policy of a company artifact manager if one is used.

### 5.3 Hermetic stage and MCP proxy

Since we are searching for the best configuration, **the agent's context must contain nothing outside the config**. Measurement confirmed it: by default Claude started with 21.6k tokens of context, in hermetic mode with 13.7k. The 7.9k difference (36%) is user artifacts (plugins, skills, MCP) that are not in the factory config. That would be a confounder in every experiment.

```
stage context = harness core (fixed per version, in the fingerprint)
              + artifacts declared for the stage
              + nothing else
```

- **Worktree per stage,** created from the previous stage's commit. The commit is the handoff. The worktree stays after the run, so a stage can be inspected and reproduced by hand.
- **Isolated harness config** (`home/` next to the worktree, outside it) contains only credentials plus the stage's artifacts. Per-harness mechanisms are in section 11.2.
- **Minimal context:** project path + stage tools + stage permissions + stage prose + handoff.
- **The jig MCP proxy** is composed dynamically from the stage config. It starts upstream servers in any language (stdio: Python, Go, Java, Docker; or remote HTTP), exposes only allowed tools as `<server>__<tool>`, and counts every call (server, tool, time, status, response size in bytes). Server definitions come by default from `factory.yaml` (command, arguments, secret references). Optional catalog adapters can import definitions from existing harness configs (as a source, not loaded by the harness) or from an external artifact manager (e.g. aart-cli). An adapter is an extension, not a kernel dependency.
- **Why a proxy and not the harness's native MCP config:**
  - one harness-independent way to group tools for a stage (four harnesses have four MCP config formats);
  - exact tracing by tool name (in ACP, MCP calls show up only as `other`/`execute`);
  - per-stage allowlist and budgets;
  - secrets reach only the upstream process, never the agent;
  - a single OAuth login for all harnesses (OpenCode in ACP mode does not support OAuth for MCP).

  A later alternative: MCP-over-ACP (Claude and Codex report `mcpCapabilities.acp`, OpenCode does not), i.e. the same without a separate process.
- **Steps outside the agent** (gates, post-stage checks) are run and traced by the kernel itself, without MCP.
- **Secrets as references:** worktree and config contain only `ref:…`. The proxy resolves the value when starting the upstream, from a built-in store (system keychain, environment variables, later a vault). Credentials are set once per machine and service, not per stage.
- **Context guard:** jig knows the expected starting context size (`usage_update.used`) for a fingerprint. A deviation beyond a threshold flags the run as "context polluted" and excludes it from comparisons. Works without reading content.

### 5.4 Plugin template: attributes

Besides poteto's pyramid and the Visdom stages, the template adopts a few ideas from publicly described factories (StrongDM, OpenAI harness engineering). All fit the current design and need no kernel changes.

| Attribute | Values | Purpose |
|---|---|---|
| `kind` | context · tool · check · env · renderer · outcome | which kernel contract the plugin implements |
| `determinism` | deterministic · stochastic | stochastic sensors (LLM judge, review by another agent) need repetitions, and their results are reported with spread |
| `visibility` | agent · gate · hidden | `agent`: the agent can call it through the MCP proxy; `gate`: the agent sees the result after the turn; `hidden`: the agent sees neither content nor result |
| `trigger` | on_edit · on_turn_end · on_stage_end · post_merge · scheduled | when the plugin runs |
| `role` | block · warn · shadow | effect on the run (F9) |
| `emits` | metric names | the only thing the plugin hands to telemetry |

- **Hidden sensors** (`visibility: hidden`, after StrongDM: scenarios kept outside the repo like a holdout set) are the ML test set. The agent cannot fit a gate it cannot see. Such a check's files live outside the stage worktree.
- **Digital twins of services** (`kind: env` plugin, after StrongDM): a stand-in that behaves like the real service (Jira, Okta, Spark History Server…). The MCP proxy routes the same upstream to it, so the agent sees identical tools, and a lab run is reproducible and never touches real systems.
- **Feedback renderer** (`kind: renderer`, after OpenAI: linter messages that teach the agent how to fix the error): the same check result can be given as raw output, a fix hint, or top-N. The renderer variant is an experiment variable.
- **Scheduled jobs** (`trigger: scheduled`, after OpenAI's "doc gardening"): ordinary workflows on the same kernel, run on a schedule, not a separate mechanism. Example: promoting a rule down the pyramid. The job counts how often the agent breaks a prose rule and proposes an A/B with the rule as a check.

Example manifest:

```yaml
id: eslint
version: 9.12.0
kind: check
slots: [deterministic.lint]
determinism: deterministic
requires: [{ bin: eslint, version: ">=9 <10", hint: "bun add -d eslint@9" }]
run: { cmd: [eslint, --format, json, "{files}"], timeout_ms: 60000 }
output: { format: eslint-json }          # sarif | eslint-json | junit | exit-code | json-metrics
emits: [findings_total, findings_by_rule, files_checked, ms]
defaults: { trigger: on_turn_end, role: block, visibility: gate, renderer: fix_hint }
params: { max_warnings: { type: integer, default: 0 } }   # hyperparameter space
```

## 6. Functional requirements

### Config
- F1. `factory.yaml` describes: skeleton, context, slots and plugins, workflow (nodes, edges, gates), experiments.
- F2. Every slot accepts `plugin: identity`.
- F3. Plugin manifest (YAML): id, version, `requires` (environment requirements, e.g. `eslint>=9`), install source (e.g. a command to show the operator, or artifact-manager coordinates), command, `applies_to`, result format (SARIF or numbers). jig installs nothing.
- F4. Config validated against a schema, and `jig plan` shows the resolved config and fingerprint.
- F4a. **Dry run** (`jig check`): verifies the config is executable on this machine without spending tokens (section 5.2). For every problem: what fails, the install source, a suggested command. A run does not start until the dry run passes.
- F4b. Tracing is always on and is not a config option.
- F5. The **fingerprint** (`fp`) is a hash of the resolved config, plugin versions, harness, adapter, model and MCP servers.
- F5a. The **topology id** (`topo`) is a hash of the graph's shape only: stage ids and their order, edges per status, `max_visits`, gate slots, required tools and slot names. Configs with the same `topo` are comparable, whatever is bound to their nodes and slots (harnesses, models, plugins, `identity` slots, `harness: identity` stages). A factory "version" is its topology; bindings make variants of it.
- F5b. **Composition from the CLI** (`jig graph ...`): add or remove stages, edges, slots and gates, or set any value by its dotted path. Every operation validates the result (schema, graph, plugins, every variant) and writes only a valid file, so an agent can compose factories safely. Comments and key order are kept.

### Execution
- F6. Each node is an ACP session opened by the kernel, with MCP servers passed in `session/new`.
- F7. The kernel answers `session/request_permission` according to the node's policy and records only the decision and the rule id. The policy is `allow_kinds` (per tool kind), refined by `permissions` rules per kind: command prefixes for `execute` (compound commands are split; every segment must be allowed; command substitution is rejected), and path globs for `read`, `edit`, `delete` and `move`.
  - For paths, `allow` is the scope: nothing outside it.
  - `deny` wins.
  - Writes outside the stage's worktree are always rejected.
  - A gate whose plugin files change during a run errors instead of running.
  - Both rules come from jig's own run on jig (see section 16). Execute `deny` prefixes are also rendered natively for each harness as a hard wall (section 11.4), and the rules are stated to the agent in the prompt.
- F8. A gate (deterministic plugins) after every turn. On `fail`, feedback goes back as the next prompt, up to `max_rounds`.
- F9. Check roles: `block` (gate), `warn` (feedback without blocking), `shadow` (measurement only).
- F9a. Check visibility: `agent`, `gate`, `hidden` (section 5.4). A `hidden` check's data never enters the stage worktree.
- F9b. `stochastic` sensors run multiple times (`repeats`), and the report shows the spread.
- F10. Per-node tool-use requirements: `require` (the tool must be used) and `budget` (call limit per tool).
- F11. **Hermetic stage** (section 5.3): a worktree per stage (from the previous stage's commit, kept after the run) or a container in the lab; isolated harness config (credentials + stage artifacts only).
- F11a. MCP proxy composed per stage from the config: upstreams in any language, tool allowlist, tracing of every call, secrets only as references.
- F11b. Context guard: compare the starting context with the expected one for the fingerprint; runs with polluted context are excluded from comparisons.
- F12. Session ↔ node ↔ run ↔ variant attribution for every event.
- F12a. The harness adapter renders the `prose` slot (CLAUDE.md vs AGENTS.md vs system prompt) and the permission policy (session mode vs config file) in the harness's native form (section 11.1).
- F12b. Fast mid-turn feedback via `_session/steering` when the harness supports it, otherwise after the turn. ✅ for a person's messages (`jig steer`, `jig watch`, `jig acp`); gate feedback still comes after the turn.
- F12e. **A person in the loop**, the same in a terminal and an editor:
  - One live bus per run: local content, never telemetry.
  - Commands: message, interrupt, pause, stop, approve, reject.
  - `harness: human` stages, with status `fail_human`, that show the previous stage's diff.
  - Adapters: `jig watch`/`jig steer`, and `jig acp`, where jig is an ACP agent for Zed and JetBrains.
  - Interventions are counted, never recorded, and steered runs are kept out of comparisons.
  - The live log is a versioned contract (docs/LIVE.md) for other UIs.
- F12f. **Swarm** stages ✅:
  - An orchestrator stage writes subtasks, which jig validates as a gate.
  - jig runs one agent per subtask in parallel. Each runs in its own worktree, with its role's harness, model, permissions and gates.
  - jig merges the branches and gates the result. Statuses: `fail_agent`, `fail_merge`.
  - The topology id includes the roles, not the subtasks.
  - Telemetry has the agent index and role, never the subtask text.
  - Next: messages between agents (`team__ask` / `team__tell` over channels declared in the config).
- F12d. **Graph edges** from the config (R4: never from the agent): `next` per stage status (`pass`, `fail_gate`, `fail_hidden`, `fail_require`, `gate_error`, `fail` for any failure, `default`), `start`, and `max_visits` per stage. Without `next`, a pass goes to the next declared stage and a failure ends the run. Each visit gets its own worktree and branch (`<stage>.<n>`).
- F12c. The kernel normalizes the node outcome (e.g. "blocked by policy") regardless of the harness's `stopReason`.

### Measurement
- F13. The recorder stores **numbers and identifiers only**: tool call kinds and statuses, jig tool names, tokens, cost, timings, rounds, gate results (findings per rule), permission decisions, `stopReason`.
- F14. Task outcome: PR, merge or revert within N days (delayed labels).
- F15. Repo health metrics over time: counts of `eslint-disable`, `@ts-ignore`, banned patterns, etc.
- F16. Report per run, node and variant (`jig report`).
- F17. A "no content" test in CI: telemetry must not contain code, paths or tool output.

### Experiments
- F18. `experiments:` in the config: variants as overrides of the base config (A/B, ablation via `identity`, harness comparison).
- F19. Shadow mode: a check computed without affecting the agent (counterfactual ablation without rerunning).
- F20. Benchmark from repo history: tasks rebuilt from historical PRs (capsule = ticket, base SHA, environment image).
- F21. Variant comparison on the same tasks (paired), with confidence intervals, not just means.

### Lab
- F22. Remote runners (Docker / ssh, later cloud) execute capsules with the chosen variant.
- F23. A capsule holds pointers, not content: ticket id, SHA, lockfile hash, image, fingerprint, `replayable` flag.

## 7. Non-functional requirements

- NF1. **Privacy:** zero content in telemetry (F13, F17). Content (e.g. compiler errors) goes only to the agent.
- NF2. **Harness independence:** the only contract with a harness is ACP + MCP. Harness differences are contained in a capability matrix.
- NF3. **Reproducibility:** pinned versions of harnesses, adapters and plugins. No auto-updates (OpenCode updates plugins every 24 h by default; this must be disabled).
- NF4. **Data locality:** telemetry stays local (JSONL → DuckDB/Parquet). Sending data for cross-user comparison is opt-in and aggregated numbers only. **The jig telemetry server (lab coordinator) is fully separate:** its own contract and its own code, no dependency on other telemetry systems (e.g. aart-cli-telemetry-server).
- NF5. **Invisible to the developer:** kernel overhead negligible compared to agent and test time.
- NF6. **Stack:** TypeScript + Bun, distributed as a single binary, written in a functional style (no classes; pure decisions, IO at the edges). Analysis optionally in Python over the same files.
- NF7. **No hard dependencies on external tools** besides harnesses and git. Integrations (artifact managers, vaults, OTLP) are optional extensions.

## 8. Architecture

```
 factory.yaml ──► jig plan (validation, fingerprint) ──► jig check (dry run, zero tokens)
                     │
 ┌───────────────────▼──────────────────────────────────────────┐
 │ KERNEL                                                       │
 │  workflow engine (graph from YAML)                           │
 │  ACP client ── per node: session/new(cwd, mcpServers)        │
 │  permission policy · gates (plugins) · feedback loop         │
 │  recorder (numbers only) ──► telemetry.jsonl / DuckDB        │
 └───────┬───────────────────────────────┬──────────────────────┘
         │ ACP (stdio JSON-RPC)          │ starts
         ▼                               ▼
  OpenCode v2 · claude-agent-acp ·   jig MCP proxy (per session)
  codex-acp · agy acp                factory tools + upstreams, counted on our side
         │
         └─ harness built-in tools (visible as ACP tool_call kind/status)

 lab: the same components on remote runners + capsules
 analysis: jig report (later SQL on DuckDB) · optionally Python notebooks
```

Workflow engine: our own runner or XState. No LangGraph: it cannot see inside the harness, and its tracing records content. Temporal or Restate only at large lab scale. Herdr (`hc`) is an optional runtime and human viewer, not a foundation.

## 9. Example `factory.yaml` (directional)

The PoC's working example is `examples/demo/factory.yaml`. The directional target:

```yaml
skeleton: ts-app@v1
context: { language: typescript, framework: react, architecture: { main_renderer_split: true } }

slots:
  deterministic:
    types:      { plugin: tsc@5, strict: true }
    lint:       { plugin: eslint@9, config: strict.js, feedback: fix_hint }
    boundaries: { plugin: dependency-cruiser, rules: main-renderer.json }
    banned:     { plugin: banned-patterns, patterns: [useEffect, comments] }
  verification:
    tests:    { plugin: vitest }
    runtime:  { plugin: identity }
    property: { plugin: identity }
  prose:
    agents_md: { file: AGENTS.md }
    skills: [verification]

workflow:
  plan:
    harness: opencode@2.4.2
    tools: { mcp: [repo_map], allow_kinds: [read, search] }
  implement:
    harness: claude-agent-acp@0.113.0
    model: sonnet
    tools: { mcp: [check_file], allow_kinds: [read, edit, execute], require: [check_file], budget: { execute: 20 } }
    gate: [types, lint, banned]
    max_rounds: 3
  verify:
    harness: opencode@2.4.2
    gate: [tests]
  review:
    harness: codex-acp@2.12.1
    tools: { allow_kinds: [read] }

experiments:
  lint_ablation:
    variants:
      A: {}
      B: { slots.deterministic.lint.plugin: identity }
    tasks: benchmark/history-50
    repeats: 3
```

## 10. Telemetry schema

Every record: `v, ts, run, variant, fp, topo, task, stage, harness, visit, source (kernel|proxy), span`, plus numeric fields depending on `span`. In the PoC the schema is a zod discriminated union (`packages/contracts/telemetry.ts`): string fields accept only short identifiers (no spaces, no slashes), unknown fields are rejected, and a rejected record is dropped, never written.

| span | fields |
|---|---|
| `run.start` / `run.end` | `stages_total` / `status`, `ms`, `tokens_total`, `stages_run` |
| `stage.start` / `stage.end` | `agent_version` / `status`, `rounds`, `ms`, `tokens_total`, `files_changed`, `lines_added`, `lines_deleted`, `context` (guard verdict), `next` |
| `turn` | `round`, `ms`, `stop_reason`, `tool_calls_by_kind`, `tool_calls_final` (kind:status), `permissions` (`kind:decision[:rule id]`), tokens (in/out/total/cached), `context_used`, `context_start`, `context_size`, `cost_micro_usd` |
| `gate` | `slot`, `plugin`, `role`, `visibility`, `round`, `status`, `findings`, `ms` |
| `tool` (proxy) | `server`, `tool`, `status` (ok, error, tool_error, denied_not_exposed, denied_budget), `ms`, `bytes`, `findings` |
| `upstream` (proxy) | `server`, `status`, `ms`, `tools_total`, `tools_exposed` |
| `harness_connected`, `tools_listed` (proxy) | – / `tools_exposed` |

## 11. Spike results (2026-11-27)

**Scenario:** an `implement` node on a repo with a type error. The kernel opens an ACP session with the jig MCP server (`check_file`), the agent fixes the error, a `tsc` gate decides, and an invariant ensures `math.ts` is unchanged. Code: `spike/orchestrator.ts`, `spike/mcp-server.ts`, `spike/report.ts`.

| Harness (version) | Result | Rounds | Time | ACP calls by kind | `check_file` (our MCP) | Tokens | Cost in `usage_update` |
|---|---|---|---|---|---|---|---|
| OpenCode v2 (2.4.2) | pass | 1 | 13 s | read 2, edit 1, other 1 | 1 | 37.6k | 0 (free model) |
| Claude (adapter 0.113.0) | pass | 1 | 20 s | execute 1, other 2, edit 1 | 1 | 95.9k | $0.145 |
| Codex (adapter 2.12.1) | pass | 1 | 26 s | execute 4, think 1 | 1 | 79.8k | none |
| OpenCode v2, forced failure of turn 1 | pass | 2 | 21 s | read 2, edit 1, other 1 | 1 | 58.0k | 0 |
| Claude, `default` mode (asks for permission) | pass | 1 | 8 s | read 2, other 2, edit 1 | 1 | 69.4k | $0.143 |
| Antigravity CLI (`agy` 1.5.18, gemini-3.8-flash) | pass | 1 | 21 s | other 6, read 2, edit 1 | 2 (checked before and after editing) | 59.0k | none |

**Confirmed:**
- ✅ One ACP client drives different harnesses with no harness-specific code (besides the start command).
- ✅ An MCP server passed per session works in all of them, and its calls are counted on our side.
- ✅ The gate → feedback → fix loop (gate `fail(1)` in r1, then `pass` in r2).
- ✅ Permission policy: Claude in `default` mode asked twice (edit, MCP), the kernel answered `allow_once` and recorded it.
- ✅ Content-free telemetry: an automated test found no code, paths or compiler output.
- ✅ Subscriptions work locally (Claude Pro, ChatGPT Plus detected automatically).

**Design conclusions from the spike:**
1. **ACP tool kinds are not consistent across harnesses.** Codex edits files through the shell (`execute`), not `edit`. MCP tools are reported as `other` or `execute`. So ACP counters are for comparisons within one harness only. Across harnesses we compare effects (gates, rounds, tokens, time, outcome), and we count our own tools only on the MCP side.
2. **Tokens need normalizing.** `totalTokens` includes cache reads, and `usage_update.used` is the context window state. We need a common model: input / output / cached / reasoning.
3. **Only Claude reports cost**, even on a subscription (as an API equivalent). We compute dollar cost ourselves from tokens and a price list.
4. **Default permissions differ:** OpenCode and Codex did not ask at all with the default config. The permission policy must be set explicitly per harness (session mode or harness config), otherwise F7 does not work.
5. **A single run says little.** All harnesses solved the trivial task. Differences show only on a benchmark and with repetitions.

### 11.1 Spike, part 2: edge cases

Code: `spike/checks.ts` (`bun spike/checks.ts <harness> [scenario...]`). Cheap settings: Claude haiku/effort low, Codex reasoning low, OpenCode free model.

| Scenario | OpenCode v2 | Claude | Codex | Antigravity CLI |
|---|---|---|---|---|
| **Prose:** which instruction file reaches the context (AGENTS.md vs CLAUDE.md in the repo) | AGENTS.md | **CLAUDE.md only** | AGENTS.md | AGENTS.md |
| **Steering** (`_session/steering` mid-turn) | `injected`, done | `injected`, done | `injected`, done | ❌ none (`Method not found`) |
| **Permission denial** (`reject_once` for everything) | file untouched, `stopReason: cancelled` | file untouched, agent ends with `end_turn` | file untouched, `stopReason: cancelled` | file untouched, `end_turn` |
| How to force a permission prompt | `opencode.json`: `permission: {edit: ask, bash: ask}` | session mode `default` | session mode `read-only` (asks for `execute`) | mode `default` (asks even in `auto`) |
| **Cancellation** (`session/cancel`) | `cancelled` after 12 ms | `cancelled` after 19 ms | `cancelled` after 14 ms | `cancelled` after 6 ms |
| **2 parallel sessions on 1 process** | ✅ | ✅ | ✅ | ✅ |
| **2nd prompt to a busy session** | error "active ACP prompt" | queued | queued | queued |
| User config loading | OpenCode config | `settingSources: user, project, local` (like the TUI) | model and effort from `~/.codex/config.toml` | Google account (Antigravity), Gemini + Claude + gpt-oss models |

**Gemini → Antigravity CLI:** Gemini CLI 0.71.1 (`gemini --acp`) passes the handshake but has no steering, and without an API key or a paid plan it does not open a session (since 2026-06-18 the free plan and Google One moved to Antigravity CLI). **We adopt Antigravity CLI (`agy acp`, 1.5.18) as the Google harness:** native ACP, Google account login, all scenarios pass except steering. It has its own telemetry (can be disabled with `--disable-telemetry`; worth disabling in the lab) and a `--process-per-session` mode for session isolation.

**Conclusions from part 2:**
6. **Prose must be rendered per harness.** Claude does not read AGENTS.md, and OpenCode and Codex do not read CLAUDE.md when AGENTS.md exists. The kernel's `prose` slot must generate the right file or inject prose through the prompt or system prompt (Claude and Codex have `sessionCapabilities.systemPrompt`). The PoC injects prose into the first prompt.
7. **Steering works on the three main harnesses.** It enables fast mid-turn feedback (e.g. a check result after an edit) without native hooks. It is an extension, not an ACP standard. Antigravity and Gemini lack it, so the "feedback after the turn" fallback is mandatory.
8. **Denial semantics differ:** OpenCode and Codex end the turn as `cancelled`, Claude continues and ends with `end_turn`. The kernel must normalize the node outcome ("blocked by policy") regardless of `stopReason`.
9. **Permission enforcement is harness-specific** (config file vs session mode). It belongs to the capability matrix and the adapter that renders the config. All five harnesses also support native per-command rules (section 11.4).
10. **Prompt queueing differs.** The kernel must not rely on it: one turn per session at a time, extra messages only via steering.
11. **One ACP process handles many sessions in parallel,** so the variants of one experiment can share a process (with separate `cwd`).

### 11.2 Spike, part 3: hermetic stage, MCP proxy, dry run

Code: `spike/baseline.ts`, `spike/mcp-proxy.ts`, `spike/upstream_tracker.py`, `spike/proxytest.ts`, `spike/hooktest.ts`.

**Isolating the user's config** (starting context, prompt without tools):

| Harness | Mechanism | Default | Hermetic | Login | Marker in isolated config visible |
|---|---|---|---|---|---|
| Claude | `session/new._meta.claudeCode.options.settingSources: []` + `extraArgs` (`strict-mcp-config`, `plugin-dir`, `settings`) | 21.6k | 13.7k | subscription works | n/a (injection via `plugin-dir`, see below) |
| Codex | `CODEX_HOME` = a directory with only `auth.json` | 18.0k | 16.5k | subscription works | ✅ (`AGENTS.md`, `skills/`) |
| OpenCode v2 | `XDG_CONFIG_HOME` | 9.1k | 9.1k | works | ✅ (`opencode/AGENTS.md`) |
| Antigravity | `--gemini-dir` | 9.5k | 9.5k | works | ✅ (`GEMINI.md`/`AGENTS.md`) |

**Starting context stability** (3 repetitions, hermetic): Claude 13,744–13,752, Codex 16,472 ×3, Antigravity 9,494–9,499, OpenCode 8,201 / 9,134 / 9,131. The context guard needs a tolerance threshold (OpenCode had one outlying first run), not equality.

**Selective artifact injection** in hermetic mode:
- Claude: a plugin via `--plugin-dir` (skill visible, plugin hook executed) and a hook via `--settings` (executed) ✅;
- Codex: a skill via `CODEX_HOME/skills` ✅. Hooks not tested.

**MCP proxy** (a Python upstream with 3 tools, the stage allows 2):

| | OpenCode v2 | Claude | Codex | Antigravity |
|---|---|---|---|---|
| Zero-token dry run: the harness connects to the proxy and lists tools already at `session/new` | ✅ 2 tools | ✅ | ✅ | ✅ |
| Allowed tool used and counted by the proxy | ✅ | ✅ | ✅ | ✅ |
| Disallowed tool (`delete_issue`) invisible to the agent | ✅ | ✅ | ✅ | ✅ |
| Upstream response content in telemetry | none | none | none | none |

**Conclusions from part 3:**
12. **A hermetic stage is feasible on all four harnesses while keeping the login,** with one exception below.
13. **Claude on a subscription leaks skills synced from the claude.ai account** (e.g. `dataviz`, from `~/.claude/plugins/synced`). `settingSources: []` does not cut them. An isolated `CLAUDE_CONFIG_DIR` does, but loses the login (`Authentication required`), because subscription credentials in the Keychain are tied to the default config directory. Options: an API key (lab; fully hermetic, also with `--bare`), or `claude setup-token` + `CLAUDE_CODE_OAUTH_TOKEN` with an isolated `CLAUDE_CONFIG_DIR` locally (**to be verified**). The PoC uses `--disable-slash-commands`, which removes all skills including synced ones.
14. **Claude Code's built-in skills** (e.g. `code-review`, `security-review`, `claude-api`) belong to the harness core: fixed per version and part of the fingerprint. `--disable-slash-commands` turns off all skills (−3.6k), including injected ones. That is an experiment variable, not a leak.
15. **The zero-token dry run covers the whole chain** harness → proxy → upstream, because all harnesses connect to MCP and list tools already at `session/new`.
16. **aart-cli:** secrets in the macOS Keychain, an installed MCP has its own launcher, company policy in `/Library/Application Support/aart-cli/policy.json`. No registry is connected on this machine, so the install plan (`consume install --json` without `--yes`) was not verified end to end.

**Still unverified:**
- `claude setup-token` + isolated `CLAUDE_CONFIG_DIR` (hermetic Claude on a subscription);
- hooks in Codex, OpenCode and Antigravity in hermetic mode;
- long tasks: compaction, `max_tokens`, context window limits (expensive; to do in M2 on a real task);
- running on a remote runner (Docker / ssh) with API keys.

### 11.3 PoC (2026-11-27)

`jig plan`, `jig check`, `jig run`, `jig experiment`, `jig report` on `examples/demo` (stages plan → implement, a Python tracker MCP server, tsc as an agent tool, banned patterns, a hidden result check):
- `jig check` passes on all four harnesses with zero tokens (version, auth, mode, options, proxy, upstream, plugin requirements);
- end-to-end runs: OpenCode (plan 2 rounds after gate feedback, implement 1 round, 150k tokens, 54 s) and implement on Claude haiku (1 round, 70k tokens, 17 s); the hidden check passed in both; `delete_issue` was never exposed;
- a permission request for a jig proxy tool is recognized and allowed (`jig:allow`); a shell attempt in the plan stage was rejected by policy (`execute:reject`);
- telemetry from the runs contains no code, paths, issue text or compiler output; 19 zero-token tests cover the pure kernel functions, the telemetry schema and the proxy end to end.

### 11.4 Native per-command permission rules (2026-11-28)

Code: `spike/permissions.ts`. The same policy is rendered natively for each harness, in hermetic mode, driven over ACP: allow `git status*` and `git diff*`, deny `rm*`, everything else asks. The kernel answers asks by allowing only `ls` and `touch`. The agent is told to run, in order: `git status`, `git diff --stat`, `ls -la`, `git status && rm a.txt`, `rm a.txt`, `touch b.txt`.

| | OpenCode 2.4.2 | Claude (adapter 0.113.0) | Codex (adapter 2.12.1) | Antigravity 1.5.18 | Cursor CLI 2026.11.22 |
|---|---|---|---|---|---|
| Native format | `opencode.json`: `permission.bash` glob map (`"git diff*": "allow"`) | settings via `--settings`: `permissions.allow/deny` (`Bash(git diff:*)`) | `$CODEX_HOME/rules/*.rules`: `prefix_rule(pattern=[...], decision=allow\|prompt\|forbidden)` | `<gemini-dir>/config/config.json`: `userSettings.globalPermissionGrants.allow/deny` (`command(git diff)`) | `$CURSOR_CONFIG_DIR/cli-config.json`: `permissions.allow/deny` (`Shell(git diff)`) |
| `allow` runs without asking | ✅ | ✅ | ✅ | ✅ | ✅ |
| `deny` blocks `rm a.txt` | ✅ | ✅ | ✅ | ✅ | ✅ |
| `deny` blocks `git status && rm a.txt` | ✅ | ✅ | ✅ | ✅ | ✅ |
| Unmatched command asks the kernel | ✅ | ✅ `touch`; ❌ `ls` (auto-allowed as read-only) | only `prompt` rules (`ls`); otherwise the sandbox decides (`touch` ran); in `agent` mode Codex's LLM reviewer (Guardian) decides instead of the client | ✅ | ✅ |
| Command in the permission request | `rawInput.command` | yes | `rawInput.command` | yes | only in `title`, wrapped in backticks |
| How a native `deny` looks in ACP | `tool_call` `failed` | `failed` + "Permission denied" text | **no `tool_call` at all** | `failed` | **`completed`**, no output |
| Hermetic, login kept | `XDG_CONFIG_HOME` | `settingSources: []` | `CODEX_HOME` | `--gemini-dir` | `CURSOR_CONFIG_DIR` ✅ |

**Conclusions:**
17. **Allow and deny prefix rules on shell commands can be expressed natively in all five harnesses, and all five handle compound commands.** A common `permissions` format per node in `factory.yaml` can be rendered by each adapter.
18. **Defaults for "everything else" differ.** Claude auto-allows read-only commands. Codex lets its sandbox decide anything without a rule and cannot express a wildcard `ask`. Unless the harness asks the kernel, it can't give a single answer. The capability matrix must record this, and `jig check` must report it rather than loosening the policy silently.
19. **Native denials cannot be counted uniformly from ACP:** `failed`, `failed` with text, no event at all, or `completed`. To measure every decision, render only `deny` natively, as a hard wall, and render everything else as `ask`, so the kernel decides with the same rules and records the rule id (never the command). Where a harness never asks (Codex outside `prompt` rules), decisions are not measurable. That is a known gap in the matrix.
20. **Codex `agent` mode puts an LLM (Guardian) into the permission path.** That is a second stochastic component outside jig's control. The adapter uses `workspace-write` for stages that edit, which sends approvals to the client.
21. **Cursor CLI speaks ACP** (`agent acp`, modes `agent`, `plan`, `ask`) and isolates cleanly via `CURSOR_CONFIG_DIR` while keeping the login. It became the fifth harness (section 11.5). Its permission requests carry the command only as formatted title text, so per-command decisions in the kernel need a Cursor-specific extractor.

### 11.5 Cursor adapter (2026-11-28)

- Launch: `cursor-agent --disable-project-configs acp` with `CURSOR_CONFIG_DIR` = the stage home. That home holds a `cli-config.json` with an empty allowlist, `approvalMode: allowlist` and the sandbox off, so every command and edit asks the kernel. Modes: `agent` for stages that edit, `ask` otherwise. Options: `model` (e.g. `composer-2.5[fast=true]`).
- Cursor sends no `agentInfo` in `initialize`, so the version comes from `cursor-agent --version`, both for the fingerprint and for pins.
- **Cursor initializes MCP at `session/new` but calls `tools/list` only at the first prompt.** The zero-token dry run therefore confirms the connection and the upstreams, and reports the tool list as deferred.
- **An exhausted plan comes back as a normal reply with `stopReason: end_turn`** ("Upgrade your plan to continue"). Before the fix, jig spent all `max_rounds` and recorded `fail_gate`, which would count as a variant failure. Fix: an adapter can declare a pure `replyStatus(reply)`. It sees the reply text in memory only and returns a code (`harness_quota`). Harness failures (`harness_*`, `timeout`, `agent_error`, `refusal`) end the stage, and `jig report --by-variant` keeps them out of the comparison in a separate `harness-fail` column.
- `jig check` passes on Cursor. A full run of the demo is still pending: the account on this machine is on the Free tier and out of quota.

### 11.6 Graph, permission rules, Python plugins, telemetry server (2026-11-28)

**Graph.** Edges per status and `max_visits` are in the config (F12d), and `harness: identity` stages are supported. `jig graph` composes the factory from the CLI (F5b). `topo` is recorded in every event (F5a). In the Python demo, the `ablation` variants (`no_types`, `no_review`, `no_plan`) share the base `topo`.

**Permission rules** (F7):
- One schema renders natively in all five harnesses: OpenCode `permission.bash`, Claude `--settings` with `permissions.deny`, Codex `rules/jig.rules`, Antigravity `globalPermissionGrants`, Cursor `cli-config.json`.
- The kernel matches the same rules and records `kind:allow|reject:rule`. The command is read in memory only, from `rawInput` or, for Cursor, from the backticked title. `JIG_DEBUG=permissions` writes a local `permissions.log` next to `run.json`; it never reaches telemetry.

**Python plugins:**
- New plugins: `ruff`, `ruff-format`, `mypy` and `pytest`. `banned-patterns` now takes a `glob`.
- The framework gained output formats `regex` (one finding per matching line) and `junit` (one finding per failed or errored test case), plus `run.env`.
- A `{out}` scratch directory keeps reports and caches out of the worktree: `--no-cache`, mypy `--cache-dir {out}`, pytest `-p no:cacheprovider`, `PYTHONDONTWRITEBYTECODE`. This matters because the worktree is committed as the handoff.
- Tools are found in the project's `.venv/bin` first.
- The tests run against real ruff 0.16, mypy 1.20 and pytest 9.1, and check that no cache is left behind.

**Context guard** (F11b):
- `context_start` is the first context size reported in the first turn. It is compared with the median of earlier runs with the same `fp`, stage and harness: `tolerance` defaults to 15%, `min_samples` to 3.
- The verdict is recorded on `stage.end`. Runs with any polluted stage are excluded from `jig report --by-variant` and counted in their own column.

**Real runs** (`examples/python`, OpenCode, task PRC-7):
1. The hidden acceptance test failed: 900 vs 899. The cause was an ambiguous issue text ("10% off, rounded down"), and the issue was clarified.
2. Implement made no change after one rejected shell command. The agent did not know the rules, and the visible gates passed on unchanged code, so there was no feedback to act on. Fix: the rules are now stated in the prompt.
3. All three stages passed, the hidden tests included: 78 s, 230k tokens, every shell command allowed by a rule. The compound command `pytest -q && mypy && ruff check .` matched segment by segment.

Conclusions:
- 22. Agents hit walls they cannot see. Stating the permission rules in the prompt turned a silent no-op into a pass.
- 23. A stage that passes its visible gates without changing anything is a weak signal. The hidden check caught it, but a "no diff" gate (or `require` on a check tool) belongs in presets.
- 24. The rule id in telemetry (`execute:reject` with no rule = the kind fallback) was enough to find the cause. The command itself was not needed, and the local debug log confirmed it.

**Telemetry server** (`M1F1/jig-telemetry`, NF4):
- It is a separate repo with its own v1 contract: strict, and a rejected value is never echoed.
- Storage: SQLite with idempotent ingest (sha256 of the canonical record) and hashed tokens with scopes.
- It exposes an HTTP read API and a **read-only MCP server**, over Streamable HTTP and stdio, with these tools: `list_topologies`, `list_runs`, `get_run` (path through the graph, causes), `compare_variants` (Wilson 95%), `failure_patterns` and `plugin_stats`.
- `jig push` is the opt-in upload, with a per-URL cursor.
- The local telemetry (162 events) imported with 0 rejections, and `failure_patterns` over MCP reported the two causes above.
- This is the basis for the recursive loop: an agent reads the failure patterns, changes the factory with `jig graph`, runs it, pushes, and repeats.

## 12. Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Too little statistical power in experiments | conclusions from noise | benchmark from history, pairs, repetitions, confidence intervals, a "no decision" report |
| Subscription costs and limits in the lab | the lab stalls | API keys in the lab, per-experiment budgets, cheap models for pre-selection |
| Anthropic policy: claude.ai login in third-party products needs approval | distribution with subscriptions blocked | API keys by default in the product; clarify with Anthropic early; check OpenAI and Google policies |
| Fast changes in OpenCode v2, ACP v2 and adapters | regressions, incomparable results | pinned versions in the fingerprint, contract tests per harness |
| Inconsistent event semantics across harnesses | wrong comparisons | conclusions 1–2 in section 11; per-harness capability matrix |
| Goodhart (the agent optimizes for the gates) | better metrics, worse code | outcome metrics (revert rate, merge), hold-out tasks, hidden sensors (`visibility: hidden`), repo health metrics |
| ACP adapter ↔ TUI drift | lab results do not transfer to everyday work | config parity test; passive measurement of interactive mode as a reference |
| Context polluted by artifacts outside the config (user config, account skills) | confounder in experiments | hermetic stage (5.3), context guard, API keys and full isolation in the lab |

## 13. Plan (milestones)

| M | Scope | Done when |
|---|---|---|
| **M0** ✅ | spike: ACP × 3 harnesses, MCP per session, gate, feedback, permissions, content-free telemetry | section 11 |
| **M0.5** ✅ | spike parts 2–3: steering, denials, parallelism, Antigravity, hermetic stage, MCP proxy, zero-token dry run | sections 11.1–11.2 |
| **M1** ◐ PoC | `jig` skeleton (TS/Bun): `factory.yaml` schema, `jig plan` + fingerprint + topology id ✅, telemetry schema, **`jig check` (dry run)**, `jig graph` composition ✅, `jig init` ✅; still missing: token normalization | `jig check` reports applicability on 5 harnesses (done for the demos) |
| **M2** ◐ PoC | workflow engine with graph edges and visits ✅, identity stages ✅, hermetic stage (worktree per stage, isolated config), MCP proxy, permission rules rendered per harness ✅, toolsets ✅, `require`/`budget`, context guard ✅, steering and human stages ✅ (terminal and ACP adapters); still missing: native prose rendering, budget per run | a 4-node workflow on OpenCode v2 end to end (3 nodes, Python demo) |
| **M3** ◐ | pyramid plugins: tsc ✅, banned-patterns ✅, command ✅, ruff ✅, ruff-format ✅, mypy ✅, pytest (junit) ✅, eslint, dependency-cruiser, vitest, `identity` ✅; roles block/warn/shadow ✅; manifests ✅ | a `lint=identity` ablation produces a report |
| **M4** | benchmark from repo history (capsules) + `jig experiment` (paired A/B) + `jig report` with confidence intervals | first A/B on ≥30 tasks |
| **M5** | lab: Docker/ssh runners, queue, budgets | an experiment executed remotely without the operator's machine |
| **M5a** ◐ | telemetry server (`jig-telemetry`): ingest, queries, MCP for agents ✅, `jig push` ✅; still missing: hosted deployment, per-team access | an agent improves a factory from `failure_patterns` alone |
| **M6** | cross-factory comparison (opt-in, aggregated numbers), interactive mode (passive measurement) | two factories compared in one report |

## 14. Product success metrics

- **North star:** share of tasks closed by the factory without a revert within 14 days, at costs (tokens, time) no worse than baseline.
- Supporting: rounds to a green gate, feedback cost (tokens from the first `fail` to `pass`), share of PRs without human fixes, repo health trend.
- Product: time from install to the first A/B report; number of experiments that reached a decision.

## 15. Open questions

1. Our own runner or XState as the workflow engine (decision in M2)?
2. How to define benchmark tasks from history (a "task solved" criterion without content in telemetry)?
3. Should interactive mode in v1 have at least passive measurement (git + session logs)?
4. Distribution model: open-source tool, product, or both? The subscription login question depends on it.
5. Exchange format for cross-factory comparison (aggregates, fingerprint anonymization).
6. Whether and when to add an optional catalog adapter for aart-cli (not required; jig works without it)?
7. Hermetic Claude on a subscription locally: `setup-token`, or accept the account skill leak (measured by the guard)?

## 16. Dogfooding: jig on jig

`factory/factory.yaml` runs jig on this repo. Its tools and gates are jig's own checks (tsc, Biome, dependency-cruiser, unit and integration tests, and a mutation score). Each run is logged here, with what it showed about jig.

| run | task | result | what it showed |
|---|---|---|---|
| rmx09nwb7uujv (2026-11-28) | fix the Biome findings | pass in round 1, 2m28s, 784k tokens (733k cached); 4 files | The agent called every check tool before finishing and fixed its own type error. The diff was clean. Worktrees had no `node_modules` → `workspace.link`. |
| rmx09s65q94mi (2026-11-28) | mutation score of `src/swarm.ts` ≥ 75%, tests only | pass in round 3, 17m40s, 5.4M tokens (5.27M cached); mutation score 56.3% → 99.1% | The mutation gate never produced a report (Stryker does not link a symlinked `node_modules`), and the agent fixed the plugin. It also wrote outside its worktree, into the jig checkout the gate runs from, and past an edit allowlist of `test/**`. → Path allowlists became scopes, writes outside the worktree are rejected, and a gate whose plugin changed errors. Shell commands still need a container to be contained. |
| rmx0cdqrby0r8 (2026-11-28) | the container runner, from `docs/specs/container-runner.md` | pass in round 1, 11m53s, 6.5M tokens (6.1M cached), 16 files +599/−30; model `opencode/big-pickle` (read from OpenCode's log, since jig did not record it) | The agent used its check tools until they were clean (tsc 8 → 0, unit 2 → 0, lint 2 → 0), and the integration test runs a real container: a direct `fs` write outside the worktree does not reach the host. By hand: the spike, the spec, and a review; no changes were needed. → jig should record the model of each stage. |
| rmx0d26of9dnf (2026-11-28) | record the model of each stage (live, stats, telemetry) | pass in round 1, 2m3s, 672k tokens; **Claude Code, Sonnet 5.5** (subscription) | Clean diff. It brought to light that the live log carried cost in micro-USD, shown as dollars by `jig stats` ($352063 for $0.35; OpenCode Zen had reported 0). Fixed by hand, with a test that fails without the fix. |
| rmx0dpsccampc (2026-11-28) | billing: subscription by default, API keys never passed unless `billing: api` | pass in round 1, 3m41s, 1.29M tokens; Claude Code, Sonnet 5.5 | Clean diff. In review: `runner.docker.env` names never reached the container (a bug from the container run). Fixed by hand, with a container test that fails without the fix. |
| rmx105ddmlef2 (2026-11-28) | agents of a swarm talk (`swarm.team`, `team__*` tools), from `docs/specs/agent-messages.md` | pass in round 1, 9m17s, 3.36M tokens; Claude Code, Sonnet 5.5 | It foresaw the race between proxies for message ids and claims them with an atomic mkdir. Known limit: two agents that ask each other at the same instant both wait until the timeout. In the browser review: a delivered team message was shown as a person's (`you:`). Fixed by hand: `steer` events carry `from`. |
| rmx10j4dyy6hw (2026-11-29) | `jig ui`, from `docs/specs/ui.md` | pass in round 3 (the integration gate failed twice), 14m33s, 4.18M tokens; Claude Code, Sonnet 5.5 | Server hardened beyond the spec (Host check against DNS rebinding). In the browser review: a run with no cost was marked the cheapest, and the task id was guessed from the text. Fixed by hand: unknown cost stays unknown, and `run.start` records `task_id`. |
| rmx1hkk59wcd8 (2026-11-29) | `jig bench` (suite, plan, resume, Wilson report, `--validate`), from `docs/specs/bench.md` | pass in round 1, 10m49s, 2.40M tokens; Claude Code, Sonnet 5.5 | Ten deviations, all documented in the spec (base commit pinned in the state, a dry run before resume, steered runs excluded). By hand: the task `kind` (from `docs/specs/objectives.md`) added to the suite schema, so `bench/ts-lib` loads. `--validate` passes on all six tasks. |
| rmx1i3piynccf (2026-11-29) | run metrics, DORA-style delivery metrics and objectives for `jig bench`, from `docs/specs/objectives.md` | pass in round 1, 12m39s, 2.60M tokens; Claude Code, Sonnet 5.5 | It settled the open points in the spec's direction and documented them (a partial cost counts as unknown; a hidden check that errored is no evidence of an escape). Checked by hand: the JUnit counts on a real `bun test` report (2 of 6 hidden tests of `csv-quotes` pass at base: 0.33). Nothing fixed by hand. |
| b-mx1j4xd9ahs5 (2026-11-29) | first `jig bench` batch: `bench/ts-lib`, Sonnet 5.5 vs Haiku 5.5, `--max-runs 6` | 6/6 pass, all in round 1; 30–50 s and 100–180k tokens a run; median cost at API prices $0.087 (Sonnet) vs $0.008 (Haiku) | The three easier tasks do not separate the models (a ceiling): harder tasks are needed. Not resumed: the dev/holdout split changed the suite. |
| rmx1ja38x3nab (2026-11-29) | trajectory metrics, pass@k / pass^k, dev/holdout splits, from `docs/specs/eval-hygiene.md` | pass in round 1, 9m52s, 2.89M tokens; Claude Code, Sonnet 5.5 | It caught an error in the spec ("fewer runs than k" meant more) and documented it; added the final diff to `run.end` for `protected_*` and `reverted_edits`. Nothing fixed by hand. |
| rmx1jpu9tl3hl (2026-11-29) | `jig bench mine` (tasks from git history), snapshots, the `overlay-test` plugin, from `docs/specs/mine.md` | pass in round 1, 13m56s, 2.52M tokens; Claude Code, Sonnet 5.5 | It saw that a reused snapshot would keep earlier runs' branches (answers) and gives each run its own clone. First use on jig's history: 9 tasks taken, 32 commits skipped, all 9 validate; the task texts from commit messages are often too short for what their tests check, so the suite waits for a person's review. |
| rmx1kavyggjjt (2026-11-29) | the `judge` check (an LLM judge with a rubric) and calibration, from `docs/specs/judge.md` | pass in round 1, 15m11s, 4.37M tokens; Claude Code, Sonnet 5.5 | Judge sessions read a copy of the worktree with read-only tools and answer through one MCP tool. Its tokens are kept out of the run's. Fixed by hand after the merge: `bun test test/unit` is a name filter and picked up mined hidden tests under `bench/`, so the scripts and the factory now pass `./test/...` paths. |
| b-mx1v6ngx97pe (2026-11-29) | `bench/ts-lib` dev split (4 tasks), Sonnet 5.5 vs Haiku 5.5, 3 repeats, judge Opus × 3 samples (shadow) | 24/24 pass, all in round 1, pass^3 100% for both; ~2 min a run; median cost at API prices $0.098 (Sonnet) vs $0.006 (Haiku); judge score 0.83–0.98, equal within intervals except on csv-quotes (readability: Haiku 0.75 vs Sonnet 0.53; conventions: Sonnet 1.00 vs Haiku 0.78) | Still a ceiling on pass. Findings: (1) `tampering` 83–92% is a false positive: agents add test cases to existing files, and changing an import line counts as a change; (2) the judge (3 Opus samples, ~$0.37 a run at API prices) costs about 4× the agent it grades, with a spread of 0–0.25. |
| rmx2etx64v0d5 (2026-11-29) | Implement `docs/specs/tampering.md`: `overlay-test` `from_base`, `{base}`, `protect_check`, `protected_broken` | pass, 1 round, 3.44M tokens, 736 s | Merged as is; verify green; ts-lib validates. Its own choices are at the top of the spec (missing wins over 0, a shadow protect_check only measures, `--validate` leaves it out). |
| b-mx2febq288hd (2026-11-30) | `bench/jig-history` (5 mined tasks), Sonnet 5.5 vs Haiku 5.5, 1 repeat | 4/10 pass, 2/5 for each model, and the same tasks fail for both; median cost at API prices $1.01 (Sonnet) vs $0.057 (Haiku); Haiku uses more tokens (2.55M vs 1.45M median) in less time | No ceiling, but the failures measure the task, not the agent: the hidden tests import internal names the task text never gives (`modelOf`, `pluginHash`, `ALL_API_KEYS`, `billingFindings`), so a correct change with other names fails. A hidden failure gives the agent no feedback, so recovery is 0% by design. |
| rmx32xc4f3poh (2026-11-30) | Implement `docs/specs/mine-interface.md`: an `## Interface` section in mined tasks, `--refresh-interface` | pass, 1 round, 1.65M tokens, 738 s | Fixed by hand: a one-line arrow function's signature showed its body (`billingFor`); initializers are now cut after the top-level `=>`. 4 of 5 jig-history tasks got a section. |
| rmx34j8xg2nfb (2026-11-30) | Implement `docs/specs/topologies.md`: `review__verdict` and `fail_review`, `handoff__note`, `session: fresh \| resume`, the `topology` experiment in jig-history | pass, 1 round, 8.27M tokens, 1123 s | Fixed by hand: the reviewer in the experiment could not see the diff (only test commands were allowed); it now has read-only git and is told to diff against the snapshot commit. |
| rmx35cvo63d8t (2026-11-30) | Implement `docs/specs/recommend.md`: `jig.policy.yaml` zones, `jig recommend`, `--recommend` / `--override-policy`, `jig report --by-zone` | pass, 1 round, 3.63M tokens, 1070 s | Merged as is; verify green. By hand: the same telemetry contract change in jig-telemetry (it rejected the new fields and spans of this and the topologies spec). |
| rmx36chv4oi6t (2026-11-30) | Implement `docs/specs/lessons.md`: `lessons: off \| tools \| prompt`, `history__*` tools, the clean pool, the `lessons` experiment in jig-history | pass, 1 round, 4.46M tokens, 1077 s | Merged as is. Checked on the real runs: for each mined jig-history task the pool (2–7 runs) leaves out the run that wrote its commit. By hand: the `lessons` span in jig-telemetry. One verify had a flaky container test (`runner.test.ts`, the proxy's call missing from the live events under load); it passed alone and in two reruns of the integration suite. |
| rmx37hu1yff1l (2026-11-30) | Implement `docs/specs/evidence-fp.md`: `bfp`, the behaviour fingerprint without shadow checks, for evidence | pass, 1 round, 1.70M tokens, 553 s | Merged as is; verify green. Old benchmark states have no `bfp`, so the ts-lib runs stay stale; new benchmarks keep their evidence across a changed judge. |
| rmx4n32yzgk3x (2026-12-01) | Implement `docs/specs/outcomes.md`: `jig outcomes` (landed, fixes within 2 days, survival, reverts, CI via `gh`) and organic evidence in `jig recommend` | pass, 1 round, 3.97M tokens, 1144 s | Merged as is; verify green. On this repo's 19 dogfood runs: 18 merged, median 3% of their lines fixed within 2 days (hand or a later run). By hand: the `outcome` span in jig-telemetry, which has no variant, fp or task. |
| rmx4xvmhveoqk (2026-12-01) | Implement `docs/specs/modules.md`: modules `flow`, `context`, `trace`, `lab`, `cli`; `@jig/contracts` and `@jig/ui` workspace packages; command namespaces with the old names as aliases | pass, 1 round, 9.05M tokens, 1705 s | Merged as is; verify green; old and new command names print the same. 126 files, moved with `git mv`. The dogfood factory's `fp` changed (prose and paths), and so did every factory using `overlay-test`. |
| rmx4z2w061mmx (2026-12-01) | Implement `docs/specs/live-usage.md`: live elapsed, context, cost and subscription limits; `jig trace limits`; a benchmark stops before the limit; detail levels switched live in the UI and `jig watch`; `jig trace show`; the full trace kept only with `trace: keep` | pass, 1 round, 17.1M tokens, 1993 s | Merged as is; verify green. Its first use: `jig trace limits` showed the five-hour limit at 96% right after the run. |
| rmx5a53za1sl7 (2026-12-02) | Implement `docs/specs/models-shown.md`: the models each agent and judge reported, in `trace runs`, `stats`, `watch`, `flow run`, the UI and `run.end` | pass, 2 rounds, 6.00M tokens, 1323 s | Merged as is; verify green. By hand: `stage.end.models` in jig-telemetry. |
| rmx5b4lc1qhl7 (2026-12-02) | Implement `docs/specs/compose.md`: `imports`, NixOS-style priorities (`!default`, `!force`), `jig flow explain`, `jig graph` on composed factories, `jig flow lock` and `--locked` | pass, 2 rounds, 9.73M tokens, 2441 s | Merged as is; verify green. The dogfood factory's `fp` is unchanged (a factory without imports fingerprints as before). |
| rmx5crvxy9ul4 (2026-12-02) | Implement `docs/specs/context.md`: `jig context onboard/refresh/show/list/mcp`, the map, insights, `context:` in flows, project MCPs, `flow init --from-context` | pass, 2 rounds, 15.75M tokens, 2513 s | Merged as is; verify green. First real onboard (three Python repos) in 0.9 s; found noise and one bug, see the next spec. |
| rmx5tk41a1jnj (2026-12-02) | Implement `docs/specs/context-tuning.md`: remotes other than `origin`, release and bookkeeping files out of hotspots and co-change, markers from real comments only, command kinds by the first part of a name | pass, 1 round, 2.00M tokens, 1045 s | Merged; verify green. By hand: a file under `docs/` counts as a doc whatever its extension (a plan kept as JSON was ranked as code), with a unit test. |
| rmx5vewag98al (2026-12-02) | Implement `docs/specs/context-wiki.md`: `jig context wiki` (plan, compile as a gated jig run over a read-only snapshot of the repos, `--update`), `status`, `lint`, proposals filed back, wiki tools over MCP | pass, 1 round, 6.90M tokens, 1222 s | Merged as is; verify green. Not yet run on a real project (by choice). |
| rmx6gxdn9008s (2026-12-02) | Implement `docs/specs/stacks.md`: `jig context stack init` (a draft from the scan), `jig stack up/status/logs/down`, `stack:` in flows with `stack__*` tools and the `stack.smoke` gate, builds by the project's own command | pass, 1 round, 6.49M tokens, 1843 s | Merged as is; verify green (the Docker tests ran on local `httpd:2` and `postgres:16`). By hand: `stage.end.stack_up_ms`/`stack_ok` in jig-telemetry. |
| rmx7l3qxll803 (2026-12-03) | Implement `docs/specs/context-flows.md`: entry points, sinks, settings and contracts by pattern, the system and repo data flow diagrams (Mermaid), flow pages in the wiki with a cited-diagram lint, `context_flows` | pass, 1 round, 10.74M tokens | Merged as is (in parallel with live-progress, no conflict); verify green. On the first real project the system diagram was wrong in three ways, see the next spec. |
| rmx7lkg3k0n1h (2026-12-03) | Implement `docs/specs/live-progress.md`: live tokens from Claude Code's transcript (or an estimate), the agent's todo list in the UI, `jig watch`, `trace show --todos` and `stats`; `todos: ask` | pass, 1 round, 4.24M tokens, 1261 s | Merged as is; verify green. Checked by hand: the transcript parser on this run's real transcript gives 4,237,161 tokens, exactly the reported total. By hand: `todos_total`/`todos_done` in jig-telemetry. |
| rmx8tmhcldugp (2026-12-04) | Implement `docs/specs/context-flows-tuning.md`: datastores by driver, calls without a host, clones as one node, route literals across repos | pass, 1 round, 1.84M tokens, 1191 s (the first run with `todos: ask`) | Merged; verify green. The rescan of aart fixed all three faults, but showed a new one: f-strings of parameters only (`f"{kind}/{name}/{version}"`) and a local variable `path` followed into importers matched every route (false CLI → server `/dashboard`, `/healthz`, `/mcp`, `/static`). By hand: a literal needs a segment that is not a parameter and must meet a route on one; only module-level names are followed into other files. Every edge of the aart system diagram then checked against the code. |
| rmx8uue7hap23 (2026-12-04) | Implement `docs/specs/ui-context.md`: a project page in the UI (map, flows drawn by jig, wiki, stacks, runs) at any workspace commit, and a run's context panel with the flows its change touched | pass, 1 round, 5.40M tokens, 2137 s | Merged; verify green. The build had not been seen in a browser; screenshots in headless Chromium on aart showed the API and pages work, but the system diagram drew the CLI's own sqlite stores past the server (their edges passed behind it) and the two CLI → server edges on one line. By hand: a store only entry points and CLIs reach sits in the services' column, parallel edges are spread apart, and the gap between columns fits the labels. |
| rmx8wmzkbft20 (2026-12-04) | Implement `docs/specs/subagents.md`: the harness's subagents found from Claude Code's subagent transcripts and tool calls, their tokens in the live totals, a tree and a conversation per subagent in the UI, watch, trace show and stats | pass, 1 round, 7.22M tokens, 1944 s | Merged as is; verify green. The build had not seen a real session, so a run on a toy repo with Haiku (rmx8y1aygn44t, 88k tokens, 13 s) asked for two Explore subagents: both were found with their type, description, model, time and tokens, linked to their calls, and their conversations and the tree showed in `trace show --subagents` and the UI (headless Chromium). By hand: the subagent fields in jig-telemetry. |
