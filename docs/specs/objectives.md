# Spec: run metrics and objectives (what a benchmark optimizes)

Status: implemented.

Where the build differs from the text below, or settles what it leaves open:
- The code is in `src/metrics.ts` (a run's metrics, delivery), `src/objective.ts` (the objective and its report) and `src/numbers.ts` (`wilson`, `median`, quantiles, the bootstrap; `bench.ts` re-exports `wilson` and `median`).
- `cost_usd` is missing unless **every** stage whose agent took a turn reported a cost (not only when none did), as in the bench report: a partial sum would make a variant look cheap.
- `files` counts distinct paths over all stages (as `jig stats` does, swarm agents included, merged or not); `lines` sums the stages' diffs, a swarm by its merged diff only.
- A gate failed when its status is `fail` or `error`. Warn and shadow checks count like blocking ones in `first_try`, recovery and "every visible gate passed" (the live `gate` event has no role). Visible gates passed when at least one gate ran and the last run of every visible gate in each stage did not fail.
- `escaped` needs a hidden check with status `fail`; one that could not run is not evidence of a defect.
- The stage that recovers is the one whose gate failed first. `recovery_rounds` counts the rounds after the failed one, those of other stages in between included.
- `defects` sums over every hidden check that reports `tests_total` and `tests_passed`, from its last run. Skipped test cases count as passed. The JUnit counts replace printed metrics of the same name.
- A run lacking a constrained metric breaks the constraint.
- An agent hour is an hour of run wall time (parallel swarm agents are not added up). Tasks passed per USD needs every counted run's cost.
- Unknown metric names without a slot are rejected (a typo like `cost`). A check metric no counted run has gets a warning in the notes.
- Mean ranks, and the leads, are over the tasks every variant ran. "Leads alone" is rank 1 shared with nobody, after the tie-breaks.
- The Pareto front uses the tasks under the suite objective that every variant ran, each with the same weight. Without a tie-break it is over the score alone.
- The state of a benchmark keeps the objectives and task kinds from its start; editing them in the suite later does not change its report (`--objective` does), and does not block `--resume`. Benchmarks started earlier are read with the default objective, all tasks of kind `other`.
- An `--objective` file replaces the whole lens, the suite's per-task objectives included, and may name only tasks of the benchmark.
- A counted run without a live log keeps `pass`, `tokens`, `ms`, `rounds` and `cost_usd` from telemetry, with a note.

## Why

`jig bench` compares variants on pass rate. Pass rate is not always the goal, and it is coarse:
- A task may care about cost or time once it is done right. Another task may be about the speed of the code the agent writes.
- A pass is 0 or 1. A hidden test suite where 9 of 10 tests pass is closer to done than one where 2 pass. Partial credit gives more information per run, so fewer runs are needed to see a difference.

So every run records **final metrics**. A suite, or a single task, declares an **objective**: what to maximize or minimize, under which constraints, with which tie-breaks. The bench report ranks variants by that objective. The objective is a lens over recorded metrics, so a finished benchmark can be re-read under another objective without spending a token.

## Metrics of a run

Every run gets a flat map `name → number`. A pure function in `src/bench.ts` (or a new domain module `src/metrics.ts`) builds it from the run's live events and stats.

- **Built in:**

  | metric | meaning |
  |---|---|
  | `pass` | 1 if the run passed, else 0 |
  | `tokens` | total tokens |
  | `cost_usd` | estimated cost at API prices; missing when no stage reported one |
  | `ms` | wall time |
  | `rounds` | rounds summed over stages |
  | `files` | files changed |
  | `lines` | lines added plus lines deleted |
  | `tool_calls` | tool calls |
  | `steers` | messages from a person (a run a person stepped into is marked, as today) |
- **From checks:** a check result gains `metrics: Record<string, number>`. In the run, each one is named `<slot>.<name>`, for example `verification.acceptance.tests_frac`. The value is taken from the **last** run of that check.
  - **Plugins with JUnit output** (bun-test, pytest) report `tests_total`, `tests_passed` and `tests_frac` (passed / total, or 0 when total is 0). Count them from the JUnit report: every `testcase`, minus those with a `failure` or `error`.
  - **Any plugin's stdout:** a line `JIG_METRIC <name> <number>` sets a metric. `<name>` matches `[a-z][a-z0-9_]*`, and the number is finite. Such lines are not findings. With this, a `command` check can report, for example, a benchmark time or a bundle size.
- **The live log:** the `gate` event gains `metrics?` (an additive v1 change in `docs/LIVE.md`).
  - A metric name is an identifier, and its value is a number, so both may go to telemetry later. That is not part of this change: the telemetry contract is shared with jig-telemetry and changes in both repos.

## Delivery metrics (DORA-style)

DORA measures a delivery team by speed and stability. A factory is a delivery team, and the hidden checks play the part of production: what the agent did not see and still has to survive. In the table, *visible gates* are every gate except the hidden ones.

| DORA | here, per run | over a variant (the report) |
|---|---|---|
| lead time for changes | `ms` of a run that passed | median and p90 over the runs that passed |
| deployment frequency (throughput) | none | tasks passed per agent hour, per 1M tokens, and per USD at API prices (when known) |
| change failure rate | `escaped`: 1 when every visible gate passed but a hidden check failed, else 0 | escaped / runs whose visible gates passed, with a Wilson interval |
| time to restore | `recovery_ms` and `recovery_rounds`: from the first failed gate to the end of the stage that passed, missing when no gate failed or the stage never passed | median recovery time and rounds; recovery rate = runs that passed after a failed gate / runs with a failed gate |
| (defects) | `defects`: failed tests in hidden JUnit checks (`tests_total - tests_passed`, summed) | the mean per run |
| (first time right) | `first_try`: 1 when the run passed with no failed gate in any round | the mean |

- Add the per-run metrics to the built-in metrics.
- **Kinds of tasks:** a suite task may have `kind`: `feature`, `bug`, `refactor` or `other` (the default). Make this an additive change to the suite schema from `bench.md`. The report counts features delivered and bugs fixed per variant, as passes by kind, next to throughput.
- **The report** has a section, `delivery`, with the variant column above, in text and in `--json`.
- An objective may name any per-run metric, `escaped` and `first_try` included. The mean of `escaped` over runs is the change failure rate counted over all runs. The section above shows the rate counted over runs whose visible gates passed.

## Objective

In the suite file, for the whole suite, and optionally per task, which replaces the suite's objective for that task:

```yaml
objective:
  metric: verification.acceptance.tests_frac   # the primary metric
  goal: max                                     # max | min
  worst: 0                                      # the value of a run that breaks a constraint or lacks the metric
  constraints:                                  # per run; all must hold
    pass: {min: 1}
    cost_usd: {max: 1.5}
  tiebreak: [{metric: cost_usd, goal: min}, {metric: ms, goal: min}]
```

- **The default objective** is `{metric: pass, goal: max, worst: 0}`, which is what `jig bench` measures today.
- **`worst`** is required unless the goal is `max` and the metric is `pass` or a `*_frac` metric, where it defaults to 0. For `min` goals it must be set explicitly, for example `worst: 900000` for `ms`. Reject an objective that needs `worst` and has none.
- **A run's score** is the primary metric's value. It is `worst` when the run breaks a constraint or lacks the metric.
  - Every run with a valid status gets a score, so failures count against a variant instead of disappearing.
  - Harness failures stay excluded, as in `bench.md`.
- **Validation (pure, with unit tests):** metric names are well formed, `goal` is `max` or `min`, and each constraint has `min`, `max` or both, with `min ≤ max`.
- **`jig bench --report <id> --objective <file.yaml>`** re-reads a benchmark under another objective. `<file.yaml>` holds an `objective:` and optionally `tasks: {<id>: {objective: ...}}`.

## Report under an objective

Pure, as part of `benchReport` (or `objectiveReport` beside it).

- **Per task × variant:**
  - the mean score, with a 95% interval;
  - Wilson when the metric is `pass`, otherwise a percentile bootstrap: 2000 resamples, with an RNG seeded from the bench id, so the same data gives the same interval;
  - the constraint violation rate;
  - the tie-break metrics' medians.
- **Per task, a ranking:**
  - by mean score, in the goal's direction;
  - variants whose interval overlaps the leader's are marked `tied`, and the tie-breaks order them;
  - a task where all variants tie says so.
- **Overall, across tasks** (the tasks may have different objectives, so raw scores are never averaged across tasks):
  - each variant's **mean rank** over tasks (1 = best; ties get the average rank);
  - the count of tasks where it leads alone.
- **The Pareto front** over the primary score and the first tie-break metric, by mean, across all tasks of the suite objective: the variants no other variant beats on both.
- The text report starts with the objective in one line, for example: `objective: max verification.acceptance.tests_frac (worst 0) s.t. pass ≥ 1, cost_usd ≤ 1.5; tiebreak cost_usd↓ ms↓`.
- `--json` gives the same structure.

## Tests

- **Unit:**
  - the metrics of a run from made-up events;
  - `escaped`, `recovery_ms`, `recovery_rounds`, `defects` and `first_try` on made-up runs: a clean pass, a pass after a failed gate, an escape, and a run that never recovered;
  - the delivery section: throughput, change failure rate, recovery rate;
  - JUnit counts;
  - `JIG_METRIC` parsing: good lines, bad names, NaN, and lines that look similar but are not metrics;
  - objective validation;
  - scores with constraints and `worst`;
  - the bootstrap (deterministic for a seed; the interval contains the mean);
  - mean ranks with ties;
  - the Pareto front.
- **Properties:**
  - the score is always the metric's value or `worst`;
  - mean ranks over k variants sum to k(k+1)/2 per task;
  - the Pareto front is never empty for a non-empty input, and no front member is dominated.
- **Integration,** with the fake agent:
  - A suite with a `command` hidden check that prints `JIG_METRIC quality 0.75`. The bench report under an objective on `verification.<slot>.quality` shows 0.75.
  - `--report --objective` with a different objective re-ranks without new runs.
- Docs: in the README "Benchmarks" section, the metrics, the objective, and an example of re-reading a benchmark under another objective. In `docs/LIVE.md`, `gate.metrics`.
- Keep `bun run verify` green.
