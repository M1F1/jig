# Spec: running parts of the system locally for a flow (`stacks`)

Status: implemented. It builds on `docs/specs/context.md` (the project workspace and the scan) and `docs/specs/compose.md` (the lock).

## Where the build differs from the text, or settles what it leaves open

**Definition and rewrite**
- `stack.smoke` is an ordinary slot that a factory declares: `slots: {stack: {smoke: {plugin: stack-smoke}}}`. A stage that gates on it without `stack:` is a config error.
- Service kinds are `http`, `postgres` and `tcp`. A `tcp` service has no health probe of jig's own (compose's health check only). A postgres service is probed with `pg_isready` inside its container.
- jig runs a rewritten copy of the compose file: `build:`, `container_name`, `pull_policy` and fixed volume or network names are dropped; compose runs with `--no-build` too. `include`, `extends`, `network_mode: host` and external volumes or networks are refused. A stack service's port is published even when the compose file does not list it. After `up` the published ports are fixed, so a recreated service keeps its address.
- The "repo the stage works on" is the repo that shares its git directory with the run's project (for a benchmark's snapshot, with its origin). `jig stack up` by hand reads every repo at its path.

**Builds**
- There is no record of builds. After a build, jig tags the image `<name>:jig-<hash of tree and command>` and the stack runs that tag; a build is skipped when the tag exists. So two runs of different code do not share an image. The tags are not removed. Two builds of one image name at the same moment can still race between the command and the tag.
- A build or smoke command of a repo the stage does not work on runs in that repo's own checkout.

**Detection**
- A repo's compose file is copied into the draft (paths become `{worktree:<repo>}`), not referenced with `compose: {repo, path}`; a person may switch. `env_file` is left out with a TODO.
- `init` refuses to overwrite a stack without `--force`, commits the workspace and adds the stack to the map.

**Commands**
- Several ups of one stack may run. `--id` names one. Without it, `status` shows all, `logs` the latest, and `down` takes all except those a running flow holds.
- `--keep` on `up` leaves a failed up in place for inspection (a successful one stays up anyway).

