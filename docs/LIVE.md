# The live contract (v1)

What a run looks like while it happens, and how to steer it. `jig watch`, `jig steer`, `jig stats` and `jig acp` (editors) all read and write it. A separate UI, such as a browser view, can use it the same way without depending on jig's code.

**Privacy.** These files hold content: agent text, tool arguments, diffs, your messages, subtask descriptions. They stay on the machine that ran jig, next to `run.json`. They never go to telemetry or `jig push`. A UI that serves them over HTTP should listen on localhost only.

## Files

Each run has its own directory, `$JIG_HOME/runs/<run>/` (`JIG_HOME` defaults to `~/.jig`):

| file | direction | what |
|---|---|---|
| `live.ndjson` | jig → you | events, one JSON object per line, append-only |
| `inbox.ndjson` | you → jig | commands, one JSON object per line, append-only |
| `run.json` | jig → you | written at the end: stages, statuses, branches, worktrees |
| `factory.json`, `graph.json`, `env.json` | jig → you | written at the start: the config, its graph and the environment ([CONTRACTS.md](CONTRACTS.md)) |

The most recent run is the one whose `live.ndjson` was created last.

Rules for reading `live.ndjson`:
- Follow it like `tail -f` and only parse complete lines, the ones ending in `\n`.
- Two processes write to it: the kernel, and the MCP proxy, whose lines have `"src": "proxy"`. Lines are whole, but proxy lines may arrive slightly out of `ts` order.
- The file is finished when a `run.end` line appears.

To write a command, append one line to `inbox.ndjson`. The run only reads commands appended after it started.

## Versioning

