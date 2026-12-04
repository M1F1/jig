# The live contract (v1)

What a run looks like while it happens, and how to steer it. `jig watch`, `jig steer`, `jig stats` and `jig acp` (editors) all read and write it. A separate UI, such as a browser view, can use it the same way without depending on jig's code.

**Privacy.** These files hold content: agent text, tool arguments, diffs, your messages, subtask descriptions. They stay on the machine that ran jig, next to `run.json`. They never go to telemetry or `jig push`. A UI that serves them over HTTP should listen on localhost only.

## Files

Each run has its own directory, `$JIG_HOME/runs/<run>/` (`JIG_HOME` defaults to `~/.jig`):

| file | direction | what |
|---|---|---|
| `live.ndjson` | jig → you | events, one JSON object per line, append-only; agent updates are condensed |
| `trace.ndjson` | jig → you | the full agent updates ([The full trace](#the-full-trace-tracendjson)); there while the run is live, kept afterwards only with `trace: keep` |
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
- Additive v1 change: `run.start` gained the optional `lock` and `lock_ok` (docs/specs/compose.md). Readers must ignore them if they do not know them.
- Additive v1 change: `run.start` gained `task_id`, and `steer` gained `from` (a team message, not a person's).
- Additive v1 change: the event `message` (agents of a swarm talking to each other). Readers must ignore it if they do not know it.
- Additive v1 change: `stage.start` gained the optional `model` and `model_name`. Without them (a harness with no `model` option, or a stage with no agent) the model is unknown.
- Additive v1 change: `gate` gained the optional `metrics` (a map of name to number): what the check measured, from its `JIG_METRIC` lines and, with a JUnit report, `tests_total`, `tests_passed` and `tests_frac`. Absent when the check measured nothing.
- Additive v1 change (models shown): `stage.end` and `run.end` gained the optional `models` (the model ids the harness reported, per visit and for the run), and `judge` gained `model` and `model_configured`. The harness's report is `_meta["_claude/model"]` of a `usage_update` (Claude Code). Readers compute the same from the `agent` events of older runs.
- Additive v1 change: the event `judge` (a sample of a judge check), and `gate` gained the optional `role` (`block`, `warn` or `shadow`). Readers must ignore them if they do not know them.
- Additive v1 change: the events `verdict` and `handoff`, `stage.start` gained the optional `session`, and there is a new stage status, `fail_review`. Readers must ignore the events and the field if they do not know them.
- Additive v1 change: `run.start` gained the optional `policy`, `zone`, `kind`, `recommended`, `followed` and `override`, for a run in a project with a company policy. Readers must ignore them if they do not know them.
- Additive v1 change: the event `lessons`, `run.start` gained the optional `origin` and `bench`, and `turn` gained the optional `changes`. Readers must ignore the event and the fields if they do not know them.
- Additive v1 change (live progress): the events `usage`, `usage.drift` and `todos`. Readers must ignore them if they do not know them.
- Additive v1 change (subagents): the event `subagent`, and `agent` gained the optional `sub` and `via`. A reader that does not know `sub` mixes a subagent's updates into its stage's.
- v1, with `trace.ndjson`: `run.start` gained the optional `trace` and `agent` the optional `n`, and the `update` of an `agent` line in `live.ndjson` is now condensed (except `usage_update`). The version stays: every reader of jig's own reads both forms. A reader that needs message text, tool inputs or outputs reads `trace.ndjson` too. Older logs hold full updates and no `trace` or `n`.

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
| `run.start` | `run`, `task`, `task_id?`, `variant`, `topo`, `stages: [{id, harness}]`, `project`, `origin?` (a run on a snapshot: the real path of the repo it came from), `bench?` (the benchmark the run belongs to), `policy?` (the hash of the project's policy), `zone?`, `kind?`, `recommended?` (`{factory, variant}`), `followed?` (the run's fingerprint is the recommended setup's; absent without a recommendation), `override?` (a person's reason for overriding an enforced requirement; content: local only), `trace?` (`keep` or `live`: whether `trace.ndjson` stays after the run), `lock?` (the hash of the factory's lock file), `lock_ok?` (whether the machine matched it; both absent without a lock) | first line. `task_id` is the id telemetry uses for the task (given with `--task-id`, or derived from the text) |
| `stage.start` | `stage`, `visit`, `harness`, `tools?` (the jig MCP tools exposed), `model?` (the id the agent runs on, read from the harness's `model` option after the stage options are applied), `model_name?` (its display name, free text), `billing?` (`subscription` or `api`), `session?` (agent stages: `fresh`, `resumed`, or `fresh_fallback` when the stage should have resumed its session and could not) | a stage starts. `harness` is `human`, `identity` or `swarm` for those stages. A resumed visit's line is written once its session has taken the prompt |
| `prompt` | `stage`, `visit`, `round`, `text`, `why`: `task`, `gates`, `notes` or `message` | jig sends the agent a prompt |
| `agent` | `stage`, `visit`, `update`, `n?` (the update's number in the run), `sub?`, `via?` | an ACP `session/update` from the harness: condensed in `live.ndjson`, unchanged in `trace.ndjson`. A `usage_update` is unchanged in `live.ndjson`, has no `n` and is not in the trace. With `sub` (a subagent's `id`) it belongs to that subagent's conversation, not the stage's: without `via` it was made from the subagent's transcript, in the same shape; with `via: "acp"` the harness sent it, and a reader shows these only for a subagent that has none from a transcript |
| `subagent` | `stage`, `visit`, `id`, `parent?`, `tool_call?`, `type?`, `description?`, `model?`, `depth` (from 1), `status` (`running`, `done` or `failed`), `ms?` (once ended), `in`, `out`, `cache_read`, `cache_write`, `calls` | an agent the harness started inside a stage: when it starts, when its status or what it is changes, and with its token totals at most every 5 s. The latest line of a `stage`, `visit` and `id` stands. `description` is content (cut at 200 characters): local only |
| `turn` | `stage`, `visit`, `round`, `ms`, `stop`, `tokens_in?`, `tokens_out?`, `tokens_total?`, `tokens_cached?`, `context_used?`, `context_size?`, `cost?` (USD, cumulative for the session, as the harness reports it), `changes?: [{path, status, added, deleted}]` (what the turn changed in the worktree) | an agent turn ended |
| `usage` | `stage`, `visit`, `in`, `out`, `cache_read`, `cache_write`, `calls`, `subagent_calls?`, `exact`, `note?` | the visit's tokens so far, cumulative; at most every 5 s and when changed, and once more at a turn's end. `exact`: from the harness's transcript; else an estimate, where `in` is the sum of the context sizes (input and cache together), `cache_*` are 0 and `out` is streamed characters / 4. The totals include the subagents' transcripts, each model call once; `calls` leaves out their calls, which are `subagent_calls`. `note` says once that a transcript was expected and is not there |
| `usage.drift` | `stage`, `visit`, `round`, `live: {total, in, out, cache_read, cache_write}`, `reported: {total, in, out, cache_read}` | a turn's transcript totals differ from the harness's reported total by more than 2% |
| `todos` | `stage`, `visit`, `items: [{text, status, priority?}]` | the agent's todo list changed (`status`: `pending`, `in_progress` or `completed`; texts cut at 200 characters). The texts are content: local only. A swarm agent is named by `stage` |
| `tool` | `src: "proxy"`, `stage`, `visit`, `server`, `tool`, `status`, `ms`, `bytes`, `findings?`, `calls`, `budget?`, `args?`, `summary?` | the agent called a tool through jig's MCP proxy. `server: "check"` means a check exposed as a tool |
| `upstream` | `src: "proxy"`, `stage`, `visit`, `server`, `status`, `tools_exposed`, `tools_total`, `ms` | the proxy connected to an MCP server |
| `gate` | `stage`, `visit`, `round`, `slot`, `plugin`, `visibility`, `role?`, `status`, `findings`, `text?` (the feedback, on failure), `metrics?` (name to number) | a check ran |
| `judge` | `stage`, `visit`, `slot`, `sample` (from 1), `scores` (criterion to 1..5), `reasons` (criterion to text) | a sample of a judge check succeeded; it comes before the check's `gate` event. The reasons are content: local only, never telemetry |
| `verdict` | `stage`, `visit`, `approve`, `summary?`, `comments: [{file?, line?, text}]` | a stage with `verdict` ended with a valid `review__verdict` call in its last round; it comes before `stage.end`. The texts are content: local only |
| `lessons` | `stage`, `visit`, `mode` (`tools` or `prompt`), `pool` (how many earlier runs it can learn from), `shown` (the ids of the runs its prompt shows) | a visit of a stage with `lessons` started; it follows `stage.start` |
| `handoff` | `stage`, `visit`, `text` | a stage with `handoff` ended and its agent had left a note (`handoff__note`); it comes before `stage.end`. The text is content: local only |
| `stack.up` | `stage`, `visit`, `stack` (`<project>/<stack>`), `services`, `ms`, `ok`, `error?` | a stage with `stack` tried to bring it up, before its agent started; with `ok: false` the stage ends as `stack_error`. The error is content: local only |
| `stack.down` | `stage`, `visit`, `ms` | the stage's stack was taken down (absent when `--keep-stack` left it up) |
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
- `stack_error` (the stage's stack did not come up; not the agent's failure)
- `fail_human`
- `fail_agent`
- `fail_merge`
- `fail_review`
- `stopped`
- harness failures: `timeout`, `agent_error`, `refusal`, `harness_quota` (the plan's limit: the harness's reply or error says so, or its latest limit status was `rejected` when the visit failed)

`jig stats --json` gives the same events reduced to stats per stage visit: tokens, time, tools and files (`packages/contracts/stats.ts`). While a visit runs, `elapsed` is the time since its `stage.start`, and `context` and `cost` come from its latest `usage_update` (`used`, `size`, and `cost` when its currency is USD). `tokens` are what ended turns reported; while a turn runs, `live` holds the latest `usage` and stands for them, until a `turn` with token totals (or a `stage.end` with tokens) replaces it. `todos` is the latest list, and `subagents` the latest record of each subagent.

## The full trace: `trace.ndjson`

One line per agent update, except `usage_update`: the same `e`, `v`, `ts`, `stage`, `visit` and `n` as its line in `live.ndjson`, with the `update` as the harness sent it. jig writes the trace line first, so a reader that sees a condensed line finds its full form. With `trace: live` (the default) the file is deleted when the run ends; a run whose process was killed leaves it behind until `trace_keep_days` removes it.

A condensed `update` in `live.ndjson` has:

| field | what |
|---|---|
| `sessionUpdate`, `toolCallId`, `messageId`, `title`, `kind`, `status` | as the harness sent them, when it did |
| `omitted` | the length of every other field, by name; `text` is the length of a message or thought chunk's text. Its presence marks a condensed update |
| `jig` | tool calls only: `input` (the `command`, `cmd`, `path`, `file_path` and `filePath` of `rawInput`) and `paths` (those of `locations` and `content`). Metrics read them after the run |

`mergeTrace`, `readRun` and `followRun` in `packages/contracts` give a reader the full events where the trace is there.

## Steps

`packages/contracts/trace.ts` reduces events to the steps `jig watch`, `jig trace show` and the UI draw: one per tool call (all its updates merged by `toolCallId`), per message or thought (chunks joined by `messageId`), per plan, per change of the harness's limits, and per event of jig's own. It also says what each detail level (`status`, `steps`, `full`, `raw`) shows.

## Subscription limits

A harness may report its plan's limits in a `usage_update`: Claude Code does, in `_meta["_claude/rateLimit"]`. `packages/contracts/limits.ts` reads it as `{status, windows: [{name, utilization, resets_at}]}` (`resets_at` in ms since the epoch). The latest reading per harness is the one with the latest `ts` across the live logs under `$JIG_HOME/runs`; a stage's harness is the one in its `stage.start`.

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
- `/status`, `/stats`, `/todos`, `/subagents` and `/help` are answered by the adapter itself;
- `/detail <level>` changes how much a viewer shows. It is never written to the inbox.
