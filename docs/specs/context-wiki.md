# Spec: onboarding to a project, part 2: a wiki the agents write and keep fresh (`context-wiki`)

Status: draft. It builds on `docs/specs/context.md` and `docs/specs/context-tuning.md` (both implemented).

## Why

The scan of part 1 gives facts: commands, relations, hotspots, markers. A person (or an agent) joining a project also needs explanations:
- what each part is for and how the parts talk;
- the domain's words;
- why it is built this way;
- where to start for a kind of change.

These explanations live today in heads, scattered docs and long decision logs.

The idea is Andrej Karpathy's "LLM wiki". Raw sources go in and an agent compiles them into a wiki of linked markdown pages, with an index. The agent keeps the wiki up to date as the sources change, lints it for broken links and stale pages, and files useful answers back as pages. People read it; agents query it.

In jig the raw sources are the project's repos and the scan. The compiler is a jig flow, so it is gated, traced and measured like any other run. The wiki lives in the project workspace's git repository, next to the map, so every change to it has a diff.

## 1. The wiki

The wiki is `$JIG_HOME/projects/<name>/wiki/`, a directory of markdown pages with a fixed layout:
- `index.md`: every page, grouped, with one line each. The agent maintains it, and the lint checks it.
- `overview.md`: the system in a page (what it does, the repos, how they relate, where to start).
- `repos/<repo>.md`: per repo, its architecture: its parts, how a request or command flows through it, its rules (the architecture checks, agent docs), how to build and test it.
- `parts/<repo>/<part>.md`: per significant part of a repo (a package or top-level module).
- `concepts/<slug>.md`: the domain's terms and ideas.
- `decisions/<slug>.md`: the why behind the design, from decision logs, ADRs, commit messages and review comments.
- `guides/<slug>.md`: where to start for a kind of change (add a command, change the contract, release).

Every page starts with front matter:

```yaml
---
title: The telemetry contract
kind: concept            # overview | repo | part | concept | decision | guide
sources:                 # what the page was written from
  - {repo: aart-cli, path: contract/telemetry-api-v1.json, blob: 3f2a9c1}
  - {repo: aart-cli, commit: 6023a38a49}
updated: 2026-12-02
---
```

- A `blob` is the git object id of the file at the scanned commit. That is how freshness is checked.
- In the text, a claim that comes from a source cites it inline as `[repo:path:line]` or `[repo@commit]`. Every section (a `##` heading and what follows it) has at least one citation.
- Pages link to each other with relative markdown links.
- Content stays in the workspace, which never leaves the machine (as in part 1).

## 2. Compiling: `jig context wiki`

```
jig context wiki <name> [--update] [--only <page>...] [--harness h] [--model m] [--max-pages N] [--plan]
```

### The plan (pure, deterministic)

The page list comes from the map and the insights:
- `overview`, one `repos/<repo>` per repo;
- `parts`: per repo, the top-level code directories (or packages) with the most tracked code files, up to 8 per repo;
- `decisions`: one page per decision log found (`DECISIONS.md`, `docs/adr/*`, `docs/decisions/*`), to be split into pages by the agent;
- `concepts` and `guides`: none in the plan. The agent proposes them in the index, within `--max-pages` (default 40).

For each planned page, the plan names the sources the agent should read first:
- the agent docs, the README and docs;
- the hotspots and markers in its directory;
- the commands for the repo.

`--plan` prints the plan and the estimate (pages, source files, bytes) and stops. It costs no tokens.

### The run

`jig context wiki` writes a factory into the workspace (`wiki/.factory.yaml`, regenerated each time) and runs it with jig's kernel, like `jig flow run`:
- The project is the workspace repository. The run's worktree is a branch of it.
- One `compile` stage on the given harness (default `claude`). Its prose contains the plan, the page layout and the citation rule.
- **The repos are readable and not writable.** Use the existing mechanisms (the worktree's `workspace.link`, the run's permissions, or a read-only mount for a docker runner). If none of them can give read-only access, say so in the deviations and choose the safest option. The agent must not be able to change a repo.
- Its gate is the wiki lint (section 4) as a check plugin with `visibility: agent`, so a failing lint goes back to the agent as feedback.
- When the run passes, jig merges its branch into the workspace's main branch with the commit `wiki: <pages added, changed>`. When it fails, nothing is merged and the run is kept like any failed run.
- The run is an ordinary jig run: it is in `jig trace runs`, the UI, live, stats and telemetry (numbers only, as always). `jig flow run`'s flags for watching apply (`--detail`).
- Before starting, the command reads the subscription limits as `jig trace limits` does. When the five-hour window is above 80%, it refuses unless `--force`.

