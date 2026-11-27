// lsf MCP proxy (spike): one stdio MCP server per agent session, composed from the
// stage config. Spawns upstream MCP servers (any language), exposes only allowed tools
// as <server>__<tool>, forwards calls, records numbers only (tool, server, ms, status, bytes).
//
// Config: LSF_PROXY_CONFIG = JSON { run, node, telemetry, upstreams: [{ name, command, args, env, allow }] }
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync } from "node:fs";

type Upstream = { name: string; command: string; args: string[]; env?: Record<string, string>; allow: string[] };
const cfg = JSON.parse(process.env.LSF_PROXY_CONFIG!) as { run: string; node: string; telemetry: string; upstreams: Upstream[] };

const emit = (rec: Record<string, unknown>) =>
  appendFileSync(cfg.telemetry, JSON.stringify({ ts: Date.now(), run: cfg.run, node: cfg.node, source: "mcp-proxy", ...rec }) + "\n");

class Client {
  proc: ChildProcess; id = 0; pending = new Map<number, (m: any) => void>(); buf = "";
  constructor(public up: Upstream) {
    this.proc = spawn(up.command, up.args, { stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, ...(up.env ?? {}) } });
    this.proc.stdout!.on("data", (d) => {
      this.buf += d; let i;
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
        try { const m = JSON.parse(line); if (m.id !== undefined && this.pending.has(m.id)) { this.pending.get(m.id)!(m); this.pending.delete(m.id); } } catch {}
      }
    });
  }
  call(method: string, params: unknown): Promise<any> {
    const id = ++this.id;
    this.proc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return new Promise((r) => { this.pending.set(id, r); setTimeout(() => r({ error: { message: "upstream timeout" } }), 30_000); });
  }
  notify(method: string) { this.proc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n"); }
}

const routes = new Map<string, { client: Client; tool: string }>();
let exposed: any[] = [];
let ready: Promise<void> | null = null;

async function compose(protocolVersion: string) {
  for (const up of cfg.upstreams) {
    const t0 = Date.now();
    const c = new Client(up);
    const init = await c.call("initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "lsf-proxy", version: "0.0.1" } });
    if (init.error) { emit({ span: "upstream", server: up.name, status: "error", ms: Date.now() - t0 }); continue; }
    c.notify("notifications/initialized");
    const list = await c.call("tools/list", {});
    const all = list.result?.tools ?? [];
    const allowed = all.filter((t: any) => up.allow.includes(t.name));
    for (const t of allowed) {
      const name = `${up.name}__${t.name}`;
      routes.set(name, { client: c, tool: t.name });
      exposed.push({ ...t, name });
    }
    emit({ span: "upstream", server: up.name, status: "ok", ms: Date.now() - t0, tools_total: all.length, tools_exposed: allowed.length });
  }
}

const out = (m: unknown) => process.stdout.write(JSON.stringify(m) + "\n");
let buf = "";
process.stdin.on("data", async (d) => {
  buf += d; let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let m: any; try { m = JSON.parse(line); } catch { continue; }
    if (m.id === undefined) continue;
    if (m.method === "initialize") {
      emit({ span: "harness_connected" });
      ready = compose(m.params?.protocolVersion ?? "2025-06-18");
      out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "lsf", version: "0.0.1" } } });
    } else if (m.method === "tools/list") {
      await ready;
      emit({ span: "tools_listed", tools_exposed: exposed.length });
      out({ jsonrpc: "2.0", id: m.id, result: { tools: exposed } });
    } else if (m.method === "tools/call") {
      await ready;
      const r = routes.get(m.params?.name);
      const [server, tool] = (m.params?.name ?? "").split("__");
      if (!r) {
        emit({ span: "tool", server, tool, status: "denied_not_exposed", ms: 0 });
        out({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "tool not available in this stage" } });
        continue;
      }
      const t0 = Date.now();
      const res = await r.client.call("tools/call", { name: r.tool, arguments: m.params?.arguments ?? {} });
      const bytes = JSON.stringify(res.result ?? res.error ?? {}).length;
      emit({ span: "tool", server, tool, status: res.error ? "error" : res.result?.isError ? "tool_error" : "ok", ms: Date.now() - t0, bytes });
      out({ jsonrpc: "2.0", id: m.id, ...(res.error ? { error: res.error } : { result: res.result }) });
    } else if (m.method === "ping") out({ jsonrpc: "2.0", id: m.id, result: {} });
    else out({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "method not found" } });
  }
});
