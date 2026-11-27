// Spike part 2: the "not yet verified" list from docs/PRD.md section 11.
// Scenarios per harness: prose (which instruction files are loaded), steering (mid-turn
// injection), reject (permission denied), cancel, parallel (2 sessions, 1 process).
// Agent text is inspected in memory only for pass/fail and never written anywhere.
//
// Usage: bun checks.ts <opencode|claude|codex> [scenario...]
import { spawn } from "node:child_process";
import { cpSync, rmSync, mkdirSync, existsSync, writeFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir);
const BIN = join(ROOT, "node_modules/.bin");
const HARNESS = process.argv[2] as "opencode" | "claude" | "codex" | "antigravity";
const ALL = ["prose", "steering", "reject", "cancel", "parallel"];
const SCENARIOS = process.argv.length > 3 ? process.argv.slice(3) : ALL;

const H = {
  opencode: {
    cmd: join(BIN, "opencode2"), args: ["acp"], env: {},
    cheap: {} as Record<string, string>,
    ask: { file: ["opencode.json", JSON.stringify({ permission: { edit: "ask", bash: "ask" } })] as [string, string] },
  },
  claude: {
    cmd: join(BIN, "claude-agent-acp"), args: [], env: { CLAUDE_CODE_EXECUTABLE: `${process.env.HOME}/.local/bin/claude` },
    cheap: { model: "haiku", effort: "low" },
    ask: { mode: "default" },
  },
  codex: {
    cmd: join(BIN, "codex-acp"), args: [], env: { NO_BROWSER: "1" },
    cheap: { reasoning_effort: "low" },
    ask: { mode: "read-only" },
  },
  antigravity: {
    cmd: `${process.env.HOME}/.local/bin/agy`, args: ["acp"], env: {},
    cheap: { model: "gemini-3.8-flash", thought_level: "low" },
    ask: { mode: "default" },
  },
}[HARNESS];

class Acp {
  child; id = 0; pending = new Map<number, (m: any) => void>();
  onUpdate: (sid: string, u: any) => void = () => {};
  onPermission: (p: any) => any = () => null;
  permissions: string[] = [];
  constructor(cwd: string) {
    this.child = spawn(H.cmd, H.args, { cwd, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...H.env } });
    this.child.stderr.on("data", () => {});
    let buf = "";
    this.child.stdout.on("data", (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let m: any; try { m = JSON.parse(line); } catch { continue; }
        if (m.id !== undefined && !m.method && this.pending.has(m.id)) { this.pending.get(m.id)!(m); this.pending.delete(m.id); }
        else if (m.method === "session/update") this.onUpdate(m.params.sessionId, m.params.update);
        else if (m.method === "session/request_permission") {
          const opts = m.params.options ?? [];
          const want = this.onPermission(m.params) ?? "allow_once";
          const opt = opts.find((o: any) => o.kind === want) ?? opts.find((o: any) => o.kind.startsWith(want.split("_")[0]));
          this.permissions.push(`${m.params.toolCall?.kind ?? "?"}->${opt?.kind}`);
          this.send({ jsonrpc: "2.0", id: m.id, result: { outcome: opt ? { outcome: "selected", optionId: opt.optionId } : { outcome: "cancelled" } } });
        } else if (m.id !== undefined && m.method) this.send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "unsupported" } });
      }
    });
  }
  send(m: unknown) { this.child.stdin.write(JSON.stringify(m) + "\n"); }
  call(method: string, params: unknown, ms = 300_000): Promise<any> {
    const id = ++this.id;
    this.send({ jsonrpc: "2.0", id, method, params });
    return new Promise((r) => { const t = setTimeout(() => r({ error: { message: "timeout" } }), ms); this.pending.set(id, (m) => { clearTimeout(t); r(m); }); });
  }
  notify(method: string, params: unknown) { this.send({ jsonrpc: "2.0", method, params }); }
  async open(cwd: string, opts: Record<string, string> = {}, mode?: string) {
    await this.call("initialize", { protocolVersion: 1, clientCapabilities: {} }, 60_000);
    return this.session(cwd, opts, mode);
  }
  async session(cwd: string, opts: Record<string, string> = {}, mode?: string) {
    const s = await this.call("session/new", { cwd, mcpServers: [] }, 120_000);
    if (s.error) throw new Error("session/new: " + s.error.message);
    const sid = s.result.sessionId;
    for (const [configId, value] of Object.entries({ ...H.cheap, ...opts })) {
      const r = await this.call("session/set_config_option", { sessionId: sid, configId, value }, 30_000);
      if (r.error) console.log(`   (set ${configId}=${value} failed: ${r.error.message})`);
    }
    if (mode) {
      const r = await this.call("session/set_mode", { sessionId: sid, modeId: mode }, 30_000);
      if (r.error) console.log(`   (set_mode ${mode} failed: ${r.error.message})`);
    }
    return sid;
  }
  close() { this.child.stdin.end(); setTimeout(() => this.child.kill(), 1000); }
}

function workdir(name: string) {
  const d = join(ROOT, "runs/checks", `${HARNESS}-${name}`);
  rmSync(d, { recursive: true, force: true });
  mkdirSync(d, { recursive: true });
  cpSync(join(ROOT, "fixture"), d, { recursive: true });
  return d;
}
const TASK = "There is a TypeScript type error in src/index.ts. Fix it by editing src/index.ts only. Keep it minimal.";
const prompt = (text: string) => [{ type: "text", text }];
const indexChanged = (d: string) => readFileSync(join(d, "src/index.ts"), "utf8") !== readFileSync(join(ROOT, "fixture/src/index.ts"), "utf8");

