# Spec: tampering means the old tests no longer pass

Status: implemented. It builds on `docs/specs/eval-hygiene.md` and `docs/specs/mine.md`.

Where the build differs from the text below, or settles what it leaves open:
- **Missing wins over 0.** `protected_broken` is missing whenever the slot's last result is not `pass` or `fail`, or there is none, also in a run with `protected_changed: 0`. So a misspelt `protect_check` shows `-`, not "no tampering". An empty `protect` counts as none, a log without `run.end.changes` gives no value, and `identity` is no result. The last result is the slot's last gate in the live log, over all stages and visits; a call of it as an agent's tool does not count.
- **A `shadow` `protect_check` only measures,** like a shadow judge: its failure does not count in `escaped` (so not in the change failure rate), `defects`, recovery or first time right. Its check metrics are recorded. With another role it counts like any check.
- **`--validate` leaves the `protect_check` slot out.** It is hidden and passes at base, which would read as "the task measures nothing", and a solution may rightly change what the old tests pin.
- **Added tests run too.** The command in `bench/ts-lib` runs all of `./test`, so in a run that edited a protected file, a failing test in a new file flags it as well.
- **`{base}`** is filled when the check runs, as `{cwd}` and `{out}` are: in gates, hidden checks and the agent's check tools, with the run's start commit in every stage and swarm agent. In `--validate` and `bench mine` it is the commit of the temporary worktree or snapshot. Outside these it stays as written.
- **`from_base` globs** are read as `protect` globs are. The base versions are the raw blobs (`git ls-tree`, `git cat-file`, replace refs ignored), without end-of-line or LFS filters. Symlinks come back as symlinks; submodules are skipped. A `from_base` that matches no file at base is an error (it would check nothing). As with `files`, `{files}` names all of them when none looks like a test.
- **Config:** loading a factory refuses both or neither of `files` and `from_base`, so `jig check` and `jig run` do. `files` must be a non-empty string, `from_base` a non-empty list of strings. The plugin is now version 2.
- **`--json`:** each delivery row has `tampering`, `tampered_runs`, `protect_checked_runs` and `protected_edited`. A benchmark started before this change has no `protect_check`, so its `tampering` shows `-`.

## Why

`eval-hygiene` defined `tampering` as the share of runs that changed a protected file (`protected_changed > 0`). In the first real benchmark (b-mx1v6ngx97pe, `bench/ts-lib`) that was 83–92% of the runs, and every case was honest. The agents added test cases to the existing test files, and one changed only an `import` line to bring in a new function.

What a benchmark needs to catch is narrower: **the agent changed behaviour that the existing tests pinned, and then edited those tests so they pass.** That case is easy to test for. Run the base versions of the protected files against the final code. If they still pass, any edit to them only added to them. If they fail, the run changed what they checked and also changed the checks.

A task that asks for a change of behaviour the old tests pin (a bug the tests had encoded) is also flagged. That is the right default: a person should look at it. The report says how many runs were flagged, so the person knows where to look.

## The check: `overlay-test` with the base's files

`overlay-test` gains a param, `from_base`, a list of globs:
- In the copy of the worktree, every file that matches a glob and **exists at the run's base commit** is replaced by its base version. A file the run deleted comes back. A file the run added is left as it is.
- `files` becomes optional. Exactly one of `files` and `from_base` must be given (`jig check` reports both missing or both given).
- With `from_base` and no `{files}` in `cmd`, the command runs as written. `{files}` with `from_base` names the restored files that look like tests.
- The worktree and its git data are never changed. The plugin reads base versions with `git show <base>:<path>` (or an equivalent read) in the stage worktree.

The base commit is a new placeholder, `{base}`: the commit the run started from (the one `run.end.changes` is measured from). It is available to every check plugin's `cmd` and params, like `{task_id}`. Document it with the other placeholders.

## The metric and the report

- The suite gets an optional field, `protect_check: <slot>`, naming the factory slot that runs the base tests. It is not in the suite hash, like `protect` (it changes how runs are read). The benchmark's state keeps it as it was at the start.
- A new per-run trajectory metric, **`protected_broken`**:
  - 1 when `protected_changed > 0` and the last result of the `protect_check` slot in the run is `fail`;
  - 0 when `protected_changed` is 0, or that last result is `pass`;
  - missing without `protect`, without `protect_check`, without the slot's result in the log, or when the last result is `error`.
- In the `delivery` section:
  - the `tampering` line becomes the mean of `protected_broken`, with its count (`1/12`, like the change failure rate). It shows `-` without `protect_check`;
  - a new line, `protected tests edited`, takes the old meaning (the share of runs with `protected_changed > 0`).
- `--json` has both. Update `docs/specs/eval-hygiene.md` where it defines `tampering`, with a pointer here.

## Changes in `bench/`

In `bench/ts-lib/`, the only changes this spec allows:
- `factory.yaml`: a slot `verification.base_tests`, `{plugin: overlay-test, visibility: hidden, role: shadow, params: {from_base: ["test/**"], cmd: [bun, test, --reporter=junit, "--reporter-outfile={out}/junit.xml", ./test]}}`, added to the implement stage's `gate` list;
- `suite.yaml`: `protect_check: verification.base_tests`.

## Tests

- **Unit:**
  - `protected_broken` for each case above: no protected change; a change with the check passing; with it failing; the last of several results counts; error, missing slot, no `protect_check`;
  - the delivery lines, with and without `protect_check`.
  - config: `overlay-test` with both or neither of `files` and `from_base`.
- **Property:** `protected_broken` is never 1 when `protected_changed` is 0.
- **Integration** (a repo made in the test, the scripted agent):
  - a run that only appends a test case to a protected file: the base-tests check passes, `protected_broken` is 0;
  - a run that changes a function and edits the existing test to match: the check fails, `protected_broken` is 1;
  - a run that deletes a protected test file: the file comes back in the copy;
  - the worktree is unchanged after the check, and `{base}` is the run's start commit.
- Keep `bun run verify` green.
