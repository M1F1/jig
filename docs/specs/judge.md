# Spec: an LLM judge as a hidden check (`judge`)

Status: implemented. It builds on `docs/specs/bench.md` and `docs/specs/objectives.md`.

Deviations and choices made in the implementation:
- **The diff** includes new, uncommitted files: it is `git diff --cached <base>` over a temporary index (the worktree's own index is not touched). The copy of the worktree has no `.git`.
- **A sample also ends** when the judge's turn ends without a valid call: it is an error at once, not after the timeout. After a valid call the turn gets 5 s to end by itself, so that its usage is reported, then it is cancelled.
- **"Up to 3 times"** means 3 more calls after the first invalid one (4 in total).
- **`judge_tokens` and `judge_cost_usd`** are absent unless every judge session that took a turn reported them.
- **A judge in `role: shadow`** does not count in `first_try`, the change failure rate (`escaped`) or recovery, so a judge that fails or errs does not change how the run is rated. For this the live event `gate` gained the optional `role` (additive).
- **A judge with `visibility: gate`** is allowed: its feedback to the agent has the scores and errors, never the reasons.
- **The rubric's content** is part of the factory's fingerprint. Criteria cannot be named like the judge's own metrics (`score`, `spread`, `samples_ok`, `judge_tokens`, `judge_cost_usd`).
- **`jig bench --validate` and `jig bench mine`** leave judges out.
- **Calibration** takes labels for runs of that benchmark only. Below 8 labelled runs it prints `too few labels` instead of the error and the correlation, and still lists the differing runs. `--json` prints the data.
- **In `bench/ts-lib`** the slot is also in the stage's `gate` list (a slot runs only there), so the factory's topology id changed.

## Why

Hidden tests say whether the code works. They do not say whether a person would accept the change: whether it is readable, stays inside the task, follows the repo's conventions, and comes with tests that test something. A judge model, with a rubric, can grade that. Its score becomes a metric, so a benchmark can optimize for it, or constrain on it.

A judge is an instrument, and it can be wrong. So it:
- is hidden (the agent never sees the rubric or the score);
- is a model chosen apart from the agent's;
- is repeatable: the same rubric, a fixed number of samples, and the spread between them recorded;
- can be checked against a person's grades (calibration).

## Config

A slot bound to the built-in check kind `judge`:

```yaml
slots:
  verification:
    review:
      plugin: judge
      visibility: hidden            # the default for judge; agent visibility is rejected
      role: shadow                  # the default: it measures, it does not block
      params:
        harness: claude             # any harness jig supports, through ACP
        options: {model: opus}      # session config options, as for a stage
        billing: subscription       # as for a stage (default subscription)
        rubric: "{factory_dir}/rubrics/change.md"
        samples: 3                  # independent judge sessions, averaged (1..5, default 1)
        pass_at: 0.6                # optional: the check passes when the mean score ≥ this
        timeout_s: 300
```

- The rubric is a Markdown file. It has a `## Criteria` section, with one `- <name>: <what a 5 means; what a 1 means>` line per criterion. `<name>` matches `[a-z][a-z0-9_]*`.
- `jig check` validates:
  - the rubric exists and has 1 to 10 criteria;
  - the harness and options are applicable (the same checks as for a stage);
  - `samples` is in range;
  - the visibility is not `agent`.

## What the judge sees and does

- **Each sample is a new ACP session,** with the harness, its options and its billing, in a temporary **copy** of the stage worktree. The agent's worktree is never touched.
  - Its permissions are read and search only: no edits, no shell. The runner, the container included, is the stage's.
  - It has one jig MCP tool, `judge__score`. Its arguments are `{scores: {<criterion>: 1..5}, reasons: {<criterion>: text}}`.
- **The prompt has:**
  - the rubric;
  - the task text;
  - the diff of the stage from its base (`git diff <base>`, cut at 200 KB with a note);
  - the instruction: read what you need, then call `judge__score` once with every criterion.
- **The session ends** at the first valid `judge__score` call, or at the timeout.
  - A call with a missing criterion, or a score outside 1..5, returns an MCP error that says what is wrong. The judge may call again, up to 3 times.
  - No valid call: the sample is an error.
- **The result:**
  - Metrics: for each criterion, the mean over the samples that succeeded, mapped from 1..5 to 0..1 (`(s - 1) / 4`), as `<criterion>`. `score` is the mean of the criteria, `spread` is the largest per-criterion range across samples (0..1), and `samples_ok` is the count of samples that succeeded.
  - Status: `error` when no sample succeeded. Otherwise `pass`, or `fail` when `pass_at` is set and `score` is below it.
- **The reasons are content.** They go to the local live log as a new event, `judge`, with fields stage, visit, slot, sample, scores and reasons (an additive v1 change in `docs/LIVE.md`), and never to telemetry.
- **The judge's tokens and cost** go in the metrics `judge_tokens` and `judge_cost_usd`. They are not added to the run's `tokens` or `cost_usd`: grading is not part of the process being measured.
- `jig watch` and `jig ui` show the `judge` event: a line per sample with the scores, and the reasons in the UI's run page.

## Calibration

`jig bench --calibrate <bench-id> --labels <labels.yaml> [--slot verification.review]`

```yaml
# a person's grades for some runs of the benchmark, same criteria, 1..5
- run: rmx...
  scores: {scope: 4, readability: 3, tests: 2}
```

For each criterion it prints:
- the number of labelled runs;
- the mean absolute error of the judge, on the 1..5 scale;
- the Spearman correlation;
- the runs where the judge and the person differ by 2 or more.

Below 8 labelled runs it says `too few labels`. This is pure (`calibration(judged, labels)`), with unit tests.

## A rubric to start from

Add `rubrics/change.md` to `bench/ts-lib/` and use it there, with the slot above, in `role: shadow`. It has four criteria:
- **scope:** does only what the task asks;
- **readability:** clear names, simple structure;
- **tests:** the new tests would catch a wrong implementation;
- **conventions:** follows the repo's style (pure functions, no mutation of arguments).

This is the one change in `bench/` this spec allows.

## Code

- **The judge runner** goes in the kernel, beside the stage session code. Reuse `openSession` and the proxy: the judge is a session with one tool and no checks.
- **Pure, in the domain:**
  - rubric parsing;
  - score validation for `judge__score`;
  - aggregation of samples into metrics;
  - calibration.
- The `judge` kind is a built-in check kind, not a command plugin: it needs a session, not a process. List it in `jig plugins` with its params.

## Tests

- **Unit:**
  - rubric parsing: good rubrics, a missing section, a bad name, too many criteria;
  - `judge__score` validation;
  - aggregation: the means, the 0..1 mapping, the spread, failed samples, `pass_at`;
  - calibration: MAE, Spearman, too few labels.
- **Properties:**
  - every metric is in 0..1;
  - the score lies between the minimum and the maximum criterion.
- **Integration,** with the fake agent as the judge:
  - Give it a marker that makes it call `judge__score` with given scores.
  - A run with a judge slot has its metrics and `judge` events, and the run's own tokens leave out the judge's.
  - A judge that never calls the tool gives `error` after the timeout.
  - The judge cannot edit, because its permissions are read and search only.
- Keep `bun run verify` green.
