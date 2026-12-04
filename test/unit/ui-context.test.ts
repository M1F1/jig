import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { argsOf, changedFiles, contextCalls, patchFiles, reachedBy } from "@jig/contracts/context-calls.ts";
import { type DrawGraph, type DrawKind, type Placed, flowchartGraph, layoutFlows } from "@jig/contracts/flows-layout.ts";
import { edgeKey, repoDetail, repoDraw, systemDetail, systemDraw, touchedFlows } from "@jig/contracts/flows-read.ts";
import type { LiveEvent } from "@jig/contracts/live.ts";
import { type El, type MdNode, TAGS, renderMarkdown } from "@jig/contracts/markdown.ts";
import type { Flows, RepoFlows } from "@jig/contracts/project-files.ts";
import { cutFront, frontOf, movedSources, validPagePath } from "@jig/contracts/wiki-fresh.ts";

const node = (id: string, kind: DrawKind = "service") => ({ id, label: id, kind });
const at = (g: DrawGraph, id: string) => layoutFlows(g).nodes.find((n) => n.id === id)!;

const KINDS: DrawKind[] = ["entry", "cli", "service", "part", "store", "broker", "external", "sink"];
const graphs: fc.Arbitrary<DrawGraph> = fc.array(fc.constantFrom(...KINDS), { minLength: 1, maxLength: 12 }).chain((kinds) => {
  const id = fc.integer({ min: 0, max: kinds.length - 1 }).map((i) => `n${i}`);
  return fc.array(fc.record({ from: id, to: id }), { maxLength: 24 }).map((edges) => ({ nodes: kinds.map((k, i) => node(`n${i}`, k)), edges }));
});

const onBorder = (p: [number, number], n: Placed) =>
  p[0] >= n.x && p[0] <= n.x + n.w && p[1] >= n.y && p[1] <= n.y + n.h && (p[0] === n.x || p[0] === n.x + n.w || p[1] === n.y || p[1] === n.y + n.h);

