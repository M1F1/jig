# Spec: review verdicts, handoff notes and session policy (topologies to compare)

Status: implemented. It builds on `docs/specs/bench.md` and `docs/specs/judge.md`.

Deviations and choices made in the implementation:
- **Status order.** After the gates: no valid verdict (`fail_require`), then a rejection (`fail_review`), then the hidden checks (`fail_hidden`), then required tools. A hidden check cannot be approved away, and it never changes where a rejection or a missing verdict leads: the agents do not see it, so it must not steer them.
- **The verdict and the note** are passed on, and recorded, also when the stage's gates failed; not after a harness failure or a stop. The verdict is the last valid call of the last round; the note is the last of the whole visit. An invalid call does not undo an earlier valid one.
- **What passes on.** A stage's first prompt gets only what the incoming edge brings. A fresh second visit of `implement` therefore gets the review, and not the plan's note again (a resumed one remembers it). Human and identity stages pass on what they received.
- **`handoff`** is also refused on human and identity stages. On a swarm stage each agent may leave a note; they go to the stage after the swarm, before the merge report. `identity` with `session: resume` is allowed and ignored.
- **A resumed visit** has the previous visit's directory and a branch of its own (`jig/<run>/<stage>.<visit>`), so an earlier visit's `worktree` in `run.json` now holds the later commit. Its prompt has no stage prose, permission rules or task. Rounds and tool budgets count per visit.
- **The session is kept** only when the visit did not end in a harness failure or a stop, `max_visits` is not reached and the next stage is not `end`. A kept session stays open, idle, while later stages run. A visit that cannot keep its session (no more visits, a failure, a stop) closes it before its hidden checks, as before; one that may still keep it learns where the graph goes only after them, so its session is open during them.
- **Falling back.** A session cannot continue when its process has ended, its worktree cannot be checked out, or its first prompt fails with an error before any update or permission request. So a resumed visit's `stage.start` is written only once the session has taken the prompt: there is one per visit. No current runner is unable to keep a session.
- **Cost and context.** Harnesses report cost per session, so a resumed chain of visits counts once (its last report). A resumed visit gets no context-guard verdict and is no sample for it.
- **`session`** on `stage.start` is set for agent stages (swarm agents included), not for human, identity and swarm nodes.
- **In `bench/jig-history`** `pir` and `pir-resume` run the hidden check `verification.acceptance` on `review`, not on `implement`, so that its result cannot keep a review from happening. A run that ends at `implement` with `fail_gate` therefore has no hidden-check metrics. `review` has `max_visits: 2`, or the second implementation could not be reviewed. The reviewer may run the test commands and read-only git (`git log`, `git diff`, `git show`, `git status`), and its prose tells it to diff against the snapshot commit (added by hand after review: without a diff it had to find the change by reading the code).

## Why

jig's goal is a lab whose product is a workflow with experimental evidence behind it: for a kind of work in a part of a system, the flow shown to work best there. Until now every experiment varied one stage (the model). Flows such as plan → implement → review cannot be compared well today:
- **A review stage has no verdict.** It can only fail a gate (`examples/python` checks a `REVIEW.md` file), and what it found reaches the next stage only as files in a commit.
- **A stage cannot hand a note to the next one.** A plan has to be committed as a file, and then it is part of the change being measured.
- **Context is always fresh.** A stage that is sent back starts a new session. Keeping the session, with what the agent already learned, is the other choice, and it is a variable the lab should measure, not a fixed policy.

This spec adds these three things as stage config, records them, and adds an experiment that compares topologies on `bench/jig-history`.

## 1. Verdicts: `verdict: true`

A stage with `verdict: true` gets one more jig tool, `review__verdict`. It is served by the proxy like `judge__score`, with arguments:

```json
{"approve": false, "comments": [{"file": "src/x.ts", "line": 12, "text": "..."}], "summary": "..."}
```

`file`, `line` and `summary` are optional. `comments` may be empty only when `approve` is true.

- **The last valid call** in the stage's last round is the verdict. A call with bad arguments returns an MCP error that says what is wrong.
- **The stage's status,** after its gates (gates still come first: a review stage can run tests):
  - `approve: true` gives `pass`;
  - `approve: false` gives a new status, `fail_review`, which `next` can route like the others (`next: {pass: end, fail_review: implement}`);
  - no valid call gives `fail_require`, as for a required tool that was not called.
- **The comments go to the stage the edge leads to,** in its first prompt, after the task:
  - the heading is `## Review from <stage> (visit <n>)`;
  - then the summary, and the comments as a list (`file:line: text`).

  They go to any next stage, not only on `fail_review`. An approving review's comments reach a later stage too.
