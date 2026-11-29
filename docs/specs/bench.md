# Spec: `jig bench`, an experiment over a suite of tasks

Status: implemented.

Where the build differs from the text below:
- A run with status `error` (jig could not run a stage, for example the harness did not start) counts as a harness failure too.
- `benchReport(cells, runs, order)` also takes the order of the variants (the first is the baseline) and of the tasks; the shuffled cells do not carry it. The run results come from telemetry (`runNumbers`).
- The state also holds the commit `base` resolved to (every run, resumed ones too, starts from it), the seed, the repeats, the tasks, the variants in order, and per cell the run ids of its harness failures.
- The suite hash covers the project, the base, and the task ids and texts, not the solutions or the file's formatting. The files hidden checks read are in no hash.
- A variant whose fingerprint changes while the benchmark runs stops it before that variant's next run.
- A dry run also precedes `--resume`, for the variants that still have runs left.
- The report does not count runs a person stepped into (as `jig report` does), and flags runs with a polluted context. The overlap note names the two variants.
- `project` must be the root of a git repo, not a directory inside one; a task id has at most 96 characters (the telemetry limit); a missing `solution` file is rejected too.
- `--validate` also runs the hidden checks of earlier stages with the solution, and reports a factory without any hidden check.
- The scripted test agent now connects to the jig proxy during `session/new`, so that the live dry run passes with it.

## Why

`jig experiment` runs variants on one task. One task says little. A variant can win on it by luck, and a pass rate from three runs has an interval of about ±50 points. To compare topologies, models or gates, a lab needs:
- the same set of tasks for every variant;
- each task with an objective, hidden acceptance check;
- enough runs, spread so that drift (time of day, harness load, quota) hits every variant alike;
- an honest report: pass rates with intervals, and a paired comparison by task.

A long benchmark spends hours and the subscription's limits, so it must stop cleanly and resume.

## Suite file

```yaml
version: 1
project: ../../.bench/ts-lib   # a git repo, relative to the suite file
base: main                     # optional git ref every run starts from (default HEAD)
tasks:
  - id: inv-1                  # the task id in telemetry; [a-z0-9][a-z0-9._-]*
    file: tasks/inv-1.md       # the task text (or `text:` inline), relative to the suite file
    solution: solutions/inv-1.patch   # optional, for --validate only; never shown to an agent
```

- The schema and loader go in a new domain module, `src/bench.ts`.
- Reject:
  - duplicate task ids;
  - a task with both or neither of `file` and `text`;
  - a missing file;
  - a project that is not a git repo.
- The task text is passed to the run as the task, and `id` as the task id.

## `{task_id}` in slot params

A hidden acceptance check is different for every task. Slot params get one more placeholder, `{task_id}`, filled with the run's task id. For example:

```yaml
verification:
  acceptance: {plugin: bun-test, visibility: hidden, params: {paths: ["{factory_dir}/hidden/{task_id}"]}}
```

- It is filled where `{factory_dir}` is.
- Without a task id, `jig check` substitutes `t-check`.
- Unit test: the placeholder is filled.

## Command

```
jig bench <factory.yaml> <experiment> --suite <bench.yaml> [--repeats n] [--tasks a,b] [--seed n] [--max-runs n] [--plan]
jig bench --resume <bench-id> [--max-runs n]
jig bench --report <bench-id> [--json]
jig bench --validate --suite <bench.yaml> <factory.yaml>
```

- The variants come from the factory's experiment.
- `--repeats` defaults to the experiment's `repeats`.
- **The plan** is the pure `benchPlan(tasks, variants, repeats, seed)`. It is a list of cells `{task, variant, repeat}`. The order is repeat-major. Inside each repeat, the tasks come in a seeded shuffle, and the variants of each task come in a seeded shuffle too.
  - So a benchmark stopped half way has every variant about equally covered, and drift spreads evenly.
  - `--seed` defaults to 1.
  - `--plan` prints the plan and the run count, and exits.
- **Before the first run:**
  - a dry run (`check`) of every variant, as `jig experiment` does;
  - a print of the count: `24 runs (6 tasks × 2 variants × 2 repeats)`.
- **State** lives in `$JIG_HOME/bench/<bench-id>/state.json`. `<bench-id>` is `b-` plus a time-based id, like a run id. The state holds:
  - the suite path and its hash;
  - the factory path;
  - the `fp` of every variant;
  - the plan;
  - per cell: the run id and the status (`pending`, `done`, `harness_failure`).

  Write it after every run, atomically (write a temp file, then rename).
