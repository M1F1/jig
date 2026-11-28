// jig MCP proxy: one stdio MCP server per agent session, composed from the stage config.
// - spawns upstream MCP servers (any language) and exposes only the allowed tools as <server>__<tool>
// - exposes agent-visible checks as tools check__<slot>
// - enforces per-tool budgets
// - resolves secret refs itself, so secret values never reach the agent's environment
// - records numbers only: server, tool, status, ms, response bytes, findings
// - and, for the person watching the run, the same calls with a short argument summary in the run's
//   local live log (live.ndjson: never telemetry)
//
// Started by the harness as: bun src/proxy.ts   (JIG_PROXY_CONFIG=<path to json>)
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { LIVE_VERSION } from "./live.ts";
import { type Check, render, runCheck } from "./plugins.ts";
import { type Rpc, type RpcMessage, lineReader, parseMessage, spawnRpc } from "./rpc.ts";
import { type Ctx, type EventBody, createSink } from "./telemetry.ts";

export type Upstream = { name: string; command: string; args: string[]; env: Record<string, string>; allow: string[] };
export type ProxyConfig = {
  ctx: Ctx;
  telemetry: string;
  cwd: string; // stage worktree, where checks run
  binDirs: string[];
  upstreams: Upstream[];
  checks: Check[];
  budget: Record<string, number>;
  report?: string; // dry run: per-upstream status (with tool names) is written here, not to telemetry
  live?: string; // the run's live log (local only), for jig watch and editors
  liveAt?: { stage: string; visit: number }; // how the live view names this stage (a swarm agent: swarm/subtask)
};

/** Pure: a short, single-line summary of tool arguments for the live view. */
export const argsSummary = (args: unknown) => {
  const s = args && typeof args === "object" && Object.keys(args).length ? JSON.stringify(args) : "";
  return s.length > 120 ? `${s.slice(0, 119)}…` : s;
};

type Tool = { name: string; description?: string; inputSchema: unknown };
type Route = { kind: "upstream"; rpc: Rpc; server: string; tool: string } | { kind: "check"; check: Check };
type UpstreamReport = { server: string; ok: boolean; missing: string[]; error?: string };
type Composed = { tools: Tool[]; routes: [string, Route][]; report: UpstreamReport; event: EventBody; rpc?: Rpc };

/** Resolve "ref:env:NAME" / "ref:keychain:service/account". Errors never contain the value. */
export function resolveSecret(v: string): string {
  if (!v.startsWith("ref:")) return v;
  const [, kind, ...rest] = v.split(":");
  const ref = rest.join(":");
  if (kind === "env") {
    const val = process.env[ref];
    if (val === undefined) throw new Error(`env ${ref} is not set`);
    return val;
  }
  if (kind === "keychain") {
    const [service, account] = ref.split("/");
    const r = spawnSync("security", ["find-generic-password", "-s", service, ...(account ? ["-a", account] : []), "-w"], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`keychain item ${service} not found`);
    return r.stdout.replace(/\n$/, "");
  }
  throw new Error(`unknown secret ref kind ${kind}`);
}

export const checkToolName = (c: Check) => `check__${c.slot.replaceAll(".", "_")}`;

const checkTool = (c: Check): [Tool, [string, Route]] => [
  { name: checkToolName(c), description: `Run the ${c.slot} check (${c.plugin}) on the current working tree and return its findings.`, inputSchema: { type: "object", properties: {} } },
  [checkToolName(c), { kind: "check", check: c }],
];

const failed = (up: Upstream, status: string, error: string, ms: number): Composed => ({
  tools: [],
  routes: [],
  report: { server: up.name, ok: false, missing: up.allow, error },
  event: { span: "upstream", server: up.name, status, ms, tools_total: 0, tools_exposed: 0 },
});