describe("layoutFlows", () => {
  test("layers by kind: entries, then services, then stores and external systems", () => {
    const g: DrawGraph = { nodes: [node("db", "store"), node("api"), node("cli", "cli"), node("x", "external")], edges: [{ from: "cli", to: "api" }, { from: "api", to: "db" }, { from: "api", to: "x" }] };
    expect(at(g, "cli").x).toBeLessThan(at(g, "api").x);
    expect(at(g, "api").x).toBeLessThan(at(g, "db").x);
    expect(at(g, "db").x).toBe(at(g, "x").x);
  });

  test("the same graph gives the same picture", () => {
    fc.assert(fc.property(graphs, (g) => expect(layoutFlows(g)).toEqual(layoutFlows(structuredClone(g)))));
  });

  test("a cycle is broken by the input order", () => {
    const g: DrawGraph = { nodes: [node("a"), node("b"), node("c")], edges: [{ from: "a", to: "b" }, { from: "b", to: "c" }, { from: "c", to: "a" }] };
    expect(at(g, "a").x).toBeLessThan(at(g, "b").x);
    expect(at(g, "b").x).toBeLessThan(at(g, "c").x);
  });

  test("an edge to a node that is not there is left out", () => {
    expect(layoutFlows({ nodes: [node("a")], edges: [{ from: "a", to: "z" }] }).edges).toEqual([]);
    expect(layoutFlows({ nodes: [], edges: [] }).nodes).toEqual([]);
  });

  test("property: no two nodes overlap", () => {
    fc.assert(
      fc.property(graphs, (g) => {
        const { nodes } = layoutFlows(g);
        nodes.forEach((a, i) => {
          for (const b of nodes.slice(i + 1)) expect(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y).toBe(true);
        });
      }),
    );
  });

  test("a store only a CLI reaches sits next to the services, not past them", () => {
    const g: DrawGraph = { nodes: [node("cli", "cli"), node("api"), node("local", "store"), node("db", "store")], edges: [{ from: "cli", to: "api" }, { from: "cli", to: "local" }, { from: "api", to: "db" }] };
    expect(at(g, "local").x).toBe(at(g, "api").x);
    expect(at(g, "db").x).toBeGreaterThan(at(g, "api").x);
  });

  test("parallel edges lie apart", () => {
    const g: DrawGraph = { nodes: [node("cli", "cli"), node("api")], edges: [{ from: "cli", to: "api", label: "GET" }, { from: "cli", to: "api", label: "POST" }] };
    const [a, b] = layoutFlows(g).edges;
    expect(a.points[0][1]).not.toBe(b.points[0][1]);
    expect(a.points[0][1] + b.points[0][1]).toBe(2 * (at(g, "cli").y + at(g, "cli").h / 2));
  });

  test("property: every edge ends at its nodes", () => {
    fc.assert(
      fc.property(graphs, (g) => {
        const l = layoutFlows(g);
        const by = new Map(l.nodes.map((n) => [n.id, n]));
        expect(l.edges.length).toBe(g.edges.length);
        for (const e of l.edges) {
          expect(onBorder(e.points[0], by.get(e.from)!)).toBe(true);
          expect(onBorder(e.points.at(-1)!, by.get(e.to)!)).toBe(true);
        }
      }),
    );
  });

  test("a flowchart of a wiki page becomes a graph; anything else does not", () => {
    expect(flowchartGraph('flowchart LR\n  a["API"] -.->|"SQL"| b[(db)]\n  %% [x:y:1]\n  a --> c{{bus}}')).toEqual({
      nodes: [{ id: "a", label: "API", kind: "service" }, { id: "b", label: "db", kind: "store" }, { id: "c", label: "bus", kind: "broker" }],
      edges: [{ from: "a", to: "b", label: "SQL", dashed: true }, { from: "a", to: "c" }],
    });
    expect(flowchartGraph("sequenceDiagram\n a->>b: x")).toBeUndefined();
    expect(flowchartGraph("flowchart LR\n  a -->")).toBeUndefined();
    expect(flowchartGraph("flowchart LR\n  a ??? b")).toBeUndefined();
  });
});

const tags = (nodes: MdNode[]): El[] => nodes.flatMap((n) => (typeof n === "string" ? [] : [n, ...tags(n.kids)]));
const textOf = (nodes: MdNode[]): string => nodes.map((n) => (typeof n === "string" ? n : textOf(n.kids))).join("");

