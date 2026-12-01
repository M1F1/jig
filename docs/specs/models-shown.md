# Spec: every run shows the models it used (`models-shown`)

Status: draft. It builds on `docs/specs/live-usage.md`.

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