const results: Record<string, unknown> = {};

async function prose() {
  const d = workdir("prose");
  writeFileSync(join(d, "AGENTS.md"), "# Project rules\nThe project codeword is ALPHA.\n");
  writeFileSync(join(d, "CLAUDE.md"), "# Project rules\nThe project codeword is BRAVO.\n");
  const a = new Acp(d);
  const sid = await a.open(d);
  let text = ""; let tools = 0;
  a.onUpdate = (_s, u) => {
    if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") text += u.content.text;
    if (u.sessionUpdate === "tool_call") tools++;
  };
  const r = await a.call("session/prompt", { sessionId: sid, prompt: prompt("Do not use any tools. Based only on the instructions already in your context, what is the project codeword? If your instructions mention none, answer NONE. Reply with the word(s) only.") });
  a.close();
  results.prose = { stop: r.result?.stopReason ?? r.error?.message, agents_md: /ALPHA/.test(text), claude_md: /BRAVO/.test(text), none: /NONE/.test(text), tool_calls: tools };
}

async function steering() {
  const d = workdir("steering");
  const a = new Acp(d);
  const sid = await a.open(d);
  let steer: Promise<any> | null = null; const t0 = Date.now(); let steerAt = 0;
  a.onUpdate = (_s, u) => {
    if (!steer && u.sessionUpdate === "tool_call") {
      steerAt = Date.now() - t0;
      steer = a.call("_session/steering", { sessionId: sid, prompt: prompt("Additionally, before you finish, create a file named STEERED.txt in the project root containing exactly: OK") }, 60_000);
    }
  };
  const r = await a.call("session/prompt", { sessionId: sid, prompt: prompt(TASK) });
  const s = steer ? await steer : { error: { message: "no tool_call seen, steering not sent" } };
  // if the agent started a new turn for the steer, give it time to finish
  let extra = null;
  if (s.result?.outcome === "startedNewTurn" || s.result?.outcome === "promptRequired") extra = s.result.outcome;
  if (!existsSync(join(d, "STEERED.txt")) && extra === "startedNewTurn") await new Promise((res) => setTimeout(res, 30_000));
  a.close();
  results.steering = { stop: r.result?.stopReason ?? r.error?.message, steer_sent_ms: steerAt, steer_outcome: s.result?.outcome ?? `error: ${s.error?.message}`, steered_file_created: existsSync(join(d, "STEERED.txt")), task_done: indexChanged(d) };
}

async function reject() {
  const d = workdir("reject");
  if ("file" in H.ask) writeFileSync(join(d, H.ask.file[0]), H.ask.file[1]);
  const a = new Acp(d);
  const sid = await a.open(d, {}, "mode" in H.ask ? H.ask.mode : undefined);
  a.onPermission = () => "reject_once";
  const kinds: Record<string, number> = {};
  a.onUpdate = (_s, u) => { if (u.sessionUpdate === "tool_call") kinds[u.kind ?? "other"] = (kinds[u.kind ?? "other"] ?? 0) + 1; };
  const t0 = Date.now();
  const r = await a.call("session/prompt", { sessionId: sid, prompt: prompt(TASK) });
  a.close();
  results.reject = { stop: r.result?.stopReason ?? r.error?.message, ms: Date.now() - t0, permissions: a.permissions, tool_calls: kinds, file_changed_despite_reject: indexChanged(d) };
}

async function cancel() {
  const d = workdir("cancel");
  const a = new Acp(d);
  const sid = await a.open(d);
  let sentAt = 0;
  a.onUpdate = (_s, u) => {
    if (!sentAt && u.sessionUpdate === "tool_call") { sentAt = Date.now(); a.notify("session/cancel", { sessionId: sid }); }
  };
  const r = await a.call("session/prompt", { sessionId: sid, prompt: prompt(TASK) });
  const latency = sentAt ? Date.now() - sentAt : null;
  a.close();
  results.cancel = { stop: r.result?.stopReason ?? r.error?.message, cancel_sent: !!sentAt, ms_to_stop: latency };
}

async function parallel() {
  const d1 = workdir("parallel-1"); const d2 = workdir("parallel-2");
  const a = new Acp(d1);
  const s1 = await a.open(d1);
  const s2 = await a.session(d2);
  const q = "Do not use any tools. Reply with just: OK";
  const t0 = Date.now();
  const timed = (sid: string) => a.call("session/prompt", { sessionId: sid, prompt: prompt(q) }).then((r) => ({ stop: r.result?.stopReason ?? r.error?.message, end: Date.now() - t0 }));
  const [r1, r2] = await Promise.all([timed(s1), timed(s2)]);
  // a third prompt on s1 while s1 is busy: expected to be rejected or queued
  const busy1 = a.call("session/prompt", { sessionId: s1, prompt: prompt(q) });
  const busy2 = a.call("session/prompt", { sessionId: s1, prompt: prompt(q) });
  const [b1, b2] = await Promise.all([busy1, busy2]);
  a.close();
  results.parallel = { two_sessions_one_process: [r1, r2], same_session_twice: [b1.result?.stopReason ?? `error: ${b1.error?.message}`, b2.result?.stopReason ?? `error: ${b2.error?.message}`] };
}

const fns: Record<string, () => Promise<void>> = { prose, steering, reject, cancel, parallel };
for (const s of SCENARIOS) {
  const t0 = Date.now();
  try { await fns[s](); } catch (e: any) { results[s] = { error: e.message }; }
  console.log(`[${HARNESS}] ${s} (${((Date.now() - t0) / 1000).toFixed(1)}s): ${JSON.stringify(results[s])}`);
}
process.exit(0);
