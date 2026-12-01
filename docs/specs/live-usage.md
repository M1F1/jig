# Spec: live time, context, cost and subscription limits (`live-usage`)

Status: implemented. It builds on `docs/specs/modules.md`: file names below are the modules' files, wherever that spec placed them.

Where the build differs from the text below, or settles what it leaves open:

**Placement**
- The pure readers are in `@jig/contracts`, because the UI needs them: `trace.ts` (steps and levels), `trace-format.ts` (condensing, merging, level names), `limits.ts` (`limitsOf`, the latest reading, formatting), `limit-readings.ts` (reading the logs) and `machine.ts` (`config.yaml`, retention). An adapter's `limitsOf` in `harness.ts` is that reader. The `fake` harness reads limits as Claude does.
- The UI page runs the contracts' own `stats.ts`, `trace.ts` and `limits.ts`: the server serves them under `/contracts/` with their types stripped. The feed is `packages/ui/static/feed.js`, which the arch check does not follow (as `app.js`).
- The bench stop rule and the harnesses of a cell (stages, swarm roles, judges) are in `lab/bench.ts`.

**Live figures**
- `elapsed`, `started` and `ended` are new fields of a stage's stats (and of the run's). `ms` stays the kernel's measure and is 0 while a visit runs.
- A cost known before the first turn ends now counts in the run's cost (UI list and compare).
- The context is written `281k/1M` in `jig stats`, `jig watch` and the UI. The Markdown stats (editors) gained a context column.
- `jig watch` has a status line only when its output is a terminal. While it shows, jig reads the keyboard itself and shows what is typed on that line. Streaming text that pauses for a second gets a line break, so the line can be drawn.
- The status line shows a window's reset only when it is less than a day away. It shows the limits of the harnesses running now.

**Steps and levels**
- A terminal cannot rewrite earlier lines, so `jig watch` prints a call's line when its real title is there, and its end on a second line (`└ done 1.2s`, with the title again if other lines came between). A call is held back only while its input is announced as empty (Claude Code's generic first title). `jig trace show` without `--follow` and the UI show each call once.
- A call's title is cut to its first line (120 characters) in the terminal; `full` shows the whole command as its input. At `full` the terminal cuts inputs at 20 lines too, and the UI at 200. "See all" in the terminal is `jig trace show <run> --detail raw`.
- At `steps`, `jig watch` no longer prints the first line of each thought: thoughts are `full`'s. Calls to jig's own tools are left to the proxy's lines at `steps`, and shown at `full`.
- `/detail` upward reprints the latest step still going on (one, also in a swarm).
- A limit line appears when a harness's status or a window's percentage changes.
- `jig trace show --json` prints every step unless `--detail` is given; a step's `events` are included only at `raw`. With `--follow`, a step is printed again each time it changes, under the same `key`.

**The two files**
- Agent lines carry `n`, the same in both files: `ts`, stage and visit alone do not tell two updates apart. `usage_update` has no `n` and is not written to the trace.
- A condensed update keeps two things beyond the list in the text, under `jig`: for a tool call, the command and path fields of its input (`input`) and the paths of its locations and content (`paths`). Without them the metrics `checked_last` and `reverted_edits` would be lost. A command can therefore stay in the live log in full, as it already does in a title and in a permission's `subject`.
- The live contract stays v1, though `agent.update` in `live.ndjson` now holds less than it did. A reader outside jig that needs content must read the trace.
- What each reader of agent updates needs, and what moved or was lost:
  - stats and the summary: the tool kind and `usage_update`, both kept;
  - metrics (benchmarks, recommendations, `lab report`): kind, status, title, `jig.input` and `jig.paths`;
  - the UI's timeline: titles, kept (it now uses a call's latest);
  - `jig acp` and `jig flow run --watch`: they get full updates in the process, unchanged;
  - `jig watch`, `jig trace show`, the UI: after a `live` run, message and thought text, tool inputs and outputs and plan entries are gone;
  - lessons, outcomes, mining and the swarm's team messages read no agent updates.
- `trace` is not part of a factory's fingerprint or topology.
- `jig experiment` takes `--trace` too. `jig bench` follows the factory and the machine.
- The age of a kept trace is the time of its last write. Commands that list runs are `trace runs`, `trace outcomes`, `trace limits`, `lab recommend`, `lab report --by-zone`, any command given `last`, and the UI's run list.
- A `live` run whose process is killed leaves its trace behind; only `trace_keep_days` removes it.

