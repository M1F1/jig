# Spec: live time, context, cost and subscription limits (`live-usage`)

Status: draft. It builds on `docs/specs/modules.md`: file names below are the modules' files, wherever that spec placed them.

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
