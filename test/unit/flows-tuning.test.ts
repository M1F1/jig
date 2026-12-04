// Data flow diagrams that hold on a real system (docs/specs/context-flows-tuning.md): drivers, calls without a
// host, clones and route literals.
import { describe, expect, test } from "bun:test";
import { driverOfLine, driversOf, storeFileOf } from "../../src/context/flows-drivers.ts";
import { extractFile, servicesOf, targetOf } from "../../src/context/flows-extract.ts";
import { callAround, routePath } from "../../src/context/flows-literals.ts";
import { planFlowPages } from "../../src/context/flows-plan.ts";
import { renderRepo, renderSystem } from "../../src/context/flows-render.ts";
import { literalMatches, type RepoFlows, repoFlows, systemGraph } from "../../src/context/flows.ts";
import { parseMermaid } from "../../src/context/mermaid.ts";

const flowsOf = (id: string, files: Record<string, string>) => repoFlows(id, Object.keys(files), (p) => files[p]);
const STACK = {
  name: "local",
  services: servicesOf("stack:local", "compose.yaml", "services:\n  db:\n    image: postgres:16\n", (f, l) => `stack:local/${f}:${l}`),
};
const SERVER = {
  "app/main.py": 'from fastapi import FastAPI\napp = FastAPI()\n@app.post("/api/v1/events/batch")\ndef batch(e): pass\n@app.get("/api/v1/stats")\ndef stats(): pass\n',
};
const server = flowsOf("server", SERVER);
const edgesOf = (repos: RepoFlows[], clones: [string, string][] = []) => systemGraph(repos, [STACK], clones).edges;
const sqlOf = (files: Record<string, string>) => edgesOf([flowsOf("a", files)]);
const SQL = 'conn.execute("DELETE FROM t")\n';

describe("datastores by driver", () => {
  test("by import, SQLAlchemy by its URL, and the line among several", () => {
    expect(driversOf(["sqlite3"], "")).toEqual([{ store: "sqlite", embedded: true }]);
    expect(driversOf(["psycopg"], "")).toEqual([{ store: "postgres" }]);
    expect(driversOf(["sqlalchemy"], 'create_engine("postgresql+psycopg://db/x")')).toEqual([{ store: "postgres" }]);
    expect(driversOf(["sqlalchemy"], "")).toEqual([]);
    const both = driversOf(["sqlite3", "psycopg"], "");
    expect(driverOfLine(both, "sqlite3.connect(x)")?.store).toBe("sqlite");
    expect(driverOfLine(both, "conn.execute(q)")).toBeUndefined();
    expect(storeFileOf('DB = DIR / "failures.sqlite3"')).toBe("failures.sqlite3");
    expect(storeFileOf('"a.db" "b.db"')).toBeUndefined();
  });

  test("an embedded store is the repo's own node, named from a constant", () => {
    const files = { "s.py": `import sqlite3\nNAME = "failures.sqlite3"\nconn = sqlite3.connect(NAME)\n${SQL}` };
    const g = systemGraph([flowsOf("a", files)], [STACK]);
    expect(g.nodes.find((n) => n.id.startsWith("store:embedded:a:"))?.label).toBe("sqlite: failures.sqlite3");
    expect(g.edges.map((e) => [e.to, e.label, e.dashed ?? false])).toEqual([["store:embedded:a:sqlite:failures.sqlite3", "SQL DELETE", false]]);
    expect(renderSystem({ system: g })).toContain('[("sqlite: failures.sqlite3")]');
  });

  test("one import hop gives the driver", () => {
    const edges = sqlOf({ "db.py": 'import sqlite3\ndef run(q): sqlite3.connect("x.db").execute(q)\n', "use.py": 'from db import run\nrun("SELECT a FROM t")\n' });
    expect(edges.map((e) => e.to)).toEqual(["store:embedded:a:sqlite:x.db"]);
  });

  test("only a server driver goes to the only datastore; an unknown one goes nowhere known", () => {
    expect(sqlOf({ "a.py": `import psycopg\n${SQL}` })).toMatchObject([{ to: "store:db", dashed: true }]);
    expect(sqlOf({ "a.py": 'q = "SELECT a FROM t"\n' })).toMatchObject([{ to: "store:unknown:a", dashed: true, confidence: "low" }]);
    expect(sqlOf({ "a.py": `import pymysql\n${SQL}` })).toEqual([]);
    expect(sqlOf({ "a.py": `import sqlite3\n${SQL}` }).map((e) => e.to)).toEqual(["store:embedded:a:sqlite"]);
  });
});

describe("calls without a host", () => {
  test("are the repo's own", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the fixtures are source code with a template
    for (const expr of ['"/api/x"', 'location.origin + "/api/x"', '"api/x"', "`${window.location.origin}/api/x`", 'new URL("api/x", document.baseURI)'])
      expect(targetOf(expr, new Map())).toEqual({ self: true, path: "/api/x" });
    expect(targetOf('BASE + "/api/x"', new Map([["BASE", "location.origin"]]))).toEqual({ self: true, path: "/api/x" });
    expect(targetOf('"https://h.io/api/x"', new Map()).self).toBeUndefined();
    expect(extractFile("r", "static/a.js", 'fetch("/api/x");\n').sinks[0].self).toBe(true);
  });

  test("make no system edge, and a loop on the repo diagram", () => {
    const web = flowsOf("web", { "static/a.js": 'fetch("/api/v1/stats");\nconst P = "/api/v1/events/batch";\nfetch(location.origin + P);\n' });
    expect(edgesOf([web, server])).toEqual([]);
    const text = renderRepo(web);
    expect(text).toContain('-.->|"own service"|');
    expect(parseMermaid(text).problems).toEqual([]);
  });
});

