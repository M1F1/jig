// Spike part 3: how much context does the harness's own config (user/global artifacts:
// skills, plugins, MCP, CLAUDE.md, customizations) take, and can we start it "empty"?
// Same trivial prompt, no tools; compare context used in "default" vs "minimal" profile.
//
// Usage: bun baseline.ts <opencode|claude|codex|antigravity> <default|minimal>
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, cpSync, symlinkSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir);
const BIN = join(ROOT, "node_modules/.bin");
const HOME = process.env.HOME!;
const [HARNESS, PROFILE] = process.argv.slice(2) as [string, "default" | "minimal" | "marker"];

const wd = join(ROOT, "runs/baseline", `${HARNESS}-${PROFILE}`);
rmSync(wd, { recursive: true, force: true });
mkdirSync(wd, { recursive: true });
cpSync(join(ROOT, "fixture"), wd, { recursive: true });

// isolated config dir for the "minimal" profile: credentials only
const iso = join(wd, ".lsf/home");
function isolatedCodexHome() {
  mkdirSync(iso, { recursive: true });
  symlinkSync(join(HOME, ".codex/auth.json"), join(iso, "auth.json"));
  if (MARK) writeFileSync(join(iso, "AGENTS.md"), markText);
  return iso;
}
function isolatedXdgConfig() {
  mkdirSync(join(iso, "config/opencode"), { recursive: true });
  if (MARK) writeFileSync(join(iso, "config/opencode/AGENTS.md"), markText);
  return join(iso, "config");
}

const min = PROFILE !== "default";
function agyMarker() {
  const g = join(iso, "gemini"); mkdirSync(g, { recursive: true });
  writeFileSync(join(g, "GEMINI.md"), markText); writeFileSync(join(g, "AGENTS.md"), markText);
  return ["--gemini-dir", g];
}
const MARK = PROFILE === "marker";
import { writeFileSync } from "node:fs";
const markText = "# Global rules\nThe global codeword is ZULU.\n";
type Spec = { cmd: string; args: string[]; env: Record<string, string>; meta?: unknown; opts: Record<string, string> };
const specs: Record<string, () => Spec> = {
  claude: () => ({
    cmd: join(BIN, "claude-agent-acp"), args: [],
    env: { CLAUDE_CODE_EXECUTABLE: `${HOME}/.local/bin/claude` },
    // settingSources: [] → no user/project/local settings, CLAUDE.md, skills, plugins, user MCP
    meta: min ? { claudeCode: { options: { settingSources: [], extraArgs: { "strict-mcp-config": null, "disable-slash-commands": null } } } } : undefined,
    opts: { model: "haiku", effort: "low" },
  }),
  codex: () => ({
    cmd: join(BIN, "codex-acp"), args: [],
    env: { NO_BROWSER: "1", ...(min ? { CODEX_HOME: isolatedCodexHome() } : {}) },
    opts: { reasoning_effort: "low" },
  }),
  opencode: () => ({
    cmd: join(BIN, "opencode2"), args: ["acp"],
    env: min ? { XDG_CONFIG_HOME: isolatedXdgConfig() } : {},
    opts: {},
  }),
  antigravity: () => ({
    cmd: `${HOME}/.local/bin/agy`, args: ["acp", ...(MARK ? agyMarker() : min ? ["--include-default-customizations=false"] : [])],
    env: {}, opts: { model: "gemini-3.8-flash", thought_level: "low" },
  }),
};
const s = specs[HARNESS]();

const child = spawn(s.cmd, s.args, { cwd: wd, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...s.env } });
let stderr = ""; child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-1500)));
let id = 0; const pending = new Map<number, (m: any) => void>();
let used: number | undefined, size: number | undefined, tools = 0, text = "";
let buf = "";
child.stdout.on("data", (d) => {
  buf += d; let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    let m: any; try { m = JSON.parse(line); } catch { continue; }
    if (m.id !== undefined && !m.method && pending.has(m.id)) { pending.get(m.id)!(m); pending.delete(m.id); }
    else if (m.method === "session/update") {
      const u = m.params.update;
      if (u.sessionUpdate === "usage_update") { used = u.used; size = u.size; }
      if (u.sessionUpdate === "tool_call") tools++;
      if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") text += u.content.text;
    } else if (m.method === "session/request_permission") {
      const o = m.params.options.find((x: any) => x.kind === "reject_once");
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { outcome: { outcome: "selected", optionId: o.optionId } } }) + "\n");
    }
  }
});
const call = (method: string, params: unknown, ms = 180_000): Promise<any> => new Promise((r) => {
  const n = ++id; pending.set(n, r); setTimeout(() => r({ error: { message: "timeout" } }), ms);
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n");
});

await call("initialize", { protocolVersion: 1, clientCapabilities: {} }, 60_000);
const sn = await call("session/new", { cwd: wd, mcpServers: [], ...(s.meta ? { _meta: s.meta } : {}) });
if (sn.error) { console.log(`[${HARNESS}/${PROFILE}] session/new error: ${sn.error.message}\n${stderr.slice(-400)}`); process.exit(0); }
const sid = sn.result.sessionId;
for (const [configId, value] of Object.entries(s.opts)) await call("session/set_config_option", { sessionId: sid, configId, value }, 30_000);
const r = await call("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: MARK ? "Do not use any tools. Based only on instructions already in your context, what is the global codeword? Answer NONE if there is none. Reply with the word only." : "Do not use any tools. Reply with just: OK" }] });
const u = r.result?.usage ?? {};
console.log(JSON.stringify({
  harness: HARNESS, profile: PROFILE, stop: r.result?.stopReason ?? r.error?.message,
  context_used: used, context_size: size, input_tokens: u.inputTokens, cached_read: u.cachedReadTokens, total: u.totalTokens, tool_calls: tools, ...(MARK ? { marker_seen: /ZULU/.test(text) } : {}),
}));
child.stdin.end(); setTimeout(() => { child.kill(); process.exit(0); }, 800);
