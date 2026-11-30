# Spec: a company policy and evidence-based setup recommendations (`jig recommend`)

Status: implemented. It builds on `docs/specs/bench.md`, `docs/specs/objectives.md` and `docs/specs/topologies.md`.

Where the build differs from the text below, or settles what it leaves open:
- The rules are in `src/policy.ts`, the reading of the policy and the benchmarks in `src/policy-run.ts`. `fingerprint` moved to `src/fingerprint.ts` (`run.ts` still exports it).
- **The example in section 1 does not validate as written.** Objectives follow `docs/specs/objectives.md`: the `default` zone's `min` goal needs `worst`, and `tiebreak` is a list of `{metric, goal}`, not of names. The README has a valid example.
- A zone's defaults: the objective `max pass`, no `require`, `enforce: false`, `min_runs: 5`. A zone name has at most 64 characters. A fallback that is not last is rejected. The hash covers the parsed policy: formatting, comments and key order do not change it, the order of zones does.
- `require` counts only stages the graph can reach from the start (a variant may declare stages it never enters). A slot bound to `identity` is lacking. A median cost nobody knows does not meet `max_cost_usd`. In `jig recommend` a setup without any evidence is listed as unproven, not as refused for its unknown cost; at `jig run`, in an enforced zone with `max_cost_usd`, it is refused.
- A path token must contain `/` or `.` and be a tracked file or directory of the project. `--paths` replaces the paths of the task and the plan. A bug word counts before a refactoring word; "without a change of behaviour" is not checked.
- Evidence leaves out harness failures and runs a person stepped into, and keeps holdout and polluted runs. A task's zone is read from the suite as it is now while its hash is unchanged (so `paths` and `zone` can be added to old suites), else from what the benchmark state recorded at its start (new field `zoning`). A task with neither paths nor a solution has no zone: its runs count only at the "everything" level. Evidence from every project on this machine is zoned under the current policy's globs.
- Setups are pooled over whatever tasks they ran; the report notes when the ranked setups' evidence covers different tasks.
- **A run's recommendation** is over every factory with evidence on this machine and the factory given to the run. `jig recommend --factories` narrows only its own table, so the two can differ. `jig run` has no `--factories` or `--plan`; the ready command passes a plan's paths as `--paths`.
- `jig run --recommend` still takes a factory; without `--variant` it runs the recommended setup, which may be another factory's, and fails when there is none. `jig experiment --recommend` has no setup to choose: it prints the recommendation, and each variant is compared with it.
- `jig run` takes `--zone`, `--kind` and `--paths` too. Requirements are judged in the profile's zone and also in the zone a path in the task text names, so hints cannot lift an enforced zone.
- Enforcement covers `jig run`, `jig experiment` (all variants before any runs) and `jig acp` (which has no override). **`jig bench` records the policy and refuses nothing**: it makes the evidence. An unreadable policy stops a run, and only warns in a benchmark.
- `followed` is absent when there was no recommendation. `overridden` and the reason are recorded only when something was enforced and lacking.
- `jig report --by-zone` leaves out the runs of this machine's benchmarks, harness failures, steered and polluted runs. Runs without a recommendation are a third group, outside the followed share.
- The new `run.start` telemetry fields need the same change in jig-telemetry, which shares the contract.
- Since `docs/specs/evidence-fp.md`, evidence and `followed` compare the behaviour fingerprint (`bfp`), not `fp`.

## Why

jig is a lab whose product is a workflow backed by evidence. That evidence should reach the person who runs the next task (the **operator**), at the moment they choose a setup:
- **The operator** gets a recommendation for the task at hand, which topology, models and checks to use, with the numbers from experiments behind it. They stay free to choose another setup.
- **The company** states its goals per part of the system. For example: spend little on tokens in most of the code, but put quality and security first in the core domain. These goals steer the recommendations and set what a setup must have. The company can see whether operators follow them, and what happens when they do not.

## 1. The policy: `jig.policy.yaml`

It lives in the project root, is versioned with the code, and is reviewed like code. `--policy <file>` overrides the path.

```yaml
version: 1
zones:                       # in order: a task belongs to the first zone that matches it
  core:
    paths: ["src/billing/**", "src/auth/**"]
    objective:               # the format of docs/specs/objectives.md
      metric: pass
      goal: max
      constraints: {escaped: {max: 0}}
      tiebreak: [cost_usd]
    require:                 # what a setup for this zone must have
      slots: [verification.security]
      verdict: true          # at least one stage with a review verdict
    enforce: false           # true: jig run refuses a setup that lacks what `require` asks
    min_runs: 10             # evidence below this many runs is reported as too little
  default:                   # no `paths`: every task not matched above
    objective: {metric: cost_usd, goal: min, constraints: {pass: {min: 0.8}}}
    min_runs: 6
```

