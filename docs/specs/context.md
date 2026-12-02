# Spec: onboarding to a project, part 1: the context workspace and the scan (`context`)

Status: implemented. It builds on `docs/specs/modules.md` and `docs/specs/compose.md`. Part 2, a wiki the agents write and keep fresh, is `docs/specs/context-wiki.md` (later).

Where the build differs from the text below, or settles what it leaves open:

**Commands and flow**
- The `context` namespace maps to internal names (`context-onboard`, `-refresh`, `-show`, `-list`, `-mcp`): these commands have no older name, and `jig show` is taken. `jig context` alone prints the help (it printed "comes next" before).
- `context: <name>` is a field of a stage and of the factory. The factory's reaches every stage that has an agent (a swarm's agents included); on a `human` or `identity` stage, an explicit `context` is a config error. It is part of `fp` (the config is hashed) and not of `topo`. For a stage with `context`, `mcp:` may name a server of `project.yaml` that `mcp:` of the factory does not define.
- The workspace's commit is `context_commit` in the **live** `run.start` (local), not in telemetry: telemetry has no context identifier. With several projects in one factory, it is the first stage's. The tool calls are in telemetry like any other tool call (server `context`, numbers only), which is what `context_calls` counts.
- At a stage's start, jig copies the workspace into `context.json` in the stage's directory; the proxy serves the `context__*` tools from the copy (so that it works in a container, and a `refresh` during a run changes nothing under it). The prompt section is read from `MAP.md` at the same time: `## Project context`, one line naming the project, the first 40 lines, a pointer to `context__overview` if the map goes on, and a line naming the four tools.
- `jig context mcp` is a small server of its own (`src/context/mcp-run.ts`), not the proxy's code: the proxy's MCP serving is part of `startProxy` and tied to its upstreams. The tools there are named `context_overview` (and so on); in a flow, `context__overview`. It reads the workspace on every call, so a `refresh` shows at once.
- `jig flow check`: without `--static`, a server of the project that the stage does not allow is started and must list tools; the ones the stage allows are checked through the proxy like the factory's own upstreams. Their `env` names become `ref:env:NAME` upstream variables, read from your environment by the proxy. With `--static`: the workspace exists and has a scan; commands and variable names as for any upstream.
- `flow init --from-context`: the gates are `quality.lint`, `.typecheck`, `.arch`, `.test` (plugin `command`, `visibility: agent`, the command as an argument list, or `sh -c` where it has shell syntax). Per kind it takes a command from the project's own task files before CI steps, the one named like the kind, then the shortest. Commands that watch, fix, write, need services or are not the quick check (`watch`, `fix`, `e2e`, `integration`, `coverage`, `docker`, `dev`, ...) are left out and listed. `--repo` is needed when the project has several repos. The prose is written next to the factory as `<name>.prose.md`. The command refuses to overwrite a file.

**The scan**
- A commit's author is hashed (10 hex characters) when read; names and emails are never stored. Marker recency is the file's last commit, not a blame of each line (blame per file is too slow for 500 comments). The comment is kept by line (a block comment gives one insight per line that has a marker); a "don't" warning has the tag `DONT`. Files over 512 KB, binary files and files of languages without a syntax here are skipped. `NOTE` and the other words are matched in upper case, as whole words.
- Commands: only the root `package.json`'s scripts are commands (nested packages are listed as manifests); a `pyproject` gives the tools it configures (`ruff check`, `ruff format --check`, `mypy`, `pyright`, `pytest`, `black`, `tach check`, `lint-imports`) with the manager's prefix (`poetry run`, `uv run`) and poe, hatch and pdm tasks, but not `[project.scripts]` entry points; a CI `run:` line becomes a command only when its kind is clear. Makefile includes are followed three deep; pattern and dot targets are not commands.
- Hotspots, co-change and stale docs count only files that are still tracked. Co-change ignores commits of over 30 files and keeps the 50 strongest pairs. Fixes: a subject with `fix` that is not a revert, per top-level directory (`.` for the root). A doc is a `.md`, `.mdx`, `.rst`, `.adoc` or `.txt` file; code "next to it" is in the same directory. At most 50,000 commits are read.
- Shared directories: the topmost directory with at least one file at the same path in both repos; `src`, `lib`, `test(s)`, `docs`, `scripts`, `app`, `pkg`, `internal`, `cmd` and `.github` are reported by their subdirectories; clones of one remote are left to "same origin"; up to 10 differing files are named. Same origin: the same host and path (credentials and `.git` removed), and "ahead" counts commits the other lacks. Mentions look in README, agent docs, CI files and compose files for a package name of 4 or more characters or the remote's host and path, where there is no dependency already.
- `--gh`: for the last 50 merged pull requests, the first 100 review comments each, 300 kept per repo. Without `gh`, or when it fails, a hint is printed and the scan goes on. A later `refresh` without `--gh` keeps the reviews of an earlier scan of that repo.
- `refresh` rescans the repos whose `HEAD` differs from the commit in `project.yaml`, or all when the stored scan is gone; the others keep their map and insights, and the relations are computed again. `onboard` on an existing project rescans all its repos; a path already in it is not added twice. The workspace commit is `scan: <repos rescanned>`; a scan that changes nothing makes none. `map.json` also holds when each repo was scanned (`scanned`).
- `jig context show --json` prints the map and the insights with the markers as a count (the full list is in `insights.json`).

