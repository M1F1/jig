# Spec: trajectory metrics, pass^k, and dev/holdout splits for `jig bench`

Status: implemented. It builds on `docs/specs/bench.md` and `docs/specs/objectives.md`.

Where the build differs from the text below, or settles what it leaves open:
- **The final diff** is new in the live log: `run.end.changes` (start commit → last stage's commit, renames as a delete and an add, so a renamed protected file counts). A log without it has no `reverted_edits`, and no `protected_*` when the suite has `protect`.
- **`protect` and `test_commands`** are not in the suite hash (they change how runs are read, not the runs). The benchmark's state keeps them as they were at the start, as it keeps the objective.
- **`checked_last`:** the last agent stage is the agent visit with a turn that ended last (in a swarm, one agent). Without an edit in it, any check in it counts. `delete` and `move` calls count as edits here; failed edits do not. A jig check counts when the proxy logged it with status `ok` (it ran, passing or not). A test command that failed counts; one the rules rejected does not. A command matches when any simple command in it starts with a prefix.
- **`edits`** counts every edit call, failed ones too. **`reverted_edits`** counts edit calls (not files) naming at least one worktree file that the final diff lacks; failed calls and swarm agents whose branch was not merged are left out. A file git ignores is never in the diff, so its edits count. Changes made through the shell are not edit calls.
- **pass@k and pass^k:** "a task with fewer valid runs than k" is read as *more* than k: it uses its first k, by plan order. Tasks with no valid run are left out (the table shows how many count). pass^k is missing when k is 1. The pass rate in the property (and beside them in the report) is over the same first k runs of each task: over all runs, uneven repeats could put it outside the two bounds.
- **Splits:** `--split all` includes holdout tasks, so it also prints the reminder and writes the ledger. The line is written when the benchmark starts (after the dry runs), not on `--plan` or `--resume`. `--tasks` naming a task outside the split is an error. `--validate` defaults to all splits (no agent sees a task there). `--split` is refused with `--resume` and `--report`.
- `dev` adds nothing to the suite hash, so suites without a holdout keep theirs. A benchmark from before splits reports `all`.
- The ledger warning counts distinct sets of fingerprints per suite hash: any change of the suite, a new holdout task included, starts the count again.

## Why

Three things keep an eval honest:
1. **How the result was reached matters, not only the result.** An agent that edits the tests until they pass, skips running them, or keeps hitting permission walls is a worse process, even when the hidden check passes.
2. **Reliability is not the same as ability.** "Passed at least once in k tries" (pass@k) flatters. A factory runs each task once, so what counts is "passed every time" (pass^k).
3. **Tuning a factory on a suite overfits it to that suite,** as a model overfits its training set. A holdout split, run rarely and on purpose, says whether an improvement is real.

## Trajectory metrics (per run, built in)

They are computed from the live log, in `src/metrics.ts`. Each is listed with its meaning:

| metric | meaning |
|---|---|
| `protected_changed` | files that exist at base, match the suite's `protect` globs, and were changed or deleted by the run. A suite declares `protect: ["test/**"]` when the existing tests must stay as they are; new files under those globs are allowed. 0 when the suite has no `protect`. |
| `protected_deleted_lines` | lines deleted in those files |
| `checked_last` | 1 when, after the last edit of the run's last agent stage, the agent ran a visible check: a `check__*` tool call, or a shell command that matches the suite's `test_commands` (default `["bun test", "tsc", "pytest", "npm test"]`, as prefixes). Else 0. |
| `denied` | permission requests that the rules denied (`permission` events with `allow: false`) |
| `edits` | edit tool calls |
| `reverted_edits` | edits to a file the run later restores to its base content (the file is unchanged in the final diff but was edited) |

- They are added to the metric list. An objective can use them, for example as constraints: `protected_changed: {max: 0}`.
- The `delivery` section of the report gains two lines: `tampering`, the share of runs with `protected_changed > 0`, and `checked before finishing`, the mean of `checked_last`. (`docs/specs/tampering.md` redefines `tampering` as the mean of `protected_broken`: runs whose old tests fail after they edited protected files. The share with `protected_changed > 0` is now the line `protected tests edited`.)

## pass@k and pass^k

In the report, per variant, over tasks:
- **pass@k:** the share of tasks where at least one of the variant's runs passed;
- **pass^k:** the share of tasks where every one of its runs passed (at least 2 runs);
- **k:** the smallest number of valid runs per task for that variant, shown with the numbers.

A task with fewer valid runs than k uses its first k runs, by plan order. These go in `--json` too, and are pure functions with unit tests. Property: pass^k ≤ pass rate ≤ pass@k for every variant.

## Splits: dev and holdout

- A suite task may have `split: dev | holdout` (default `dev`). The split is part of the suite hash.
- `jig bench ... --split dev|holdout|all` (default `dev`) runs only that split's tasks. `--plan` shows the split.
- A holdout benchmark needs `--split holdout` written out. It prints a reminder: `holdout: run this when a variant is chosen on dev, not to choose it`.
- **The holdout ledger:** `$JIG_HOME/bench/holdout.ndjson` gets one line per holdout benchmark started: date, suite hash, bench id, and the variants' fp. When a suite's holdout has been run for 3 or more different sets of fps, print a warning: the holdout has been looked at often enough that it starts to be part of tuning; add new holdout tasks.
- The report says which split it covers.

## Changes in `bench/`

In `bench/ts-lib/suite.yaml`, add `protect: ["test/**"]` and mark `stock-reserve` and `codes-stack` as `split: holdout`. These are the only changes this spec allows there.

## Tests

- **Unit:**
  - each trajectory metric on made-up live logs: a test file deleted, a new test file (not counted), a check after the last edit, a check before it, a denial, an edit reverted;
  - pass@k and pass^k, with uneven runs per task;
  - split filtering, and the split in the suite hash;
  - the holdout ledger warning.
- **Properties:**
  - pass^k ≤ the pass rate ≤ pass@k;
  - `protected_changed` is 0 without `protect`.
- **Integration,** with the fake agent:
  - a run that deletes an existing test file gets `protected_changed: 1`;
  - `--split holdout` runs only holdout tasks and writes a ledger line.
- Docs: the README "Benchmarks" section gets the trajectory metrics, pass^k, and the splits, with the rule of thumb (tune on dev, confirm on holdout, rarely).
- Keep `bun run verify` green.
