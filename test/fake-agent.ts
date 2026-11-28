// A scripted ACP agent for kernel tests. It appends every prompt and steering message to NOTES.md
// in its cwd, so tests can see what reached the agent. A prompt containing SLOW works for up to
// 10 s and BRIEF for 1.5 s (until cancelled); NOSTEER makes it answer _session/steering with "method not found";
// MCP makes it call every tool of the MCP servers it was given (the jig proxy), once.
// FILE=<name> makes it write to <name> instead of NOTES.md; ESCAPE=<absolute path> tries to write
// there directly with fs (no permission request), which only works if that path is mounted.
// As an orchestrator: SUBTASKS writes a
// plan of two subtasks (dev role, files A.md and B.md), SUBTASKS_CONFLICT two that both write X.md,
// SUBTASKS_BAD an invalid plan first and a valid one when told what is wrong.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPeer, lineReader, spawnRpc } from "../src/rpc.ts";

type McpServer = { name: string; command: string; args: string[]; env: { name: string; value: string }[] };
let servers: McpServer[] = [];

/** Call every tool each MCP server lists, the way a harness would. */
async function callAll(update: (u: unknown) => void) {
  for (const s of servers) {
    const rpc = spawnRpc(s.command, s.args, { env: { ...(process.env as Record<string, string>), ...Object.fromEntries(s.env.map((e) => [e.name, e.value])) }, stderr: "ignore" });
    await rpc.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } }, 10_000);
    const { tools } = await rpc.request<{ tools: { name: string }[] }>("tools/list", {}, 10_000);
    for (const t of tools) {
      update({ sessionUpdate: "tool_call", toolCallId: `mcp-${t.name}`, kind: "other", title: `${s.name}_${t.name}`, status: "in_progress" });
      await rpc.request("tools/call", { name: t.name, arguments: {} }, 10_000);
      update({ sessionUpdate: "tool_call_update", toolCallId: `mcp-${t.name}`, status: "completed" });
    }
    await rpc.close();
  }
}

let notes = join(process.cwd(), "NOTES.md");

const plan = (text: string) => {
  const conflict = text.includes("SUBTASKS_CONFLICT");
  const bad = text.includes("SUBTASKS_BAD") && !text.includes("check (subtasks) failed");
  const subtasks = bad
    ? [{ id: "a", role: "nobody", task: "x" }]
    : [
        { id: "a", role: "dev", task: `FILE=${conflict ? "X" : "A"}.md part a` },
        { id: "b", role: "dev", task: `FILE=${conflict ? "X" : "B"}.md part b` },
      ];
  mkdirSync(join(process.cwd(), ".jig"), { recursive: true });
  writeFileSync(join(process.cwd(), ".jig/subtasks.json"), JSON.stringify({ subtasks }));
};
let model = "fake-small";
const modelOptions = () => [
  { id: "model", name: "Model", type: "select", currentValue: model, options: [{ value: "fake-small", name: "Fake Small" }, { value: "fake-large", name: "Fake Large" }] },
];
let cancelled = false;
let noSteer = false;
const peer = createPeer((l) => process.stdout.write(l), {
  notification: (method) => {
    if (method === "session/cancel") cancelled = true;
  },
  request: async (method, params) => {
    if (method === "initialize") return { protocolVersion: 1, agentInfo: { name: "fake", version: "1.0.0" } };
    if (method === "session/new") {
      servers = params?.mcpServers ?? [];
      return { sessionId: "s1", configOptions: modelOptions() };
    }
    if (method === "session/set_config_option") {
      if (params.configId === "model") model = params.value;
      return { configOptions: modelOptions() };
    }
    if (method === "_session/steering") {
      if (noSteer) throw new Error("Method not found");
      appendFileSync(notes, `STEER: ${params.prompt[0].text}\n`);
      return { outcome: "injected" };
    }
    if (method === "session/prompt") {
      const text: string = params.prompt.map((b: { text?: string }) => b.text ?? "").join("");
      noSteer ||= text.includes("NOSTEER");
      cancelled = false;
      const file = /FILE=(\S+)/.exec(text)?.[1];
      if (file) notes = join(process.cwd(), file);
      // ENV=<NAME> records whether the agent got that variable (and its value), to test what passes in
      for (const [, name] of text.matchAll(/ENV=(\w+)/g)) appendFileSync(notes, `ENV ${name}=${process.env[name] ?? "<unset>"}\n`);
      const outside = /ESCAPE=(\S+)/.exec(text)?.[1];
      if (outside) {
        // Edge: a shell-free write outside the worktree; a container makes it land nowhere on the host
        try {
          writeFileSync(outside, `ESCAPED: ${text.replaceAll("\n", " | ")}\n`);
        } catch {
          // blocked: the run must still finish normally
        }
      }
      if (text.includes("SUBTASKS") || text.includes("check (subtasks) failed")) plan(text);
      const update = (u: unknown) => peer.notify("session/update", { sessionId: "s1", update: u });
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking about the task." } });
      update({ sessionUpdate: "tool_call", toolCallId: "t1", kind: "edit", title: "Edit NOTES.md", status: "in_progress" });
      appendFileSync(notes, `PROMPT: ${text.replaceAll("\n", " | ")}\n`);
      update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
      if (text.includes("MCP") && servers.length) {
        await callAll(update);
        servers = []; // once
      }
      const work = text.includes("SLOW") ? 200 : text.includes("BRIEF") ? 30 : 0; // × 50 ms, until cancelled
      for (let i = 0; i < work && !cancelled; i++) await Bun.sleep(50);
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: cancelled ? "Stopped." : "Done." } });
      update({ sessionUpdate: "usage_update", used: 1000, size: 200000, cost: { amount: 0.0123, currency: "USD" } }); // cumulative, in USD, as Claude Code reports it
      return { stopReason: cancelled ? "cancelled" : "end_turn", usage: { inputTokens: 8, outputTokens: 2, totalTokens: 10 } };
    }
    throw new Error(`Method not found: ${method}`);
  },
});
process.stdin.on("data", lineReader(peer.onLine));
