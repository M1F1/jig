// Data flow diagrams (docs/specs/context-flows.md): extraction, paths, the system graph, Mermaid, the lint and the plan.
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { answerFlows } from "../../src/context/answers.ts";
import { contractOf, extractFile, firstArg, manifestEntries, schedulesOf, servicesOf, settingsOfEnvFile, settingsOfYaml, targetOf } from "../../src/context/flows-extract.ts";
import { planFlowPages } from "../../src/context/flows-plan.ts";
import { MAX_NODES, entryPathsSection, renderRepo, renderSystem } from "../../src/context/flows-render.ts";
import { type Flows, groupsOf, pathsOf, repoFlows, routeMatches, systemGraph } from "../../src/context/flows.ts";
import { esc, mermaidBlocks, parseMermaid } from "../../src/context/mermaid.ts";
import { type Repos, lintWiki, renderPage } from "../../src/context/wiki.ts";

const x = (file: string, text: string) => extractFile("r", file, text);
const names = (xs: { name: string }[]) => xs.map((e) => e.name);

describe("extraction", () => {
  test("FastAPI with a router prefix", () => {
    const f = x("app/api.py", 'from fastapi import APIRouter\nrouter = APIRouter(prefix="/v1")\n@router.post("/events")\ndef events(): pass\n@app.get("/health")\ndef health(): pass\n');
    expect(names(f.entries)).toEqual(["POST /v1/events", "GET /health"]);
    expect(f.entries[0]).toMatchObject({ framework: "fastapi", source: "r:app/api.py:3", line: 3 });
  });

  test("Flask methods and Django urls", () => {
    expect(names(x("a.py", 'from flask import Flask\n@app.route("/x", methods=["POST"])\ndef x(): pass\n').entries)).toEqual(["POST /x"]);
    expect(names(x("site/urls.py", 'urlpatterns = [path("users/", views.users)]\n').entries)).toEqual(["ANY /users/"]);
  });

  test("Click, Typer and argparse commands", () => {
    expect(names(x("cli.py", "import click\n@cli.command()\n@click.option('--x')\ndef send_events(x): pass\n@cli.command('go')\ndef f(): pass\n").entries)).toEqual(["send-events", "go"]);
    expect(x("t.py", "import typer\n@app.command()\ndef sync(): pass\n").entries[0]).toMatchObject({ name: "sync", framework: "typer" });
    expect(names(x("a.py", 'import argparse\nsub.add_parser("push", help="p")\n').entries)).toEqual(["push"]);
  });

  test("Express, Bun.serve, Next.js and commander", () => {
    expect(names(x("src/s.ts", 'import express from "express";\napp.get("/a", h);\nrouter.post(`/b`, h);\nmap.get("/c");\n').entries)).toEqual(["GET /a", "POST /b"]);
    expect(names(x("src/b.ts", 'Bun.serve({\n  routes: {\n    "/api/x": h,\n  },\n});\n').entries)).toEqual(["Bun.serve", "ANY /api/x"]);
    expect(names(x("app/(g)/users/[id]/route.ts", "export async function GET() {}\n").entries)).toEqual(["GET /users/{id}"]);
    expect(names(x("src/c.ts", 'import { program } from "commander";\nprogram.command("build <dir>");\n').entries)).toEqual(["build"]);
  });

  test("manifests, schedules and tests left out", () => {
    expect(names(manifestEntries("r", "pyproject.toml", '[project.scripts]\nacme = "acme.cli:main"\n[other]\ny = "a:b"\n'))).toEqual(["acme"]);
    expect(names(manifestEntries("r", "package.json", '{"name":"@x/tool","bin":"a.js"}'))).toEqual(["tool"]);
    expect(names(schedulesOf("r", ".github/workflows/n.yml", "on:\n  schedule:\n    - cron: '0 1 * * *'\n"))).toEqual(["cron 0 1 * * *"]);
    expect(names(schedulesOf("r", "k8s/job.yaml", "kind: CronJob\nspec:\n  schedule: '*/5 * * * *'\n"))).toEqual(["cron */5 * * * *"]);
    expect(x("tests/test_a.py", "subprocess.run(['x'])").sinks).toEqual([]);
  });

  test("database sinks: SQLAlchemy, psycopg and a raw SQL string", () => {
    expect(names(x("a.py", "from sqlalchemy.orm import Session\nsession.add(item)\n").sinks)).toEqual(["sqlalchemy add"]);
    const p = x("b.py", 'import psycopg\ncur.execute("INSERT INTO events VALUES (%s)", (1,))\n').sinks;
    expect(p).toMatchObject([{ sink: "db", lib: "psycopg", verb: "INSERT" }]);
    expect(x("c.ts", 'const q = "SELECT id FROM users";\n').sinks).toMatchObject([{ sink: "db", name: "SQL SELECT", verb: "SELECT" }]);
  });

  test("outgoing HTTP with a literal URL and with a setting; producers, files and subprocesses", () => {
    expect(x("a.py", 'import httpx\nhttpx.get("https://api.example.com/v1/x?q=1")\n').sinks[0]).toMatchObject({ method: "GET", url: "https://api.example.com", path: "/v1/x" });
    const py = x("b.py", 'import os, requests\nBASE = os.environ.get("SERVER_URL", "http://localhost:8000")\nrequests.post(f"{BASE}/v1/events", json=e)\n');
    expect(py.sinks[0]).toMatchObject({ setting: "SERVER_URL", path: "/v1/events", method: "POST" });
    expect(py.settings[0]).toMatchObject({ name: "SERVER_URL", value: "http://localhost:8000", kind: "url" });
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the fixture is source code with a template
    expect(x("c.ts", 'await fetch(`${process.env.API_URL}/items`, { method: "PUT" });\n').sinks[0]).toMatchObject({ setting: "API_URL", path: "/items", method: "PUT" });
    expect(x("d.py", 'from kafka import KafkaProducer\nproducer.send("events", v)\n').sinks).toMatchObject([{ sink: "produce", topic: "events" }]);
    expect(x("e.py", 'import subprocess\nopen("o.txt", "w")\nsubprocess.run(["ls"])\n').sinks.map((s) => s.sink)).toEqual(["file", "process"]);
  });

  test("settings of .env.example and compose, without passwords", () => {
    expect(settingsOfEnvFile("r", ".env.example", "DATABASE_URL=postgres://app:secret@db/app\nDEBUG=1\n")).toMatchObject([{ name: "DATABASE_URL", kind: "dsn", value: "postgres://app:***@db/app", line: 1 }]);
    const compose = "services:\n  api:\n    environment:\n      - SERVER_HOST=server\n      - LEVEL=info\n";
    expect(settingsOfYaml("r", "compose.yaml", compose)).toMatchObject([{ name: "SERVER_HOST", value: "server", line: 4 }]);
    expect(servicesOf("repo:r", "compose.yaml", compose, (f, l) => `r:${f}:${l}`)).toMatchObject([{ name: "api", source: "r:compose.yaml:2" }]);
  });

  test("contracts, with the routes of an OpenAPI document", () => {
    expect(contractOf("r", "c/api.json", '{"openapi":"3.0.0","paths":{"/v1/events":{"post":{}}}}')).toMatchObject({ kind: "openapi", routes: [{ method: "POST", path: "/v1/events" }] });
    expect(contractOf("r", "a.proto", "")?.kind).toBe("protobuf");
    expect(contractOf("r", "package.json", "{}")).toBeUndefined();
  });

  test("arguments and targets", () => {
    expect(firstArg('f("a,b", c), d')).toBe('f("a,b", c)');
    expect(targetOf('settings.server_url + "/v1/x"', new Map())).toEqual({ setting: "SERVER_URL", path: "/v1/x" });
    expect(targetOf("whatever", new Map())).toEqual({});
  });
});