**In a flow**
- Before a stage's gates that include `stack-smoke`, jig rebuilds images whose tree changed and recreates their services, and the services that mount the worktree if it changed. If that fails, the smoke gate fails with the reason. A `stack.smoke` the agent calls as a tool (`visibility: agent`) does not refresh first.
- `stack__restart` recreates the container (a container's own filesystem is lost; volumes stay).
- The `stack__*` tools are answered by the kernel on the host, through files in the stage's directory, so they work in a container that has no docker. The up's own files are outside every stage directory.
- In a container, the agent's network is `--internal` when the runner's network is `none`, else an ordinary one. A containerised stage with a stack cannot use `session: resume`.
- Each swarm agent gets a stack of its own. The swarm stage brings one up from the merged tree only for its own smoke gate, and records no `stack_up_ms` for it.
- `stack_error` is treated like a harness failure: it ends the run and is left out of comparisons. The error and the logs are in `stack-error.log` in the stage's directory.
- A run that is killed leaves its stack up (`jig stack down`).

**Records**
- The lock records the images a stack takes as they are, not those its builds make, which change with the code.
- The fingerprint covers `compose.yaml` (or the repo file it names, at the repo's path) and `stack.yaml`.
- `jig flow check` also checks the stack: it reads, docker and compose answer, and its images are local.

**Not tested:** a real containerised agent reaching a stack (the tests may use only `httpd:2` and `postgres:16`). The agent network itself is tested: both services join it, and keep it across a restart.

## Why

Today a flow's gates are unit tests, lint and type checks. Neither the agent nor the gates see whether a change works in the running system. For example:
- a CLI that sends telemetry to a server that stores it in Postgres;
- a contract shared by both.

A drifted contract passes every unit test and fails only when the two run together.

A **stack** is a set of the system's parts running in local containers for the length of a stage:
- the services built from the project's repos (from the stage's worktree, so the agent's change is what runs);
- their dependencies (a database, a queue);
- stubs for what cannot run locally.

The agent can look at the running system (logs, HTTP, the database), and a gate can run the project's smoke tests against it.

The first backend is Docker Compose: most repos already have Dockerfiles or compose files, it starts in seconds and is light on a laptop. Kubernetes (kind or k3d) is a later backend behind the same definition, for systems that deploy on Kubernetes. "Stack" is the name because `env` already means the record of the machine a run ran on (`env.json`).

## 1. The definition

A stack lives in the project workspace: `$JIG_HOME/projects/<project>/stacks/<name>/`.
- `compose.yaml`: a plain Docker Compose file. A person may write it, or point to a repo's own compose file instead (`compose: {repo: <id>, path: <path>}` in `stack.yaml`).
- `stack.yaml`: what jig needs beyond compose.

```yaml
backend: compose
services:                     # the services the agent and gates may reach
  server:   {port: 8000, kind: http, health: /healthz}
  postgres: {port: 5432, kind: postgres, user: aart, database: aart}
builds:                       # images made from a repo by the project's own command
  - {repo: aart-cli-telemetry-server, image: "aart-cli-telemetry-server:jig", command: "make image IMAGE=aart-cli-telemetry-server:jig"}
smoke:                        # the project's smoke tests, run against the stack
  - {repo: aart-cli-telemetry-server, command: "make smoke"}
up_timeout: 120s
```

**Placeholders** in `compose.yaml`:
- `{worktree:<repo>}`: the stage's worktree when the stage works on that repo, else the repo's path (read only);
- `{workspace}`: the project workspace.

They let a service mount source code instead of an image: a base image with the repo mounted and a run command.

**Builds.**
- jig never installs, pulls or builds anything of its own. A `builds` entry is the project's own command, run in the stage's worktree (as a gate runs `make test`), and only when the files it depends on changed since the image was made (by the worktree's tree hash).
- An image the stack needs that is neither local nor built by a `builds` entry stops `up`, with a hint naming the command (`docker pull postgres:16`, or the repo's build command).
- Compose runs with `--pull never`.

## 2. Detecting a stack: `jig context stack init`

```
jig context stack init <project> [--name local]
```

This writes a draft of `compose.yaml` and `stack.yaml` from the scan:
- **Repo compose files:** used as the base, when a repo has one.
- **Dockerfiles:** one service per Dockerfile. The image tag and its build command come from the repo's commands (a Makefile target or CI step that runs `docker build -t`).
- **CI service containers** (`services:` in a GitHub workflow, such as `postgres:16` with its `env`): dependencies, with their image, environment and health check.
- **Smoke commands:** commands named `smoke` or `e2e-smoke`, and scripts named `smoke` in a deploy directory.
- **Ports and health paths:** from `EXPOSE` and health checks.

It prints what it found, what it guessed, and what a person must fill in (secrets, ports it could not tell). It writes `TODO` comments for those. Environment values that look like secrets (by name: `*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*KEY*`) become `${NAME}` references, never values. The scan's map lists the stacks of a project.

## 3. Running a stack by hand

```
jig stack up <project>/<stack> [--keep]
jig stack status <project>/<stack>
jig stack logs <project>/<stack> [service] [--tail N]
jig stack down <project>/<stack>
```

These are aliases of `jig flow stack ...`.

- **Isolation:** each up is its own compose project, `jig-<project>-<stack>-<id>`. Two runs never share containers, volumes or networks.
- **Ports** bind to `127.0.0.1` on ports the system chooses. jig reads the real ports after up.
- **Readiness:** up waits for health checks (`--wait`), then for each service's `health` (an HTTP path, or a connection for `postgres`), within `up_timeout`.
- **Status** prints each service's state, its address, and the last health result.
- **Down** removes the containers, networks and volumes.
- A stack started by hand stays up until `down`. One started by a flow is taken down at the stage's end unless the run says `--keep-stack`.

## 4. A stack in a flow

```yaml
workflow:
  implement:
    harness: claude
    context: aart
    stack: aart/local
    gate: [quality.test, stack.smoke]
```

`stack:` may sit on a stage or on the factory (all agent stages). When a stage has a stack, jig does the following.

1. **Before the agent starts:** it runs the builds and brings the stack up from the stage's worktree. A stack that does not come up fails the stage as `stack_error`, with the failing service's last 50 log lines in the run's directory. It is not counted as the agent's failure.
2. **Prompt:** the first prompt gets a section `## Running system`: each service, its address, its kind, and the tools.
3. **Tools:** the proxy serves the following tools, which reach only this stack's services:
   - `stack__status()`;
   - `stack__logs({service, tail?, since?})`;
   - `stack__http({service, method, path, body?, headers?})`: http services only; the response is cut at 64 KB;
   - `stack__sql({service, query})`: postgres services, through `psql` inside the service's container. The stack is disposable, so writes are allowed;
   - `stack__restart({service, rebuild?})`: restarts a service. With `rebuild`, it first runs that service's build, so the agent's latest change runs.
4. **Gate `stack.smoke`:** a check plugin. It runs the `smoke` commands in the worktree, with each service's address in the environment (`JIG_STACK_<SERVICE>_URL`, uppercase, `-` as `_`). On failure, the agent's feedback is the command's output and each service's last 30 log lines.
5. **After the stage's gates:** the stack goes down.
6. **Docker runner:** a stage that runs in a container reaches the stack over a network jig creates for the stage. Plain `network: none` stays as it is for stages without a stack.

**Records:**
- The live log gets `stack.up` (services, ms, ok) and `stack.down` (ms). Each tool call is recorded like other jig tools, and the metric `stack_calls` counts them.
- `stack` is part of the fingerprint (the hash of `compose.yaml` and `stack.yaml`), not of the topology.
- `jig flow lock` records the image digests the stack uses.
- Telemetry gets only `stack.up` numbers in `stage.end`: `stack_up_ms`, and `stack_ok` as a boolean, both optional. jig-telemetry is changed by hand, not in this run.

## 5. Later, not in this spec

- **A Kubernetes backend** (`backend: kind`/`k3d`): the same `stack.yaml`, with manifests or a Helm chart instead of compose. The kernel's backend is one module with `up`, `status`, `logs`, `down` and `exec`, so a second backend is one more implementation of it.
- **Stubs generated from a contract** (a JSON schema or OpenAPI file) for a service that cannot run locally. Today a stub is any service a person writes in compose.
- **Invented systems for the lab:** synthetic multi-service tasks.

## Code

- **Pure:**
  - parsing and validating `stack.yaml` (in `context`);
  - detection from the scan (in `context`);
  - the compose rewrite: project name, placeholders, `127.0.0.1` ports, `--pull never` (in `flow`);
  - health results, the prompt section, the tool answers and the smoke feedback (in `flow`).
- **Kernel** (`flow`): the compose backend, builds, up and down around a stage, the tools.
- **Adapters:** the commands, the plugin.
- Respect the module DAG (`docs/specs/modules.md`). Add new files to their layer in `.dependency-cruiser.cjs`.
- README: a section "Running parts of the system". `docs/CONTRACTS.md`: `stack.yaml`.

## Tests

- **Unit:**
  - `stack.yaml` validation;
  - detection from fixtures (a repo with a Dockerfile and a Makefile `image` target; a GitHub workflow with a `postgres` service and env; a repo compose file; a `make smoke` target; secret-like env names become references);
  - the compose rewrite;
  - the placeholders;
  - build skipping by tree hash;
  - the prompt section;
  - smoke feedback.
- **Integration** (real Docker, skipped when Docker or the images are missing, like `test/integration/runner.test.ts`; use only images already local: `httpd:2` and `postgres:16`, never pull):
  - `jig stack up`, `status`, `logs` and `down` on a stack of an http service and a postgres service;
  - two ups of the same stack at once do not collide;
  - a missing image stops `up` with the hint;
  - a fake-agent run with `stack:` gets the prompt section, calls `stack__http` and `stack__sql`, and passes `stack.smoke`;
  - a failing smoke command sends logs back as feedback;
  - the stack is down after the stage.
- Keep `bun run verify` green.
