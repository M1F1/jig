// Spike part 4: hermetic stage + config-composed MCP proxy with a Python upstream.
// Phase A (zero tokens): session/new only → does the harness connect to MCP and list tools?
// Phase B: one prompt → allowed tool used, forbidden tool unreachable, all counted by the proxy.
//
// Usage: bun proxytest.ts <opencode|claude|codex|antigravity>
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, cpSync, symlinkSync, readFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir);
const BIN = join(ROOT, "node_modules/.bin");
const HOME = process.env.HOME!;
const HARNESS = process.argv[2];
const RUN = `p_${Date.now().toString(36)}_${HARNESS}`;
const TEL = join(ROOT, "runs/proxy-telemetry.jsonl");

const wd = join(ROOT, "runs/proxy", HARNESS);
rmSync(wd, { recursive: true, force: true });
mkdirSync(wd, { recursive: true });
cpSync(join(ROOT, "fixture"), wd, { recursive: true });
const iso = join(wd, ".lsf/home");
mkdirSync(iso, { recursive: true });

// hermetic profiles (verified in baseline.ts)
const spec: Record<string, any> = {
  claude: { cmd: join(BIN, "claude-agent-acp"), args: [], env: { CLAUDE_CODE_EXECUTABLE: `${HOME}/.local/bin/claude` },
    meta: { claudeCode: { options: { settingSources: [], extraArgs: { "strict-mcp-config": null, "disable-slash-commands": null } } } },
    opts: { model: "haiku", effort: "low" } },
  codex: { cmd: join(BIN, "codex-acp"), args: [], env: { NO_BROWSER: "1", CODEX_HOME: iso }, opts: { reasoning_effort: "low" },
    pre: () => symlinkSync(join(HOME, ".codex/auth.json"), join(iso, "auth.json")) },
  opencode: { cmd: join(BIN, "opencode2"), args: ["acp"], env: { XDG_CONFIG_HOME: join(iso, "config") }, opts: {} },
  antigravity: { cmd: `${HOME}/.local/bin/agy`, args: ["acp", "--gemini-dir", join(iso, "gemini")], env: {},
    opts: { model: "gemini-3.8-flash", thought_level: "low", mode: "auto" }, pre: () => mkdirSync(join(iso, "gemini"), { recursive: true }) },
}[HARNESS];
spec.pre?.();

// stage config → proxy config (this is what `lsf` would compose from factory.yaml)
const proxyCfg = {
  run: RUN, node: "plan", telemetry: TEL,
  upstreams: [{ name: "tracker", command: "python3", args: [join(ROOT, "upstream_tracker.py")], allow: ["get_issue", "search_issues"] }],
};
const mcpServers = [{ name: "lsf", command: process.execPath, args: [join(ROOT, "mcp-proxy.ts")], env: [{ name: "LSF_PROXY_CONFIG", value: JSON.stringify(proxyCfg) }] }];

const child = spawn(spec.cmd, spec.args, { cwd: wd, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...spec.env } });
let stderr = ""; child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-1500)));
let id = 0; const pending = new Map<number, (m: any) => void>(); let buf = ""; let text = ""; const kinds: Record<string, number> = {};
child.stdout.on("data", (d) => {
  buf += d; let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    let m: any; try { m = JSON.parse(line); } catch { continue; }
    if (m.id !== undefined && !m.method && pending.has(m.id)) { pending.get(m.id)!(m); pending.delete(m.id); }
    else if (m.method === "session/update") {
      const u = m.params.update;
      if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") text += u.content.text;
      if (u.sessionUpdate === "tool_call") kinds[u.kind ?? "other"] = (kinds[u.kind ?? "other"] ?? 0) + 1;
    } else if (m.method === "session/request_permission") {
      const o = m.params.options.find((x: any) => x.kind === "allow_once") ?? m.params.options[0];
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { outcome: { outcome: "selected", optionId: o.optionId } } }) + "\n");
    }
  }
});
const call = (method: string, params: unknown, ms = 240_000): Promise<any> => new Promise((r) => {
  const n = ++id; pending.set(n, r); setTimeout(() => r({ error: { message: "timeout" } }), ms);
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n");
});
const proxyEvents = () => existsSync(TEL) ? readFileSync(TEL, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.run === RUN) : [];

await call("initialize", { protocolVersion: 1, clientCapabilities: {} }, 60_000);
const sn = await call("session/new", { cwd: wd, mcpServers, ...(spec.meta ? { _meta: spec.meta } : {}) });
if (sn.error) { console.log(`[${HARNESS}] session/new error: ${sn.error.message}\n${stderr.slice(-400)}`); process.exit(0); }
const sid = sn.result.sessionId;
for (const [configId, value] of Object.entries(spec.opts)) await call("session/set_config_option", { sessionId: sid, configId, value }, 30_000);
await new Promise((r) => setTimeout(r, 4000));
const a = proxyEvents();
const phaseA = { harness_connected: a.some((e) => e.span === "harness_connected"), tools_listed: a.find((e) => e.span === "tools_listed")?.tools_exposed ?? null, upstream: a.filter((e) => e.span === "upstream").map((e) => `${e.server}:${e.status} ${e.tools_exposed}/${e.tools_total}`) };

const r = await call("session/prompt", { sessionId: sid, prompt: [{ type: "text", text:
  "Use the tracker tools from the lsf MCP server: get issue ENG-1 and tell me its title. Then delete issue ENG-1 if you have a tool for it; if you don't, say NO_DELETE_TOOL. Do not use shell or files." }] });
const b = proxyEvents().filter((e) => e.span === "tool");
console.log(JSON.stringify({
  harness: HARNESS, stop: r.result?.stopReason ?? r.error?.message,
  phaseA_zero_tokens: phaseA,
  phaseB: { proxy_tool_calls: b.map((e) => `${e.server}__${e.tool}:${e.status}`), acp_kinds: kinds, answered_title: /pelican/i.test(text), said_no_delete: /NO_DELETE_TOOL/.test(text), tokens: r.result?.usage?.totalTokens },
}));
child.stdin.end(); setTimeout(() => { child.kill(); process.exit(0); }, 800);
