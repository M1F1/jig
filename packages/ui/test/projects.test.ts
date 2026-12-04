// jig-ui over a jig home written here as the contracts describe it (docs/CONTRACTS.md): a project
// workspace that is a git repository of two commits, the repo it scanned, and a run that read the first.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { LiveEvent } from "@jig/contracts/live.ts";
import type { PageView, ProjectRow, ProjectView, RunContext } from "@jig/contracts/project-api.ts";
import { startUi } from "../src/ui.ts";

const home = mkdtempSync(join(tmpdir(), "jig-ui-projects-"));
const repo = join(home, "code", "api");
const ws = join(home, "projects", "shop");
const RUN = "rwithcontext";

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", "-C", cwd, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
const put = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const commit = (dir: string, message: string) => {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
  return git(dir, "rev-parse", "HEAD");
};

const flows = {
  v: 1,
  repos: [{ id: "api", entries: [], sinks: [], settings: [], contracts: [], services: [], modules: { parts: [], edges: [], groups: [] }, paths: [] }],
  system: { nodes: [{ id: "repo:api", label: "api", kind: "service", sources: ["api:src/a.ts:1"] }], edges: [] },
};

let first = "";
let second = "";
let ui: ReturnType<typeof startUi>;

beforeAll(() => {
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  put(join(repo, "src/a.ts"), "export const a = 1;\n");
  const scanned = commit(repo, "code");
  const blob = git(repo, "rev-parse", "HEAD:src/a.ts");

  mkdirSync(ws, { recursive: true });
  git(ws, "init", "-q", "-b", "main");
  put(join(ws, "project.yaml"), `name: shop\nrepos:\n  - id: api\n    path: ${repo}\n    commit: "${scanned}"\n`);
  put(join(ws, "map.json"), JSON.stringify({ v: 1, name: "shop", repos: [], sameOrigin: [], shared: [], dependsOn: [], mentions: [] }));
  put(join(ws, "insights.json"), JSON.stringify({ v: 1, repos: [] }));
  put(join(ws, "flows.json"), JSON.stringify(flows));
  first = commit(ws, "scan: api");

  put(join(ws, "wiki/index.md"), "# Index\n\n- [Overview](overview.md)\n");
  put(join(ws, "wiki/overview.md"), `---\ntitle: Overview\nkind: overview\nsources:\n  - {repo: api, path: src/a.ts, blob: ${blob}}\n---\n## A\n\nSee [api:src/a.ts:1].\n`);
  put(join(ws, "stacks/local/stack.yaml"), "services:\n  web: {port: 80, kind: http}\n");
  put(join(ws, "wiki/proposals/pabc.md"), `---\npage: concepts/x.md\ntitle: A thing\nsources: [{repo: api, path: src/a.ts}]\nrun: ${RUN}\nstage: implement\ncreated: now\n---\ntext\n`);
  second = commit(ws, "proposals: pabc");
  put(join(home, "stacks/jig-up/state.json"), JSON.stringify({ id: "up1", project: "shop", stack: "local", by: "hand", ports: { web: 5555 }, def: { services: { web: { port: 80, kind: "http" } } } }));

  const run = join(home, "runs", RUN);
  const events: LiveEvent[] = [
    { e: "run.start", ts: 1000, run: RUN, task: "change a", variant: "base", topo: "t", stages: [{ id: "implement", harness: "fake" }], project: repo, context_commit: first },
    { e: "tool", ts: 1100, src: "proxy", stage: "implement", visit: 1, server: "context", tool: "wiki", status: "ok", ms: 1, bytes: 1, calls: 1, args: '{"page":"overview.md"}' },
  ];
  put(join(run, "live.ndjson"), events.map((e) => `${JSON.stringify({ v: 1, ...e })}\n`).join(""));
  put(join(run, "factory.json"), JSON.stringify({ config: { workflow: { implement: { harness: "fake", context: "shop" } } } }));
  put(join(run, "diff.patch"), "diff --git a/src/a.ts b/src/a.ts\n");

  ui = startUi({ runsDir: join(home, "runs"), uiDir: join(import.meta.dir, "../static"), port: 0 });
});
afterAll(() => ui?.stop());

const get = async <T>(path: string, status = 200): Promise<T> => {
  const res = await fetch(`${ui.url}${path}`);
  expect([path, res.status]).toEqual([path, status]);
  return (await res.json()) as T;
};

