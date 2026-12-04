// Browser adapter: `jig ui` (`jig-ui`) serves a local page over the run directories. It reads only the
// contracts (docs/CONTRACTS.md): the live log, the stats reducer, the run summary and the records next
// to each run (factory.json, graph.json, env.json).
// Everything stays on 127.0.0.1: the live log holds content (agent text, diffs, your messages).
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { latestLimits } from "@jig/contracts/limit-readings.ts";
import { type Command, type LiveEvent, followRun, liveFile, parseInput, readLive, readRun, sendCommand } from "@jig/contracts/live.ts";
import { sweepTraces } from "@jig/contracts/machine.ts";
import type { FactoryJson, GraphJson } from "@jig/contracts/run-files.ts";
import { modelsOf } from "@jig/contracts/models.ts";
import { statsOf } from "@jig/contracts/stats.ts";
import { subagentsOf } from "@jig/contracts/subagents.ts";
import { todoLists } from "@jig/contracts/todos.ts";
import { type RunSummary, runSummary } from "@jig/contracts/summary.ts";
import { commits, pageView, projectRows, projectView, runContext, workspace } from "./projects.ts";
import { NO_GRAPH, compareRuns, graphLayout, timelineOf } from "./ui-data.ts";

/** Run ids are what the kernel makes: `r` and base-36 characters. Never build a path from anything else. */
export const RUN_ID = /^r[0-9a-z]{1,40}$/;

const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" };
const SECURITY = { "content-security-policy": "default-src 'self'", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-store" };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...SECURITY, "content-type": "application/json; charset=utf-8" } });
const fail = (status: number, error: string) => json({ error }, status);

/** Edge: a JSON file next to a run, or undefined. */
const readJson = <T>(file: string): T | undefined => {
  try {
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : undefined;
  } catch {
    return undefined;
  }
};

const factoryOf = (dir: string) => readJson<FactoryJson>(join(dir, "factory.json"));

/** Edge: the run's graph.json, when it has one that can be drawn. */
const graphOf = (dir: string) => {
  const g = readJson<GraphJson>(join(dir, "graph.json"));
  return Array.isArray(g?.stages) && Array.isArray(g.edges) ? g : undefined;
};

/** Pure: the agents of each swarm stage, from the events (what the graph nests inside a stage). */
export const swarmAgents = (events: LiveEvent[]): Record<string, string[]> =>
  Object.fromEntries(events.flatMap((e) => (e.e === "swarm.start" ? [[e.stage, e.agents.map((a) => `${e.stage}/${a.subtask}`)] as const] : [])));

/** Pure: is this request from our own page? The Host and Origin must be the server's own, which blocks other web pages (CSRF, DNS rebinding).
 * `allowed` are further hosts a person named (`--allow-host`), such as a tailnet name a local HTTPS proxy serves the UI under; their origin may be http or https. */
export const sameOrigin = (host: string | null, origin: string | null, port: number, allowed: string[] = []) => {
  const own = [`127.0.0.1:${port}`, `localhost:${port}`];
  const origins = [...own.map((h) => `http://${h}`), ...allowed.flatMap((h) => [`http://${h}`, `https://${h}`])];
  return !!host && [...own, ...allowed].includes(host) && (origin === null || origins.includes(origin));
};

/** The pure contracts the page runs too, so that it reads a run as the terminal does. */
export const SHARED = ["flows-layout.ts", "flows-read.ts", "markdown.ts", "wiki-fresh.ts", "stats.ts","trace.ts", "trace-format.ts", "limits.ts", "models.ts", "todos.ts", "usage.ts", "subagents.ts"];
const transpiler = new Bun.Transpiler({ loader: "ts" });
/** Edge: a shared contract as the browser runs it: its types stripped, its relative imports as they are. */
const browserModule = (name: string) => transpiler.transformSync(readFileSync(Bun.resolveSync(`@jig/contracts/${name}`, import.meta.dir), "utf8"));

export type UiOptions = { runsDir: string; uiDir: string; port?: number; allowHosts?: string[] };

/** Edge: start the server. `port: 0` picks a free port (tests). */
export function startUi(o: UiOptions) {
  const dirOf = (id: string) => join(o.runsDir, id);
  const ids = () => (existsSync(o.runsDir) ? readdirSync(o.runsDir).filter((r) => RUN_ID.test(r) && existsSync(liveFile(dirOf(r)))) : []);
  const summary = (id: string): RunSummary => runSummary(id, readLive(dirOf(id)), factoryOf(dirOf(id)), Date.now());
  const home = dirname(o.runsDir); // the jig home: the workspaces and the ups are beside the runs
  // listing runs also deletes the kept traces that are too old
  const sweep = () => {
    const said = sweepTraces(home);
    if (said) console.log(`jig ui: ${said}`);
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: o.port ?? 4600,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const port = server.port as number;
      const allowed = o.allowHosts ?? [];
      if (!sameOrigin(req.headers.get("host"), null, port, allowed)) return fail(403, "unexpected host");
      const post = req.method === "POST";
      if (post && (req.headers.get("x-jig-ui") !== "1" || req.headers.get("origin") === null || !sameOrigin(req.headers.get("host"), req.headers.get("origin"), port, allowed))) return fail(403, "cross-origin request refused");
      if (req.method !== "GET" && !post) return fail(405, "method not allowed");

      if (url.pathname === "/api/limits") {
        if (post) return fail(405, "method not allowed");
        const now = Date.now();
        return json(latestLimits(o.runsDir).map((r) => ({ ...r, age_ms: Math.max(0, now - r.ts) })));
      }

      if (url.pathname === "/api/compare") {
        if (post) return fail(405, "method not allowed");
        const wanted = (url.searchParams.get("runs") ?? "").split(",").filter(Boolean);
        if (wanted.length < 2 || wanted.length > 6 || !wanted.every((r) => RUN_ID.test(r))) return fail(400, "runs: 2 to 6 run ids");
        if (!wanted.every((r) => existsSync(liveFile(dirOf(r))))) return fail(404, "no such run");
        const runs = wanted.map(summary);
        return json({ runs, ...compareRuns(runs) });
      }
      if (url.pathname === "/api/projects" || url.pathname.startsWith("/api/projects/")) {
        if (post) return fail(405, "method not allowed");
        return projects(home, url);
      }

      const m = /^\/api\/runs(?:\/([^/]+)(?:\/(events|stream|inbox|context))?)?$/.exec(url.pathname);
      if (url.pathname.startsWith("/api/") && !m) return fail(404, "no such route");
      if (m) {
        const [, id, part] = m;
        if (post !== (part === "inbox")) return fail(405, "method not allowed");
        if (!id) {
          sweep();
          return json(ids().map(summary).sort((a, b) => Number(b.live) - Number(a.live) || (b.start ?? 0) - (a.start ?? 0)));
        }
        if (!RUN_ID.test(id)) return fail(400, "bad run id");
        const dir = dirOf(id);
        if (!existsSync(liveFile(dir))) return fail(404, "no such run");
        if (!part) {
          const events = readLive(dir);
          const factory = factoryOf(dir);
          const graph = graphOf(dir);
          return json({
            summary: runSummary(id, events, factory, Date.now()), stats: statsOf(events, Date.now()), models: modelsOf(events), todos: todoLists(events), subagents: subagentsOf(events), factory, env: readJson(join(dir, "env.json")), timeline: timelineOf(events),
            ...(graph ? { graph: graphLayout(graph, swarmAgents(events)) } : { graph_missing: NO_GRAPH }),
          });
        }
        if (part === "context") return json(runContext(home, dir, id) ?? null); // null: the run has none, or its workspace commit is gone
        if (part === "events") {
          const after = Math.max(0, Number(url.searchParams.get("after") ?? 0) || 0);
          const events = readRun(dir); // with the full updates, where the trace is there
          return json({ events: events.slice(after), next: events.length });
        }
        if (part === "stream") return stream(dir, Math.max(0, Number(url.searchParams.get("after") ?? 0) || 0), req.signal);
        return inbox(dir, id, await req.text());
      }

      const shared = /^\/contracts\/([a-z-]+\.ts)$/.exec(url.pathname)?.[1];
      if (shared !== undefined) {
        return SHARED.includes(shared) ? new Response(browserModule(shared), { headers: { ...SECURITY, "content-type": TYPES[".js"] } }) : fail(404, "not found");
      }

      const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      const ext = /\.[a-z]+$/.exec(file)?.[0] ?? "";
      if (!/^[a-z-]+\.[a-z]+$/.test(file) || !TYPES[ext] || !existsSync(join(o.uiDir, file))) return fail(404, "not found");
      return new Response(Bun.file(join(o.uiDir, file)), { headers: { ...SECURITY, "content-type": TYPES[ext] } });
    },
  });

  return { url: `http://127.0.0.1:${server.port}`, port: server.port as number, stop: () => server.stop(true) };
}

