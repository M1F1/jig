# Spec: a cleaner scan, from the first real onboard (`context-tuning`)

Status: draft. It changes `docs/specs/context.md` (implemented).

## Why

The first real onboard was a system of three Python repos: a CLI, its telemetry server, and a second clone of the server. The scan ran in under a second and found the commands and the drifted shared files well. Five things made it less useful.

1. **A clone with no `origin` is not seen as a clone.** The second clone has only a remote named `upstream`. The map shows no remote for it and no "same origin" relation, so its 11 drifted files were listed as a "shared directory", which is the wrong story.
2. **Co-change is mostly release bookkeeping.** Of the 50 pairs, the top ones were `CHANGELOG.md`, `.release-please-manifest.json`, `pyproject.toml` and the package's `__init__.py` (a version bump), then planning docs changed with each other. The one real code coupling (two UI modules) was near the end.
3. **Hotspots are mostly docs and release files.**
4. **Markers are mostly prose.** A "do not" in a docstring that explains a design is not a warning. Of 15 markers in the CLI, one was a `NOTE`; the rest were sentences from docstrings, some starting with a stray `:`. The servers had none.
5. **Commands are misclassified by a word.** `make manual-test-setup` counted as a `test` command and `make clean` as `build`.

## Changes

### Remotes
- A repo's remote is `origin` if it exists, else the first remote by name. The map names which one (`remote: github.com/o/r (upstream)`).
- "Same origin" compares every remote's host and path between two repos, not only `origin`.
- When two repos are clones of one remote, the shared-directory comparison between them is replaced by one relation: same origin, ahead and behind, and the files that differ between their `HEAD`s (up to 10 named, with the count).

### Release and generated files
A file is **bookkeeping** when it matches one of:
- changelogs (`CHANGELOG*`, `HISTORY*`, `NEWS*`);
- release tool state (`.release-please-manifest.json`, `release-please-config.json`, `.changeset/*`, `.bumpversion.cfg`);
- lock files (`*.lock`, `package-lock.json`, `bun.lock*`, `pnpm-lock.yaml`, `poetry.lock`, `uv.lock`, `Cargo.lock`, `go.sum`);
- generated and vendored files (`dist/`, `build/`, `vendor/`, `node_modules/`, a first line naming it generated).

A commit is a **release commit** when its subject matches a release (`chore(release)`, `chore(main): release`, `release v1.2.3`, `bump version`), or it only changes bookkeeping files and version strings in manifests.

- **Hotspots** have two lists, code and docs, each the top 20. A doc is as in `context.md` (`.md`, `.rst`, ...). Bookkeeping files and release commits are left out of both.
- **Co-change** counts only pairs where at least one file is code (not a doc, not bookkeeping), and leaves out release commits. Pairs of two docs go to a separate short list (top 10), named "docs changed together".
- The map's activity line says how many commits were release commits.

### Markers
- A marker is a comment that starts with a tag word, after the comment syntax and spaces: `NOTE`, `HACK`, `FIXME`, `TODO`, `XXX`, `WARNING`, `IMPORTANT`, `WHY`, `SAFETY`, `INVARIANT`, with an optional `(name)` and `:`.
- Python docstrings and other string literals are not comments. A docstring paragraph counts only when it starts with a tag word.
- A "do not" warning counts only as a comment line that starts with `Do not`, `Don't`, `Never` or `Must not` and is not inside a docstring.
- The text is the comment without its syntax and leading punctuation.
- When a repo has fewer than 5 markers, `INSIGHTS.md` says so in one line, so a person knows the scan looked.

### Commands
- A Makefile target, script or recipe is classified by its whole name split on `-`, `_` and `:`, and the first part decides. `test`, `unit`, `pytest` and `check-tests` are `test`; `manual-test-setup` is `other`.
- `clean`, `distclean` and `reset` are `other`, never `build`.
- When a Makefile target's recipe runs one known tool (`ruff check`, `mypy`, `pytest`, `tach check`, `tsc`, `eslint`, `biome`...), the tool decides the kind, before the name.

### Smaller
- "1 people" reads "1 person".
- A heading with no entries under it (for example "Hotspots" for a repo with too short a history) says why in one line instead of being empty.

## Tests

- **Unit:**
  - remote choice with only `upstream`, and same-origin across differently named remotes;
  - bookkeeping files and release commits (a release-please bump, a lock-only commit, a normal commit that also touches the changelog);
  - hotspots and co-change without them;
  - markers in Python: a tagged comment, a tagged docstring, a docstring with "do not" in prose (not a marker), a `# Do not` comment (a marker), a stray `:`;
  - the classification examples above.
- **Integration:** extend the onboard test: one repo's clone has only `upstream`, and its history has release commits that touch a changelog and a version. The map shows same origin, the co-change has no changelog pair, and hotspots list the code file first.
- Keep `bun run verify` green.