## Why

An engineer joining a project, or coming back to one, needs to know fast:
- what the repos are and how they relate;
- how to build, test and check each one;
- what rules the code follows;
- where the risky and busy parts are;
- what the people before them knew and wrote down only in comments and history.

Agents need the same, every run. This is the context module's first part. It is a project workspace with a map and insights, built by a deterministic scan: no agents, no tokens, seconds. It is served to agents (and to any MCP client) and used to start a fitting flow.

The first real project to try it on is a system of three local repos: a Python CLI, its telemetry server, and a second clone of that server.

## 1. The project workspace

```
jig context onboard <name> <repo-path>... [--gh]
```

This creates `$JIG_HOME/projects/<name>/`:
- `project.yaml`: the name, the repos (path, a short id, the commit scanned) and the project's MCP servers (section 5). A person may edit it; `onboard` on an existing project adds repos and rescans.
- `map.json` and `MAP.md`: the map (section 2), the second as a summary for people and agents. `map.mmd` is a Mermaid diagram of the repos and their relations.
- `insights.json` and `INSIGHTS.md`: the insights (section 3).

**The workspace is a git repository.** Each scan is a commit, so what changed in the project's knowledge has a history and a diff.

`<name>` matches `[a-z][a-z0-9_-]*`. The repos are read only: jig never writes into them.

Other commands:
- `jig context refresh <name> [--gh]`: rescans the repos whose `HEAD` moved since their last scan. It prints what changed in the map and insights.
- `jig context show <name> [--json]`: prints `MAP.md` and a summary of the insights.
- `jig context list`: the projects, their repos and when each was scanned.

## 2. The map

Per repo, from files and git only:
- **Languages:** by file count over tracked files.
- **Manifests and package managers:** `package.json`, `pyproject.toml` (poetry, uv, setuptools), `Cargo.toml`, `go.mod`, `pom.xml`, `build.gradle*`.
- **Commands:**
  - Makefile targets;
  - `package.json` scripts;
  - `justfile` recipes;
  - pyproject scripts and tool sections;
  - the `run:` steps of CI workflows (`.github/workflows/*.yml`, `.gitlab-ci.yml`).

  Each command is classified, where its name or text makes it clear, as `build`, `test`, `lint`, `typecheck`, `format`, `arch` or `other`, with where it was found.
- **Agent and contributor docs:** `AGENTS.md`, `CLAUDE.md`, `llms.txt`, `CONTRIBUTING.md`, `.cursor/rules`, `.github/copilot-instructions.md`.
- **Architecture rules:** `tach.toml`, `.dependency-cruiser.*`, import-linter configs.
- **CI:** the workflows, with their triggers and jobs.
- **Containers and deploy:** `Dockerfile`s, compose files, `deploy/`, Helm charts, Kubernetes manifests.
- **Dev environment:** `flake.nix`, `.devcontainer/`, `.tool-versions`, `.python-version`, `.nvmrc`.
- **Remote:** the `origin` URL's host and path (no credentials).
- **Activity:** commits, first and last commit date, active in the last 90 days.

**Between repos:**
- **Same origin:** two clones of one remote, and how far apart their `HEAD`s are (ahead and behind).
- **Shared files:** directories with the same relative path in two repos (for example `contract/`), with how many files are identical, differ, or exist in one only. A shared contract that drifted is worth knowing.
- **Package dependencies:** one repo's manifest depends on the package another repo publishes (by package name).
- **Mentions:** a repo's docs or configs name another repo's package or remote.

## 3. Insights

From the code and git history, per repo. Each insight has its source (`repo:path:line` or a commit).

