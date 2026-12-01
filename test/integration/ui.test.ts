import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { resolveFactory } from "../../src/flow/config.ts";
import { inboxFile, liveFile } from "@jig/contracts/live.ts";
import { runWorkflow } from "../../src/flow/run.ts";
import { startUi } from "../../packages/ui/src/ui.ts";
import { JIG_HOME, git } from "@jig/contracts/util.ts";
import { JIG_ROOT } from "../../src/flow/root.ts";

const repo = () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-ui-"));
  git(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "README.md"), "demo\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
};

const RUNS = join(JIG_HOME, "runs");
let ui: ReturnType<typeof startUi>;
let done: { run: string; status: string };
const LIVE_ID = "rlive0test";

const get = (path: string, init?: RequestInit) => fetch(`${ui.url}${path}`, init);
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  get(path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });
const OWN = { "x-jig-ui": "1" };

beforeAll(async () => {
  const raw = { version: 1, workflow: { implement: { harness: "fake", prompt: "{task}", allow_kinds: ["read", "edit"] } } };
  const dir = mkdtempSync(join(tmpdir(), "jig-factory-"));
  writeFileSync(join(dir, "factory.yaml"), stringify(raw));
  const r = resolveFactory(raw);
  if (!r.cfg) throw new Error(r.problems.join("; "));
  done = await runWorkflow({ l: { cfg: r.cfg, dir, path: join(dir, "factory.yaml"), variant: "base" }, project: repo(), task: "BRIEF write a note", quiet: true });
  // a run that is still going: a start line and no end
  mkdirSync(join(RUNS, LIVE_ID), { recursive: true });
  writeFileSync(liveFile(join(RUNS, LIVE_ID)), `${JSON.stringify({ e: "run.start", v: 1, ts: Date.now(), run: LIVE_ID, task: "live task", variant: "base", topo: "t0", stages: [{ id: "implement", harness: "fake" }], project: "/p" })}\n`);
  ui = startUi({ runsDir: RUNS, uiDir: join(JIG_ROOT, "packages/ui/static"), port: 0 });
});
afterAll(() => ui.stop());

