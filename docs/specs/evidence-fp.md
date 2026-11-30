# Spec: evidence survives a change of the instruments (`bfp`)

Status: draft. It builds on `docs/specs/recommend.md`.

## Why

`jig recommend` counts a setup's benchmark runs only while the setup's fingerprint (`fp`) is unchanged. That is right for anything the agent sees or that decides a pass. But the fingerprint also covers checks that only measure (`role: shadow`: a judge, the base-tests check). So changing an instrument throws away all the evidence. After the ts-lib judge went from 3 samples to 1, all 15 ts-lib runs were listed as "changed since its 15 run(s)".

## The behaviour fingerprint

`bfp` is the fingerprint of the config with every `role: shadow` slot removed: from `slots`, and from every stage's `gate` list (and from swarm roles' `gate` lists). Their plugins and rubrics go out with them. Everything else is as in `fp`.

- A config without shadow slots has `bfp` equal to `fp`: the same function, so it is the same hash.
- `jig plan` prints `bfp` beside `fp` when they differ.

## Where it is used

- **A benchmark's state** records `bfp` per variant beside `fp`, for benchmarks started from now on.
- **Evidence** (`src/policy-run.ts`): a run counts for a setup when its benchmark's `bfp` for that variant equals the setup's current `bfp`. A state without `bfp` falls back to comparing `fp`, as today.
- **The notes** of a recommendation say when evidence was counted across a changed instrument: `<setup>: n run(s) measured with other shadow checks; their metrics from those checks may be missing`. Metrics of a shadow check that runs did not have are missing for those runs, not 0. That is how objectives already treat a missing metric.
- **`followed`** in a run compares `bfp`, so a run whose only change is a shadow check still counts as following.
- Telemetry is unchanged: `fp` stays what variants are compared by.

## Not changed

The jig version stays part of both hashes. A new jig version may change how an agent is driven, so it is a new setup.

## Tests

- **Unit:**
  - `bfp` equals `fp` without shadow slots;
  - `bfp` ignores a shadow slot's params, its rubric, and its place in a gate list;
  - `bfp` changes with a non-shadow slot, and when a slot's role changes from shadow to block;
  - evidence with and without `bfp` in the state;
  - `followed` compares `bfp`.
- **Integration:** a benchmark of the fake agent, then a change to a shadow slot's params. `jig recommend` still counts its runs, with the note.
- Keep `bun run verify` green.
