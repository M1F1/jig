# Spec: running a stage's agent in a container (`runner.docker`)

Status: to implement. Verified in a spike on 2026-11-28 (Docker Desktop 29.5, `oven/bun:1.4.4-debian`):
- ACP over stdio works through `docker run -i`.
- Bind mounts at the same path work with `--mount type=bind,src=P,dst=P`. On Docker Desktop, `-v P:P` with the same path did not, so use `--mount`.
- A write to a host path that is not mounted does not reach the host.

## Why

An agent's shell commands can write anywhere on the machine. Path rules only see edit requests (see the dogfooding log in `docs/PRD.md`, section 16). A container makes the worktree the only place an agent can change, and it pins the environment the agent ran in (reproducibility).

## Config

```yaml
runner:                      # factory level: the default for every stage
  docker:
    image: oven/bun:1.4.4-debian   # it must contain the harness, bun (for jig's MCP proxy) and the tools of agent-visible checks
    network: bridge          # bridge (default; harnesses need their model API) or none
    env: [OPENAI_API_KEY]    # host environment variables passed in, by name (values are never written to config or telemetry)
    mounts:                  # extra read-only mounts, e.g. credentials
      - {src: ~/.config/some-tool, readonly: true}

workflow:
  implement:
    runner: host             # a stage may override: host, or its own {docker: ...}
```

- The schema goes in `src/config.ts`: a `Runner` type, either `"host"` or `{docker: {image, network, env, mounts}}`. It is optional at the factory level (default `host`) and on a stage (default: the factory's).
- `runner` is a binding: it changes the fingerprint (`fp`), never `topology()`. Add a test that the topology id is the same with and without a runner.

## What the container gets

Every mount is `--mount type=bind,src=P,dst=P`, at the same path, so the absolute paths jig hands the agent (cwd, home, proxy config, live log) are the same inside. Only these:

| path | mode | why |
|---|---|---|
| the stage's worktree | rw | the agent's work |
| the stage dir (`home/`, `proxy.json`) | rw | hermetic harness home, proxy config |
| the repo's git common dir (`git rev-parse --git-common-dir` in the worktree) | ro | `git status` / `git diff` work in the worktree |
| the worktree's own git dir (`git rev-parse --git-dir`, `.git/worktrees/<name>`) | rw | index and HEAD of this worktree only |
| `JIG_ROOT` | ro | the MCP proxy (`src/proxy.ts`) and its `node_modules` (pure JS) |
| the run's `live.ndjson` and `$JIG_HOME/telemetry.jsonl` | rw (files) | the proxy appends to them |
| the targets of `workspace.link` | ro | `node_modules`, `.venv` |
| the targets of the harness home's `links` | ro | credential files the adapter links |
| `runner.docker.mounts` | ro unless `readonly: false` | extra |

Nothing else is mounted: not the project root, and not the user's home.

## The process

```
docker run -i --rm --init --name jig-<run>-<stage>[-<subtask>] --user <uid>:<gid> --network <network>
  -w <worktree> -e HOME=<stage home> -e <launch.env...> -e <runner env names, from the host>
  <mounts...> <image> <basename of launch.cmd> <launch.args...>
```

- The harness binary comes from the image: use the basename of `launch.cmd`, never the host path, because a macOS binary does not run in a Linux container.
- The MCP server that jig gives the harness in `session/new` runs inside the container. Its command is `bun` (the image's), not `process.execPath`, and its arguments are the same (`<JIG_ROOT>/src/proxy.ts`).
- When the session closes, stop the container: `docker rm -f <name>`, so nothing is left running after a crash or a stop.

## Where the code goes

- `src/runner.ts` (domain layer: add it to `DOMAIN` in `.dependency-cruiser.cjs`). Pure functions only:
  - `containerMounts(...)`: the mount list from the paths above. Deduplicate, keep the most permissive mode of a duplicate, and sort.
  - `dockerArgs(...)`: the full argument list for `docker run`.
  - `wrapLaunch(launch, mcpServers, spec)`: the launch and the MCP servers as they run in the container.
- `src/session.ts` (kernel): when the stage's runner is docker, look up what is needed (git dirs, uid and gid, which paths exist), wrap the launch, and stop the container on close.
- `src/check.ts`: for a docker runner, `jig check` reports whether:
  - `docker` is on the PATH;
  - the daemon answers (`docker info`);
  - the image is present locally (`docker image inspect`). If it is not, the hint is `docker pull <image>`. jig never pulls or builds.
- `src/env.ts`: `container` is `docker` for a docker runner, and `env.json` gains `image` (the image id from `docker image inspect`), so the env hash changes with the image.

Gates still run on the host in this version. Say so in the README.

## Tests

- Unit (`test/unit/runner.test.ts`):
  - examples for `containerMounts` and `dockerArgs`;
  - properties in `test/unit/properties.test.ts`. Every mount is a same-path bind; only the worktree, the stage dir, the worktree's git dir and the two log files are writable; `/` and the user's home are never mounted; the argument list always has `--rm`, `-i` and `--user`.
- Integration (`test/integration/runner.test.ts`). Skip unless `docker info` succeeds and the image `oven/bun:1.4.4-debian` is present (override it with `JIG_TEST_IMAGE`). Cases:
  - **A run inside the container passes.** A workflow with the `fake` harness, `runner: {docker: {image, network: none}}` and an agent-visible `command` check runs. The stage passes, `NOTES.md` is committed on the stage branch, and the proxy's tool call reaches the live log (stats show one jig call).
  - **A write outside the worktree does not reach the host.** Add a marker to `test/fake-agent.ts`: `ESCAPE=<absolute path>` in the prompt makes it write that file with `fs`, so it does not go through a permission request. Run with a path outside the worktree. Afterwards that file does not exist on the host, and the run still ends.
- Keep `bun run verify` green.

## Docs

- A README section, "Running stages in a container". It covers:
  - the config;
  - what is mounted;
  - that the image must contain the harness and `bun`;
  - that gates run on the host;
  - credentials through `env` and `mounts`.
- An example image, `docker/opencode.Dockerfile`: based on `oven/bun:1.4.4-debian`, with `git` and the OpenCode CLI at the version in `package.json`. People build it themselves. jig never builds or pulls.
