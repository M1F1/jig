# Spec: live tokens and the agent's todo list (`live-progress`)

Status: implemented. It builds on `docs/specs/live-usage.md` and `docs/specs/models-shown.md` (implemented).

Where the build differs from the text below, or settles what it leaves open:

**Placement**
- The pure functions are `packages/contracts/usage.ts` and `todos.ts` (the UI is served both). The kernel's tailing and emitting is `src/flow/usage-run.ts`; where a harness's transcript is, is its adapter's `transcripts` in `harness.ts`.

**The transcript**
- jig's agents get a filtered environment, so `CLAUDE_CONFIG_DIR` is now passed to Claude Code (and the fake agent) when the operator has it set. Without this the agent and jig could look in different places. A user who had it set will see jig's Claude agent use that directory from now on.
- Besides the encoding in the text, a second name is tried with every character other than letters and digits as `-`, for the cwd as given and as its real path. The first file that can be read is the session's.
- What the file already holds when a visit starts (a resumed session) is not counted.
- Only the session's own file is read. Subagent calls count when they are in it as sidechain lines; jig does not look for separate subagent files.
- Lines of the model `<synthetic>` are skipped. `calls` leaves out sidechain calls, which are `subagent_calls`; the token totals include both.
- A containerised stage's transcript is inside the container, so it falls back to the estimate.
- Nothing here was checked against a real Claude Code transcript: the tests use the fake agent's.

**The estimate and the live log**
- In an estimate, `in` is the sum of the context sizes (input and cache together) and `cache_read` and `cache_write` are 0, so the UI shows `≈0` cached.
- The "one-line note" is an optional field `note` on the first estimated `usage` event, not an event of its own. An estimate waits 10 s for the transcript to appear, except at a turn's end.
- The last figures of a turn are written at its end, whatever the 5 s.
- Drift compares what the transcript gained during the turn with the turn's reported total, and is checked only for transcript figures.
- A `turn` without token totals leaves the live figure standing.
- `todos` and `usage` events have no `agent` field: a swarm agent is already named by `stage`.
- `JIG_USAGE_MS` shortens the intervals (for tests).

**Todo lists**
- Once a harness has sent a `plan` update, its todo tool is no longer read.
- `todos` may also be set on the factory, for every agent stage that sets none.
- A resumed visit is not asked again.

**Showing it**
- `jig watch` no longer prints a `plan` update as a line of boxes: the `todos` event shows the changed items. `jig trace show` still shows plan steps for runs without `todos` events.
- `jig trace show` without `--follow` leaves out the token lines.
- `/todos` also works in `jig steer` and in editors (`jig acp`). The UI points to its panels.
- The `Todo` panels come above the graph; each lists its completion times relative to the run's start.

## Why

A person watching a run in the UI or with `jig watch` sees the stats panel's `tokens`, `in / out` and `cached` as `…` until the stage ends.

The reason is that Claude Code reports these totals only when a prompt turn ends, and a jig stage is usually one long turn (20 to 40 minutes). During the turn, its `usage_update` carries only:
- the context size (`used`, `size`);
- sometimes the cumulative `cost`;
- the model.

The same numbers exist, exactly and per model call, in Claude Code's session transcript: `<config dir>/projects/<the cwd with / and . as ->/<sessionId>.jsonl`. Each assistant line there has `message.usage` with `input_tokens`, `output_tokens`, `cache_read_input_tokens` and `cache_creation_input_tokens`. A run observed on 2026-12-03 had 107 such lines while its stats showed `…`.

A person also wants to see where the agent is in its work. Agents keep a todo list:
- Claude Code with its `TodoWrite` tool, which its ACP adapter sends as a `plan` session update;
- Codex with its plan.

jig records neither as such, and shows neither.

## 1. Live token usage

### Sources, per harness

A pure function turns a source's lines into usage totals: `in`, `out`, `cache_read`, `cache_write`, `calls`, and `exact: boolean`.

- **Claude (`claude`): the transcript.**
  - **Where:** the kernel knows the session id (from ACP `session/new` or `session/load`) and the agent's cwd. The transcript is `$CLAUDE_CONFIG_DIR/projects/<encoded cwd>/<sessionId>.jsonl`, with `~/.claude` when the variable is unset. The cwd is encoded by replacing every `/` and `.` with `-`.
  - **How it is read:** the kernel tails the file (by size, every 2 s, and when an `agent` update arrives at most once a second), reading only new bytes.
  - **Counting:** one model call is counted once. Lines with the same `message.id` (Claude Code writes a line per content block) are one call, and the last line's usage wins. Sidechain lines (`isSidechain: true`, a subagent) count in the same totals, and their calls are counted apart (`subagent_calls`).
  - **What is kept:** only the usage numbers, the message id, and the model id. The text of the transcript is never copied, logged or kept. jig only reads the file of the session it started, and never writes to it.
  - **When it fails:** when the file is missing or unreadable, the source falls back to the estimate, with a one-line note in the live log.
