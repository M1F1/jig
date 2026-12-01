# Spec: onboarding to a project, part 1: the context workspace and the scan (`context`)

Status: draft. It builds on `docs/specs/modules.md` and `docs/specs/compose.md`. Part 2, a wiki the agents write and keep fresh, is `docs/specs/context-wiki.md` (later).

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