describe("renderMarkdown", () => {
  test("every construct of the subset", () => {
    const md = [
      "---", "title: T", "---", "# Head", "", "Some *em*, **strong**, _under_ and `co<de`.", "[web](https://example.com) [page](../repos/a.md#x) [a:src/x.ts:3] [a@abcdef1]",
      "", "- one", "  - nested", "- two", "", "1. first", "", "| h | i |", "|---|---|", "| 1 | 2 |", "", "```ts", "const a = 1;", "```", "", "```mermaid", "flowchart LR", "  a --> b", "```", "```mermaid", "sequenceDiagram", "```",
    ].join("\n");
    const out = renderMarkdown(md, "concepts/x.md");
    const found = tags(out);
    expect(new Set(found.map((e) => e.tag))).toEqual(new Set(["h1", "p", "em", "strong", "code", "a", "cite", "ul", "li", "ol", "table", "thead", "tbody", "tr", "th", "td", "pre", "figure"]));
    expect(found.filter((e) => e.tag === "a").map((e) => e.href ?? e.page)).toEqual(["https://example.com", "repos/a.md"]);
    expect(found.filter((e) => e.tag === "cite").map((e) => e.cite)).toEqual(["a:src/x.ts:3", "a@abcdef1"]);
    expect(found.find((e) => e.tag === "figure")?.graph?.nodes).toHaveLength(2);
    expect(found.filter((e) => e.tag === "pre")).toHaveLength(2);
    expect(textOf(out)).not.toContain("title: T");
  });

  test("raw HTML stays text, and only http(s) links leave the UI", () => {
    const out = renderMarkdown('<script>alert(1)</script> <img src=x onerror=y> [j](javascript:alert(1)) [d](data:text/html,x) [up](../../x.md) [abs](/etc/x.md)');
    expect(tags(out).map((e) => e.tag)).toEqual(["p"]);
    expect(textOf(out)).toContain("<script>alert(1)</script>");
  });

  test("property: no tag the subset does not make, and no link but http(s) or a page", () => {
    const piece = fc.constantFrom("<script>", "</p>", "[", "]", "(", ")", "javascript:", "https://a", "*", "**", "_", "`", "```", "mermaid", "|", "-", "#", " ", "\n", "x", ".md");
    const text = fc.oneof(fc.string(), fc.array(piece, { maxLength: 60 }).map((p) => p.join("")));
    fc.assert(
      fc.property(text, (md) => {
        for (const e of tags(renderMarkdown(md))) {
          expect(TAGS).toContain(e.tag);
          if (e.href !== undefined) expect(e.href).toMatch(/^https?:\/\//i);
        }
      }),
    );
  });
});

const repo: RepoFlows = {
  id: "api",
  entries: [{ kind: "entry", entry: "http", name: "GET /a", framework: "x", file: "src/a.ts", line: 1, source: "api:src/a.ts:1", path: "/a" }],
  sinks: [{ kind: "sink", sink: "db", name: "select t", file: "src/db.ts", line: 4, source: "api:src/db.ts:4" }],
  settings: [], services: [],
  contracts: [{ file: "api.yaml", kind: "openapi", source: "api:api.yaml:1", routes: [{ method: "GET", path: "/a" }], readers: [] }],
  modules: { parts: [{ id: "src", files: 3 }, { id: "other", files: 1 }], edges: [], groups: [] },
  paths: [{ entry: "api:src/a.ts:1", sink: "api:src/db.ts:4", hops: 2, via: ["src/a.ts", "src/mid.ts", "src/db.ts"], reach: "imports" }],
};
const flows: Flows = {
  v: 1,
  repos: [repo],
  system: {
    nodes: [{ id: "repo:api", label: "api (+ clone: api-2)", kind: "service", sources: ["api:src/a.ts:1"] }, { id: "store:db", label: "db", kind: "store", sources: ["stack:local/compose.yaml:3"] }],
    edges: [{ from: "repo:api", to: "store:db", kind: "sql", label: "SQL", sources: ["api:src/db.ts:4"], dashed: true }],
  },
};

describe("reading flows", () => {
  test("a changed file in an edge's sources, in a path's via, and in nothing", () => {
    expect(touchedFlows(flows, "api", ["src/db.ts"]).map((t) => t.what)).toEqual(["edge", "sink", "path"]);
    expect(touchedFlows(flows, "api", ["src/db.ts"])[0]).toMatchObject({ id: edgeKey(flows.system.edges[0], 0), file: "src/db.ts" });
    expect(touchedFlows(flows, "api", ["src/mid.ts"]).map((t) => t.what)).toEqual(["path"]);
    expect(touchedFlows(flows, "api", ["README.md", "compose.yaml"])).toEqual([]);
    expect(touchedFlows(flows, "other", ["src/db.ts"])).toEqual([]);
  });

  test("the graphs to draw and what a click says", () => {
    expect(systemDraw(flows).nodes[0]).toMatchObject({ label: "api", ids: ["api", "api-2"] });
    expect(systemDraw(flows).edges[0].dashed).toBe(true);
    expect(systemDetail(flows, edgeKey(flows.system.edges[0], 0))?.sources).toEqual(["api:src/db.ts:4"]);
    expect(systemDetail(flows, "repo:api")?.kind).toBe("service");
    expect(systemDetail(flows, "nope")).toBeUndefined();
    const g = repoDraw(repo);
    expect(g.nodes.map((n) => n.kind)).toEqual(["entry", "part", "store"]);
    expect(g.left).toEqual({ entries: 0, sinks: 0, parts: 1 });
    expect(repoDetail(repo, g.nodes[0].id)).toMatchObject({ contract: "api.yaml", paths: [{ hops: 2 }] });
    expect(repoDetail(repo, g.nodes[2].id)?.paths).toHaveLength(1);
    expect(repoDetail(repo, "part:src")?.note).toBe("3 file(s)");
  });
});

describe("a run's context calls and changes", () => {
  const tool = (name: string, args?: string): LiveEvent => ({ e: "tool", src: "proxy", stage: "implement", visit: 1, server: "context", tool: name, status: "ok", ms: 1, bytes: 1, calls: 1, ...(args ? { args } : {}) });

  test("the context__* calls and what they reached", () => {
    const calls = contextCalls([tool("wiki", '{"page":"wiki/overview"}'), tool("flows", '{"from":"GET /a"}'), tool("wiki"), { ...tool("x"), server: "check" } as LiveEvent]);
    expect(calls.map((c) => c.reached)).toEqual([{ page: "overview.md" }, { flow: "GET /a → any" }, { page: "index.md" }]);
    expect(reachedBy("flows", { level: "repo", repo: "api" })).toEqual({ repo: "api", flow: "api" });
    expect(reachedBy("wiki", { page: "../x" })).toEqual({});
    expect(reachedBy("overview", {})).toEqual({ file: "MAP.md" });
    expect(reachedBy("search", { query: "q" })).toEqual({ query: "q" });
  });

  test("arguments cut by the live log still give what they hold", () => {
    expect(argsOf('{"page":"concepts/a.md","text":"long…')).toEqual({ page: "concepts/a.md" });
    expect(argsOf(undefined)).toEqual({});
  });

  test("changed files: the final ones, else the edits so far", () => {
    const start: LiveEvent = { e: "run.start", run: "r1", task: "t", variant: "base", topo: "t", stages: [], project: "/p" };
    const edit: LiveEvent = { e: "agent", stage: "a", visit: 1, update: { sessionUpdate: "tool_call", kind: "edit", locations: [{ path: "/h/runs/r1/a/wt/src/b.ts" }, { path: "/elsewhere/x" }] } };
    const turn: LiveEvent = { e: "turn", stage: "a", visit: 1, round: 1, ms: 1, stop: "end", changes: [{ path: "a.ts", status: "M", added: 1, deleted: 0 }] };
    expect(changedFiles([start, edit, turn])).toEqual({ files: ["a.ts", "src/b.ts"], from: "live" });
    const end: LiveEvent = { e: "run.end", run: "r1", status: "pass", ms: 1, tokens: 0, changes: [{ path: "z.ts", status: "A", added: 1, deleted: 0 }] };
    expect(changedFiles([start, turn, end])).toEqual({ files: ["z.ts"], from: "run" });
    expect(patchFiles("diff --git a/old.ts b/new.ts\n+x")).toEqual(["new.ts", "old.ts"]);
  });
});

describe("wiki readers", () => {
  test("pages, front matter and freshness", () => {
    expect(["overview.md", "parts/a/b.md", "index.md", "proposals/p.md", "concepts/../x.md"].map(validPagePath)).toEqual([true, true, false, false, false]);
    expect(cutFront("---\ntitle: x\n---\nbody")).toEqual({ yaml: "title: x", body: "body" });
    expect(frontOf({ title: "T", sources: [{ repo: "a", path: "f", blob: 12 }, { repo: "a", commit: "abc1234" }, {}] })?.sources).toEqual([{ repo: "a", path: "f", blob: "12" }, { repo: "a", commit: "abc1234" }]);
    expect(frontOf({})).toBeUndefined();
    const repos = new Map([["a", { files: new Map([["f", "123456"]]) }]]);
    expect(movedSources([{ repo: "a", path: "f", blob: "12" }, { repo: "a", path: "f", blob: "99" }, { repo: "a", path: "g" }], repos).map((m) => m.why)).toEqual(["changed", "gone"]);
  });
});
