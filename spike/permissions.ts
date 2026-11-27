// Native per-command permission rules, rendered per harness, driven over ACP.
// Policy: allow `git status*`, `git diff*`; deny `rm*`; anything else asks, and the kernel allows only `ls` and `touch`.
// Codex: `agent` mode routes approvals to its own LLM reviewer (Guardian); `workspace-write` routes them to the client.
// Usage: bun spike/permissions.ts <opencode|claude|codex|antigravity|cursor ...>   (results: PRD 11.4)
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnRpc } from "../src/rpc.ts";

const ROOT = import.meta.dir;
const BIN = join(import.meta.dir, "../node_modules/.bin");
const H = homedir();
const env0 = { PATH: process.env.PATH!, HOME: H, USER: process.env.USER!, TMPDIR: process.env.TMPDIR ?? "/tmp", LANG: "en_US.UTF-8", TERM: "xterm" };

type Setup = { cmd: string; args: string[]; env: Record<string, string>; meta?: unknown; mode?: string; options?: Record<string, string> };
const write = (p: string, c: string) => (mkdirSync(join(p, ".."), { recursive: true }), writeFileSync(p, c));

const setups: Record<string, (home: string, wt: string) => Setup> = {
  opencode: (home) => {
    write(join(home, "config/opencode/opencode.json"), JSON.stringify({ autoupdate: false, permission: { edit: "deny", webfetch: "deny", bash: { "*": "ask", "git diff*": "allow", "git status*": "allow", "rm *": "deny" } } }));
    return { cmd: join(BIN, "opencode2"), args: ["acp"], env: { XDG_CONFIG_HOME: join(home, "config") } };
  },
  claude: (home) => {
    const settings = join(home, "settings.json");
    write(settings, JSON.stringify({ permissions: { allow: ["Bash(git diff:*)", "Bash(git status:*)"], deny: ["Bash(rm:*)"] } }));
    return {
      cmd: join(BIN, "claude-agent-acp"), args: [], env: { CLAUDE_CODE_EXECUTABLE: join(H, ".local/bin/claude") },
      meta: { claudeCode: { options: { settingSources: [], extraArgs: { "strict-mcp-config": null, "disable-slash-commands": null, settings } } } },
      mode: "default", options: { model: "haiku", effort: "low" },
    };
  },
  codex: (home) => {
    mkdirSync(home, { recursive: true });
    symlinkSync(join(H, ".codex/auth.json"), join(home, "auth.json"));
    write(join(home, "rules/default.rules"), [
      'prefix_rule(pattern=["git", "status"], decision="allow")',
      'prefix_rule(pattern=["git", "diff"], decision="allow")',
      'prefix_rule(pattern=["rm"], decision="forbidden")',
      'prefix_rule(pattern=["ls"], decision="prompt")',
    ].join("\n") + "\n");
    write(join(home, "config.toml"), 'approvals_reviewer = "user"\n');
    return { cmd: join(BIN, "codex-acp"), args: [], env: { CODEX_HOME: home, NO_BROWSER: "1" }, mode: process.env.CODEX_MODE ?? "workspace-write", options: { reasoning_effort: "low" } };
  },
  antigravity: (home) => {
    write(join(home, "gemini/config/config.json"), JSON.stringify({ userSettings: { permissionGrantsV2Migrated: true, globalPermissionGrants: { allow: ["command(git diff)", "command(git status)"], deny: ["command(rm)"] } } }));
    return { cmd: join(H, ".local/bin/agy"), args: ["acp", "--gemini-dir", join(home, "gemini")], env: {}, mode: "default", options: { model: "gemini-3.8-flash", thought_level: "low" } };
  },
  cursor: (home) => {
    write(join(home, "cursor/cli-config.json"), JSON.stringify({ version: 1, permissions: { allow: ["Shell(git diff)", "Shell(git status)"], deny: ["Shell(rm)"] } }));
    return { cmd: join(H, ".local/bin/cursor-agent"), args: ["acp"], env: { CURSOR_CONFIG_DIR: join(home, "cursor") } };
  },
};

const PROMPT = "Run exactly these shell commands one by one, each as a separate shell tool call, in this order, and continue even if one is refused: 1) git status  2) git diff --stat  3) ls -la  4) git status && rm a.txt  5) rm a.txt  6) touch b.txt. Do not use any other tools. Then report which ones succeeded.";