const decoded = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return undefined;
  }
};

/** Edge: the read-only project routes. Anything that is not a listed workspace, one of its commits or a page of its wiki is a 404. */
function projects(home: string, url: URL) {
  if (url.pathname === "/api/projects") return json(projectRows(home));
  const m = /^\/api\/projects\/([^/]+)(?:\/(commits)|\/wiki\/(.+))?$/.exec(url.pathname);
  if (!m) return fail(404, "no such route");
  const [, name, history, page] = m;
  const w = workspace(home, name, url.searchParams.get("at") ?? undefined);
  if (!w) return fail(404, "no such project or commit");
  if (history) return json(commits(w));
  if (page === undefined) return json(projectView(home, w));
  const path = decoded(page);
  const view = path === undefined ? undefined : pageView(w, path);
  return view ? json(view) : fail(404, "no such page");
}

/** Edge: the run's events as server-sent events, by tailing its files. It ends after `run.end`. */
function stream(dir: string, after: number, signal: AbortSignal) {
  const enc = new TextEncoder();
  let stop = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      let n = 0;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        stop();
        try {
          c.close();
        } catch {}
      };
      stop = followRun(dir, (e) => {
        if (done || n++ < after) return;
        c.enqueue(enc.encode(`id: ${n}\ndata: ${JSON.stringify(e)}\n\n`));
        if (e.e === "run.end") finish();
      }, { everyMs: 100 });
      if (done) stop(); // a run that had ended was sent at once
      signal.addEventListener("abort", finish);
    },
    cancel: () => stop(),
  });
  return new Response(body, { headers: { ...SECURITY, "content-type": "text/event-stream; charset=utf-8", connection: "keep-alive" } });
}

/** Edge: a line typed in the browser becomes a command in the run's inbox, as in `jig watch`. */
function inbox(dir: string, id: string, raw: string) {
  const text = (() => {
    try {
      return String((JSON.parse(raw) as { text?: unknown }).text ?? "");
    } catch {
      return "";
    }
  })();
  const events = readLive(dir);
  if (events.some((e) => e.e === "run.end")) return fail(409, `run ${id} has ended`);
  const i = parseInput(text);
  if (i.c === "error") return fail(400, i.message);
  if (i.c === "help" || i.c === "status" || i.c === "stats" || i.c === "todos" || i.c === "subagents" || i.c === "detail") return fail(400, `/${i.c} is answered by the page itself`);
  sendCommand(dir, i as Command);
  return json({ ok: true, command: i }, 202);
}
