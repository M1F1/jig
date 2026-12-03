# Spec: diagrams of how data flows through the system (`context-flows`)

Status: draft. It builds on `docs/specs/context.md`, `context-tuning.md`, `context-wiki.md` and `stacks.md` (all implemented).

## Why

A person onboarding to a system asks first:
- where does a request or an event enter;
- what touches it on the way;
- where does it end up (a database, another service, a file, a queue)?

The map of part 1 lists repos and commands. The wiki of part 2 explains, but in prose. A data flow diagram answers this question at a glance, and for an agent it says which files a change of a flow will touch.

Diagrams drawn by hand go stale, and diagrams drawn by a model alone invent edges. So jig builds them in two layers.

1. **Facts, without an agent and without tokens.** A deterministic extraction of entry points, sinks, the links between services, and the imports between modules. Every node and edge cites its source.
2. **Named flows, written by the wiki's agent on top of the facts.** For example "a telemetry event from the CLI to Postgres": a sequence diagram whose every step cites a source line. A lint refuses steps that cite nothing or something that does not exist.

The diagrams are Mermaid: text, diffable in the workspace's git, rendered by GitHub, editors and the UI.

## 1. The facts: `jig context flows`

```
jig context flows <project> [--repo <id>] [--level system|repo] [--json]
```

It is computed by the scan (`onboard`, `refresh`) and written to the workspace:
- `flows.json`;
- `flows/system.mmd`;
- `flows/<repo>.mmd`.

The command prints them, and `MAP.md` links them.

### What is extracted, per repo

Python and TypeScript/JavaScript are supported first. Other languages get only the system level.

- **Entry points** (`kind: entry`), each with its file and line:
  - HTTP routes:
    - FastAPI, Flask and Django `urls.py` patterns;
    - Express, Hono and Fastify;
    - Bun.serve and Next.js route files, by their path conventions;
  - CLI commands:
    - `argparse` subparsers, Click and Typer commands;
    - `[project.scripts]`;
    - `bin` in `package.json`;
    - commander and yargs commands;
    - a table of names where it is a literal;
  - message consumers: a subscribe, consume or handler call on a known client (Kafka, RabbitMQ, SQS, Redis streams, NATS);
  - scheduled jobs: cron entries in compose, k8s CronJobs and CI schedules.
- **Sinks** (`kind: sink`), with file and line:
  - database calls:
    - SQLAlchemy sessions and `execute`, psycopg, sqlite3, asyncpg;
    - Prisma, Drizzle, `pg`, knex;
    - a SQL string with `INSERT`, `UPDATE`, `DELETE` or `SELECT`;
  - outgoing HTTP: requests, httpx, urllib, `fetch`, axios, got, with the URL or the setting it comes from when that is a literal or a named setting;
  - message producers (publish, produce, send on a known client);
  - file writes in source that is not a test;
  - subprocesses.
- **Settings that name another service:** environment variables and config keys whose value or default is a URL or a DSN (`DATABASE_URL`, `*_URL`, `*_HOST`, `*_DSN`). These are read from code defaults, `.env.example`, compose `environment`, k8s manifests and CI `env`.
- **Contracts:** schema files (`*.schema.json`, OpenAPI, protobuf, Avro, GraphQL) and the code that reads them. A shared contract directory from the scan is a contract between the repos that hold it.
- **Module graph:** imports between the repo's parts (the parts of the wiki's plan), with counts. An architecture tool's layers (`tach.toml`, `.dependency-cruiser.*`, import-linter) are drawn as groups.
- **Paths from entry to sink:** for each entry point, the sinks reachable over the import graph from its module, within 4 hops. These are possible paths, not proven calls, and they are marked `reach: imports`.

