# Spec: agents learn from earlier runs (`lessons`)

Status: implemented. It builds on `docs/specs/topologies.md`, `docs/specs/eval-hygiene.md` and `docs/specs/mine.md`. The experiment in `bench/` has not been run.

Where the build differs from the text below, or settles what it leaves open:
- **Code:** the rules, the lesson, similarity, rendering and the tools' answers are in `src/lessons.ts` (pure); reading the runs is in `src/lessons-run.ts`.
- **Additive records,** besides `origin`: `run.start` gets `bench` (the benchmark's id), `turn` gets `changes` (the files that turn changed, from the worktree, so shell edits count), the benchmark's state gets `started`, and a run writes its final diff to `diff.patch` next to its live log.
- **Older runs** have no `turn.changes`, so their lessons name no files after a failure. Their diff is read from their repo (down to the first commit the run did not make), if it is still there. Snapshot runs from before this change have no `origin`, so they are in no pool.
- **When the pool is chosen:** once, as the run starts. The pool (lessons and cut diffs) is written into each stage's directory, so the proxy reads nothing else, also in a container.
- **Rule 3** also excludes a run that started in the base commit's second or later. It trusts the committer date: after a rebase that gives the base a later date, the run that wrote the task's commit can pass it. It applies to snapshots only: a suite without `snapshot` has only rules 1, 2, 4 and 5.
- **Rule 4:** a holdout task is matched by its id or its text. A run that had not ended when the benchmark started is left out too, or it would join the pool between two cells. A benchmark from before `started` has an empty pool.
- **The status of a lesson** is the last visible block gate or review that failed and did not pass later; else `did not pass: <status>` for `stopped`, harness failures, `error`, `fail_require`, `fail_human`, `fail_agent` and `fail_merge`; else `passed`. So a run that only a hidden check or a judge failed reads as passed.
- **Also left out of a lesson:** shadow checks (their feedback never reaches an agent). Gate failures are those with status `fail`.
- **Similarity:** both overlaps are Jaccard. A path in a task text needs a `/`. The three most similar runs are shown even when their score is 0.
- **Search** matches whole words of the task text and parts of changed paths; runs with more matched words come first, then newer ones. A `limit` above 20 is refused.
- **The prompt section** follows the task (before the handoff and a person's notes). Each task is cut to 20 lines there (`history__run` has all of it), and the 12 KB are shared, so a long lesson does not push the others out. An empty pool adds no section.
- **Visits:** every new session's first prompt gets the section; a resumed visit does not (its `lessons` event shows no runs). Swarm agents get what their swarm stage says, chosen by the run's task. `jig check` refuses `lessons` on human and identity stages.
- **Context guard:** a visit that was shown runs gets no verdict and is no sample, as its starting context depends on the pool.
- **Telemetry** has one `lessons` span per visit: `mode`, `pool`, `shown`, `history_calls`.
- **Metrics:** `lessons_pool` is the pool's size, `lessons_shown` the distinct runs shown in the run, `history_calls` every `history__*` call, refused ones too. All are 0 with lessons off.

## Why

Every run leaves a full record in its local live log:
- the task;
- which gates failed, with what feedback;
- what the reviewer asked for;
- what a person said when they stepped in;
- the change that finally passed.

An agent starting a similar task could use this: where the project's checks usually bite, which conventions reviewers enforce, how a similar change was done. Whether that helps, and where, is a question for the lab. So it is a stage setting that an experiment turns on and off.

There is one danger: in a benchmark, a past run can hold the answer, either a run of the same task or the run that wrote the commit a mined task came from. A lesson pool that is not clean makes the benchmark worthless, so the exclusion rules below are the core of this spec.

## Config

A stage field, `lessons: off | tools | prompt`, default `off`:
- **`tools`:** the proxy exposes three jig tools:
  - `history__search({query, limit?})`: earlier runs that match words of the query in their task text or the paths they changed. Each result gives the run id, the first line of the task, status, the stages and the files changed. At most `limit` results (default 5, at most 20);
  - `history__run({run})`: the lesson of one run (below);
  - `history__diff({run})`: the run's final diff, cut at 50 KB with a note.
- **`prompt`:** the stage's first prompt gets a section, `## Lessons from earlier runs`, with the lessons of the 3 most similar runs, cut at 12 KB in total. It also gets the tools.
- `lessons` is part of the fingerprint, not of the topology id: it changes what a stage knows, not how stages connect.

## A lesson

`lessonOf(events)` is pure, over a run's live events. It holds only what the agents of that run could see:
- the task text;
- the final status as the agents saw it: passed, or which visible gate or verdict failed last. Hidden checks and judges never appear, neither their results nor their slot names;
- each visible gate failure: the slot, and the first 20 lines of its feedback, as the agent got it. After it, the files changed in the next round (names and line counts);
- review verdicts: approve or reject, the summary and the comments;
- a person's messages (steers, answers to human stages);
- handoff notes;
- the files changed by the run, with line counts.

## Similarity

`similar(task, candidates)` is pure. It scores each candidate by:
- word overlap (Jaccard over lowercased words of 3 or more letters, stop words removed) between the task texts;
- plus 2 × the overlap of the repo paths each names (the paths in the task text, and the candidate's changed files).

Ties go to the newer run. This is deliberately simple. A better ranker is a later experiment.

## The pool, and what is never in it

The pool is the runs in `$JIG_HOME/runs` of the same project. For a run on a snapshot, the project is the original repo: `run.start` gets `origin` (the real path of the repo the snapshot came from; additive). Never in the pool:
1. the run itself;
2. runs with the same `task_id`, or the same task text after the interface section (`docs/specs/mine-interface.md`) is removed;
3. **on a snapshot:** runs that started after the base commit's committer date. Nothing from the task's future, the run that wrote the commit included;
4. **in a benchmark:**
   - runs of any task that is `holdout` in the suite;
   - runs of the same benchmark;
   - runs that started after the benchmark started. The pool is frozen at the start, so every variant and repeat sees the same one;
5. runs whose live log has no `run.end`.

The rules are a pure function, `poolFilter(run, candidate, context)`, with the context built in the kernel.

## Records

- **Live log:** a `lessons` event per stage visit with lessons on: mode, pool size, and the run ids shown in the prompt. The tool calls are logged like other jig tools.
- **Telemetry:** the mode, the pool size, how many runs were shown, and the count of `history__*` calls. No ids of the runs shown, no text.
- **Metrics:** `lessons_pool`, `lessons_shown`, `history_calls`.

## The experiment in `bench/`

In `bench/jig-history/factory.yaml`, an experiment `lessons` (repeats 1), with variants:
- `off`: as today;
- `tools`: `workflow.implement.lessons: tools`;
- `prompt`: `workflow.implement.lessons: prompt`.

This is the only change this spec allows in `bench/`. Do not run it.

The jig-history tasks are a strict test of rule 3: jig's own dogfood runs that wrote those commits are in `$JIG_HOME/runs`. An integration test must show that the run behind a mined commit is excluded.

## Tests

- **Unit:**
  - `lessonOf` leaves out hidden checks and judges (results and slot names);
  - similarity (words, paths, ties);
  - every rule of `poolFilter`;
  - prompt rendering and its cut;
  - the `history__*` argument validation.
- **Property:** for any run and pool, nothing that passes `poolFilter` has the run's task id, started after a snapshot's base date, or belongs to a holdout task.
- **Integration** (the fake agent, a repo made in the test):
  - three earlier runs, one of them of the same task. A run with `lessons: prompt` gets the other two in its prompt, not the same task's;
  - a snapshot task whose source commit was written by an earlier run: that run is excluded;
  - a benchmark where a later cell does not see earlier cells of the same benchmark;
  - the tools return a lesson and a diff, and the telemetry has no text.
- Keep `bun run verify` green.