- **Marker comments:** comments with `NOTE`, `HACK`, `FIXME`, `TODO`, `XXX`, `WARNING`, `IMPORTANT`, `WHY`, or a "do not / don't" warning. Use the comment syntax of the file's language. Keep the comment and its line, up to 500 per repo, the most recent first (by blame).
- **Hotspots:** files by commits in the last 180 days and in all history, the top 30.
- **Co-change:** pairs of files changed together in at least 5 commits, with how often each changes without the other. This is hidden coupling.
- **Fixes and reverts:** commits that revert others, and commits whose subject starts with or contains `fix`, grouped by top-level directory.
- **People:** per top-level directory, how many people committed and the share of the top committer. Counts only: names stay out of `INSIGHTS.md` and out of what agents get.
- **Stale docs:** docs whose last change is older than 90 days while the code they sit next to changed since.
- **With `--gh`:** the review comments of the last 50 merged pull requests (via `gh`), with their file and line. They are the clearest written tribal knowledge. jig never installs `gh`; without it, a hint.

Nothing in the workspace leaves the machine. Telemetry gets no context events in this part.

## 4. Serving the context

**`jig context mcp <name>`** is an MCP server over stdio, so any agent can use it, inside or outside jig. Its tools:
- `context_overview()`: `MAP.md`, cut at 8 KB;
- `context_repo({repo})`: one repo's map entry;
- `context_insights({repo?, path?, kind?, limit?})`: insights, filtered by repo, by a path prefix and by kind;
- `context_search({query, limit?})`: whole-word search over the map, the insights and the repos' agent docs.

**In a flow,** a stage (or the factory, for all stages) may say `context: <name>`. Then:
- the proxy serves the same tools to the agent, as `context__*`;
- the stage's first prompt gets a section `## Project context` with the first 40 lines of `MAP.md` and a line naming the tools;
- calls count in a new metric `context_calls`, and the live log records each like other jig tools;
- `context` is part of the fingerprint (the workspace's commit is recorded in `run.start` as `context_commit`), not of the topology.

## 5. The project's MCP servers

`project.yaml` may list MCP servers the project's work needs (an issue tracker, a database, error tracking):

```yaml
mcp:
  tracker: {command: npx, args: ["-y", "some-tracker-mcp@1.2.3"], env: [TRACKER_TOKEN]}
```

- `env` names variables, never values.
- A flow stage with `context: <name>` may use them like the factory's own upstreams: they are allowed per stage by the stage's MCP allowlist.
- `jig check` checks that each server starts and lists its tools.
- jig never installs a server's package.

## 6. A flow to start from

```
jig flow init <factory.yaml> --from-context <name> [--repo id] [--harness h]
```

This writes a factory for one repo of the project:
- one `implement` stage on the given harness (default `claude`), with `context: <name>`;
- gates from the repo's classified commands: `lint`, `typecheck`, `arch` and `test` (the plugins that run commands, with the commands as found), in that order;
- prose that points at the repo's agent docs.

It prints which commands it chose and why, and which it found but left out. The result passes `jig flow check --static`.

## Code

- **Pure** (`src/context/`):
  - parsing the manifests, Makefiles, justfiles and workflows;
  - classifying commands;
  - comment markers per language;
  - the analyses over git facts (hotspots, co-change, fixes, people counts);
  - shared-file comparison;
  - rendering `MAP.md`, `INSIGHTS.md` and the Mermaid map;
  - the tool answers;
  - `flow init`'s choice of gates.
- **Kernel** (`src/context/`): git and file reading, the workspace repo, `gh`.
- **Adapters:** the commands, the MCP server (reuse the proxy's MCP serving).
- The flow module reads a context workspace only through a function the context module exports. Respect the module DAG of `docs/specs/modules.md`.
- README: a section "Onboarding to a project". `docs/CONTRACTS.md`: the workspace files.

## Tests

- **Unit:**
  - each parser (a Makefile with phony targets and includes, `package.json` scripts, a GitHub workflow with matrix jobs, a pyproject with poetry);
  - command classification;
  - markers in Python, TypeScript and shell comments (and not in strings);
  - hotspots, co-change and fixes over a fixed list of commits;
  - shared-file drift;
  - same-origin detection;
  - `flow init`'s gate choice.
- **Integration:** three repos made in the test (two Python ones sharing a `contract/` directory with one file drifted, one a clone of another with an extra commit), with a Makefile, a workflow, marker comments and a history with co-changes and a revert:
  - `onboard` writes a workspace whose map and insights find all of that, and commits it;
  - `refresh` after a new commit in one repo rescans only that one;
  - `jig context mcp` answers each tool over stdio;
  - `flow init --from-context` writes a factory that passes `check --static`;
  - a fake-agent run with `context:` gets the prompt section and the tools, and `context_calls` counts them.
- Keep `bun run verify` green.