### Updating

`--update` compiles only the pages that are:
- **stale:** a source's blob differs from the file's blob at the repo's current scanned commit, or a source file is gone;
- **new:** planned but missing.

The agent gets the list with, for each stale page, the diff of its sources since its blobs. `--only` limits the work to the named pages.

`jig context refresh` prints how many pages became stale. It never compiles.

## 3. Status

```
jig context wiki status <name> [--json]
```

This prints the pages:
- how many are fresh and how many stale (and why: which source moved);
- the planned pages that are missing;
- the proposals waiting (section 5);
- when the wiki was last compiled, and by which run.

It is pure over the workspace and git: no tokens.

## 4. The lint (deterministic)

```
jig context wiki lint <name> [--json]
```

The same function is the gate of the compile stage. Errors:
- a page without front matter, or with an unknown `kind`, or with no `sources`;
- a source whose repo is not in the project, or whose path does not exist at the scanned commit;
- a section with no citation;
- a citation (`[repo:path:line]`, `[repo@commit]`) to a missing repo, path, line or commit;
- a dead relative link;
- a page not in `index.md`, or an `index.md` entry with no page;
- a page over 30 KB.

Warnings (printed, not failing the gate):
- stale pages;
- orphan pages (no other page links to them);
- a planned page missing.

## 5. Answers filed back

Agents learn things while working: why a test is flaky, what a module really requires. In a flow with `context: <name>`, the agent gets a tool `context__wiki_propose({page, title, text, sources})`. The tool writes a proposal to `wiki/proposals/<id>.md`, with the run and stage that made it. It never edits a page.

```
jig context wiki proposals <name>                list them
jig context wiki accept <name> <id> [--compile]  merge it into its page (or a new page)
jig context wiki reject <name> <id>
```

- **Accepting** adds the proposal as a section to its page (or creates the page) and commits. With `--compile`, a short compile run rewrites that page to fold the section in.
- **Rejecting** deletes it and commits.
- Proposals are like lessons: a person decides.

## 6. Serving the wiki

The MCP tools of part 1 (`jig context mcp` and `context__*` in flows) gain:
- `context_wiki({page?})`: a page by its path, or `index.md` without one, with the page's freshness;
- `context_search` also searches the wiki and returns the page and section.

In a flow with `context: <name>`, the `## Project context` prompt section names the wiki and its overview's first lines when a wiki exists. A stale page is served with a line saying so and which source moved.

Tool calls are counted in `context_calls` as before.

## Not in this spec

- Running the compile on a real project. A person starts it.
- Questions answered from the wiki by a command (`jig context ask`). Proposals cover filing answers back for now.
- An LLM judge for contradictions between pages.

## Code

- **Pure** (`src/context/`):
  - the plan;
  - front matter parsing and writing;
  - citation and link parsing;
  - the lint;
  - staleness from blobs;
  - the update's page list;
  - the generated factory and prose;
  - proposals' format;
  - the tool answers.
- **Kernel:** git blobs and diffs of the repos, the workspace branch and merge, running the flow through the kernel (as `jig flow run` does), proposals' files.
- **Adapters:** the commands, the tools.
- Respect the module DAG: the context module may not import flow. The command in `src/cli` composes them: the context module produces the factory and the gate, and the CLI runs it with the flow module. The lint plugin may live with the other plugins and call the pure lint.
- README: a section "A project wiki". `docs/CONTRACTS.md`: the wiki's layout and front matter, and the proposal files.

## Tests

- **Unit:**
  - the plan from a map (parts per repo, decision logs, the page cap);
  - front matter round trip;
  - citation and link parsing;
  - each lint error and warning;
  - staleness (a source blob changed, a source deleted, nothing changed);
  - the update list;
  - proposals' format.
- **Integration:** two repos made in the test, onboarded, and the fake agent as the compiler.
  - A compile whose first round writes a page without sources fails the lint gate. The second round fixes it, and the run passes and merges into the workspace with a `wiki:` commit.
  - The agent cannot write into a repo: an attempt is denied, and the repo is unchanged.
  - A new commit in one repo, then `refresh`: `wiki status` shows exactly the pages citing the changed file as stale, and `--update` recompiles only them.
  - `context_wiki` and `context_search` answer over MCP.
  - In a flow with `context:`, `context__wiki_propose` writes a proposal; `accept` adds it to the page and commits; `reject` removes another.
  - `--plan` runs no agent.
- Keep `bun run verify` green.
