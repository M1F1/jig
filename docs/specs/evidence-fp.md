# Spec: evidence survives a change of the instruments (`bfp`)

Status: implemented. It builds on `docs/specs/recommend.md`.

Where the build differs from the text below, or settles what it leaves open:
- **A shadow check the agent can call stays in `bfp`.** A `role: shadow` slot with `visibility: agent` is a tool the agent sees, so it does not only measure. (A slot bound to `identity` is never such a tool.)
- "Shadow" is the role in effect: the slot's `role`, else its plugin's default. A judge's default is `shadow`, so a judge without a `role` is left out. A slot of an unknown plugin without a `role` stays.
- A slot group that held only removed slots goes out with them. The rule is `withoutShadow` in `src/fingerprint.ts`; `measured` in `src/policy.ts` decides whether a run counts.
- A state with a `bfp` map that lacks a variant compares `fp` for that variant. `--resume` and a running benchmark still refuse any change of `fp`, shadow checks included.
- The note counts the runs at the evidence level used, of ranked and refused setups, whose `fp` differs from the setup's current one.
- A run's `require` check borrows the evidence of the same behaviour under another name by `bfp` too.
- **Pooled metrics are not told apart.** A changed instrument may report a metric under the same name with another meaning (another rubric, another number of samples). The values are mixed, and an objective or constraint on such a metric reads both. The note is the only sign.
- Only a shadow judge and a shadow `protect_check` are left out of `escaped`, `defects`, recovery and first time right. The failures of any other shadow check count there, so those metrics too may differ between pooled runs.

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
