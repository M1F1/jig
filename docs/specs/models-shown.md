# Spec: every run shows the models it used (`models-shown`)

Status: implemented. It builds on `docs/specs/live-usage.md`.

Where the build differs from the text below, or settles what it leaves open:
- **Placement:** the pure function is `packages/contracts/models.ts` (`modelsOf`, `runModels`, formatting); the UI serves it with the other shared contracts. A judge sample's `judgeModel` is in `src/flow/judge.ts`.
- **Stats:** `StageStats.model` stays the configured model; the reported ids are the new `reported: [{id, updates}]`. `jig stats` shows `claude-sonnet-5-5 (sonnet)`; `--json` has both.
- **Judge:** the `judge` live event gained `model` (the id the judge reported most, else the configured one) and `model_configured`. A sample that failed has no event, so no model.
- **`run.end.models`** is a list of ids: the reported ones, then those only configured (an agent or judge that reported none). The mark "configured" is therefore in the summary (`RunSummary.models`, `{id, configured?}`) and in `jig trace runs` (`configured:sonnet`), not in the record.
- **`jig trace runs`** reads telemetry, which has no `agent` events: per stage it shows `stage.end.models`, else the configured `stage.start.model` (marked); the header merges the stages'. Judge models are not in telemetry, so not in this line. Runs recorded before this change show only the configured model there.
- **`jig watch`:** the stage start line names the configured model; a terminal cannot rewrite it, so the first report of each new id prints a line `◈ model claude-sonnet-5-5 (sonnet)` (at every level but `raw`). There is no run header line with models; `run.end` lists them.
- **`jig flow run`:** the stage line is printed when the stage starts, so the models are appended at its end (`implement (claude) ... pass rounds=1 ... models=claude-sonnet-5-5`), not inside the parentheses. Only reported ids appear.
- **UI:** the run list has a `models` column; the model filter matches configured and reported ids; the run page has a "Models" section (per agent, per judge sample) and a `models` chip; compare shows the models.
- **Telemetry:** `stage.end.models` is in the local schema (`packages/contracts/telemetry.ts`) and emitted; jig-telemetry itself is still to be changed by hand.
- **Tests:** the fake agent has `MODEL_REPORT=<id>`, `MODEL_REPORT_THEN=<id>` and (as a judge) `JUDGE_MODEL=<id>`.

## Why

A person wants to see, for every run, which models did the work. Today:
- `stage.start` records the configured model (`model: "sonnet"`, `model_name: "Sonnet 5.5"`), and the UI's run list shows it on the stage chips;
- the model the harness actually ran is reported as the run goes (Claude Code's `usage_update` has `_meta["_claude/model"]: "claude-sonnet-5-5"`), but nothing shows it;
- `jig trace runs` (`jig report`) and `jig watch` show no model at all;
- the models of a judge and of swarm agents are not listed with the run.

## What a run's models are

A pure function over a run's live events returns, per agent (a stage visit, or a swarm agent):
- `configured`: the `model` and `model_name` of `stage.start`, as today;
- `reported`: the distinct model ids the harness reported for that agent (`_claude/model` for Claude), in order of first use, with how many updates named each.

Each judge sample adds its model as the judge reports it, or the configured one.

The run's models are the distinct reported ids over all its agents and judges. Where an agent reported none, its configured model is used, marked as configured.

A reported model that differs from the configured one's usual id is shown, not hidden. An alias may resolve to a new model after an update.

## Where they show

- **`jig trace runs` / `jig report`:** a `models` field in each run's header line (`models=claude-sonnet-5-5`), and per stage line.
- **`jig stats`:** the `model` column shows the reported id, and the configured alias when it differs (`claude-sonnet-5-5 (sonnet)`). `--json` has both.
- **`jig watch`:** the header and each stage's start line name the model, updated when the first report arrives.
- **UI:**
  - the run list has a models column;
  - its model filter matches configured and reported ids;
  - the run page lists the models per agent and judge.
- **`jig flow run`** prints the models of each stage at its end (`implement (claude, claude-sonnet-5-5) ... pass`).

## Records

- `stage.end` gets `models` (the reported ids of that visit, additive).
- `run.end` gets `models` (the run's).
- Telemetry: `stage.end` gets `models` as a list of identifiers. jig-telemetry is changed by hand, not in this run.
- Runs recorded earlier compute the same from their `agent` events.

## Tests

- **Unit:**
  - the function over events: configured only, reported only, an alias resolving to an id, two models in one visit, a swarm, a judge;
  - the formatting in report, stats and watch.
- **Integration:** the fake agent gets a marker that reports a model id in `usage_update` meta. A run shows it in `jig trace runs`, `jig stats --json`, `run.end` and the UI's run summary.
- Keep `bun run verify` green.