describe("paths and groups", () => {
  const at = (file: string) => ({ file, source: `r:${file}:1` });
  test("reached within 4 hops, not further, and a cycle ends", () => {
    const chain = new Map([["a", ["b"]], ["b", ["c", "a"]], ["c", ["d"]], ["d", ["e"]], ["e", ["f"]]]);
    const paths = pathsOf([at("a")], [at("e"), at("f")], chain);
    expect(paths).toEqual([{ entry: "r:a:1", sink: "r:e:1", hops: 4, via: ["a", "b", "c", "d", "e"], reach: "imports" }]);
  });

  test("layers of tach and import-linter", () => {
    expect(groupsOf(["src/api", "src/db"], [{ file: "tach.toml", text: '[[modules]]\npath = "api"\nlayer = "web"\n' }])).toEqual([{ name: "web", parts: ["src/api"] }]);
    expect(groupsOf(["pkg/api"], [{ file: ".importlinter", text: "layers =\n    pkg.api\n" }])).toEqual([{ name: "api", parts: ["pkg/api"] }]);
  });
});

const CLI: Record<string, string> = {
  "cli/main.py": 'import os, click, requests\nfrom cli import send\n\n@click.command()\ndef push():\n    send.post()\n',
  "cli/send.py": 'import os, requests\nURL = os.environ.get("SERVER_URL", "http://localhost:8000")\ndef post():\n    requests.post(f"{URL}/v1/events", json={})\n',
  "contract/api.json": '{"openapi":"3.0.0","paths":{"/v1/events":{"post":{}}}}',
};
const SERVER: Record<string, string> = {
  "app/main.py": 'import os\nfrom fastapi import FastAPI\nfrom app import db\napp = FastAPI()\n@app.post("/v1/events")\ndef events(e):\n    db.save(e)\n',
  "app/db.py": 'import os, psycopg\nDSN = os.environ.get("DATABASE_URL", "postgresql://app@db:5432/app")\ndef save(e):\n    conn = psycopg.connect(DSN)\n    conn.execute("INSERT INTO events VALUES (%s)", (e,))\n',
  "contract/api.json": '{"openapi":"3.0.0","paths":{"/v1/events":{"post":{}}}}',
};
const flowsOf = (id: string, files: Record<string, string>) => repoFlows(id, Object.keys(files), (p) => files[p]);
const STACK = {
  name: "local",
  services: servicesOf("stack:local", "compose.yaml", "services:\n  server:\n    image: app\n    depends_on: [db]\n  db:\n    image: postgres:16\n", (f, l) => `stack:local/${f}:${l}`),
};
const system = (): Flows => {
  const repos = [flowsOf("cli", CLI), flowsOf("server", SERVER)];
  return { v: 1, repos, system: systemGraph(repos, [STACK]) };
};