async function composeUpstream(up: Upstream, protocolVersion: string): Promise<Composed> {
  const t0 = Date.now();
  let env: Record<string, string>;
  try {
    env = Object.fromEntries(Object.entries(up.env).map(([k, v]) => [k, resolveSecret(v)]));
  } catch (e) {
    return failed(up, "secret_error", (e as Error).message, Date.now() - t0);
  }
  const rpc = spawnRpc(up.command, up.args, { env: { ...(process.env as Record<string, string>), ...env }, stderr: "ignore" });
  try {
    await rpc.request("initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "jig-proxy", version: "0.0.1" } }, 30_000);
    rpc.notify("notifications/initialized");
    const all: Tool[] = (await rpc.request<{ tools?: Tool[] }>("tools/list", {}, 30_000)).tools ?? [];
    const allowed = all.filter((t) => up.allow.includes(t.name));
    const missing = up.allow.filter((n) => !all.some((t) => t.name === n));
    return {
      rpc,
      tools: allowed.map((t) => ({ ...t, name: `${up.name}__${t.name}` })),
      routes: allowed.map((t) => [`${up.name}__${t.name}`, { kind: "upstream", rpc, server: up.name, tool: t.name }]),
      report: { server: up.name, ok: missing.length === 0, missing },
      event: { span: "upstream", server: up.name, status: missing.length ? "missing_tools" : "ok", ms: Date.now() - t0, tools_total: all.length, tools_exposed: allowed.length },
    };
  } catch (e) {
    void rpc.close();
    return failed(up, "error", (e as Error).message, Date.now() - t0);
  }
}

const splitName = (name: string) => {
  const [server, ...rest] = name.split("__");
  return { server: server || "unknown", tool: rest.join("__") || "unknown" };
};
const textResult = (text: string, isError = false) => ({ result: { content: [{ type: "text", text }], isError } });

export function startProxy(cfg: ProxyConfig) {
  const sink = createSink(cfg.telemetry, "proxy");
  const emit = (b: EventBody) => sink.emit(cfg.ctx, b);
  const at = cfg.liveAt ?? { stage: cfg.ctx.stage ?? "-", visit: cfg.ctx.visit ?? 1 };
  const live = (e: Record<string, unknown>) => {
    if (!cfg.live) return;
    try {
      appendFileSync(cfg.live, `${JSON.stringify({ v: LIVE_VERSION, ts: Date.now(), ...e, ...at, src: "proxy" })}\n`);
    } catch {
      // the live view is best effort; the agent's tool call must not fail because of it
    }
  };
  const calls = new Map<string, number>(); // the only mutable state: per-tool call counts for budgets
  const record = (b: Extract<EventBody, { span: "tool" }>, extra: { args?: string; summary?: string } = {}) => {
    emit(b);
    const name = `${b.server}__${b.tool}`;
    live({
      e: "tool", server: b.server, tool: b.tool, status: b.status, ms: b.ms, bytes: b.bytes, ...(b.findings !== undefined ? { findings: b.findings } : {}),
      calls: calls.get(name) ?? 0, ...(cfg.budget[name] !== undefined ? { budget: cfg.budget[name] } : {}), ...extra,
    });
  };
  let composed: Promise<{ tools: Tool[]; routes: Map<string, Route>; rpcs: Rpc[] }> | null = null;

  const compose = async (protocolVersion: string) => {
    const ups = await Promise.all(cfg.upstreams.map((u) => composeUpstream(u, protocolVersion)));
    ups.forEach((u) => {
      emit(u.event);
      if (u.event.span === "upstream") live({ e: "upstream", server: u.event.server, status: u.event.status, tools_exposed: u.event.tools_exposed, tools_total: u.event.tools_total, ms: u.event.ms });
    });
    if (cfg.report) writeFileSync(cfg.report, JSON.stringify(ups.map((u) => u.report)));
    const checks = cfg.checks.map(checkTool);
    return {
      tools: [...checks.map(([t]) => t), ...ups.flatMap((u) => u.tools)],
      routes: new Map<string, Route>([...checks.map(([, r]) => r), ...ups.flatMap((u) => u.routes)]),
      rpcs: ups.flatMap((u) => (u.rpc ? [u.rpc] : [])),
    };
  };

  const callCheck = (c: Check, server: string, tool: string) => {
    const t0 = Date.now();
    const r = runCheck(c, cfg.cwd, cfg.binDirs);
    const text = r.status === "pass" ? `${c.slot}: no findings.` : r.status === "error" ? `${c.slot}: check could not run.` : render(c, r);
    record({ span: "tool", server, tool, status: r.status === "error" ? "tool_error" : "ok", ms: Date.now() - t0, bytes: text.length, findings: r.findings }, { summary: `${r.status}` });
    return textResult(text);
  };

  const callUpstream = async (route: Extract<Route, { kind: "upstream" }>, args: unknown, server: string, tool: string) => {
    const t0 = Date.now();
    try {
      const result = await route.rpc.request<{ isError?: boolean }>("tools/call", { name: route.tool, arguments: args ?? {} }, 120_000);
      record({ span: "tool", server, tool, status: result?.isError ? "tool_error" : "ok", ms: Date.now() - t0, bytes: JSON.stringify(result ?? {}).length }, { args: argsSummary(args) });
      return { result };
    } catch (e) {
      record({ span: "tool", server, tool, status: "error", ms: Date.now() - t0, bytes: 0 }, { args: argsSummary(args) });
      return { error: { code: -32603, message: (e as Error).message } };
    }
  };

  const callTool = async (name: string, args: unknown) => {
    const { server, tool } = splitName(name);
    const route = (await composed)?.routes.get(name);
    if (!route) {
      record({ span: "tool", server, tool, status: "denied_not_exposed", ms: 0, bytes: 0 });
      return { error: { code: -32602, message: "tool not available in this stage" } };
    }
    const n = (calls.get(name) ?? 0) + 1;
    calls.set(name, n);
    if (cfg.budget[name] !== undefined && n > cfg.budget[name]) {
      record({ span: "tool", server, tool, status: "denied_budget", ms: 0, bytes: 0 });
      return textResult(`Budget for ${name} is exhausted in this stage.`, true);
    }
    return route.kind === "check" ? callCheck(route.check, server, tool) : callUpstream(route, args, server, tool);
  };

  const handle = async (m: RpcMessage): Promise<Partial<RpcMessage>> => {
    const pv = m.params?.protocolVersion ?? "2025-06-18";
    switch (m.method) {
      case "initialize":
        emit({ span: "harness_connected" });
        composed = compose(pv);
        return { result: { protocolVersion: pv, capabilities: { tools: {} }, serverInfo: { name: "jig", version: "0.0.1" } } };
      case "tools/list": {
        const tools = (await composed)?.tools ?? [];
        emit({ span: "tools_listed", tools_exposed: tools.length });
        return { result: { tools } };
      }
      case "tools/call":
        return callTool(m.params?.name ?? "", m.params?.arguments);
      case "ping":
        return { result: {} };
      case "resources/list":
        return { result: { resources: [] } };
      case "prompts/list":
        return { result: { prompts: [] } };
      default:
        return { error: { code: -32601, message: "method not found" } };
    }
  };

  process.stdin.on(
    "data",
    lineReader(async (line) => {
      const m = parseMessage(line);
      if (!m || m.id === undefined) return; // notifications need no answer
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...(await handle(m)) }) + "\n");
    }),
  );
  const shutdown = async () => {
    await Promise.all(((await composed)?.rpcs ?? []).map((r) => r.close()));
    process.exit(0);
  };
  process.stdin.on("end", shutdown);
  process.on("SIGTERM", shutdown);
}

if (import.meta.main) {
  const path = process.env.JIG_PROXY_CONFIG;
  if (!path) throw new Error("JIG_PROXY_CONFIG is not set");
  startProxy(JSON.parse(readFileSync(path, "utf8")) as ProxyConfig);
}
