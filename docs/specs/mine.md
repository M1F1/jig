# Spec: benchmark tasks mined from git history (`jig bench mine`)

Status: implemented. It builds on `docs/specs/bench.md`. "First use" has not been run yet.

Where the build differs from the text below, or settles what it leaves open:
- **Code:** besides `src/mine.ts` and `src/bench-mine.ts`, the snapshots are in `src/snapshot.ts` (also used by `jig bench`).
- **Snapshots are not run in.** A run leaves its branches in the repo it ran in, so a reused one would show a later run the earlier answers. The cached snapshot is made once; every run (and every validation) gets its own clone of it, without a remote. A benchmark's clones stay in `$JIG_HOME/bench/<bench-id>/repos/`. The `workspace.link` paths are linked into the clone. The agent sees one commit; later stages also see the commits of earlier stages of the same run.
- The archive is of the base's **tree**, so `export-subst` cannot write commit data into files. `export-ignore` still applies. A snapshot removes history from the repo, not from the disk (a linked path leads to the original project).
- **A task's `base`** also works without `snapshot`. The benchmark's state keeps the resolved commit of every task. A suite without `snapshot` and own bases keeps its hash.
- **Validation** is the suite's own: the generated factory's hidden check, on a snapshot of the parent, fails with the tests laid over it, and passes after the solution patch is applied.
- **The solution is the whole commit,** tests included (fixed by hand after the first use): a commit that changes behaviour also updates the tests that pinned the old behaviour, and the suite's visible gates run those tests, so the source change alone failed them on 2 of jig's 5 reviewed tasks. Tests a commit deletes are therefore still there; a commit that only deletes tests is skipped. A check that cannot run (a timeout, a command that does not start) skips the commit.
- **`{files}`:** `--test-cmd` and the plugin's `cmd` take it for the laid-over files that look like tests (`*.test.*`, `*.spec.*`, `*_test.*`, `test_*.py`; all files when none does), as `./` paths. Helpers and fixtures are laid over but not named. With `{files}` in the command, a commit without such a file is skipped. `--test-cmd` is split on spaces and quotes, without a shell.
- **No report:** bun writes no JUnit report when a test file does not load, as when it imports a module the commit adds. `overlay-test` then reports one failed test, but only for exit code 1. So the default command is also the plugin's default.
- A file matching the test globs is a test even under the source globs. `**/` also matches no directory. Renames count as a delete and an add, also in the size limits.
- **Task text:** `auto` takes the first of run, spec and message with at least 40 characters after cleaning. Of several specs, the one with the most added lines; the commit's own before the merge's. A spec also loses its `Status:` line and its "Where the build differs" / "Deviations" part, which its implementer wrote. Trailers are the known keys anywhere, and a closing paragraph of trailer lines. Other edits an implementer made to a spec stay: the person who reads the tasks has to catch them.
- `--out` must be new or empty. Without any task no file is written and the exit code is 1. Commits after `--max` is reached are listed as skipped for that reason. `--split-holdout` defaults to 0.

## Why

Hand-written tasks are few, slow to make, and shaped by their author. A repo's history is full of real tasks, already solved. A commit that changes source code together with its tests is:
- a task (its message, or the spec or run that led to it);
- a starting point (its parent);
- a hidden grader (its tests);
- a reference solution (its source change).

This is how SWE-bench was built. With it, a suite reflects the work a team really does, on its own code. It can also grow with the repo.

## Command

```
jig bench mine <repo> --out <dir> [--range <a>..<b>] [--max n] [--test-globs g1,g2] [--src-globs g1,g2]
               [--test-cmd "<cmd>"] [--task-from auto|message|spec|run] [--split-holdout 0.3] [--seed n]
```

It writes a suite directory at `<dir>`:
- `suite.yaml`;
- `tasks/<id>.md`;
- `hidden/<id>/`, the commit's versions of its test files, at their repo paths;
- `solutions/<id>.patch`, the commit's non-test diff;
- `factory.yaml`, a starting factory with one implement stage and the hidden check below, which a person edits.

It prints a table of what it took, and why each other commit was skipped.

## Picking commits