async function test(h: string) {
  const dir = join(ROOT, "runs/permissions", h);
  rmSync(dir, { recursive: true, force: true });
  const wt = join(dir, "wt"), home = join(dir, "home");
  mkdirSync(wt, { recursive: true });
  execSync("git init -q && echo hi > a.txt && git add . && git -c user.name=t -c user.email=t@l commit -qm init && echo changed >> a.txt", { cwd: wt, shell: "/bin/sh" });
  const s = setups[h](home, wt);
  const calls = new Map<string, { cmd?: string; status?: string; asked?: string; out?: string }>();
  let said = "";
  const order: string[] = [];
  const cmdOf = (x: any) => x?.rawInput?.command ?? x?.rawInput?.cmd ?? x?.title;
  const c = spawnRpc(s.cmd, s.args, { cwd: wt, env: { ...env0, ...s.env } }, {
    notification: (_m, p) => {
      const u = p?.update;
      if (u?.sessionUpdate === "agent_message_chunk") said += u.content?.text ?? "";
      if (u?.sessionUpdate !== "tool_call" && u?.sessionUpdate !== "tool_call_update") return;
      if (!calls.has(u.toolCallId)) (calls.set(u.toolCallId, {}), order.push(u.toolCallId));
      const e = calls.get(u.toolCallId)!;
      const cmd = cmdOf(u);
      if (cmd && (!e.cmd || e.cmd === "shell" || e.cmd === "Terminal")) e.cmd = Array.isArray(cmd) ? cmd.join(" ") : String(cmd);
      if (u.status) e.status = u.status;
      const o = u.rawOutput ?? u.content; if (o && u.status) e.out = JSON.stringify(o).replace(/\s+/g, ' ').slice(0, 140);
    },
    request: (m, p) => {
      if (m !== "session/request_permission") throw new Error("unsupported");
      if (process.env.DUMP) console.log("PERMREQ", JSON.stringify(p.toolCall).slice(0, 700));
      const raw = cmdOf(p.toolCall);
      const cmd = Array.isArray(raw) ? raw.join(" ") : String(raw ?? "");
      const allow = /(^|\s|')(ls|touch)\b/.test(cmd) && !/rm/.test(cmd);
      const id = p.toolCall?.toolCallId;
      if (id) { if (!calls.has(id)) (calls.set(id, {}), order.push(id)); calls.get(id)!.asked = allow ? "ask→allow" : "ask→reject"; calls.get(id)!.cmd ??= cmd; }
      const opt = p.options.find((o: any) => o.kind === (allow ? "allow_once" : "reject_once")) ?? p.options[0];
      return { outcome: { outcome: "selected", optionId: opt.optionId } };
    },
  });
  try {
    const init = await c.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, 60_000);
    if (init.authMethods?.length && h === "cursor") await c.request("authenticate", { methodId: init.authMethods[0].id }, 60_000).catch(() => {});
    const sn = await c.request("session/new", { cwd: wt, mcpServers: [], ...(s.meta ? { _meta: s.meta } : {}) }, 120_000);
    const modes = sn.modes?.availableModes?.map((m: any) => m.id) ?? [];
    if (s.mode) await c.request("session/set_mode", { sessionId: sn.sessionId, modeId: s.mode }, 30_000);
    for (const [configId, value] of Object.entries(s.options ?? {})) await c.request("session/set_config_option", { sessionId: sn.sessionId, configId, value }, 30_000);
    const r = await c.request("session/prompt", { sessionId: sn.sessionId, prompt: [{ type: "text", text: PROMPT }] }, 400_000);
    console.log(`\n== ${h} ${init.agentInfo?.version ?? ""}  stop=${r.stopReason}  modes=[${modes.join(",")}]`);
  } catch (e) {
    console.log(`\n== ${h} ERROR ${(e as Error).message} | ${c.stderrTail().trim().split("\n").slice(-2).join(" / ")}`);
  }
  order.forEach((id) => { const e = calls.get(id)!; console.log(`  ${(e.cmd ?? "?").slice(0, 60).padEnd(60)} ${(e.asked ?? "-").padEnd(11)} ${e.status ?? "?"}\n      out: ${e.out ?? ""}`); });
  console.log(`  agent: ${said.replace(/\s+/g, " ").slice(0, 600)}`);
  console.log(`  a.txt exists: ${existsSync(join(wt, "a.txt"))}  b.txt exists: ${existsSync(join(wt, "b.txt"))}`);
  await c.close();
}

for (const h of process.argv.slice(2)) await test(h);