- **Others, or the fallback: an estimate from `usage_update`.**
  - `calls` = the number of `usage_update`s whose `used` changed.
  - `in + cached` ≈ the sum of `used` at those updates.
  - `out` ≈ the characters of streamed message, thought and tool input text, divided by 4.
  - `exact: false`.
- **At the turn's end,** the harness's reported totals replace the live ones as today. If they differ from the transcript's by more than 2%, the live log records `usage.drift` with both totals (numbers only).

### Records

- A new live event, `usage` (`docs/LIVE.md`): `{stage, visit, agent?, in, out, cache_read, cache_write, calls, exact}`. It is cumulative for the visit, written at most every 5 s, and only when something changed.
- The stats reducer (`@jig/contracts/stats.ts`) uses the latest `usage` of each visit until that visit's own totals arrive.
- Telemetry is unchanged: totals still come at `stage.end`.

### Showing it

- **UI:** the stats panel shows `tokens`, `in / out` and `cached` live. While a visit is open, an estimated value has a `≈` and a tooltip ("estimated from the context size; exact at the end of the turn"). The run list's tokens column is live too.
- **`jig watch`:**
  - at level `steps` and above, a status line every 30 s or on a change of more than 5%: `tokens 1.24M (in 2k / out 41k / cached 1.19M) · 37 calls`;
  - at `status`, the run line's token figure is live.
- **`jig stats <run>`** during a run shows the live figures, marked `live` (and `≈` when estimated).

## 2. The agent's todo list

### Recording

- **Claude Code:** a `plan` session update (`entries: [{content, priority, status}]`, status `pending` | `in_progress` | `completed`) is the agent's current list, and each update replaces the last.
- **Fallback:** where a harness has no plan updates but has a todo tool, a tool call whose name or title is a known todo tool (`TodoWrite`, `todo_write`, `update_plan`) with a list in its input is read the same way.
- **The live log** records `todos`: `{stage, visit, agent?, items: [{text, status, priority?}]}`.
  - It is written when the list changes. It is condensed like other content: each text is cut at 200 characters.
  - It is part of the condensed log that `live.ndjson` keeps, so it is there even when the full trace is not kept. It is content (the item texts), so it is never sent to telemetry.
- **Telemetry** gets numbers only, in `stage.end`: `todos_total` and `todos_done` of the visit's last list, both optional. jig-telemetry is changed by hand, not in this run.

### Asking for one

- A stage (or the factory) may say `todos: ask`. Then the first prompt gets one line: "Keep a todo list with your todo tool: write it before you start, and update it as you finish each item."
- The default is `off`, so that existing prompts and fingerprints do not change. `todos` is part of the fingerprint, not of the topology.
- The dogfood factory (`factory/factory.yaml`) turns it on.

### Showing it

- **UI:**
  - the run page gets a "Todo" panel per agent: each item with its state (done struck through, the one in progress highlighted) and a header `3/7 done`;
  - the panel follows the latest list live;
  - a small timeline shows when each item was completed;
  - the run list shows `3/7` next to a running stage.
- **`jig watch`:**
  - at level `steps` and above, each change prints the changed items (`✓ Write the parser`, `▶ Add the lint`) and a line `todo 3/7`;
  - at `status`, the run line shows `todo 3/7`;
  - a key or command `/todos` prints the whole list.
- **`jig trace show <run> --todos`** prints the lists of a finished run as they were at the end, and with `--follow` as they change.
- **`jig stats`** shows `todo 3/7` per visit where there was a list.

## Code

- **Pure** (contracts where the UI or watch need it):
  - transcript line parsing and totals;
  - the estimate;
  - plan and todo-tool parsing;
  - the reducer changes;
  - the formatting for watch, stats and the UI.
- **Kernel:** finding and tailing the transcript, emitting `usage` and `todos`.
- **Adapters:** UI, watch, trace show.
- `packages/ui` still imports only `@jig/contracts`. Update `docs/LIVE.md` and `docs/CONTRACTS.md`.

## Tests

- **Unit:**
  - transcript parsing:
    - several lines of one message id are counted once, and the last wins;
    - sidechain lines;
    - lines without usage;
    - a partial last line, as when a write is caught mid-line;
  - the cwd encoding;
  - the estimate;
  - drift detection;
  - plan entries and the todo-tool fallback;
  - the reducer using live `usage` until totals arrive;
  - the watch, stats and UI formatting with `≈`.
- **Property:** the transcript totals do not depend on how the file's bytes are split into reads.
- **Integration:**
  - the fake agent gains `TRANSCRIPT=1`: it writes a Claude-style transcript under a `CLAUDE_CONFIG_DIR` the test sets, and `PLAN=<n>`, which sends `plan` updates completing one item at a time;
  - a run shows live `usage` events with growing totals before `stage.end`, `todos` events, `stage.end.todos_total`/`todos_done`, and the UI's run summary with both;
  - a run without a transcript falls back to the estimate, marked;
  - `todos: ask` adds the prompt line;
  - the fingerprint changes with it.
- Keep `bun run verify` green.