- Every event has `"v": 1`.
- Some changes keep the version: adding an event type, or adding an optional field.
- Other changes bump it: renaming or removing a field, or changing what a field means.
- Readers must ignore event types and fields they do not know.
- Additive v1 change: `stage.start` gained the optional `billing` (`subscription` or `api`: how the stage's agent is paid for). Readers must ignore it if they do not know it.
- Additive v1 change: `run.start` gained `task_id`, and `steer` gained `from` (a team message, not a person's).
- Additive v1 change: the event `message` (agents of a swarm talking to each other). Readers must ignore it if they do not know it.
- Additive v1 change: `stage.start` gained the optional `model` and `model_name`. Without them (a harness with no `model` option, or a stage with no agent) the model is unknown.
- Additive v1 change: `gate` gained the optional `metrics` (a map of name to number): what the check measured, from its `JIG_METRIC` lines and, with a JUnit report, `tests_total`, `tests_passed` and `tests_frac`. Absent when the check measured nothing.
- Additive v1 change: the event `judge` (a sample of a judge check), and `gate` gained the optional `role` (`block`, `warn` or `shadow`). Readers must ignore them if they do not know them.
- Additive v1 change: the events `verdict` and `handoff`, `stage.start` gained the optional `session`, and there is a new stage status, `fail_review`. Readers must ignore the events and the field if they do not know them.
- Additive v1 change: `run.start` gained the optional `policy`, `zone`, `kind`, `recommended`, `followed` and `override`, for a run in a project with a company policy. Readers must ignore them if they do not know them.
- Additive v1 change: the event `lessons`, `run.start` gained the optional `origin` and `bench`, and `turn` gained the optional `changes`. Readers must ignore the event and the fields if they do not know them.

## Events

Common fields:
- `e`: the event type.
- `v`: the contract version.
- `ts`: milliseconds since the epoch.
- `stage` and `visit`, where they apply:
  - `stage` is a stage id from `factory.yaml`. For a swarm agent it is `<swarm stage>/<subtask id>`, for example `build/api`.
  - `visit` is the n-th entry into the stage, starting at 1.

| `e` | fields | when |
|---|---|---|
| `run.start` | `run`, `task`, `task_id?`, `variant`, `topo`, `stages: [{id, harness}]`, `project`, `origin?` (a run on a snapshot: the real path of the repo it came from), `bench?` (the benchmark the run belongs to), `policy?` (the hash of the project's policy), `zone?`, `kind?`, `recommended?` (`{factory, variant}`), `followed?` (the run's fingerprint is the recommended setup's; absent without a recommendation), `override?` (a person's reason for overriding an enforced requirement; content: local only) | first line. `task_id` is the id telemetry uses for the task (given with `--task-id`, or derived from the text) |
| `stage.start` | `stage`, `visit`, `harness`, `tools?` (the jig MCP tools exposed), `model?` (the id the agent runs on, read from the harness's `model` option after the stage options are applied), `model_name?` (its display name, free text), `billing?` (`subscription` or `api`), `session?` (agent stages: `fresh`, `resumed`, or `fresh_fallback` when the stage should have resumed its session and could not) | a stage starts. `harness` is `human`, `identity` or `swarm` for those stages. A resumed visit's line is written once its session has taken the prompt |
| `prompt` | `stage`, `visit`, `round`, `text`, `why`: `task`, `gates`, `notes` or `message` | jig sends the agent a prompt |
| `agent` | `stage`, `visit`, `update` | an ACP `session/update` from the harness, unchanged (text, thoughts, tool calls, plan, usage) |
| `turn` | `stage`, `visit`, `round`, `ms`, `stop`, `tokens_in?`, `tokens_out?`, `tokens_total?`, `tokens_cached?`, `context_used?`, `context_size?`, `cost?` (USD, cumulative for the session, as the harness reports it), `changes?: [{path, status, added, deleted}]` (what the turn changed in the worktree) | an agent turn ended |
| `tool` | `src: "proxy"`, `stage`, `visit`, `server`, `tool`, `status`, `ms`, `bytes`, `findings?`, `calls`, `budget?`, `args?`, `summary?` | the agent called a tool through jig's MCP proxy. `server: "check"` means a check exposed as a tool |
| `upstream` | `src: "proxy"`, `stage`, `visit`, `server`, `status`, `tools_exposed`, `tools_total`, `ms` | the proxy connected to an MCP server |
| `gate` | `stage`, `visit`, `round`, `slot`, `plugin`, `visibility`, `role?`, `status`, `findings`, `text?` (the feedback, on failure), `metrics?` (name to number) | a check ran |
| `judge` | `stage`, `visit`, `slot`, `sample` (from 1), `scores` (criterion to 1..5), `reasons` (criterion to text) | a sample of a judge check succeeded; it comes before the check's `gate` event. The reasons are content: local only, never telemetry |
| `verdict` | `stage`, `visit`, `approve`, `summary?`, `comments: [{file?, line?, text}]` | a stage with `verdict` ended with a valid `review__verdict` call in its last round; it comes before `stage.end`. The texts are content: local only |
| `lessons` | `stage`, `visit`, `mode` (`tools` or `prompt`), `pool` (how many earlier runs it can learn from), `shown` (the ids of the runs its prompt shows) | a visit of a stage with `lessons` started; it follows `stage.start` |
| `handoff` | `stage`, `visit`, `text` | a stage with `handoff` ended and its agent had left a note (`handoff__note`); it comes before `stage.end`. The text is content: local only |
| `permission` | `stage`, `visit`, `key`, `allow`, `subject?` (command or path) | the stage's rules decided a permission request |
| `steer` | `stage?`, `text`, `via`: `injected`, `queued`, `resumed` or `answer`, `from?` | a message reached the run: a person's, or with `from` a team message delivered from that agent (the `message` event is the one to count) |
| `waiting` | `stage`, `for`: `message`, `approval` or `reason`, `question?`, `diff?: [{path, oldText, newText, added, deleted}]` | jig waits for a person |
| `answer` | `stage`, `approve`, `text?` | a human stage was answered |
| `message` | `src: "proxy"`, `stage` (the sender, e.g. `build/api`), `visit`, `to` (an agent id), `kind`: `tell`, `ask` or `answer`, `id` (a number, unique in the run), `reply_to?` (an answer's ask id), `text` | an agent of a swarm with `team` sent a message to another. The text is content: local only |
| `swarm.start` | `stage`, `visit`, `parallel`, `agents: [{id, subtask, role, harness, model?, task, files?}]` | a swarm starts its agents |
| `swarm.end` | `stage`, `visit`, `merged`, `conflicts`, `failed` (subtask ids), `branch` | the agents finished and their branches were merged |
| `stage.end` | `stage`, `visit`, `status`, `next`, `rounds`, `tokens`, `ms`, `files`, `added`, `deleted`, `branch`, `changes?: [{path, status, added, deleted}]` | a stage ended. A swarm stage reports 0 tokens and rounds, because its agents carry them |
| `run.end` | `run`, `status`, `ms`, `tokens`, `branch?`, `changes?` | last line; `changes` is the run's final diff (its start commit to its last one), as in `stage.end`, with a rename listed as a delete and an add |

Stage statuses:
- `pass`
- `fail_gate`
- `fail_hidden`
- `fail_require`
- `gate_error`
- `fail_human`
- `fail_agent`
- `fail_merge`
- `fail_review`
- `stopped`
- harness failures: `timeout`, `agent_error`, `refusal`

`jig stats --json` gives the same events reduced to stats per stage visit: tokens, time, tools and files (`packages/contracts/stats.ts`).

## Commands

Commands are objects with a `c` field:

| command | meaning |
|---|---|
| `{"c": "steer", "text": "..."}` | a message for the running agent: mid-turn where the harness supports it, otherwise with the next prompt. In a swarm it goes to all running agents, or to one with `@<subtask> message` (or `@<swarm>/<subtask> message`) |
| `{"c": "interrupt", "text": "..."}` | cancel the agent's turn and continue with this message |
| `{"c": "pause"}` | cancel the agent's turn and wait for a message |
| `{"c": "stop"}` | end the run; worktrees and branches stay |
| `{"c": "approve", "text"?: "..."}` | answer a human stage: accept, with an optional note for the next stage |
| `{"c": "reject", "text"?: "..."}` | answer a human stage: request changes (jig asks for the reason if it is missing) |

A line a person types becomes a command through `parseInput` in `packages/contracts/live.ts`:
- plain text is `steer`;
- `!text` is `interrupt`, and `!` alone is `pause`;
- `/approve`, `/reject`, `/pause`, `/interrupt` and `/stop` map to those commands;
- `/status`, `/stats` and `/help` are answered by the adapter itself.