describe("jig-ui projects", () => {
  test("lists the workspaces", async () => {
    expect(await get<ProjectRow[]>("/api/projects")).toMatchObject([{ name: "shop", repos: ["api"], pages: 1, stale: 0, stacks: ["local"], runs: 1 }]);
  });

  test("the project at each commit differs as the commits do", async () => {
    const now = await get<ProjectView>("/api/projects/shop");
    expect(now).toMatchObject({ commit: second, current: true, wiki: { pages: [{ path: "overview.md", moved: [] }], proposals: [{ id: "pabc", state: "waiting" }] }, stacks: [{ name: "local" }], runs: [{ id: RUN }] });
    expect(now.ups).toEqual([{ id: "up1", stack: "local", by: "hand", services: [{ name: "web", address: "http://127.0.0.1:5555" }] }]);
    const then = await get<ProjectView>(`/api/projects/shop?at=${first.slice(0, 7)}`);
    expect(then).toMatchObject({ commit: first, current: false, stacks: [], wiki: { pages: [], proposals: [] } });
    expect(then.wiki.index).toBeUndefined();
    expect(await get<unknown[]>("/api/projects/shop/commits")).toHaveLength(2);
  });

  test("a wiki page is served with its cited lines; nothing outside the layout is", async () => {
    expect(await get<PageView>("/api/projects/shop/wiki/overview.md")).toMatchObject({ front: { title: "Overview" }, moved: [], cites: { "api:src/a.ts:1": "export const a = 1;" } });
    await get("/api/projects/shop/wiki/..%2Fproject.yaml", 404);
    await get("/api/projects/shop/wiki/concepts%2F..%2F..%2Fproject.yaml", 404);
    await get("/api/projects/shop/wiki/proposals/pabc.md", 404);
    await get(`/api/projects/shop/wiki/overview.md?at=${first}`, 404);
  });

  test("unknown names and commits are 404s", async () => {
    await get("/api/projects/shop?at=0000000", 404);
    await get("/api/projects/shop?at=HEAD", 404);
    await get("/api/projects/other", 404);
    await get("/api/projects/..%2Fshop", 404);
  });

  test("a run's context: the tool calls, its proposals and the touched flows", async () => {
    const c = await get<RunContext>(`/api/runs/${RUN}/context`);
    expect(c).toMatchObject({ project: "shop", commit: first, repo: "api", changed: { files: ["src/a.ts"], from: "diff" } });
    expect(c.calls).toMatchObject([{ tool: "wiki", reached: { page: "overview.md" } }]);
    expect(c.proposals).toMatchObject([{ id: "pabc", state: "waiting" }]);
    expect(c.touched).toEqual([{ what: "node", id: "repo:api", label: "api", file: "src/a.ts" }]);
  });

  test("the Host check holds and the routes only read", async () => {
    for (const path of ["/api/projects", "/api/projects/shop", `/api/runs/${RUN}/context`]) {
      expect((await fetch(`${ui.url}${path}`, { headers: { host: "evil.example" } })).status).toBe(403);
      expect((await fetch(`${ui.url}${path}`, { method: "POST" })).status).toBe(403);
      expect((await fetch(`${ui.url}${path}`, { method: "POST", headers: { "x-jig-ui": "1", origin: ui.url } })).status).toBe(405);
    }
  });
});

// ---------- the browser's own scripts, over a stub of the DOM, against this server ----------

type El = { tag: string; attrs: Record<string, unknown>; children: unknown[]; value?: string };
const element = (tag: string, attrs: Record<string, unknown> = {}, ...kids: unknown[]) => {
  const el = {
    tag, attrs, children: kids.flat(Number.POSITIVE_INFINITY).filter((x) => x !== undefined && x !== null && x !== false),
    append: (...xs: unknown[]) => void el.children.push(...xs),
    replaceChildren: (...xs: unknown[]) => {
      el.children = xs;
    },
    setAttribute: (k: string, v: unknown) => {
      el.attrs[k] = v;
    },
    addEventListener: () => {},
  };
  return el;
};
const textOf = (x: unknown): string => (typeof x === "string" ? x : ((x as El).children ?? []).map(textOf).join(" "));

describe("the project pages in the browser", () => {
  test("the list, each tab and a run's context panel are drawn", async () => {
    const root = join(import.meta.dir, "../..");
    const built = await Bun.build({
      entrypoints: [join(root, "ui/static/project.js")],
      plugins: [{
        name: "urls",
        setup: (b) => {
          b.onResolve({ filter: /^\/(diagram\.js|contracts\/)/ }, (a) => ({ path: a.path === "/diagram.js" ? join(root, "ui/static/diagram.js") : join(root, "contracts", a.path.slice("/contracts/".length)) }));
        },
      }],
    });
    const view = await import(`data:text/javascript;base64,${Buffer.from(await built.outputs[0].text()).toString("base64")}`);
    let shown: unknown[] = [];
    const dom = { h: element, s: element, pill: (s: string) => element("span", {}, s), api: (path: string) => get(path), mount: (...nodes: unknown[]) => (shown = nodes) };
    const page = async (query: Record<string, string>) => {
      await view.projectView(dom, "shop", undefined, query);
      return shown.map(textOf).join(" ");
    };

    await view.projectsView(dom);
    expect(shown.map(textOf).join(" ")).toContain("shop");
    expect(await page({})).toContain("Relations");
    expect(await page({ tab: "flows" })).toContain("api");
    expect(await page({ tab: "wiki", page: "overview.md" })).toContain("fresh");
    expect(await page({ tab: "stacks" })).toContain("http://127.0.0.1:5555");
    expect(await page({ tab: "runs" })).toContain("change a");
    const panel = view.contextPanel(dom, await get(`/api/runs/${RUN}/context`)).map(textOf).join(" ");
    expect(panel).toContain("context__wiki");
    expect(panel).toContain("src/a.ts");
    expect((await fetch(`${ui.url}/contracts/markdown.ts`)).status).toBe(200);
  });
});