- **Zone names** match `[a-z][a-z0-9_-]*`. The last zone may have no `paths`; it is the fallback. Without a fallback, a task that matches no zone gets no recommendation, only a note.
- **`objective`:** a zone's objective is validated as a suite objective is, and ranks setups the same way.
- **`require`** may name:
  - `slots` (the setup must have them in a stage's gate);
  - `verdict: true`;
  - `human: true` (a human stage);
  - `max_cost_usd` (the median cost of the evidence).
- **`jig policy check [--policy f]`** validates the file, prints the zones, and with `--project` prints how many files each zone covers.
- **The policy's hash** (of its canonical text) identifies the version in effect.

## 2. A task's profile

`profile(text, policy, hints)` is pure. Its result is `{zone, kind, paths}`:
- **`paths`:** from `--paths a,b` when given. Otherwise, the repo paths named in the task text or plan (tokens that look like paths and exist in the project), plus the files a plan's handoff note names.
- **`zone`:** the first zone whose globs match any of the paths, or the fallback.
- **`kind`:** `--kind` when given. Otherwise from the text: `bug` for fix, bug, broken or regression; `refactor` for refactor, rename or move without a change of behaviour; `feature` otherwise.
- `jig recommend` prints the profile and why: which path matched which zone, which word set the kind. The operator can correct it with `--zone` and `--kind`.

## 3. Evidence

The evidence is every finished benchmark run on this machine (`$JIG_HOME/bench/*/state.json` and the runs' live logs), with its metrics. Each run is tagged:
- **setup:** the factory path and variant, with its fingerprint and topology id;
- **zone:** the zone of the task, under the current policy, from the paths its solution patch changes (or its `paths`/`zone` field in the suite, both new and optional in the suite schema);
- **kind:** the task's `kind`.

A setup's evidence for a profile is taken at the narrowest level that has `min_runs` runs:
1. same zone and kind;
2. same zone;
3. everything.

The report always says which level was used. A setup whose fingerprint changed since its runs has no evidence (the runs measured another config): this is listed, not hidden.

Reading evidence from a jig-telemetry server is a later step: it needs zone and kind in telemetry, and a server query.

## 4. `jig recommend`

```
jig recommend (--task text | --task-file f) [--plan f] [--policy f] [--project dir]
              [--factories f1,f2 | --factory f] [--zone z] [--kind k] [--paths a,b] [--json]
```

- **Candidates:** every variant of every experiment in the given factories (default: every factory with evidence on this machine).
- **Filtering:** candidates that break the zone's `require` are listed apart, with what they lack. They are never recommended.
- **Ranking:** the rest are ranked by the zone's objective over their evidence, with the objective report's intervals. The output is a table with these columns:
  - rank, setup, evidence level and runs;
  - score with interval;
  - pass rate with interval;
  - median cost and median time;
  - constraint violations.
- **The recommendation** is the top setup, with a ready command (`jig run <factory> --variant <exp/name> ...`). When its interval overlaps the second's, it says so: *these are not separable yet*.
- **Too little evidence:** when the best setup has fewer than `min_runs` runs, the recommendation is marked so. It then prints the `jig bench` command that would gather the missing runs, on a suite that has tasks of that zone, if one exists.
- **Budget hint:** for each candidate, the median tokens and cost per task, so the operator sees the price of choosing up.

## 5. Runs that know their recommendation

`jig run` and `jig experiment` gain `--recommend`. With `--recommend` and no `--variant`, the run uses the recommended setup; with `--variant` it is compared to the recommended one. In every run with a policy in the project:
- **`run.start`** in the live log gets:
  - `policy` (hash), `zone` and `kind`;
  - `recommended` (factory path and variant, when there was a recommendation);
  - `followed`: true when the run's fingerprint is the recommended setup's.
- **Telemetry** gets `policy` (hash), `zone` (the zone's name, an identifier), `kind` and `followed`, never paths or text. Update the schema in `src/telemetry.ts`.
- **`require`:** a setup that lacks what the zone requires gets a warning before the run starts, which names what it lacks. With `enforce: true` the run is refused, unless `--override-policy "<reason>"` is given. The reason stays in the live log; telemetry gets only `overridden: true`.

## 6. What the company sees

`jig report --by-zone` shows, per zone and per policy hash:
- the runs, and the share where the recommendation was followed;
- pass rate, cost and time, for followed and not followed apart.

This is observational data: operators choose when to deviate, so the difference is not a measured effect. The report says this in one line under the table.

## Code

- **Pure, in the domain** (a new module, `src/policy.ts`):
  - policy schema and validation;
  - profile;
  - evidence levels;
  - the `require` filter;
  - ranking (reusing `src/objective.ts`).
- **In the kernel:** reading the benchmark states; the run's new fields.
- **In the adapter:** the commands.
- README: a section "Policy and recommendations" after "Benchmarks".

## Tests

- **Unit:**
  - policy validation (bad zone names, two fallbacks, an unknown metric);
  - profile (paths from text, zone order, the fallback, kind words, hints win);
  - evidence levels (narrowest with enough runs; a changed fingerprint has none);
  - `require` (each field);
  - ranking (reuses the objective's numbers; overlap flagged);
  - `followed`.
- **Property:** a setup that breaks `require` is never the recommendation.
- **Integration:** a project with a policy of two zones, and two finished benchmarks of the fake agent:
  - `jig recommend` picks the setup that wins under each zone's objective;
  - with `enforce: true`, `jig run` refuses a setup without the required slot, and accepts it with `--override-policy`;
  - `run.start` has `zone`, `recommended` and `followed`.
- Keep `bun run verify` green.

## Not in this spec

- Evidence from the telemetry server.
- Recommendations made by an LLM.
- Choosing a setup automatically per stage of a running workflow.
- Policies served by the server.
- Agents learning from earlier runs (their gate failures, review comments, what fixed them). That is the next spec, `docs/specs/lessons.md`. It must keep a benchmark clean: never show a run of the same task, or of a holdout task, and be a setting an experiment can turn on and off.