describe("jig ui: the API", () => {
  test("/api/runs lists runs, live ones first, with status and model", async () => {
    const runs = (await (await get("/api/runs")).json()) as { id: string; status: string; live: boolean; stages: { model?: string }[] }[];
    expect(runs[0]).toMatchObject({ id: LIVE_ID, live: true, status: "running" });
    const mine = runs.find((x) => x.id === done.run)!;
    expect(mine).toMatchObject({ status: done.status, live: false });
    expect(mine.stages.length).toBe(1);
  });

  test("/api/runs/:id has the stats, factory.json and env.json", async () => {
    const res = await get(`/api/runs/${done.run}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe("default-src 'self'");
    const d = (await res.json()) as { stats: { stages: { key: string }[] }; factory: { fp: string }; env: { os: string }; graph: { nodes: unknown[] } };
    expect(d.stats.stages.map((x) => x.key)).toEqual(["implement.1"]);
    expect(d.factory.fp).toBeTruthy();
    expect(d.env.os).toBeTruthy();
    expect(d.graph.nodes.length).toBeGreaterThan(0); // from the graph.json the kernel wrote
  });

  test("/events?after=n returns the lines from n on", async () => {
    const all = (await (await get(`/api/runs/${done.run}/events?after=0`)).json()) as { events: unknown[]; next: number };
    const rest = (await (await get(`/api/runs/${done.run}/events?after=2`)).json()) as { events: unknown[] };
    expect(rest.events.length).toBe(all.next - 2);
  });

  test("/api/compare lines runs up", async () => {
    const res = await get(`/api/compare?runs=${done.run},${LIVE_ID}`);
    const c = (await res.json()) as { rows: { key: string; differs: boolean }[]; sameTask: boolean };
    expect(c.sameTask).toBe(false);
    expect(c.rows.find((r) => r.key === "status")!.differs).toBe(true);
    expect((await get(`/api/compare?runs=${done.run}`)).status).toBe(400);
  });

  test("the static UI is served, with the policy header", async () => {
    const res = await get("/");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<title>jig</title>");
    expect((await get("/app.js")).headers.get("content-type")).toContain("javascript");
    expect((await get("/..%2Fpackage.json")).status).toBe(404);
  });

  test("a run id with a path in it is refused", async () => {
    for (const bad of ["..%2F..%2Fetc", "..", "r1%2F..%2F..", "R1", "x"]) {
      const res = await get(`/api/runs/${bad}/events`);
      expect([400, 404]).toContain(res.status);
    }
    expect((await get("/api/compare?runs=../a,../b")).status).toBe(400);
  });
});

describe("jig ui: the stream", () => {
  test("delivers lines appended to a live log, and ends with run.end", async () => {
    const dir = join(RUNS, LIVE_ID);
    const res = await get(`/api/runs/${LIVE_ID}/stream?after=0`);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const until = async (needle: string) => {
      while (!buf.includes(needle)) {
        const { value, done: end } = await reader.read();
        if (end) break;
        buf += dec.decode(value);
      }
    };
    await until('"run.start"');
    appendFileSync(liveFile(dir), `${JSON.stringify({ e: "stage.start", v: 1, ts: Date.now(), stage: "implement", visit: 1, harness: "fake" })}\n`);
    await until('"stage.start"');
    appendFileSync(liveFile(dir), `${JSON.stringify({ e: "run.end", v: 1, ts: Date.now(), run: LIVE_ID, status: "pass", ms: 1, tokens: 0 })}\n`);
    await until('"run.end"');
    expect(buf).toContain("stage.start");
    expect((await reader.read()).done).toBe(true); // the stream ends after run.end
  }, 10_000);
});

describe("jig ui: steering", () => {
  const live = () => {
    const id = `rsteer${Math.random().toString(36).slice(2, 8)}`;
    mkdirSync(join(RUNS, id), { recursive: true });
    writeFileSync(liveFile(join(RUNS, id)), `${JSON.stringify({ e: "run.start", v: 1, ts: Date.now(), run: id, task: "t", variant: "base", topo: "t0", stages: [], project: "/p" })}\n`);
    return id;
  };

  test("without the header, or from another origin, the command is refused", async () => {
    const id = live();
    expect((await post(`/api/runs/${id}/inbox`, { text: "hi" }, { origin: ui.url })).status).toBe(403);
    expect((await post(`/api/runs/${id}/inbox`, { text: "hi" }, { ...OWN })).status).toBe(403); // no Origin
    expect((await post(`/api/runs/${id}/inbox`, { text: "hi" }, { ...OWN, origin: "http://evil.example" })).status).toBe(403);
    expect(() => readFileSync(inboxFile(join(RUNS, id)))).toThrow();
  });

  test("with both, a parsed command is appended to the inbox", async () => {
    const id = live();
    const ok = await post(`/api/runs/${id}/inbox`, { text: "use fixed discounts" }, { ...OWN, origin: ui.url });
    expect(ok.status).toBe(202);
    await post(`/api/runs/${id}/inbox`, { text: "/pause" }, { ...OWN, origin: ui.url });
    expect((await post(`/api/runs/${id}/inbox`, { text: "/nonsense" }, { ...OWN, origin: ui.url })).status).toBe(400);
    const lines = readFileSync(inboxFile(join(RUNS, id)), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toEqual([{ c: "steer", text: "use fixed discounts" }, { c: "pause" }]);
  });

  test("a run that has ended takes no commands", async () => {
    const res = await post(`/api/runs/${done.run}/inbox`, { text: "hi" }, { ...OWN, origin: ui.url });
    expect(res.status).toBe(409);
  });
});

describe("jig ui: the page and the server agree", () => {
  test("every /api/ path the page's app.js uses exists in the server", async () => {
    const src = readFileSync(join(JIG_ROOT, "packages/ui/static/app.js"), "utf8");
    const paths = [...src.matchAll(/`(\/api\/[^`]*)`|"(\/api\/[^"]*)"/g)].map((m) => (m[1] ?? m[2]).replace(/\$\{id\}/g, done.run).replace(/\$\{ids\.join\(","\)\}/g, `${done.run},${LIVE_ID}`).replace(/\$\{events\.length\}/g, "0"));
    expect(paths.length).toBeGreaterThanOrEqual(5);
    for (const p of paths) {
      const res = p.endsWith("/inbox") ? await post(p, { text: "x" }) : p.includes("/stream") ? await get(`/api/runs/${done.run}/events`) : await get(p);
      expect(res.status, p).not.toBe(404);
      if (p.includes("/stream")) expect((await get(p)).headers.get("content-type")).toContain("text/event-stream");
    }
  });
});
