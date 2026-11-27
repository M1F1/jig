// Spike orchestrator: runs ONE workflow node ("implement") on one harness over ACP.
// - per-session MCP server (our check_file tool, counted on our side)
// - answers permission requests (allow_once) and counts them
// - numbers-only telemetry (tool kinds, statuses, tokens, timings) — no content
// - deterministic gate (tsc) after each turn; on failure sends feedback, max_rounds
//
// Usage: bun orchestrator.ts <opencode|claude|codex>
import { spawn } from "node:child_process";
import { appendFileSync, cpSync, rmSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

const HARNESS = process.argv[2] as "opencode" | "claude" | "codex" | "antigravity";
const ROOT = resolve(import.meta.dir);
const BIN = join(ROOT, "node_modules/.bin");
const TSC = join(BIN, "tsc");
const RUN = `r_${Date.now().toString(36)}_${HARNESS}`;
const NODE = "implement";
const MAX_ROUNDS = 3;
const TELEMETRY = join(ROOT, "runs/telemetry.jsonl");

const HARNESSES = {
  opencode: { cmd: join(BIN, "opencode2"), args: ["acp"], env: {} },
  claude: { cmd: join(BIN, "claude-agent-acp"), args: [], env: { CLAUDE_CODE_EXECUTABLE: `${process.env.HOME}/.local/bin/claude` } },
  codex: { cmd: join(BIN, "codex-acp"), args: [], env: { NO_BROWSER: "1" } },
  antigravity: { cmd: `${process.env.HOME}/.local/bin/agy`, args: ["acp"], env: {} },
} as const;

// --- workspace: fresh copy of the fixture per run (stand-in for a worktree) ---
const WORKDIR = join(ROOT, "runs", RUN);
mkdirSync(join(ROOT, "runs"), { recursive: true });
rmSync(WORKDIR, { recursive: true, force: true });
cpSync(join(ROOT, "fixture"), WORKDIR, { recursive: true });

// --- numbers-only recorder ---
function emit(rec: Record<string, unknown>) {
  appendFileSync(TELEMETRY, JSON.stringify({ ts: Date.now(), run: RUN, node: NODE, harness: HARNESS, source: "kernel", ...rec }) + "\n");
}

// --- ACP client over stdio (newline-delimited JSON-RPC) ---
const h = HARNESSES[HARNESS];
const child = spawn(h.cmd, h.args, { cwd: WORKDIR, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...h.env } });
let stderrTail = "";
child.stderr.on("data", (d) => { stderrTail = (stderrTail + d.toString()).slice(-2000); });

let nextId = 1;
const pending = new Map<number, (m: any) => void>();
const send = (m: unknown) => child.stdin.write(JSON.stringify(m) + "\n");
function call(method: string, params: unknown, timeoutMs = 600_000): Promise<any> {
  const id = nextId++;
  send({ jsonrpc: "2.0", id, method, params });
  return new Promise((res) => {
    const t = setTimeout(() => { pending.delete(id); res({ error: { message: "timeout" } }); }, timeoutMs);
    pending.set(id, (m) => { clearTimeout(t); res(m); });
  });
}

// per-turn counters (numbers only)
type Turn = { kinds: Record<string, number>; final: Record<string, number>; permissions: number; msgChunks: number; usage?: any };
let turn: Turn;
const toolKind = new Map<string, string>();
const toolStatus = new Map<string, string>();
const newTurn = (): Turn => ({ kinds: {}, final: {}, permissions: 0, msgChunks: 0 });

function onUpdate(u: any) {
  switch (u?.sessionUpdate) {
    case "tool_call": {
      const kind = u.kind ?? "other";
      toolKind.set(u.toolCallId, kind);
      toolStatus.set(u.toolCallId, u.status ?? "pending");
      turn.kinds[kind] = (turn.kinds[kind] ?? 0) + 1;
      break;
    }
    case "tool_call_update":
      if (u.status) toolStatus.set(u.toolCallId, u.status);
      if (u.kind && !toolKind.has(u.toolCallId)) toolKind.set(u.toolCallId, u.kind);
      break;
    case "agent_message_chunk":
      turn.msgChunks++;
      break;
    case "usage_update":
      // keep only numeric fields
      turn.usage = Object.fromEntries(Object.entries(u).filter(([, v]) => typeof v === "number" || (typeof v === "object" && v && "amount" in v)));
      break;
  }
}

child.stdout.on("data", (() => {
  let buf = "";
  return (d: Buffer) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let m: any;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.id !== undefined && !m.method && pending.has(m.id)) { pending.get(m.id)!(m); pending.delete(m.id); continue; }
      if (m.method === "session/update") { onUpdate(m.params?.update); continue; }
      if (m.method === "session/request_permission") {
        turn.permissions++;
        const opt = (m.params?.options ?? []).find((o: any) => o.kind === "allow_once") ?? m.params?.options?.[0];
        emit({ span: "permission", decision: opt?.kind ?? "none", tool_kind: m.params?.toolCall?.kind ?? toolKind.get(m.params?.toolCall?.toolCallId) ?? "other" });
        send({ jsonrpc: "2.0", id: m.id, result: { outcome: opt ? { outcome: "selected", optionId: opt.optionId } : { outcome: "cancelled" } } });
        continue;
      }
      if (m.id !== undefined && m.method) {
        // any other client-side request we don't support (fs/*, terminal/*, elicitation)
        emit({ span: "unsupported_request", method: m.method });
        send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not supported by lsf spike" } });
      }
    }
  };
})());

