# Spec: what became of a run's change (`jig outcomes`)

Status: implemented. It builds on `docs/specs/recommend.md` and `docs/specs/evidence-fp.md`.

Where the build differs from the text below, or settles what it leaves open:
- **`added` is read with blame, not numstat:** the lines of the run's commits still present at its last commit (or at the squash commit). A numstat sum would count lines a later stage of the same run rewrote, and so lower the survival of setups with reviews. For a run of one commit the two agree. Binary files have no lines.
- Lines are identified by `git blame -M`: a line moved within its file survives when git sees the move (short moved blocks may not be seen). A line moved to another file is gone; a renamed file is followed.
- A fix is a line present at the landing and gone at the last target commit of the window. It is attributed at the first-parent commit after which it stayed gone. For a merge there, the commits it brought that touch the run's files decide, a person's before jig's; a change made only by the merge itself counts for nobody. Lines lost before the landing are not fixes, though they lower `survival`.
- A jig commit is one by author `jig` whose subject is `jig: <what> (<run>)`.
- An old run starts at the first parent of the oldest commit in its history that names it (at most 1000 commits back).
- A run that committed nothing, or whose commits git cannot read (a deleted branch, a snapshot), gets no outcome; `jig outcomes` lists it as not evaluated. An earlier outcome is kept.
- `base` and `bfp` are recorded in the live log's `run.start` and in `run.json`, not in telemetry's `run.start`.
- A pending or abandoned outcome has no `added`, `fixed_*`, `reverted` or `ci`. `reverted` of a landed run may be false before the horizon has passed.
- **`fixed_frac` and `fixed_hand_frac` are missing until the fix window has passed**, although the outcome shows the counts so far.
- **A final outcome** keeps its settings. Only a CI result it never had is added by `--ci gh`. A refresh that does not ask `gh` keeps an earlier answer for the same landing commit.
- `ci` is `fail` when any completed check run is not `success`, `neutral` or `skipped`; `unknown` while one still runs, or beyond 100 check runs. The owner and repo come from the `origin` remote.
- The `outcome` telemetry span has `v`, `ts`, `run`, `source` and the listed fields: not `variant`, `fp` or `task`. A jig-telemetry server that does not know it yet rejects it, and `jig push` moves past it: update the server first.
- `jig outcomes` lists every organic run with an outcome, steered runs and harness failures included. The landed share per setup is over the runs no longer pending.
- **An objective that reads an outcome metric** (as its metric or in a constraint) counts only the runs that have it, instead of scoring the others as `worst`. A note says how many were left out. Tie-breaks do not filter.
- **Candidates** of `jig recommend` also include the variants the project's runs used (`base` is in no experiment). Organic evidence is that of the project asked about only, also for the recommendation of `jig run`.
- The `bfp` of an old run is computed from its `factory.json` only while that config, with today's prose, rubrics, plugins and jig, still has the run's `fp`.
- `outcomes` in the policy changes the policy's hash only when present. `jig outcomes` also takes `--policy`. `JIG_NOW` is milliseconds or a date.

## Why

jig's evidence should come from real work: developers build features with jig, and jig later recommends a setup for similar tasks from those runs. Benchmarks are only a cheap check that a setup works at all.

Real work has no hidden tests. A run's `pass` says only that its visible gates passed. Whether the change was good shows later, in the project's git history:
- was it merged, as is or squashed, or abandoned;
- did a person have to fix its lines right after;
- how much of it is still there after two weeks;
- was it reverted;
- did CI pass on it.

All of this can be read locally from git, after the fact, without spending tokens. This spec reads it, stores it per run, and makes it evidence for `jig recommend`.

## Which runs

The **organic runs** of a project: runs whose `run.start.project` (or `origin`, for a snapshot) is the project's real path, that are not part of a benchmark (no `bench` in `run.start`, and not listed in any benchmark state), and that ended (`run.end`). Old runs count too: the dogfood runs of this repo are the first data.

## A run's commits

- **New runs:** `run.start` gets `base` (additive): the commit the run started from. `run.json` and `run.start` also get `bfp`.
- **The run's commits** are those on its last stage's commit (`sha` of the last stage in `run.json`) and not on `base`. For an old run without `base`, they are the commits whose message names the run (`jig: <stage> (<run>)`) and their merge-free ancestry back to the first such commit's parent.
- **Who changed a line later:**
  - `run`: a commit of this run;
  - `jig`: a commit of another jig run (author `jig`, a message naming a run);
  - `hand`: anything else. Merge commits are skipped.

## The outcome