describe("clones", () => {
  const files = { ...SERVER, "static/a.js": 'fetch("/api/v1/stats");\n', "db.py": `import psycopg\n${SQL}` };
  const repos = [flowsOf("server", files), flowsOf("private", { ...files, "x.py": '@app.get("/api/v1/extra")\n' })];
  const g = systemGraph(repos, [STACK], [["server", "private"]]);

  test("are one node, with what differs, and no edge between them", () => {
    expect(g.nodes.filter((n) => n.kind === "service")).toMatchObject([{ id: "repo:server", label: "server (+ clone: private)", note: "1 route or sink differs between the clones" }]);
    expect(g.edges.map((e) => [e.from, e.to])).toEqual([["repo:server", "store:db"]]);
    expect(g.edges[0].sources.map((s) => s.split(":")[0])).toEqual(["server", "private"]);
  });

  test("do not rename a flow page", () => {
    expect(planFlowPages({ v: 1, repos: [], system: g }, new Map())[0].page).toBe("flows/server-to-db-postgres-16-sql.md");
  });
});

describe("route literals", () => {
  const cli = (sources: Record<string, string>) => edgesOf([flowsOf("cli", sources), server]);
  const PATHS = { "cli/paths.py": 'BATCH_PATH = "/api/v1/events/batch"\n' };

  test("a path, not a file", () => {
    expect(routePath("/api/v1/events")).toBe("/api/v1/events");
    expect(routePath("{self.base}/api/{id}?q=1")).toBe("/api/{}");
    for (const no of ["/usr/local", "/etc/hosts", "/a/b.json", "/one", "a/b", "https://h/a/b", "/a b/c"]) expect(routePath(no)).toBeUndefined();
    expect(callAround("self.post(self.endpoint + ")).toEqual({ call: true, method: "POST" });
    expect(callAround("log(x(1), ")).toEqual({});
  });

  test("a constant imported and used through an injected method: solid, with its sources", () => {
    const edges = cli({ ...PATHS, "cli/send.py": "from cli.paths import BATCH_PATH\ndef go(self):\n    self.post(self.endpoint + BATCH_PATH, 1)\n" });
    expect(edges).toMatchObject([{ from: "repo:cli", to: "repo:server", label: "HTTP POST /api/v1/events/batch", sources: ["cli:cli/paths.py:1", "cli:cli/send.py:3", "server:app/main.py:3"] }]);
    expect(edges[0].dashed).toBeUndefined();
  });

  test("an f-string in a call is solid; a literal no call uses is dashed", () => {
    expect(cli({ "a.py": 'self.send(f"{self.base}/api/v1/stats")\n' })).toMatchObject([{ label: "HTTP GET /api/v1/stats", sources: ["cli:a.py:1", "server:app/main.py:5"] }]);
    expect(cli(PATHS)).toMatchObject([{ dashed: true, confidence: "low" }]);
  });

  test("a path of parameters only, or a local name, reaches nothing", () => {
    expect(routePath("{kind}/{name}/{version}")).toBeUndefined();
    expect(routePath("/{a}/{b}")).toBeUndefined();
    expect(literalMatches("/dashboard", "/{}/x")).toBe(false);
    expect(literalMatches("/v1/items/{id}", "/api/v1/items/{}")).toBe(true);
    expect(literalMatches("/api/{id}", "/api/{}")).toBe(true);
    // found on a real repo: a local `path` built from parameters, its name used all over the importers
    expect(cli({ "a.py": 'def f(k, n):\n    path = f"{k}/{n}/x"\n    return path\n', "b.py": "from a import f\nself.post(path=path)\n" })).toEqual([]);
    expect(cli({ "a.py": 'def f(self):\n    p = "/api/v1/stats"\n    self.get(p)\n' })).toMatchObject([{ label: "HTTP GET /api/v1/stats" }]);
  });

  test("left out: tests, file paths and the repo's own routes", () => {
    expect(cli({ "tests/test_a.py": 'x.post("/api/v1/events/batch")\n', "a.py": 'open("/var/api/v1")\n' })).toEqual([]);
    expect(cli({ "a.py": 'self.post("/api/v1/stats")\n', "b.py": '@app.get("/api/v1/stats")\ndef s(): pass\n' })).toEqual([]);
  });

  test("the edge names the contract the literal's module reads", () => {
    const edges = cli({ "a.py": 'S = load("events.schema.json")\nself.post("/api/v1/events/batch", S)\n', "schema/events.schema.json": "{}" });
    expect(edges[0].contract).toBe("schema/events.schema.json");
  });
});