// --- gate: deterministic tsc ---
function gate() {
  const t0 = Date.now();
  const r = spawnSync(TSC, ["--noEmit", "-p", WORKDIR], { encoding: "utf8" });
  const errors = (r.stdout + r.stderr).split("\n").filter((l) => /error TS\d+/.test(l));
  // banned change: math.ts signature must stay as is (a tiny "invariant" check)
  const math = Bun.file(join(WORKDIR, "src/math.ts"));
  return { pass: r.status === 0, errors, ms: Date.now() - t0, mathFile: math };
}

// --- run the node ---
const tStart = Date.now();
const init = await call("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, 60_000);
if (init.error) { console.error("initialize failed", init.error, stderrTail); process.exit(1); }
const agentVersion = init.result?.agentInfo?.version;

const mcpServers = [{
  name: "lsf",
  command: process.execPath, // bun
  args: [join(ROOT, "mcp-server.ts")],
  env: [
    { name: "LSF_TELEMETRY", value: TELEMETRY },
    { name: "LSF_WORKDIR", value: WORKDIR },
    { name: "LSF_TSC", value: TSC },
    { name: "LSF_RUN", value: RUN },
    { name: "LSF_NODE", value: NODE },
  ],
}];
const sess = await call("session/new", { cwd: WORKDIR, mcpServers }, 120_000);
if (sess.error) { console.error("session/new failed", sess.error, stderrTail); process.exit(1); }
const sessionId = sess.result.sessionId;

// cheap model per harness where we can pick one
const cfgModel: Record<string, string | undefined> = { codex: "gpt-6.2-sol[low]" };
if (cfgModel[HARNESS]) {
  const r = await call("session/set_model", { sessionId, modelId: cfgModel[HARNESS] }, 30_000);
  if (r.error) emit({ span: "warn", what: "set_model_failed" });
}
if (HARNESS === "antigravity") {
  for (const [configId, value] of Object.entries({ model: "gemini-3.8-flash", thought_level: "low", mode: "auto" })) {
    const r = await call("session/set_config_option", { sessionId, configId, value }, 30_000);
    if (r.error) emit({ span: "warn", what: `set_${configId}_failed` });
  }
}
emit({ span: "node.start", agent_version: agentVersion, mcp_servers: mcpServers.length });

const TASK =
  "There is a TypeScript type error in src/index.ts. Fix it by changing src/index.ts only (do not modify src/math.ts). " +
  "After editing, call the `check_file` tool from the `lsf` MCP server with path src/index.ts to verify there are no errors. Keep it minimal.";

let round = 0;
// spike switches: force a failing first round (tests gate feedback) and a permission-asking mode
let prompt = process.env.LSF_FAIL_FIRST
  ? "Read src/index.ts and explain the type error in one sentence. Do NOT edit any file in this turn."
  : TASK;
if (process.env.LSF_MODE) {
  const r = await call("session/set_mode", { sessionId, modeId: process.env.LSF_MODE }, 30_000);
  emit({ span: "set_mode", ok: !r.error });
}
let passed = false;
while (round < MAX_ROUNDS) {
  round++;
  turn = newTurn();
  const t0 = Date.now();
  const r = await call("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
  for (const [id, kind] of toolKind) {
    const st = toolStatus.get(id) ?? "unknown";
    turn.final[`${kind}:${st}`] = (turn.final[`${kind}:${st}`] ?? 0) + 1;
  }
  toolKind.clear(); toolStatus.clear();
  const usage = r.result?.usage ? Object.fromEntries(Object.entries(r.result.usage).filter(([, v]) => typeof v === "number")) : undefined;
  emit({
    span: "turn", round, ms: Date.now() - t0,
    stop_reason: r.result?.stopReason ?? (r.error ? "error" : "unknown"),
    error_code: r.error?.code,
    tool_calls_by_kind: turn.kinds, tool_calls_final: turn.final,
    permissions: turn.permissions, msg_chunks: turn.msgChunks,
    usage, usage_update: turn.usage,
  });
  if (r.error) { console.error("prompt error:", r.error.message, "\nstderr tail:", stderrTail.slice(-600)); break; }

  const g = gate();
  emit({ span: "gate", slot: "types", plugin: "tsc@5", role: "block", round, status: g.pass ? "pass" : "fail", findings: g.errors.length, ms: g.ms });
  if (g.pass) { passed = true; break; }
  prompt = `The lsf gate (tsc) failed with ${g.errors.length} error(s):\n${g.errors.slice(0, 5).join("\n")}\nFix them. ${process.env.LSF_FAIL_FIRST ? TASK : ""}`; // content goes to the agent, never to telemetry
}

// invariant check: math.ts untouched
const mathSame = (await Bun.file(join(WORKDIR, "src/math.ts")).text()) === (await Bun.file(join(ROOT, "fixture/src/math.ts")).text());
emit({ span: "node.end", status: passed ? "pass" : "fail", rounds: round, ms: Date.now() - tStart, invariant_math_untouched: mathSame });

child.stdin.end();
setTimeout(() => { child.kill(); process.exit(0); }, 1500);
