# Spec: the project's context in the UI (`ui-context`)

Status: implemented. It builds on `docs/specs/context.md`, `context-wiki.md`, `stacks.md`, `context-flows.md` and `context-flows-tuning.md`.

## Where the build differs from the text, or settles what it leaves open

**Which runs and which repo**
- `run.start` names no project, only `context_commit`. A run belongs to the project its `factory.json` names (`context` of the first stage that has one, else the factory's). A run that used two projects is listed under one.
- Touched flows are matched against the one repo of the project whose path is the run's project (or its `origin`). A run elsewhere says that nothing can be matched. Sources under a clone's id are not matched.
- Changed files come from `diff.patch`, else `run.end`'s changes (the same start-to-end diff; the branch itself is not read), else the edits so far.
- `GET /api/runs/<run>/context` answers `null`, not 404, for a run without context or whose workspace commit is gone.

**Pages**
- The markdown renderer makes a tree of known elements, not an HTML string; the page builds them with text nodes. A relative link that is not a `.md` path inside the wiki shows as its words.
- Hovering a `[repo:path:line]` citation shows up to 8 lines of the repo at its scanned commit; a `[repo@commit]` one shows its own text.
- Freshness is judged against the scanned commits that the shown workspace commit names, so it needs the repos on this machine.
- YAML is read with Bun's own parser: `packages/ui` and the contracts get no new dependency. `stack.yaml` is shown as written, without the schema's defaults or checks.
- Ups come from the state files only; docker is not asked whether they still run.
- The Wiki tab shows the index as its first page, with a table of all pages and their freshness below.

**Diagrams**
- A repo's diagram is built from `flows.json` as entry points, parts and sinks (up to 16 entries and 16 sinks, those with the most paths), without the paths as edges of their own, architecture groups or own-service loops. The paths are in the side panel.
- A store, broker or external system that only entry points and CLIs reach is drawn in the services' column (added by hand after the first look at a real project). Edges that join the same two nodes are drawn apart, and the gap after a column fits the labels of the edges that leave it.
- Within a kind's layer, nodes that call each other get columns of their own. Edges are straight or one bend, and may pass behind a node.
- A wiki flowchart ignores subgraphs and styling; one that does not parse is shown as code.

**Not covered by tests**
- Pan, zoom, clicks and the look in light and dark were not tried in a real browser: the views are tested over a stub of the DOM.

## Why

A project's context lives in its workspace, `$JIG_HOME/projects/<name>/`:
- the map;
- the insights;
- the data flow diagrams;
- the wiki;
- the stacks.

Today a person sees it only as files, in an editor or through `jig context ...`. A run with `context: <name>` shows nothing of the context in the UI:
- not what the agent knew;
- not what it asked the context tools;
- not which flows the change touched.

A person who watches the run in the browser wants all of this one click away. They want to see it as it was when the run started, not as it is today.

## 1. The project page

The UI gets a list of projects and a page per project.

- **`/#/projects`** lists the workspaces under `$JIG_HOME/projects/`, one row each:
  - the name and the repos;
  - when the project was last scanned (the workspace's last `scan` commit);
  - how many wiki pages it has, and how many of them are stale;
  - its stacks;
  - how many runs used it.
- **`/#/projects/<name>`** has tabs.
  - **Map:**
    - the repos, each with:
      - its languages, its commands by kind, its remote, and whether it is a clone of another repo;
      - its hotspots and markers, from `insights.json`, with their sources;
    - the relations between the repos (shared directories, dependencies, mentions).
  - **Flows:**
    - the system diagram, and a selector for each repo's diagram.
    - Clicking a node or an edge opens a side panel:
      - its label and kind;
      - its sources, as `repo:path:line`;
      - its contract;
      - for an entry point or a sink, the paths to or from it (`via`, hops).
    - Dashed edges and `confidence: low` stay visibly different.
    - A note gives the counts that a cut diagram left out.
  - **Wiki:**
    - the index, then the pages;
    - each page shows its freshness (fresh, or stale with the sources that moved);
    - citations `[repo:path:line]` show the source on hover;
    - relative links between pages work inside the UI;
    - the proposals waiting are listed, read only.
  - **Stacks:**
    - each stack's services, with their kinds and ports;
    - its builds and its smoke commands;
    - the ups that are running now, with their addresses, from the same state `jig stack status` reads.
  - **Runs:** the runs whose `run.start` names this project's context, linking to the run pages.
- The page shows the workspace at a commit. It is the current one by default, and any other is chosen from a list of the workspace's commits (scans, wiki compiles, stacks). The commit is part of the URL: `/#/projects/<name>@<commit>`.

## 2. A run's context

On a run page whose `run.start` has `context_commit`:
- **A link** in the run's header: "context: aart @ 3f2a9c1". It opens the project page at that commit, which is what the agents read.
- **A panel "Context"**:
  - the `context__*` tool calls of each stage, in order: the tool, its arguments where the live log holds them, and the page, flow or file they reached;
  - wiki pages the agent read are links to them, at the run's commit;
  - proposals the run filed (`context__wiki_propose`), with their state: waiting, accepted or rejected.
- **Flows the change touched:**
  - the files the run changed are compared with the sources of the flows' nodes, edges and paths (`via` included) at the run's context commit;
  - each flow element that cites a changed file is listed, with the file;
  - the system diagram is shown with those elements highlighted;
  - the changed files come from the run's final diff (`runs/<run>/diff.patch` in the workspace, or the run's branch against its base). While the run is live, they come from the agent's file edits so far.

## 3. Drawing the diagrams

- The diagrams are drawn from `flows.json`, not from the `.mmd` files. jig lays them out itself and draws SVG in the browser, with no Mermaid library and no new dependency.
- **The layout** is a pure function, `layoutFlows(graph) → {nodes: {id, x, y, w, h}[], edges: {from, to, points}[]}`:
  - layered, left to right: entry points and CLIs, then services, then stores, brokers and external systems;
  - within a layer, ordered to reduce crossings (a few barycenter sweeps);
  - stable: the same graph gives the same picture;
  - cycles are broken by the input order.
- Node shapes follow the kinds:
  - a store is a cylinder;
  - a broker is a stadium;
  - an external system is dashed;
  - a merged clone node shows both ids.
- The diagrams pan and zoom, and fit to the panel at first.
- In dark mode they use the UI's own colour tokens.

## 4. Serving

- **New routes, read only:**
  - `GET /api/projects`;
  - `GET /api/projects/<name>?at=<commit>`, which returns `map`, `insights`, `flows`, `stacks` and the wiki's index and freshness;
  - `GET /api/projects/<name>/wiki/<page path>?at=<commit>`;
  - `GET /api/projects/<name>/commits`;
  - `GET /api/runs/<run>/context`, which returns the tool calls, the proposals and the touched flows, computed on the server.
- **Reading at a commit:** files at a commit other than the current one are read with `git show <commit>:<path>` in the workspace, in a process with a timeout.
- **Validation:**
  - a commit must be 7 to 40 hex characters and exist in the workspace;
  - a project name must be one of the listed workspaces;
  - a page path must match the wiki's layout;
  - anything else gets a 404.
- The UI never writes to a workspace, and never runs a scan, a compile or a stack.
- **Safety:**
  - wiki markdown is rendered by a small pure renderer of a safe subset:
    - headings, paragraphs, lists, emphasis, inline and fenced code, links, tables, citations;
    - all text is escaped, and no raw HTML is passed through;
  - links leave the UI only for `http(s)` URLs.
  - Mermaid blocks in wiki pages are shown as code, except flowcharts in the subset jig parses, which are drawn by the same SVG code.
- **Who can see it:** a UI started with `--allow-host` serves this content to the hosts it allows (the tailnet). The README says so next to `--allow-host`.
- **Formats in contracts:** `packages/ui` still imports only `@jig/contracts`. Move these types and pure readers there, and keep `src/context` importing them from there:
  - the types of `map.json`, `insights.json`, `flows.json`, wiki front matter and `stack.yaml` as served;
  - the wiki's freshness reader;
  - the markdown renderer;
  - the layout;
  - the "touched flows" function.

## Code

- **Pure** (`packages/contracts`):
  - the layout;
  - the markdown subset renderer;
  - touched flows (changed files × flow sources);
  - extracting context tool calls from a run's events;
  - reading the API's answers.
- **UI server** (`packages/ui/src`): the routes, and reading the workspace and git (labelled `Edge:`).
- **UI front end** (`packages/ui/static`):
  - the projects list and the project page, with its tabs;
  - the run's context panel and link;
  - the SVG drawing, with pan and zoom.

  It stays plain modules, as the existing files are.
- The module DAG and layers stay as they are. Add new files to `.dependency-cruiser.cjs`.
- README: in the UI section, the project page. `docs/CONTRACTS.md`: the moved types, and that the UI reads the workspace.

## Tests

- **Unit:**
  - the layout:
    - layers by kind;
    - stable output;
    - a cycle;
    - no two nodes overlap (a property);
    - every edge ends at its nodes (a property);
  - the markdown renderer:
    - every construct of the subset;
    - escaping of `<script>`, of `javascript:` links and of HTML in text (a property: output has no tag that the subset does not make);
  - touched flows: a changed file in an edge's sources, in a path's `via`, and in nothing;
  - context tool calls from events.
- **Integration** (`packages/ui/test`, which writes its own `$JIG_HOME` with a workspace that is a git repository of two commits, and a run directory whose `run.start` names the first commit):
  - `/api/projects` lists it;
  - the project answer at each commit differs as the commits do;
  - a wiki page is served, and a page path with `..` is a 404;
  - an unknown commit is a 404;
  - `/api/runs/<run>/context` gives the tool calls and the touched flows;
  - the existing Host and Origin checks hold on the new routes.
- Keep `bun run verify` green.