describe("the system graph", () => {
  const f = system();
  const label = (id: string) => f.system.nodes.find((n) => n.id === id)?.label;
  const edges = f.system.edges.map((e) => [label(e.from), label(e.to), e.label, e.dashed ?? false]);

  test("CLI → server → postgres, with the contract and sources", () => {
    expect(edges).toContainEqual(["cli", "server", "HTTP POST /v1/events", false]);
    expect(edges).toContainEqual(["server", "db (postgres:16)", "SQL INSERT", false]);
    expect(edges).toHaveLength(2);
    const http = f.system.edges.find((e) => e.kind === "http")!;
    expect(http.contract).toBe("contract/api.json");
    expect(http.sources).toEqual(["cli:cli/send.py:4", "cli:cli/send.py:2", "server:app/main.py:5"]);
    expect(f.system.nodes.map((n) => n.kind).sort()).toEqual(["cli", "service", "store"]);
  });

  test("a URL setting without a matching route is dashed", () => {
    const other = flowsOf("web", { "w.py": 'import os\nA = os.environ.get("SERVER_URL", "http://server:80")\n' , "x.py": 'import requests\nrequests.get("https://api.stripe.com/v1/c")\n'});
    const g = systemGraph([other, flowsOf("server", SERVER)], [STACK]);
    expect(g.edges.find((e) => e.from === "repo:web" && e.to === "repo:server")).toMatchObject({ dashed: true, label: "setting SERVER_URL" });
    expect(g.nodes.find((n) => n.id === "ext:api.stripe.com")?.kind).toBe("external");
  });

  test("producers and consumers meet at a broker", () => {
    const a = flowsOf("a", { "a.py": 'from kafka import KafkaProducer\np.send("t", 1)\n' });
    const b = flowsOf("b", { "b.py": 'from kafka import KafkaConsumer\nc = KafkaConsumer("t")\n' });
    expect(systemGraph([a, b]).edges.map((e) => `${e.from}>${e.to}`)).toEqual(["broker:kafka>repo:b", "repo:a>broker:kafka"]);
  });

  test("routes match parameters and prefixes", () => {
    expect(routeMatches("/items/{id}", "/items/{}")).toBe(true);
    expect(routeMatches("/events", "/v1/events/")).toBe(true);
    expect(routeMatches("/v1/events", "/events")).toBe(false);
  });
});

