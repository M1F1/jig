// A scripted ACP agent for kernel tests. It appends every prompt and steering message to NOTES.md
// in its cwd, so tests can see what reached the agent. A prompt containing SLOW works for up to
// 10 s and BRIEF for 1.5 s (until cancelled); NOSTEER makes it answer _session/steering with "method not found".
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createPeer, lineReader } from "../src/rpc.ts";

const notes = join(process.cwd(), "NOTES.md");
let cancelled = false;
let noSteer = false;
const peer = createPeer((l) => process.stdout.write(l), {
  notification: (method) => {
    if (method === "session/cancel") cancelled = true;
  },
  request: async (method, params) => {
    if (method === "initialize") return { protocolVersion: 1, agentInfo: { name: "fake", version: "1.0.0" } };
    if (method === "session/new") return { sessionId: "s1" };
    if (method === "_session/steering") {
      if (noSteer) throw new Error("Method not found");
      appendFileSync(notes, `STEER: ${params.prompt[0].text}\n`);
      return { outcome: "injected" };
    }
    if (method === "session/prompt") {
      const text: string = params.prompt.map((b: { text?: string }) => b.text ?? "").join("");
      noSteer ||= text.includes("NOSTEER");
      cancelled = false;
      const update = (u: unknown) => peer.notify("session/update", { sessionId: "s1", update: u });
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking about the task." } });
      update({ sessionUpdate: "tool_call", toolCallId: "t1", kind: "edit", title: "Edit NOTES.md", status: "in_progress" });
      appendFileSync(notes, `PROMPT: ${text.replaceAll("\n", " | ")}\n`);
      update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
      const work = text.includes("SLOW") ? 200 : text.includes("BRIEF") ? 30 : 0; // × 50 ms, until cancelled
      for (let i = 0; i < work && !cancelled; i++) await Bun.sleep(50);
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: cancelled ? "Stopped." : "Done." } });
      return { stopReason: cancelled ? "cancelled" : "end_turn", usage: { totalTokens: 10 } };
    }
    throw new Error(`Method not found: ${method}`);
  },
});
process.stdin.on("data", lineReader(peer.onLine));