**Limits and quota**
- `resets_at` is in milliseconds since the epoch, as jig's other times.
- The quota reply is matched only as the last line of a reply (or of the turn's error), so an agent that quotes it does not fail its stage. Message chunks with different `messageId`s are read as separate lines.
- A `rejected` status counts when it is the visit's latest.
- A benchmark stopped by a limit exits with 0, as one stopped by `--max-runs`. `--limit-stop` is not stored in the benchmark: give it again when resuming. A window without a reset time stops nothing.

## Why

While a stage runs, `jig stats`, `jig watch` and `jig ui` show `0 tokens` and `0.0s`. Tokens arrive only when a turn ends, and one turn can last half an hour. Yet the harness reports more as it goes. Claude Code sends `usage_update` notifications, already written to the live log, with:
- `used` and `size`: the context in use and the window;
- `cost` (`{amount, currency}`), cumulative for the session, when it knows it;
- `_meta["_claude/rateLimit"]`: the subscription's limits, for example:

  ```json
  {"status": "allowed", "rateLimitType": "five_hour", "resetsAt": 1796160600,
   "unifiedWindows": {"five_hour": {"utilization": 0.3, "resetsAt": 1796160600, "status": "allowed"},
                      "seven_day": {"utilization": 0.22, "resetsAt": 1796601600, "status": "allowed"}}}
  ```

A person should see time, context, cost and how much of their plan's limit is used, while a run is going. And a benchmark should stop before the limit, not after two failed runs.

## 1. Live figures of a running stage visit

The stats reducer (pure, over live events) gains, per stage visit:
- **`elapsed`:** from the visit's `stage.start` to `stage.end`. While running, it runs to a `now` the caller passes in, so the reducer stays pure.
- **`context`:** `{used, size}` from the visit's latest `usage_update`.
- **`cost`:** the latest `usage_update` cost in USD, when given (as `judge-run` already reads it).

Tokens stay what the turns report. While a visit runs and no turn has ended, the token cell shows `…` (not `0`).

`jig stats`, `jig watch` (its status line, refreshed at least once a second while running) and the UI's run page show the elapsed time, the context as `281k/1M`, and the cost when known.

**The UI's run page while a run is live** (found watching this spec's own predecessor run; today it looks frozen):
- **Tool calls show what they do.** Claude Code first sends a `tool_call` with a generic title (`Terminal`, `Preparing file…`), and the real one (the command, `Write biome.json`) arrives in a later `tool_call_update` with the same `toolCallId`. The transcript line of the call is updated in place with the later title. Its end shows too: done, or failed, with the time it took. `jig watch` does the same.
- **The stats panel follows agent events too,** throttled (at most every 2 s). Elapsed time ticks every second without new events.
- **The transcript follows its end** while the person has not scrolled up. A "new activity" marker appears when they have.

## 1b. The full trace of an agent

The live log already holds every step of an agent:
- its thoughts and messages;
- each tool call's input (`rawInput`: the command, the file and its new text or edit, the search);
- each call's output (`rawOutput`, `content`) and status;
- jig's permission decisions, gates and steering.

Viewers today show a condensed line per call. A person must be able to see all of it, live and afterwards:
**Detail levels,** the same names in the UI and the terminal:

| level | shows |
|---|---|
| `status` | stages starting and ending, gates, verdicts, handoffs, steering, questions waiting for a person, limits |
| `steps` (default) | plus one line per tool call (its real title, then done or failed with its time) and the agent's messages |
| `full` | plus thoughts, each tool call's input (a command, an edit as a diff) and its output (cut at 200 lines in the UI, 20 in the terminal, with a way to see all) |
| `raw` | every event as it is in the log, as JSON |

- **UI:** a switch on the run page changes the level at once, while the run is live and afterwards. It redraws from the events already loaded, without reloading the page, and keeps the scroll position on the same step. At `full` and `steps` a single call can also be expanded or folded on its own. A filter toggles thoughts, tool calls, messages and jig events. The chosen level is remembered per browser.
- **Terminal:**
  - `jig watch [run | last] [--detail status|steps|full|raw]` streams at that level.
  - While it runs, typing `/detail <level>` switches the level from that point on. It is a command for the viewer, not sent to the agent; `/help` lists it. A switch to a lower level does not reprint; a switch to a higher one reprints only the step in progress at the new level.
  - `jig trace show <run | last> [--stage s] [--follow] [--detail level] [--json]` prints a run's trace at a level. `--follow` keeps streaming like `watch`, without steering. `--json` prints the merged steps as JSON lines.
- **Merging:** a call is drawn from all its updates, merged by `toolCallId`, so it is complete even when its input came only in the first update. Message and thought chunks are joined by `messageId`.
- **A pure function** builds the steps from the live events (merging updates by `toolCallId`, joining message and thought chunks by `messageId`). It lives in the contracts package, so the CLI and the UI use the same one.
- Nothing new leaves the machine: this reads the local live log only.

## 1c. Keeping the full trace is opt-in

