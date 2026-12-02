// `jig context mcp <name>`: the context tools as an MCP server over stdio, for any agent, inside jig or outside it
// (docs/specs/context.md, section 4). Also the probe `jig check` makes of a project's own MCP servers.
import { MCP_PREFIX, answerContext, contextTools } from "./answers.ts";
import type { ProjectServer } from "./project.ts";
import { loadContext } from "./workspace-run.ts";
import { type RpcMessage, lineReader, parseMessage, spawnRpc } from "@jig/contracts/rpc.ts";

const PROTOCOL = "2025-06-18";

/** Edge: the answer to one JSON-RPC request; the workspace is read on every call, so a refresh shows at once. */
export function handleMcp(dir: string, m: RpcMessage): Partial<RpcMessage> {
  switch (m.method) {
    case "initialize":
      return { result: { protocolVersion: m.params?.protocolVersion ?? PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: "jig-context", version: "0.0.1" } } };
    case "tools/list":
      return { result: { tools: contextTools(MCP_PREFIX) } };
    case "tools/call": {
      const name = String(m.params?.name ?? "");
      if (!name.startsWith(MCP_PREFIX)) return { error: { code: -32602, message: `unknown tool ${name}` } };
      try {
        const a = answerContext(loadContext(dir), name.slice(MCP_PREFIX.length), m.params?.arguments);
        return { result: { content: [{ type: "text", text: a.text }], isError: !a.ok } };
      } catch (e) {
        return { result: { content: [{ type: "text", text: (e as Error).message }], isError: true } };
      }
    }
    case "ping":
      return { result: {} };
    case "resources/list":
      return { result: { resources: [] } };
    case "prompts/list":
      return { result: { prompts: [] } };
    default:
      return { error: { code: -32601, message: "method not found" } };
  }
}

/** Edge: serve over this process's stdin and stdout until stdin ends. */
export function serveContextMcp(dir: string): Promise<void> {
  return new Promise((done) => {
    process.stdin.on(
      "data",
      lineReader((line) => {
        const m = parseMessage(line);
        if (!m || m.id === undefined) return; // notifications need no answer
        process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: m.id, ...handleMcp(dir, m) })}\n`);
      }),
    );
    process.stdin.on("end", () => done());
  });
}

/** Edge: start one of a project's MCP servers and list its tools; the variables it names must be set in this environment. */
export async function probeServer(s: ProjectServer, env: Record<string, string | undefined> = process.env): Promise<{ ok: boolean; tools: string[]; detail: string }> {
  const missing = s.env.filter((n) => env[n] === undefined);
  if (missing.length) return { ok: false, tools: [], detail: `${missing.join(", ")} not set in the environment` };
  const rpc = spawnRpc(s.command, s.args, { env: Object.fromEntries(Object.entries(env).flatMap(([k, v]) => (v === undefined ? [] : [[k, v]]))), stderr: "ignore" });
  try {
    await rpc.request("initialize", { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "jig-check", version: "0.0.1" } }, 30_000);
    rpc.notify("notifications/initialized");
    const tools = ((await rpc.request<{ tools?: { name: string }[] }>("tools/list", {}, 30_000)).tools ?? []).map((t) => t.name);
    return { ok: tools.length > 0, tools, detail: tools.length ? `${tools.length} tool(s)` : "it lists no tools" };
  } catch (e) {
    return { ok: false, tools: [], detail: (e as Error).message };
  } finally {
    await rpc.close();
  }
}
