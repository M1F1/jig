// jig as an ACP agent, driven like an editor would: a child process, JSON-RPC over stdio.
import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { emptyMap, planUpdate, toUpdates } from "../src/acp.ts";
import { createPeer, lineReader } from "../src/rpc.ts";
import { git, JIG_HOME } from "../src/util.ts";

describe("events → editor updates (pure)", () => {
  test("tool call ids are unique per stage visit; the agent's plan nests under its stage", () => {
    let [m] = toUpdates(emptyMap(), { e: "run.start", run: "r1", task: "t", variant: "base", topo: "t1", stages: [{ id: "plan", harness: "x" }, { id: "implement", harness: "y" }], project: "/p" });
    [m] = toUpdates(m, { e: "stage.start", stage: "implement", visit: 2, harness: "y" });
    const [, tc] = toUpdates(m, { e: "agent", stage: "implement", visit: 2, update: { sessionUpdate: "tool_call", toolCallId: "t1", kind: "edit" } });
    expect(tc).toEqual([{ sessionUpdate: "tool_call", toolCallId: "implement.2/t1", kind: "edit" }]);
    const [m2, pl] = toUpdates(m, { e: "agent", stage: "implement", visit: 2, update: { sessionUpdate: "plan", entries: [{ content: "write tests", priority: "low", status: "pending" }] } });
    expect(pl).toEqual([planUpdate(m2)]);
    expect((pl[0] as { entries: { content: string; status: string }[] }).entries.map((x) => `${x.content}:${x.status}`)).toEqual(["plan:pending", "implement:in_progress", "↳ write tests:pending"]);
    expect(toUpdates(m, { e: "agent", stage: "implement", visit: 2, update: { sessionUpdate: "available_commands_update" } })[1]).toEqual([]);
  });
});

const repo = () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-acp-"));
  git(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "README.md"), "demo\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
};

const factoryFile = (workflow: Record<string, unknown>) => {
  const dir = mkdtempSync(join(tmpdir(), "jig-acp-factory-"));
  const file = join(dir, "factory.yaml");
  writeFileSync(file, stringify({ version: 1, slots: { policy: { notes: { plugin: "command", params: { cmd: ["test", "-s", "{cwd}/NOTES.md"] } } } }, workflow }));
  return file;
};
const agent = { harness: "fake", prompt: "{task}", allow_kinds: ["read", "edit"], gate: ["policy.notes"] };

/** A minimal editor: records updates, answers permission requests with `choose`. */
function editor(factory: string, choose: (params: any) => string | undefined) {
  const child = spawn(process.execPath, [join(import.meta.dir, "../src/cli.ts"), "acp", factory], { env: process.env, stdio: ["pipe", "pipe", "inherit"] });
  const updates: any[] = [];
  const asked: any[] = [];
  const peer = createPeer((l) => child.stdin.write(l), {
    notification: (method, params) => method === "session/update" && updates.push(params.update),
    request: async (method, params) => {
      if (method !== "session/request_permission") throw new Error("unsupported");
      asked.push(params);
      const id = choose(params);
      return { outcome: id ? { outcome: "selected", optionId: id } : { outcome: "cancelled" } };
    },
  });
  child.stdout.on("data", lineReader(peer.onLine));
  const prompt = (sessionId: string, text: string) => peer.request<{ stopReason: string }>("session/prompt", { sessionId, prompt: [{ type: "text", text }] }, 60_000);
  return { peer, updates, asked, prompt, close: () => child.kill() };
}

describe("jig acp", () => {
  test("a run with a human stage: plan as progress, approval as buttons", async () => {
    const ed = editor(factoryFile({ plan: agent, approve: { harness: "human", prompt: "Approve the plan for: {task}?" }, implement: agent }), () => "approve");
    try {
      const init = await ed.peer.request<any>("initialize", { protocolVersion: 1, clientCapabilities: {} });
      expect(init.agentInfo.name).toBe("jig");
      const { sessionId } = await ed.peer.request<{ sessionId: string }>("session/new", { cwd: repo(), mcpServers: [] });
      const r = await ed.prompt(sessionId, "add coupons");
      expect(r.stopReason).toBe("end_turn");
      expect(ed.updates.find((u) => u.sessionUpdate === "available_commands_update").availableCommands.map((c: { name: string }) => c.name)).toContain("approve");
      expect(ed.asked[0].toolCall.title).toBe("Approve the plan for: add coupons?");
      expect(ed.asked[0].toolCall.content[0]).toMatchObject({ type: "diff", newText: expect.stringContaining("PROMPT:") });
      const last = ed.updates.filter((u) => u.sessionUpdate === "plan").at(-1);
      expect(last.entries.map((e: { content: string }) => e.content)).toEqual(["plan: pass", "approve: pass", "implement: pass"]);
      expect(ed.updates.some((u) => u.sessionUpdate === "tool_call" && u.toolCallId.startsWith("plan.1/"))).toBe(true);
      expect(ed.updates.some((u) => u.sessionUpdate === "tool_call" && u.title?.startsWith("gate policy.notes"))).toBe(true);
      const all = ed.updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");
      expect(all).toContain("**pass**");
      expect(all).toMatch(/git merge jig\/r\w+\/implement/);
    } finally {
      ed.close();
    }
  }, 60_000);

  test("stop then a message: the agent's turn is cancelled and continues with the message", async () => {
    const ed = editor(factoryFile({ implement: agent }), () => undefined);
    try {
      await ed.peer.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const cwd = repo();
      const { sessionId } = await ed.peer.request<{ sessionId: string }>("session/new", { cwd, mcpServers: [] });
      const first = ed.prompt(sessionId, "SLOW task");
      while (!ed.updates.some((u) => u.sessionUpdate === "tool_call" && u.toolCallId?.startsWith("implement.1/"))) await Bun.sleep(50);
      ed.peer.notify("session/cancel", { sessionId });
      expect((await first).stopReason).toBe("cancelled");
      const second = await ed.prompt(sessionId, "use fixed amounts instead");
      expect(second.stopReason).toBe("end_turn");
      const run = readdirSync(join(JIG_HOME, "runs")).map((r) => join(JIG_HOME, "runs", r)).find((d) => readFileSync(join(d, "live.ndjson"), "utf8").includes("use fixed amounts instead"))!;
      expect(readFileSync(join(run, "implement/wt/NOTES.md"), "utf8")).toContain("PROMPT: use fixed amounts instead");
    } finally {
      ed.close();
    }
  }, 60_000);
});