A commit becomes a task when all of these hold:
1. It has one parent (not a merge). It changes at least one file matching `--src-globs` (default `src/**`) and at least one matching `--test-globs` (default `test/**`, `tests/**`, `**/*.test.*`, `**/test_*.py`).
2. The diff is at most 600 changed lines, and the test part at most 300.
3. It has a task text (see below) of at least 40 characters.
4. **It validates.** In a snapshot of the parent (see below):
   - with the commit's test files laid over it, the test command must **fail**;
   - with the full commit applied, it must **pass**.

   The test command is `--test-cmd`, default `bun test --reporter=junit --reporter-outfile={out}/junit.xml <the commit's test files>`. Run it with a timeout of 300 s. A commit whose tests already pass at the parent measures nothing, and is skipped.

- Candidates are taken newest first, up to `--max` (default 30) tasks.
- Task ids are `<short sha>-<slug of the subject>`, cut to 48 characters.
- `--split-holdout p` marks a seeded share of the tasks `split: holdout` (`docs/specs/eval-hygiene.md`). Until that spec is implemented, write the field as a YAML comment.

## Task text (`--task-from`)

| source | text |
|---|---|
| `message` | the commit's subject and body |
| `spec` | the commit, or the merge that brought it in, adds or changes a file under `docs/specs/` → that file's content at the commit |
| `run` | the subject matches `jig: implement (<run>)` and `$JIG_HOME/runs/<run>/live.ndjson` exists → the task of that run's `run.start` |
| `auto` (default) | `run`, else `spec`, else `message` |

The text must not give away the solution beyond what the original author had. Strip:
- diff-like lines (`+++`, `---`, `@@`);
- trailers (`Co-Authored-By:` and others).

## Snapshots: no future in the repo

An agent working at the parent commit of a repo that still holds the later commits could read the answer (`git log --all`, `git show`). So mined tasks never run on the original repo.

- `suite.yaml` gets `snapshot: true`, and each task gets a `base: <sha>` (the parent).
- **In the suite schema (`src/bench.ts`):**
  - tasks may have their own `base`;
  - with `snapshot: true`, `jig bench` runs each task on a snapshot. A snapshot is a fresh git repo with one commit: the tree of `base` (`git archive`), in `$JIG_HOME/bench/snapshots/<repo hash>-<sha>`. Make it once and reuse it.
  - The factory's `workspace.link` paths (such as `node_modules`) are linked into the snapshot from the original repo, as they are into a worktree.
  - The suite hash includes `snapshot` and each `base`.
- `--validate` also works on snapshots.

## The hidden check: tests laid over a copy

The mined hidden tests import the project by relative paths, so they have to run inside a copy of the project. Add a plugin, `overlay-test`:
- params: `files` (a directory whose tree is laid over the project) and `cmd` (the test command, with `{out}` for the JUnit report);
- it copies the stage worktree to a scratch directory under `{out}`. Symlinks stay symlinks, and `.git` is left out. It then copies `files` over it, replacing files of the same path, runs `cmd` there, and reports JUnit;
- the stage worktree is never changed. Hidden files never enter it.

Use it in the generated factory: `{plugin: overlay-test, visibility: hidden, params: {files: "{factory_dir}/hidden/{task_id}", cmd: [...]}}`.

## Code

- `src/mine.ts`, pure:
  - commit selection from parsed `git log --numstat` data;
  - task text cleaning;
  - the `run` / `spec` / `message` choice;
  - ids;
  - the seeded holdout split.
- The git and validation side goes in the kernel (a `bench-mine` module), with `Edge:` comments.
- `plugins/overlay-test/` holds `plugin.yaml` and its script.
- README: a subsection of "Benchmarks", "Tasks from history".

## Tests

- **Unit:**
  - commit selection on made-up numstat data (merges, no tests, too large, only tests);
  - task text cleaning;
  - the source choice;
  - id slugs;
  - the seeded split.
- **Property:** the split is deterministic for a seed, and its holdout share is within 1 task of `p`.
- **Integration:**
  - A small repo made in the test. It has three commits:
    - (a) source and a test that fails before the commit;
    - (b) source only;
    - (c) a test that already passes before.
  - `jig bench mine` takes only (a). Its `--validate` gives `ok`.
  - A run of the fake agent on the snapshot sees no later commits (`git log --all` in the worktree has one commit).
  - `overlay-test` leaves the worktree unchanged.
- Keep `bun run verify` green.

## First use

After it is merged, mine jig's own history:

```
jig bench mine . --out bench/jig-history --max 20 --task-from auto
```

Then a person reads the generated tasks and drops the unclear ones before using the suite. Commit the result separately from this change.
