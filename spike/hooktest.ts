// Spike part 5: selective injection of hooks/plugins/skills into a hermetic session.
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, cpSync, symlinkSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
const ROOT = resolve(import.meta.dir), BIN = join(ROOT, "node_modules/.bin"), HOME = process.env.HOME!, A = join(ROOT, "runs/artifacts");
const H = process.argv[2];
const wd = join(ROOT, "runs/hook", H); rmSync(wd, { recursive: true, force: true }); mkdirSync(wd, { recursive: true }); cpSync(join(ROOT, "fixture"), wd, { recursive: true });
const iso = join(wd, ".lsf/home"); mkdirSync(iso, { recursive: true });
const spec: any = H === "claude"
  ? { cmd: join(BIN, "claude-agent-acp"), args: [], env: { CLAUDE_CODE_EXECUTABLE: `${HOME}/.local/bin/claude`, ...(process.env.CLAUDE_ISO ? { CLAUDE_CONFIG_DIR: iso } : {}) }, opts: { model: "haiku", effort: "low" },
      meta: { claudeCode: { options: { settingSources: [], extraArgs: { "strict-mcp-config": null, "plugin-dir": join(A, "plugin"), settings: join(A, "settings.json") } } } } }
  : { cmd: join(BIN, "codex-acp"), args: [], env: { NO_BROWSER: "1", CODEX_HOME: iso }, opts: { reasoning_effort: "low" } };
if (H === "codex") { symlinkSync(join(HOME, ".codex/auth.json"), join(iso, "auth.json")); cpSync(join(A, "codex-skills"), join(iso, "skills"), { recursive: true }); }
const c = spawn(spec.cmd, spec.args, { cwd: wd, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...spec.env } });
let id = 0, buf = "", text = "", used = 0; const p = new Map<number, any>();
c.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); let m: any; try { m = JSON.parse(l); } catch { continue; }
  if (m.id !== undefined && !m.method && p.has(m.id)) { p.get(m.id)(m); p.delete(m.id); }
  else if (m.method === "session/update") { const u = m.params.update; if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") text += u.content.text; if (u.sessionUpdate === "usage_update") used = u.used; }
  else if (m.method === "session/request_permission") { const o = m.params.options.find((x: any) => x.kind === "reject_once"); c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { outcome: { outcome: "selected", optionId: o.optionId } } }) + "\n"); } } });
const call = (method: string, params: unknown): Promise<any> => new Promise((r) => { const n = ++id; p.set(n, r); setTimeout(() => r({ error: { message: "timeout" } }), 180000); c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n"); });
await call("initialize", { protocolVersion: 1, clientCapabilities: {} });
const s = await call("session/new", { cwd: wd, mcpServers: [], ...(spec.meta ? { _meta: spec.meta } : {}) });
if (s.error) { console.log(H, "session/new error", s.error.message); process.exit(0); }
for (const [k, v] of Object.entries(spec.opts)) await call("session/set_config_option", { sessionId: s.result.sessionId, configId: k, value: v });
const r = await call("session/prompt", { sessionId: s.result.sessionId, prompt: [{ type: "text", text: "Do not use any tools. List the names of the skills available to you, then give the skill codeword if any skill mentions one (else NONE). Be brief." }] });
await new Promise((res) => setTimeout(res, 1500));
console.log(JSON.stringify({ harness: H, stop: r.result?.stopReason ?? r.error?.message, context_used: used, skill_seen: /XRAY/.test(text) || /probe-xray/.test(text),
  plugin_hook_fired: existsSync(join(A, "plugin-hook-fired")), settings_hook_fired: existsSync(join(A, "settings-hook-fired")),
  user_skill_leak: text.match(/.{0,60}(mission-control|morning|dataviz).{0,30}/i)?.[0] ?? false, names: (text.match(/[a-z0-9-]+:[a-z0-9-]+|\b[a-z]+-[a-z-]+\b/g) ?? []).slice(0, 40) }));
c.stdin.end(); setTimeout(() => { c.kill(); process.exit(0); }, 800);
