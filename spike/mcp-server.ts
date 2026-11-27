// Minimal stdio MCP server exposing one tool: check_file.
// The agent spawns it per session (ACP session/new mcpServers), so every call is
// counted on our side. Telemetry holds numbers only: no paths, no compiler output.
import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename } from "node:path";

const TELEMETRY = process.env.LSF_TELEMETRY!;
const WORKDIR = process.env.LSF_WORKDIR!;
const TSC = process.env.LSF_TSC!;
const RUN = process.env.LSF_RUN ?? "unknown";
const NODE = process.env.LSF_NODE ?? "unknown";

function emit(rec: Record<string, unknown>) {
  appendFileSync(TELEMETRY, JSON.stringify({ ts: Date.now(), run: RUN, node: NODE, source: "mcp", ...rec }) + "\n");
}

function reply(id: unknown, result: unknown) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}
function fail(id: unknown, code: number, message: string) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");
}

const TOOLS = [
  {
    name: "check_file",
    description:
      "Type-check the project and return the TypeScript errors reported for one file. Call it after editing a file.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "File path relative to the project root, e.g. src/math.ts" } },
      required: ["path"],
    },
  },
];

function checkFile(path: string) {
  const t0 = Date.now();
  const r = spawnSync(TSC, ["--noEmit", "-p", WORKDIR], { cwd: WORKDIR, encoding: "utf8" });
  const lines = (r.stdout + r.stderr).split("\n").filter((l) => /error TS\d+/.test(l));
  const name = basename(path ?? "");
  const mine = lines.filter((l) => name && l.includes(name));
  emit({ span: "tool", tool: "check_file", ms: Date.now() - t0, errors_in_file: mine.length, errors_total: lines.length });
  return mine.length ? `${mine.length} error(s) in ${path}:\n${mine.join("\n")}` : `No TypeScript errors in ${path}.`;
}

let buf = "";
process.stdin.on("data", (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg: any;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id === undefined) continue; // notifications
    switch (msg.method) {
      case "initialize":
        reply(msg.id, {
          protocolVersion: msg.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "lsf", version: "0.0.1" },
        });
        break;
      case "ping":
        reply(msg.id, {});
        break;
      case "tools/list":
        reply(msg.id, { tools: TOOLS });
        break;
      case "tools/call":
        if (msg.params?.name === "check_file") {
          reply(msg.id, { content: [{ type: "text", text: checkFile(msg.params?.arguments?.path) }], isError: false });
        } else fail(msg.id, -32602, "unknown tool");
        break;
      default:
        fail(msg.id, -32601, "method not found");
    }
  }
});
