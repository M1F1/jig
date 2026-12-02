// jig-ui on its own: the run directories are written here as the contracts describe them
// (docs/CONTRACTS.md, docs/LIVE.md). Nothing of src/ is imported.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { LiveEvent } from "@jig/contracts/live.ts";
import type { GraphJson } from "@jig/contracts/run-files.ts";
import { cliOptions } from "../src/options.ts";
import { NO_GRAPH } from "../src/ui-data.ts";
import { sameOrigin } from "../src/ui.ts";

const home = mkdtempSync(join(tmpdir(), "jig-ui-home-"));
const NEW = "rwithgraph";
const OLD = "rolderrun";

const GRAPH: GraphJson = {
  topo: "t1", start: "implement", stages: [{ id: "implement", harness: "fake" }],
  edges: [{ from: "implement", status: "pass", to: "end", explicit: false }],
};

function writeRun(id: string, graph?: GraphJson) {
  const dir = join(home, "runs", id);
  mkdirSync(dir, { recursive: true });
  const events: LiveEvent[] = [
    { e: "run.start", ts: 1000, run: id, task: "write a note", variant: "base", topo: "t1", stages: [{ id: "implement", harness: "fake" }], project: "/p" },
    { e: "run.end", ts: 2000, run: id, status: "pass", ms: 1000, tokens: 10 },
  ];
  writeFileSync(join(dir, "live.ndjson"), events.map((e) => `${JSON.stringify({ v: 1, ...e })}\n`).join(""));
  writeFileSync(join(dir, "factory.json"), JSON.stringify({ fp: "fp1", topo: "t1", variant: "base", factory: "/x/proj/factory.yaml", config: {} }));
  if (graph) writeFileSync(join(dir, "graph.json"), JSON.stringify(graph));
}

type Page = { summary: { factory: string; status: string }; graph?: { nodes: { id: string }[] }; graph_missing?: string };

let url = "";
let stop = () => {};

beforeAll(async () => {
  writeRun(NEW, GRAPH);
  writeRun(OLD);
  // the bin itself, over a jig home given with --home
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "--port", "0", "--home", home], { stdout: "pipe", stderr: "inherit" });
  stop = () => child.kill();
  const reader = child.stdout.getReader();
  let out = "";
  while (!out.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) break;
    out += new TextDecoder().decode(value);
  }
  url = /http:\/\/127\.0\.0\.1:\d+/.exec(out)?.[0] ?? "";
});
afterAll(() => stop());

const page = async (id: string) => (await (await fetch(`${url}/api/runs/${id}`)).json()) as Page;

describe("jig-ui", () => {
  test("serves the page and a run's data, with the graph from graph.json", async () => {
    expect(await (await fetch(`${url}/`)).text()).toContain("<title>jig</title>");
    const d = await page(NEW);
    expect(d.summary).toMatchObject({ factory: "proj", status: "pass" });
    expect(d.graph?.nodes.map((n) => n.id)).toEqual(["implement", "end"]);
    expect(d.graph_missing).toBeUndefined();
  });

  test("a run without graph.json shows no graph and says why", async () => {
    const d = await page(OLD);
    expect(d.graph).toBeUndefined();
    expect(d.graph_missing).toBe(NO_GRAPH);
  });
});

describe("the hosts the UI answers to", () => {
  test("its own hosts always; a named host over http or https; nothing else", () => {
    expect(sameOrigin("127.0.0.1:4600", "http://127.0.0.1:4600", 4600)).toBe(true);
    expect(sameOrigin("mini.tail1.ts.net:4600", null, 4600)).toBe(false);
    expect(sameOrigin("mini.tail1.ts.net:4600", "https://mini.tail1.ts.net:4600", 4600, ["mini.tail1.ts.net:4600"])).toBe(true);
    expect(sameOrigin("mini.tail1.ts.net:4600", "https://evil.example", 4600, ["mini.tail1.ts.net:4600"])).toBe(false);
    expect(sameOrigin("evil.example", null, 4600, ["mini.tail1.ts.net:4600"])).toBe(false);
    expect(sameOrigin("127.0.0.1:4600", "https://127.0.0.1:4600", 4600)).toBe(false);
  });
});

describe("jig-ui flags", () => {
  test("defaults, and --home over the jig home", () => {
    expect(cliOptions([], "/h")).toEqual({ port: 4600, open: false, runsDir: "/h/runs", allowHosts: [] });
    expect(cliOptions(["--port=0", "--open", "--home", "x"], "/h")).toEqual({ port: 0, open: true, runsDir: join(resolve("x"), "runs"), allowHosts: [] });
    expect(cliOptions(["--allow-host", "mini.tail1.ts.net:4600", "--allow-host=b.example"], "/h")).toMatchObject({ allowHosts: ["mini.tail1.ts.net:4600", "b.example"] });
    expect(() => cliOptions(["--allow-host", "http://x/"], "/h")).toThrow("bad --allow-host");
    expect(cliOptions(["-h"], "/h")).toEqual({ help: true });
  });

  test("a bad port or an unknown flag is refused", () => {
    for (const port of ["x", "-1", "1.5", "65536"]) expect(() => cliOptions([`--port=${port}`], "/h")).toThrow(`bad --port ${port}`);
    expect(() => cliOptions(["--nope"], "/h")).toThrow();
  });
});