Against a **target branch** (default: the branch the project's main worktree has checked out; `--target`), at a time `now`:

- **`landed`:**
  - `merged`: the run's last commit is reachable from the target. The landing time is the commit time of the first commit on the target's first-parent line that contains it (the merge commit, or the commit itself after a fast-forward);
  - `squashed`: not reachable, but a commit on the target has the same patch id as the run's whole change (`base..sha`). That commit stands in for the run's commits below;
  - `abandoned`: neither, and the run ended more than `horizon` days ago;
  - `pending`: neither, and the run is younger.
- **For a landed run:**
  - `added`: lines the run added (its commits, by numstat);
  - `fixed_hand`, `fixed_jig`: of those lines, how many were changed or deleted within `fix_window` days of landing (default 2) by a `hand` or a `jig` commit. Read with `git blame` on the last target commit inside the window, over the files the run changed. A deleted file loses all its lines;
  - `survival`: the share of `added` lines still blamed on the run's commits at the last target commit inside `horizon` days of landing (default 14). Missing until the horizon has passed;
  - `reverted`: a target commit within the horizon whose message says `This reverts commit <sha>` for a commit of the run, or reverts the merge that landed it;
  - `ci`: `pass`, `fail`, `none` (no checks) or `unknown`. Only with `--ci gh` (or `outcomes.ci: gh` in the policy), from `gh api repos/{owner}/{repo}/commits/{sha}/check-runs` on the landing commit, for a GitHub remote. jig never installs `gh`; without it, `unknown` and a hint.
- **`final`:** true once the horizon has passed (or the run is `abandoned`). A final outcome is not computed again.

`added` of 0 makes `fixed_*` and `survival` missing, not 0.

## Storage and command

- `$JIG_HOME/runs/<run>/outcome.json`: the outcome, with `target`, `horizon`, `fix_window`, `evaluated_at` and `final`.
- ```
  jig outcomes [--project dir] [--target branch] [--horizon days] [--fix-window days] [--ci gh] [--json]
  ```
  It evaluates the project's organic runs that have no final outcome. It prints a table (run, date, first line of the task cut to 40 characters, setup, landed, added, fixed hand/jig, survival or `pending`, reverted, ci). Then, per setup (factory, variant, topology), the runs, the landed share, the median fixed share within the window and the median survival.
- `jig recommend` and `jig report --by-zone` refresh stale outcomes of the project first. That is git only; they never call `gh` unless the policy says `outcomes.ci: gh`.
- The policy may set defaults: `outcomes: {target, horizon_days, fix_window_days, ci: gh | none}`.

## Metrics

Added to the built-in metrics, per run. A metric is missing where it does not apply:
- `landed`: 1 for merged or squashed, 0 for abandoned, missing while pending;
- `fixed_frac`: (`fixed_hand` + `fixed_jig`) / `added`;
- `fixed_hand_frac`: `fixed_hand` / `added`;
- `survival`;
- `reverted`: 0 or 1;
- `ci_pass`: 1 for pass, 0 for fail, missing otherwise.

Objectives and policy zones can use them like any metric.

## Evidence for `jig recommend`

- **Organic evidence:** the project's organic runs (with or without a final outcome), next to the benchmark evidence. A setup is identified by factory path, variant and `bfp` (`fp` when `bfp` cannot be had: for an old run, compute it from its saved `factory.json` if possible).
- **Zone and kind:** from `run.start` when recorded. Otherwise the zone comes from the files the run changed (`run.end.changes`) under the current policy, and the kind comes from `profile` over the task text.
- **Excluded:** runs a person stepped into and harness failures, as for benchmark evidence.
- **The table** shows each setup's runs per source (`bench n · organic m`). A setup whose evidence is organic only is marked `observational`: the operators chose when to use it, so a difference is not a measured effect. This holds until runs are assigned at random (a later spec).
- When the ranked setups mix sources, a note says so. `pass` means the visible gates for an organic run and every gate for a benchmark run.

## Telemetry

An `outcome` span is appended to the telemetry file when a run's outcome is first computed and when it changes. Its fields: the run id, `landed`, `final`, `horizon_days`, `added`, `fixed_hand`, `fixed_jig`, `survival` (when known), `reverted`, `ci`. Only numbers, booleans, enums and the run id: no paths, no messages, no shas. Update `src/telemetry.ts`. jig-telemetry shares the contract and is changed by hand, not in this run.

## Limits (say them in the README)

- Survival counts any later change, including the next feature in the same code. It is a rough signal, compared between setups on similar tasks, not a defect count.
- Squash detection needs the whole change in one commit. A change split, edited or partly taken in a pull request reads as `abandoned`.
- Organic evidence is observational.

## Code

- **Pure, in the domain** (`src/outcome.ts`):
  - classifying `landed` from git facts;
  - attributing a later commit (`run`, `jig`, `hand`);
  - counting fixed and surviving lines from blame records;
  - revert detection from messages;
  - the CI conclusion from check runs;
  - `final`;
  - the metrics.
- **In the kernel** (`src/outcome-run.ts`): the git and `gh` calls, reading and writing `outcome.json`, the telemetry span.
- **In the adapter:** the `jig outcomes` command, and the refresh in `recommend` and `report`.
- README: a section "Outcomes of real work" after "Policy and recommendations".

## Tests

- **Unit:**
  - each `landed` case, including the fast-forward and merge-commit landing times;
  - attribution;
  - fixed and survival counts (an edited line, a deleted line, a deleted file, a line moved within its file);
  - reverts of a commit and of a merge;
  - CI conclusions;
  - `final`;
  - missing metrics for `added: 0` and pending runs.
- **Property:** `fixed_hand + fixed_jig ≤ added`; `survival` is in [0, 1] and absent before the horizon; a pending run has no `landed` metric.
- **Integration** (the fake agent, a repo made in the test, commit dates set with `GIT_COMMITTER_DATE`, `now` injected through `JIG_NOW`). Runs and what is done with them:
  - one merged as is;
  - one merged then hand-fixed (3 of its lines) the next day;
  - one reverted;
  - one squashed;
  - one abandoned;
  - one pending.

  `jig outcomes --json` reports each correctly. A fake `gh` on `PATH` gives a CI result. `jig recommend` shows the organic runs as evidence, marked observational. The telemetry span has no text.
- Keep `bun run verify` green.

Do not change anything in `bench/`.