describe("Mermaid", () => {
  const f = system();

  test("what jig draws parses, in a stable order", () => {
    for (const text of [renderSystem(f), ...f.repos.map(renderRepo)]) expect(parseMermaid(text).problems).toEqual([]);
    expect(renderSystem(f)).toBe(renderSystem(system()));
    expect(renderSystem(f)).toContain('|"HTTP POST /v1/events (contract/api.json)"|');
    expect(renderRepo(f.repos[1])).toContain('-.->|"reach: imports"|');
  });

  test("labels are escaped; a big repo is cut with a note", () => {
    expect(esc('a "b" <c>|#')).toBe("a #quot;b#quot; #lt;c#gt;#124;#35;");
    const many = Array.from({ length: 60 }, (_, i) => `@app.get("/r${i}")\ndef f${i}(): pass`).join("\n");
    const text = renderRepo(flowsOf("big", { "a.py": many }));
    expect(text.split("\n").filter((l) => /^ {2}n\d+[([{]/.test(l)).length).toBeLessThanOrEqual(MAX_NODES);
    expect(text).toMatch(/%% \d+ more node\(s\) not drawn/);
  });

  test("valid and broken diagrams", () => {
    const seq = "sequenceDiagram\n  participant A as App\n  alt ok\n    A->>B: send\n    %% [r:a:1]\n  else no\n    B-->>A: error\n  end\n  Note over A,B: done";
    expect(parseMermaid(seq)).toMatchObject({ problems: [], statements: [{ text: "send", cite: "[r:a:1]" }, { text: "error", cite: undefined }] });
    expect(parseMermaid('flowchart LR\n  A[x] -->|y| B[(z)] & C\n  subgraph s\n    D -- t --> E\n  end').statements).toHaveLength(3);
    for (const bad of ["sequenceDiagram\n A->B send", "sequenceDiagram\n loop x\n A->>B: y", "sequenceDiagram\n end", "flowchart LR\n A --> ", "flowchart LR\n A[x --> B", "pie\n", ""]) expect(parseMermaid(bad).problems.length).toBeGreaterThan(0);
    expect(mermaidBlocks("a\n```mermaid\nx\n```\n")).toEqual([{ start: 3, text: "x" }]);
  });
});

describe("the lint of a flow page", () => {
  const repos: Repos = new Map([["r", { files: new Map([["a.py", "abc"]]), lines: new Map([["a.py", 2]]), texts: new Map([["a.py", ["requests.post(url)", "other()"]]]), commits: new Set<string>() }]]);
  const lint = (body: string) => {
    const page = renderPage({ title: "f", kind: "flow", sources: [{ repo: "r", path: "a.py", blob: "abc" }] }, body);
    return lintWiki([{ path: "index.md", text: "- [f](flows/f.md)" }, { path: "flows/f.md", text: page }], repos);
  };
  const diagram = (...lines: string[]) => `## Steps\n\n\`\`\`mermaid\nsequenceDiagram\n${lines.join("\n")}\n\`\`\`\n`;
  const messages = (body: string) => lint(body).errors.map((e) => e.message).join("\n");

  test("each error, and a sound page", () => {
    expect(lint(diagram("A->>B: post", "%% [r:a.py:1]"))).toMatchObject({ errors: [] });
    expect(messages("## S\n[r:a.py:1]\n")).toContain("needs a Mermaid diagram");
    expect(messages(diagram("A->>B post", "%% [r:a.py:1]"))).toContain("does not parse");
    expect(messages(diagram("A->>B: post"))).toContain("has no citation comment");
    expect(messages(diagram("A->>B: post", "%% [r:nope.py:1]"))).toContain("no such path");
    expect(messages(diagram("A->>B: post", "%% [r:a.py:9]"))).toContain("2 line(s)");
  });

  test("a cited line without the call's name warns", () => {
    expect(lint(diagram("A->>B: post", "%% [r:a.py:2]")).warnings.map((w) => w.message).join()).toContain("re-cite");
  });
});

describe("the plan, the tool and the prompt", () => {
  const f = system();
  const trees = new Map([["cli", Object.keys(CLI).map((path) => ({ path, bytes: 1 }))], ["server", Object.keys(SERVER).map((path) => ({ path, bytes: 1 }))]]);

  test("a flow page per edge and per entry kind, at most 8", () => {
    const plan = planFlowPages(f, trees);
    expect(plan.map((p) => p.page)).toEqual(["flows/cli-to-server.md", "flows/server-to-db-postgres-16-sql.md", "flows/cli-cli.md", "flows/server-http.md"]);
    expect(plan[0].sources).toEqual(["cli:cli/send.py", "server:app/main.py"]);
    expect(plan[0].facts?.[0]).toContain("HTTP POST /v1/events");
  });

  test("context_flows: facts, diagrams, paths and bad arguments", () => {
    expect(answerFlows(f, {}).text).toContain("entry [http] POST /v1/events — server:app/main.py:5");
    expect(answerFlows(f, { level: "system" }).text).toStartWith("flowchart LR");
    expect(answerFlows(f, { level: "repo", repo: "server" }).text).toContain("reach: imports");
    expect(answerFlows(f, { from: "POST /v1/events", to: "app/db.py" }).text).toContain("via app/main.py → app/db.py [reach: imports]");
    expect(answerFlows(f, { from: "nothing" }).text).toContain("no path found");
    for (const a of [{ repo: "x" }, { level: "x" }, { level: "repo" }, { from: 1 }]) expect(answerFlows(f, a).ok).toBe(false);
    expect(answerFlows(undefined, {}).text).toContain("jig context refresh");
  });

  test("the prompt lists the paths of an entry point the task names, at most 10", () => {
    const s = entryPathsSection(f, "Validate the body of /v1/events")!;
    expect(s).toContain("POST /v1/events");
    expect(s.split("\n").length).toBeLessThanOrEqual(11);
    expect(entryPathsSection(f, "rename a variable")).toBeUndefined();
  });
});

describe("properties", () => {
  test("every node and edge has a source, and every drawn edge is in the facts", () => {
    const files = [...Object.entries(CLI).map(([p, t]) => ["cli", p, t]), ...Object.entries(SERVER).map(([p, t]) => ["server", p, t])];
    fc.assert(
      fc.property(fc.subarray(files), fc.boolean(), (some, stacked) => {
        const repos = ["cli", "server"].map((id) => flowsOf(id, Object.fromEntries(some.filter((s) => s[0] === id).map((s) => [s[1], s[2]]))));
        const g = systemGraph(repos, stacked ? [STACK] : []);
        const ids = new Set(g.nodes.map((n) => n.id));
        for (const n of g.nodes) expect(n.sources.length).toBeGreaterThan(0);
        for (const e of g.edges) expect(e.sources.length > 0 && ids.has(e.from) && ids.has(e.to)).toBe(true);
        for (const r of repos) for (const item of [...r.entries, ...r.sinks, ...r.settings, ...r.contracts]) expect(item.source).toStartWith(`${r.id}:`);
        const drawn = renderSystem({ system: g }).split("\n").filter((l) => /-\.?->/.test(l));
        expect(drawn).toHaveLength(g.edges.length);
      }),
      { numRuns: 40 },
    );
  });
});