- **The live log** gets a new event, `verdict`, with stage, visit, approve, summary and comments (`docs/LIVE.md`, additive v1). Telemetry gets `approve` and the count of comments on a `verdict` span: numbers and a boolean, no text.
- `jig watch` and `jig ui` show the event: a line with ✓ or ✗ and the count, and the comments on the UI's run page.
- `jig check` refuses `verdict: true` on a human stage, a swarm stage or an identity stage.

## 2. Handoff notes: `handoff: true`

A stage with `handoff: true` gets a jig tool, `handoff__note`, with arguments `{text}` (at most 20 KB).

- **The last call wins.** The note goes into the next stage's first prompt as `## Notes from <stage>`, before any review comments.
- **The note is not a file:** it never enters the worktree or the commit, so the change being measured stays the agent's code.
- The live log gets a `handoff` event (stage, visit, text). Telemetry gets only its length in bytes.
- A swarm's own merge report, which is already passed on, stays as it is. A stage that has both puts its note first.

## 3. Session policy: `session: fresh | resume`

This is a stage field, default `fresh` (today's behaviour). It matters only for a stage's second and later visits.

- **`fresh`:** a new ACP session, which sees the task, the notes and the review comments.
- **`resume`:** the stage's previous session continues:
  - jig keeps that visit's agent process and session open when the stage ends, while the run may still come back to it (`max_visits` not reached), and closes it at the run's end;
  - on the next visit, the worktree is the same directory, checked out at the commit the incoming edge brings (the stage's own previous commit plus what later stages committed);
  - the agent gets one new prompt with the notes and the review comments, plus a line saying which files changed since its last turn, if any. The task is not repeated.
- **Falling back:** if the session cannot continue (the process ended, the harness refused, a runner that cannot keep it), jig starts a fresh session as for `fresh`. It records this as `session: "fresh_fallback"` on the visit's `stage.start` live event. The stage's `stage.start` event and telemetry span get `session: "fresh" | "resumed" | "fresh_fallback"` in every case.
- `resume` on a swarm stage, a human stage or a judge is refused by `jig check`.

## Topology and fingerprint

`verdict`, `handoff` and `session` are part of the topology id: they change how stages connect, not what is bound to them. So is a routed `fail_review`, as with other later statuses: existing topology ids stay the same.

`jig graph` needs no new operations (`set` covers the fields). Document the three fields in the README, in the factory reference, with the plan → implement → review example below.

## Metrics

- `review_rejections`: the number of `fail_review` verdicts in the run;
- `review_comments`: the number of comments over all verdicts;
- `resumed_visits`: the number of visits that continued a session.

Add them to the built-in metrics. In the report's `delivery` section, add `approved at first review`: the share of runs with a verdict whose first verdict approved.

## The experiment in `bench/`

In `bench/jig-history/factory.yaml`, add an experiment `topology` (repeats 1). It has three variants over the current single stage, all with Sonnet:
- `single`: as today;
- `pir`: plan → implement → review, every visit fresh:
  - `plan`: read and search only, `handoff: true`. Its prompt asks for a plan of the change (files, functions, tests), given as a handoff note;
  - `implement`: as today, `max_visits: 2`;
  - `review`: read, search, and `execute` for the test commands only, `verdict: true`, with the unit tests as its gate. Its prompt asks to check the change against the task, run the tests, and approve or list what must change. Routing: `next: {pass: end, fail_review: implement}`;
- `pir-resume`: as `pir`, with `implement.session: resume`.

The variant overrides set `start` and each stage's `next` explicitly, so declaration order does not matter. Prose for plan and review goes in `bench/jig-history/prose/`. These are the only changes this spec allows in `bench/`. Do not run the benchmark: `jig bench ... --plan` and `jig check` for each variant are enough.

## Code

- **Pure, in the domain:** the parsing and validation of the verdict and the note, rendering them into a prompt, the status rule, and the metrics.
- **In the kernel:** the proxy tools, and keeping a session open across visits in the run walk (`src/run.ts`, `src/session.ts`).
- The fake agent (`test/fake-agent.ts`) gets markers that make it call `review__verdict` and `handoff__note` with given arguments.

## Tests

- **Unit:**
  - verdict argument validation;
  - the status rule (approve, reject, none, gates failing first);
  - prompt rendering of notes and comments;
  - metrics and the delivery line;
  - the topology id changes with each field, and stays the same for a factory without them.
- **Property:** a stage without `verdict` never ends in `fail_review`.
- **Integration** (the fake agent, a repo made in the test):
  - plan → implement → review, where review rejects once and approves the second time. The note reaches implement's prompt. The comments reach implement's second visit. The run passes with `review_rejections: 1`;
  - `resume`: the second visit of implement uses the same agent process and session (the fake agent reports its session id and the count of prompts it has seen). `stage.start` says `resumed`;
  - a fallback: the agent process dies after the first visit, and the second visit starts fresh with `fresh_fallback`.
- Keep `bun run verify` green.