- **Resume:**
  - It continues with the cells that are not `done`. Cells with a harness failure are tried again.
  - It refuses with a clear message when the suite hash or a variant's `fp` changed. The numbers would then mix two configs.
- **Harness failures:**
  - A run whose status is a harness failure (`isHarnessFailure`: quota, timeout, crash) says nothing about the variant. Mark its cell `harness_failure`, not `done`.
  - After 2 harness failures in a row, stop, and print: `stopped: 2 harness failures in a row (quota or harness problem?). Resume: jig bench --resume <id>`.
- `--max-runs n` stops after n runs. A long benchmark can then be spread over quota windows.
- At the end, and on every stop, print the report.

## Report

Pure: `benchReport(cells, runs)`, from the state and the run results (status, tokens, ms, cost, rounds).

- **Per variant:**
  - valid runs (harness failures excluded and counted);
  - passes;
  - the pass rate with a 95% Wilson interval;
  - median tokens, median time, median cost (USD at API prices, when known);
  - mean rounds.
- **A task × variant matrix** of passes/runs. It shows which tasks separate the variants, and which ones every variant passes or every variant fails (those say nothing).
- **Paired comparison** of each variant against the first one (the baseline), by task:
  - the number of tasks where its pass rate is higher, lower or equal;
  - the mean per-task difference in pass rate.
- **Notes:**
  - `too few runs to compare` when a variant has fewer than 5 valid runs;
  - a warning when the variants have different topologies;
  - the line `intervals overlap: no clear difference` when two variants' intervals overlap.
- `--json` prints the same structure.
- `wilson(passes, n)` goes in `src/bench.ts`. Properties:
  - the interval always contains the observed rate and stays inside [0, 1];
  - more runs at the same rate give a narrower interval.

## `--validate`: check the instrument, zero tokens

A benchmark task is only useful if its hidden check fails before the task is done and passes when it is done. For each task, in a temporary worktree at `base`:
1. Run the factory's checks with `visibility: hidden` (with `{task_id}` filled). They must **fail**. If one passes, the task measures nothing.
2. If the task has a `solution`, apply it with `git apply`. Then run every check of the last stage's gate, hidden ones included. They must **pass**. If one fails, the task or its check is wrong.

- Print one line per task: `ok`, or what went wrong.
- Exit with 1 on any problem.
- Use the same check runner the stages use.
- Remove the worktrees afterwards.

## Code

- `src/bench.ts` (domain, pure): the suite schema, `benchPlan`, `benchReport`, `wilson`, and the state transitions (`cellDone`, `nextCells`, `shouldStop`).
- The kernel side (worktrees for `--validate`, running the plan) goes where `jig experiment` lives today, or in a small kernel module if `cli.ts` grows too much. Respect `.dependency-cruiser.cjs`.
- `src/cli.ts`: the command and its help line.
- README: a section, "Benchmarks". It covers the suite file, the hidden checks with `{task_id}`, validating the suite, running it, resuming it, and reading the report.

The benchmark content (a project, tasks, hidden tests, solutions) is written separately in `bench/`. Do not create or change anything in `bench/`. Tests use their own small fixtures.

## Tests

- **Unit:**
  - the suite schema (the rejections above);
  - `benchPlan`:
    - property: every (task, variant, repeat) appears exactly once;
    - property: every prefix that ends a repeat covers every task × variant;
    - the same seed gives the same plan;
  - `benchReport` on made-up results (Wilson, medians, the matrix, the paired counts, the notes);
  - `wilson` (properties above);
  - `nextCells` and `shouldStop`;
  - `{task_id}` filling.
- **Integration,** with the fake agent:
  - A suite of 2 tasks, an experiment of 2 variants, `--repeats 1 --max-runs 3`: 3 runs, then a stop, with the state on disk. Then `--resume` runs the last one. The report counts 4 valid runs. Each run's task id is its suite task's id.
  - Resume refuses after the factory changed.
  - A harness failure is not counted and is retried on resume. Add a fake agent marker that ends the session with an agent error.
  - `--validate` on a fixture: a project where the hidden check fails at base and passes with the solution patch gives `ok`. A hidden check that already passes at base is reported.
- Keep `bun run verify` green.
