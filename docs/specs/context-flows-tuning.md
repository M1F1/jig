# Spec: data flow diagrams that hold on a real system (`context-flows-tuning`)

Status: implemented. It changes `docs/specs/context-flows.md` (implemented).

Where the build differs from the text below, or settles what it leaves open:

**Drivers**
- An unknown driver goes to `sql: unknown` only where the repo has no DSN that could take it. A DSN of the repo is evidence enough, as in `context-flows.md`. A `sqlite:` DSN makes such sinks the repo's embedded store.
- A server-side driver with no DSN goes to the only datastore **of its own kind** (`pymysql` never to a Postgres).
- The one import hop looks at all the repo files the sink's file imports, not at the module of the called function; they must agree on one driver. `redis` and `mongo` libraries are not read as SQL drivers.
- An embedded store's name is the only `*.sqlite`, `*.sqlite3`, `*.db`, `*.duckdb` or `*.lmdb` literal of the sink's file, else of the files it imports. LevelDB and LMDB have no SQL, so they get no sink and no node.
- There is one `sql: unknown` node per repo. Neither it nor an embedded store gets a flow page.

**Calls without a host, and clones**
- The rule is applied as written to every recognised HTTP call, so a client with a base URL (`client.get("/users")`) is read as a self call too, and gives no system edge. Its path gives no route literal either.
- A frontend file needs no rule of its own: it is in the repo, so it belongs to the repo's service.
- Clones are repos that share a remote. The node takes the id listed first in the project. Flow page names leave the clone suffix out.

**Route literals**
- A constant is followed to the lines that name it in its own file and in the files that import its module. A second assignment is not followed.
- "Call-like" is read from the 3 lines before the use at most. When a use names its method (`.post`), only routes of that method are taken, if there are any.
- Route definitions are not literals. A route needs one segment that is not a parameter to be matched. A literal edge is left out where a read call already joins the same repos by the same route.
- A repo with no entry point and no sink gets a node when one of its literals reaches another repo.

**Contracts**
- Only the files at the ends of an edge are checked for reading a contract (the call or literal, its uses, the route's file), not what the handler imports further.

**Upgrading**
- Facts stored before this have no drivers, self calls or literals: a repo gets them when it is scanned again.
- Tried on the three real repos after the build: a literal of parameters only (`f"{kind}/{name}/{version}"`) matched every route, and a local variable was followed into every file that imported its module. Fixed by hand: a literal needs a segment that is not a parameter and must meet a route on one (`literalMatches`), and only module-level names are followed into other files.

## Why

The first real system had three Python repos:
- a CLI that sends telemetry over HTTP;
- its telemetry server, backed by Postgres;
- a second clone of the server.

The system diagram the scan drew was wrong in three ways.

1. **The CLI was drawn writing to Postgres** (a dashed edge "SQL DELETE, INSERT, SELECT, UPDATE"). The CLI's SQL goes to local `sqlite3` files. The rule "without a DSN, to the only datastore there is" chose the server's Postgres.
2. **The server and its clone were drawn calling each other over HTTP.** The calls are the dashboard's `fetch("/api/v1/...")` in a static JavaScript file, which the same server serves. A URL with no host is a call to the service that serves the page, not to another repo, and two clones of one remote are one service.
3. **The edge that matters was missed:** the CLI posts events to the server's `/api/v1/events/batch`. The path is a constant in one module (`BATCH_PATH = "/api/v1/events/batch"`), and the request goes through an injected transport (`self.post(self.endpoint + BATCH_PATH, ...)`), so no recognised HTTP call holds it.

## Changes

### Datastores by driver
- A sink of kind SQL belongs to the datastore its file's driver names. The driver is read from the file's imports (`sqlite3`, `psycopg`, `asyncpg`, `sqlalchemy` with its URL, `pg`, `better-sqlite3`, `mysql`, ...) and, where the file has none, from the module the SQL function comes from (one import hop).
- `sqlite3` and other embedded stores (`better-sqlite3`, `duckdb`, `leveldb`, `lmdb`) are a node of the repo's own: `[(sqlite: <file name if literal>)]`, drawn next to the repo. A literal or constant file name (`failures.sqlite3`) names the node.
- The rule "to the only datastore there is" applies only to a server-side store kind (`postgres`, `mysql`, `mongo`, `redis`). It never applies to SQL from a file whose driver is embedded or unknown. An unknown driver gives an edge to `[(sql: unknown)]`, dashed, with `confidence: low`.

### Calls without a host, and clones
- A call whose URL has no scheme and host (`/api/...`, `api/...`), or is built from `location`, `window.location` or `document.baseURI`, is a call to the repo's own service. It is drawn as a self loop only on the repo diagram, never as a system edge.
- A frontend file served by a repo's server (static, templates, or a frontend package of the same repo) belongs to that repo's service.
- Two repos that the scan finds to be clones of one remote are one service on the system diagram. They are drawn as one node labelled with both ids (`server (+ clone: private)`). No edge is drawn between clones. Their facts are merged, and each fact keeps its repo in its source. Where their routes or sinks differ, the node's note says how many differ.

### Route literals across repos
- A **route literal** is a string constant or literal in source that looks like a URL path: it starts with `/` and has at least two segments of `[A-Za-z0-9_{}:.-]`. Files under test, fixture and docs directories are left out, and so are paths that are file system paths (a known root such as `/usr`, `/etc`, `/tmp`, `/var`, `/home`, `/Users`, or an extension such as `.json` or `.py`).
- The literal's value is followed through one assignment and through an import of the constant into another module. Concatenations with a setting (`endpoint + BATCH_PATH`, f-strings, template literals) keep the path part.
- A route literal in repo A that matches a route of repo B (the same rule as a call: by its end, with parameters) gives a system edge A → B. Its label is the route's method and path (the method is the route's, since the literal has none), and its sources are the literal, its use where found, and the route. It is drawn solid when the literal is used in a call-like expression (an argument to something named `get`, `post`, `put`, `delete`, `patch`, `request`, `send`, `fetch` or `urlopen`), and dashed otherwise, with `confidence: low`.
- A repo's route literals that match its own routes are not edges (they are tests, docs, or self calls).

### The contract on an edge
- When a matched route's handler or the literal's module imports or reads a contract file (by path, as in `context-flows.md`), the edge names it, even when the contract is not at the same path in both repos.

## Tests

- **Unit:**
  - the driver of an SQL sink: a file importing `sqlite3`, one hop through an imported helper, `psycopg`, an unknown driver;
  - the embedded store node and its name from a constant;
  - the "only datastore" rule refusing an embedded or unknown driver;
  - host-less calls (`fetch("/api/x")`, `fetch(location.origin + "/api/x")`, `fetch("api/x")`) as self calls;
  - clones merged into one node with no edge between them;
  - route literals:
    - a constant used through an injected method (`self.post(self.endpoint + BATCH_PATH, ...)`, with `BATCH_PATH` imported from another module);
    - an f-string;
    - a file system path refused;
    - a literal in a test refused;
    - a literal matching the repo's own route ignored;
  - solid against dashed by use.
- **Integration:** extend the flows test's two repos to the shape above:
  - the CLI keeps a local `sqlite3` store and posts through an injected transport with an imported path constant;
  - the server has a static dashboard calling `fetch("/api/...")`;
  - a clone of the server.

  The system diagram has exactly: CLI → server (`POST /api/v1/events/batch`, solid, with its sources), server → postgres, the CLI's sqlite node, and the server node merged with its clone. It has no CLI → postgres edge and no edge between the clones.
- Keep `bun run verify` green.