Today the live log keeps every agent update, and in a long run that is 99% of its size (4 MB for one half-hour stage). The full content (thoughts, message text, tool inputs and outputs) should be visible while a run is live, and kept afterwards only when the person asks.

- **Two files per run:**
  - `live.ndjson` stays the contract every reader uses. Each agent update is written to it condensed: its kind, `toolCallId`, `messageId`, title, tool kind, status, and the lengths of what was left out. No thought or message text, no `rawInput`, `rawOutput` or `content`.
  - The full updates go to `trace.ndjson` in the run's directory, one per line, with the same `ts`, stage and visit.
  - Everything else is written as today: jig's own events (prompts, permissions, gates, verdicts, handoffs, steering, team messages), and `usage_update` (it has no content).
- **Setting `trace: keep | live`,** default `live`:
  - **`live`:** `trace.ndjson` is deleted when the run ends, so the full view lasts while the run is live.
  - **`keep`:** the file stays. Keep it in the factory (top level), in `$JIG_HOME/config.yaml` for every run on the machine, or as `jig flow run --trace keep`. The flag wins, then the factory, then the machine.
  - **Retention:** `$JIG_HOME/config.yaml` may also say `trace_keep_days: n`. Any jig command that lists runs deletes kept traces older than that, and says how many it deleted.
- **Readers:**
  - The UI, `jig watch` and `jig trace show` merge `trace.ndjson` into the live events when it is there. Without it they show the condensed steps, and say "full trace not kept (trace: keep to keep it)".
  - What jig itself needs after a run stays in `live.ndjson`: stats, metrics, outcomes, lessons (task, gate feedback, verdicts, notes, steering), reports and benchmarks.
  - Check each reader of agent updates for content it needs, and say in the deviations what moved or was lost.
- **Runs written before this change** keep their full updates in `live.ndjson`, and every reader still reads them.
- `run.start` records `trace` (`keep` or `live`). Document both files in `docs/LIVE.md` and `docs/CONTRACTS.md`.

## 2. Subscription limits

- **A pure reader per harness adapter:** `limitsOf(update)` returns `{status, windows: [{name, utilization, resets_at}]}`, or nothing.
  - Claude reads `_meta["_claude/rateLimit"]`.
  - Other harnesses return nothing until they report limits.
  - Window names are identifiers such as `five_hour` and `seven_day`.
- **The latest reading** per harness is the one with the latest `ts` across the live logs under `$JIG_HOME/runs`. It comes with its age.
- **Where it shows:**
  - `jig watch`'s status line: `limit 5h 30% (resets 16:30) · 7d 22%`;
  - the UI: the run page, and a line at the top of the run list;
  - a new command, `jig trace limits [--json]`: the latest reading per harness, its age, and each window with its utilization and reset time.
- **Telemetry** is unchanged.

## 3. Harness quota failures

- The Claude adapter's `replyStatus` also matches a reply such as `You've hit your 5-hour limit · resets 3:40pm`. A run that ended so was recorded as `agent_error`; it becomes `harness_quota`.
- A `usage_update` whose limit status is `rejected` marks the visit's failure as `harness_quota` too, if the visit fails.

## 4. A benchmark stops before the limit

- `jig bench` gets `--limit-stop <fraction>` (default `0.9`, `1` turns it off).
- Before each cell, it reads the latest limit reading of the harnesses the next cell uses. If a window's utilization is at or above the fraction and its reset is still ahead, the benchmark stops cleanly. It prints:

  ```
  stopped: five_hour limit at 92% for claude (resets 16:30). Resume: jig bench --resume <id>
  ```

  Nothing is counted as a failure.
- The existing stop after 2 harness failures in a row stays.

## Code

- **Pure:**
  - the reducer's new fields;
  - `limitsOf` per adapter;
  - choosing the latest reading;
  - the bench stop rule;
  - formatting.
- **Kernel:** reading the live logs for the latest reading.
- **Adapters:** `jig watch`, `jig stats`, `jig trace limits` and the UI page. The UI reads only the live logs, through the contracts.
- The fake agent (`test/fake-agent.ts`) gets a marker that sends `usage_update` with `used`, `size`, `cost` and a `_claude/rateLimit` meta.

## Tests

- **Unit:**
  - elapsed with an injected `now`, running and ended;
  - context and cost from the latest update;
  - the `…` token cell;
  - `limitsOf` for Claude, including a missing or partial meta;
  - the latest reading across runs;
  - the quota reply match;
  - the bench stop rule at, below and above the fraction, and after the reset.
- **Integration** (the fake agent):
  - while a stage runs, `jig stats --json` has a growing `elapsed`, the context and the cost;
  - `jig trace limits` shows the fake agent's windows;
  - a benchmark whose fake agent reports 95% stops before its second cell, with the message, and resumes.
- Keep `bun run verify` green.