The extraction is pattern based (the AST where the language's parser is at hand without installing anything, else careful regular expressions). Anything it is not sure of is marked `confidence: low`, not dropped.

### The system level

Nodes are the repos' services and CLIs, the datastores and brokers, and the external systems:
- from the stacks (`stack.yaml` and compose: services, `depends_on`, environment URLs between services, kinds `postgres` and `http`);
- from the settings above;
- from CI service containers;
- from the shared contracts.

An edge says what flows and how:
- `CLI --HTTP POST /v1/events (contract/telemetry-api-v1.json)--> server`;
- `server --SQL INSERT--> postgres`.

Each edge has its sources. An edge found only by a URL setting without a matching route is drawn dashed.

### The repo level

A flowchart per repo: entry points, then the parts on the way (grouped by layer where the repo has architecture rules), then the sinks. Edges are drawn from imports, and dashed where `reach: imports`.

Big graphs are cut:
- at most 40 nodes, keeping the entry points and sinks with the most paths;
- the rest is counted in a note.

`--json` has everything.

## 2. Named flows in the wiki

The wiki (`docs/specs/context-wiki.md`) gains a page kind `flow`, under `flows/<slug>.md`.
- **The plan:** one flow page per system edge that crosses a service boundary, and per entry point kind of each repo (for example "an HTTP request to the server", "a CLI command"), up to 8 per project within `--max-pages`. The agent may add flows it finds important and name them in the index.
- **Content:**
  - a short text: what the data is, its shape (the contract's types where there is one), who produces it, where it ends;
  - a Mermaid `sequenceDiagram` (or `flowchart`) of the steps;
  - every message or edge in the diagram followed by a citation comment on its own line, `%% [repo:path:line]`;
  - failure paths (retries, errors returned, dead letters) where the code has them.
- **The facts are given to the agent** (`flows.json`, cut to the flow's repos), with the rule: an edge that is not in the facts needs a citation to the line that makes the call.
- **Lint additions** (errors):
  - a Mermaid block that does not parse (a light parser of the subset: participants, messages, notes, `alt`/`opt`/`loop`, flowchart nodes and edges);
  - a message or edge without a citation comment;
  - a citation to a missing file or line;
  - a flow page with no diagram.

  Warning: a cited line that no longer contains the call's name (the code moved; re-cite).
- **Freshness:** as for any page, by the blobs of its sources.

## 3. Serving

- **MCP** (`jig context mcp` and `context__*` in flows):
  - `context_flows({repo?, level?, from?, to?})` returns the facts or a level's diagram, and with `from`/`to` (an entry point or sink, by name or file) the paths between them;
  - `context_wiki` returns flow pages as other pages.
- **Prompt:** in a flow with `context:`, the `## Project context` section names the flows tool. When the task names a route, a command or a file that is an entry point, the section lists that entry point's paths (at most 10 lines).
- **UI:** the run page shows nothing new. A project page in the UI is later.
- **`MAP.md`:** gets a section "Data flow" with the system diagram inline (Mermaid) and links to the repo diagrams and the flow pages.

## 4. Later, not in this spec

- Checking a flow against a running stack: send a request through `stack__http`, read the services' logs, and mark the flow's edges seen or not seen. OpenTelemetry traces where a service emits them.
- More languages: Go, Java and Kotlin, Rust.
- Drawing the diagrams in the UI.

## Code

- **Pure** (`src/context/`):
  - entry point, sink, setting and contract extraction per language, over file text;
  - the module graph and the paths;
  - the system graph from the stacks and settings;
  - Mermaid rendering and the cut;
  - the Mermaid subset parser and the lint additions;
  - the flow pages' plan;
  - the tool answers.
- **Kernel:** reading the files (the scan already reads them).
- **Adapters:** the command, the tool.
- No new dependency unless one is needed for parsing. Then it must be pinned, two weeks old, and say why in the deviations. jig installs nothing on the user's machine.
- README: a section "Data flow diagrams". `docs/CONTRACTS.md`: `flows.json`.

## Tests

- **Unit:**
  - extraction fixtures per framework above: a FastAPI app with a router, a Click CLI, an argparse CLI, an Express app, a Bun.serve server;
  - sinks: SQLAlchemy, psycopg, a raw SQL string, httpx and `fetch` with a literal URL and with a setting, a Kafka producer;
  - settings from `.env.example` and compose;
  - the paths over a small import graph (reached, too far, a cycle);
  - the system graph from a stack with a server and postgres and a CLI with a `*_URL` setting matching a server route;
  - Mermaid rendering (stable order, escaping, the cut);
  - the Mermaid parser on valid and broken diagrams;
  - each new lint error;
  - the flow pages' plan.
- **Property:** every node and edge in `flows.json` has at least one source, and every rendered edge is in `flows.json`.
- **Integration:**
  - two repos made in the test (a Python CLI that posts to a URL setting, and a FastAPI server that writes to Postgres with a route matching the CLI's path), onboarded with a stack: the system diagram has `CLI → server → postgres` with the contract and sources, and each repo diagram has its entry points and sinks;
  - `context_flows` with `from`/`to` answers over MCP;
  - the fake agent writes a flow page: first with a step without a citation (the lint fails), then cited (it passes).
- Keep `bun run verify` green.
