# Spec: factories from modules, with priorities and a lock (`compose`)

Status: implemented. It builds on `docs/specs/modules.md`. The ideas come from the NixOS module system and Nix flakes; jig needs no Nix.

Where the build differs from the text below, or settles what it leaves open:

**Imports and merging**
- Code: `src/flow/compose.ts` (pure: imports over a file reader, merging, origins), `src/flow/lock.ts` (pure), `src/flow/lock-run.ts` (kernel), `loadFactory` in `config.ts`. Factories without `imports` load and fingerprint as before.
- **Paths are rewritten, not kept.** After the merge a path a module wrote is relative to the root's directory (`review.md` in `modules/review.yaml` becomes `modules/review.md`). That is what makes the same flow in other files have the same `fp`. Only the settings that name files are rewritten: `prose` (stages and swarm roles), `plugin_dirs`, a slot's `params.rubric` and `params.files`, and the same in a variant's dotted overrides. Absolute paths, `~` and `{...}` placeholders stay. `mcp` commands, `workspace.link` and `swarm.file` are not rewritten (they are not relative to the factory file).
- Equal priority in the root and a module is a conflict like any other: the root says `!force` to override a module. `!default` is for modules that offer a fallback.
- A value and a map below it at one path is an error, unless the value has the better priority (`!force {..}` replaces a map). `!force` and `!default` before a scalar keep its YAML type (`!force 3` is a number). `{}` makes the map exist. YAML aliases work; merge keys (`<<`) are not resolved.
- Lists at the best priority are concatenated, in import order with the importing file last, without repeats. A scalar and a list at the same best priority are an error.
- `imports` leaves the merged result; a module's `version` follows the scalar rule.
- A schema error says `(from <file>)` only for a factory with imports (a single file's messages are unchanged); a value a variant sets is `(from variant exp/name)`.
- `factory.json` gets `sources: [{file, hash}]` (file relative to the root's directory, hash the first 12 hex digits of the text's sha256, sorted by file). Contract: `docs/CONTRACTS.md`.

**`jig flow explain`**
- The value is the resolved one (schema defaults and toolsets included), so a path no file defines shows its value with "no file defines it". `--variant` adds the variant's override as a definition with priority 0 that wins.
- A path above a definition lists every definition below it, each with its own path.

**`jig graph`**
- Each operation names the paths it touches (`touched` in `graph.ts`: `workflow.<stage>`, `workflow.<from>.next`, `slots.<g>.<n>`, `workflow.<stage>.gate`, or the dotted path). It is refused when an import defines one of them, or something above or below it, at priority 100 or better; a `!default` in an import does not stop it. `--force` writes the touched node as `!force` (a whole map for `stage add` and `edge set`). `show` and `validate` read the merged factory.

**The lock**
- The file is `<factory file>.lock` (`factory.yaml.lock`), JSON with sorted keys. Its hash in `run.start` is the first 12 hex digits of the file's sha256.
- `adapter` is `<bin> --version` of a host harness; `agent` is read only for harnesses that print it on the command line (`versionArgs`), otherwise it is `missing`, with a hint (ACP reports it only in a live session). Stages on a docker runner have no harness entry: their image digest pins them.
- `models` holds the configured model per stage and `reported: missing`: jig never opens a session to make a lock, so the id the harness reports is not pinned yet.
- `images` is the repo digest of a local image, else its id; `missing` when it is not local.
- The comparison reads the machine for the config at hand (the chosen variant). A locked harness, plugin, model or image the variant does not use is not a difference; one the lock lacks is. The jig version and the imported modules count both ways.
- `jig flow lock` on a factory that has a lock only compares (exit 1 on a difference); `--update` rewrites. `jig flow check` prints the differences and its exit status is unchanged. `jig flow run` and `jig lab experiment` print them and record `lock` and `lock_ok`; `--locked` also refuses a factory with no lock. `jig flow acp` and benchmarks do not compare.

## Why

A flow should be put together from parts. Examples: a review module, a security gate, the MCP servers of one project, a team's standard permissions. Today a factory is one file, and the only way to vary it is an experiment variant. And a flow run today may not be the flow run in a month: the harness, the adapter or the container image may have changed underneath it.

From NixOS: modules that import modules, merged by clear rules, with priorities instead of "the last file wins", and a way to ask where a value came from. From flakes: a lock file that pins what the config does not say.

## 1. Imports

```yaml
version: 1
imports:
  - ./modules/review.yaml
  - ../shared/permissions.yaml
workflow:
  implement: {harness: claude}
```

- A **module** is a YAML file with any subset of a factory's keys, plus its own `imports`. It has no `version` (or the same one).
- Paths in a module are relative to the module's own file: imports, `prose`, rubrics, plugin paths. This holds after merging.
- **Import order:** depth first, in the order listed. A file imported twice counts once. A cycle is an error that lists the cycle.
- The **root factory** is the file given on the command line. Experiments and their variants may sit in any module. They apply after the merge, as today.

## 2. Merge rules

Every definition has a priority, as in NixOS (a lower number wins):
- `!default <value>`: 1000;
- a plain value: 100;
- `!force <value>`: 50.

`!default` and `!force` are YAML tags.

- **Maps** merge key by key, recursively.
- **Scalars** (and maps marked as a whole with a tag): the definition with the best priority wins. Two definitions of the same path at the same best priority with different values are an error. The error names the path, both files and both values, as NixOS does. Equal values are not a conflict.
- **Lists** concatenate in import order, with the importing file last. Items equal to an earlier one are dropped. A list with `!force` replaces all others. A list with `!default` is used only when nothing else defines one.
- The merged result is validated by the factory schema, as a single file is today. A schema error names the file a bad value came from.

## 3. Where a value came from

```
jig flow explain <factory.yaml> <path> [--variant exp/name]
```

For example, `jig flow explain factory.yaml workflow.review.gate` prints the merged value. Then it prints each definition with its file, line and priority, and marks which one won (as `nixos-option` does).

`jig flow plan` lists the files a factory was built from.

## 4. Editing a composed factory

`jig graph` writes to the root factory only.
- When the changed path is defined in an import at the same or a better priority, the edit is refused. The refusal says where the path is defined.
- With `--force`, the edit is written to the root as `!force`.
- `jig graph show` and `jig flow plan` show the merged factory.

## 5. Fingerprints

`fp`, `bfp` and the topology id hash the merged factory, as today, with prose and rubrics by content. The same flow split into other files has the same `fp`. A run's `factory.json` is the merged factory. It also gets `sources`: the files, each with its content hash.

## 6. The lock: `jig.lock`

```
jig flow lock <factory.yaml> [--update]
```

This writes `<factory>.lock` next to the factory: what the config does not pin, as found on this machine.
- the jig version;
- per harness used, the adapter's version and the agent's version (as `jig check` reads them today);
- per stage, the model id the harness reports for the configured model, where it reports one;
- per plugin, its version and content hash;
- per imported module, its content hash;
- for the docker runner, the image's digest.

jig never installs or pulls anything to make a lock. What is missing is written as `missing`, with a hint.

**How it is used:**
- `jig check` and `jig run` compare the machine with the lock, when there is one, and print each difference.
- With `--locked`, `jig run` refuses to start when anything differs (as `cargo --locked` does).
- `run.start` in the live log gets `lock` (the lock file's hash) and `lock_ok` (true, false, or absent without a lock). Telemetry is unchanged.
- `--update` rewrites the lock from the machine.

## Code

- **Pure** (in the flow module): import resolution over a file reader, merging with priorities, conflict errors, the origins for `explain`, the lock comparison.
- **Kernel:** reading files and versions, writing the lock.
- **Adapter:** the commands.
- README: a section "Composing flows" with a review module example, and one on the lock.

## Tests

- **Unit:**
  - imports (relative paths, order, a file imported twice, a cycle);
  - each merge rule (maps, scalars, priorities, equal values, conflicts, list concatenation and dedupe, `!force` and `!default` lists);
  - prose paths relative to their module;
  - the origins `explain` reports;
  - lock comparison.
- **Property:**
  - merging is independent of how a factory is split into files, for configs with no conflicts;
  - a `!force` definition always wins over plain and `!default` ones.
- **Integration** (the fake agent):
  - a factory from three modules runs, and its `fp` equals the same config as one file;
  - `jig flow explain` names the right file;
  - `jig graph` refuses an edit of an imported value, and writes `!force` with `--force`;
  - `jig flow lock`, then a changed plugin: `jig run --locked` refuses, and `jig run` warns and records `lock_ok: false`.
- Keep `bun run verify` green.
