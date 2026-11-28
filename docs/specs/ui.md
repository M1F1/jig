# Spec: `jig ui`, a local browser UI for runs (live, history, compare)

Status: implemented.

Where the build differs from the text below:
- `GET /api/compare?runs=a,b,c` was added: the comparison rows come from `compareRuns` on the server, so the page needs no copy of that logic.
- `GET /api/runs/:id` also returns the summary, the timeline and the graph layout, computed by `src/ui-data.ts`.
- The live log has no task id, so the UI derives it from the task text with the kernel's default formula (`t-` and 8 hex characters of the SHA-256). A run started with `--task-id` shows the derived id, not the one it was given.
- `POST` also needs a `Host` that is the server's own (against DNS rebinding), and an `Origin` header must be present.

## Why

`jig watch` and `jig stats` live in a terminal, and they show one run at a time. A lab of topologies needs more:
- one run seen live, with its stages, agents, tool calls and messages;
- the history of runs;
- several runs compared side by side, the same task on different variants, models or topologies.

Everything comes from local data, content included, because it never leaves the machine.

## Command

`jig ui [--port 4600] [--open]`
- It serves on `127.0.0.1` only, and never on `0.0.0.0`.
- It prints the URL. `--open` opens the browser (`open` on macOS, `xdg-open` on Linux).

It is an adapter, like `jig watch`. Add `src/ui.ts` to the adapters in `.dependency-cruiser.cjs`. It reads only:
- the live contract (`docs/LIVE.md`), through `src/live.ts`;
- the stats reducer (`src/stats.ts`);
- the run records next to each run (`factory.json`, `env.json`).

Extend the `watch-only-live` rule so it covers `src/ui.ts` too.

## API (local, JSON)

| route | what |
|---|---|
| `GET /api/runs` | every run in `$JIG_HOME/runs`, newest first, each one summarized: id, start time, status, task id, factory name, topo, fp, variant, stages with harness, model and status, tokens, cost (USD at API prices), time, files |
| `GET /api/runs/:id` | the full stats of a run (`statsOf`), plus `factory.json` and `env.json` |
| `GET /api/runs/:id/events?after=<n>` | live events from line `n` on |
| `GET /api/runs/:id/stream` | server-sent events: every new line of `live.ndjson` as it is written, read by tailing the file. It ends with `run.end`. |
| `POST /api/runs/:id/inbox` | body `{text}`: the same command language as `jig watch` (`parseInput`), appended to the run's `inbox.ndjson`. Allowed only while the run is live. |
| `GET /` and assets | the static UI |

- Run ids are checked against the id pattern. Never build a path from an unchecked parameter.
- `POST` requires the header `x-jig-ui: 1`, and the server checks that `Origin` is its own. This blocks other web pages from steering a run (CSRF).
- Responses carry `content-security-policy: default-src 'self'`.

## UI (`ui/`: plain HTML, CSS, JavaScript; no framework, no build, no dependencies, no external requests)

- **Runs** (`#/`):
  - the history table, with filters for factory, topo, variant, model, status and task;
  - a live run is marked and sorted first;
  - select 2 to 6 runs with checkboxes, then press "Compare".
- **Run** (`#/runs/<id>`):
  - **Header:** status, task, factory, topo, fp, variant, model per stage, billing, env summary.
  - **Graph:** the workflow as boxes and arrows, drawn as inline SVG from `factory.json`. Each stage is colored by status and shows visits and rounds. A swarm shows its agents inside it, and lines between agents show their messages.
  - **Timeline:** one lane per stage visit and swarm agent. It shows turns, gate runs and tool calls as marks, and messages as arrows between lanes.
  - **Live feed:** the event stream, as `jig watch` prints it, including agent text, tool calls, gates, steering and messages (`build/api → build/ui ask #3: ...`). It follows the SSE stream while the run is live.
  - **Steer box,** while live: type a message or a `/command`. It is sent through `POST /api/runs/:id/inbox`. `/approve` and `/reject` buttons appear when a human gate waits.
  - **Stats:** tokens (in, out, cached), context use, cost, time, tools by kind and by jig tool with budgets, gates, files changed with +/− lines.
- **Compare** (`#/compare?runs=a,b,c`):
  - one column per run;
  - rows: task, factory, topo, fp, variant, model, harness, status, rounds, time, tokens, cost, gates passed or failed, files, +/− lines, tool calls, messages;
  - differing values are highlighted, and the best numeric value per row is marked;
  - below that, the stages of each run side by side;
  - a warning when the runs have different task ids ("not the same task").
- **Look:**
  - quiet and dense, tabular figures for numbers;
  - light and dark themes that follow the system;
  - usable at laptop width, readable at phone width;
  - the graph and timeline drawn with inline SVG, with no library.
- **Safety:** every value from a run (agent text above all) goes in as text (`textContent`), never as HTML.

## Code

- `src/ui.ts`: the server (`Bun.serve`), routes and the SSE tail.
- `src/ui-data.ts`: pure functions in the domain layer, with unit tests:
  - `runSummary(events, factoryJson)`;
  - `compareRuns(summaries)`: rows, which values differ, which value is best;
  - `graphLayout(factory)`: node and edge positions for the SVG, as stages in order with swarms nested;
  - `timelineOf(events)`: lanes and marks.
- `ui/index.html`, `ui/app.js`, `ui/style.css`, and `ui/lib.js` for the pure display helpers, importable from tests.
- `src/cli.ts`: the `ui` command and its line in the help text.
- README: a section, "Browser UI".

## Tests

- **Unit:**
  - `runSummary`, `compareRuns`, `graphLayout` and `timelineOf`, on events made in the tests;
  - properties:
    - `compareRuns` marks a row as differing exactly when its values differ;
    - `graphLayout` gives every stage a node and every `next` edge an arrow, with no two nodes overlapping.
- **Integration** (`test/integration/ui.test.ts`):
  - Run a small workflow with the fake agent, then start the UI server on port 0. `/api/runs` lists the run with the right status and model, and `/api/runs/:id` has its stats.
  - The SSE stream delivers lines appended to a live log.
  - `POST /inbox` without the header, or from another origin, is rejected. With both, it appends a parsed command.
  - Path traversal in a run id gets a 400 or 404.
  - Every `/api/` path that `ui/app.js` uses exists in the server.
- Keep `bun run verify` green.
