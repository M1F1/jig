// Harness adapters: how to start each agent hermetically (isolated config dir with
// credentials only) and how to map the stage's permission policy onto it.
// Isolation mechanisms were verified in spike/baseline.ts and spike/hooktest.ts.
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Billing, Stage } from "./config.ts";
import { denyPrefixes, native } from "./permissions.ts";
import { type LimitsReader, claudeLimits } from "@jig/contracts/limits.ts";
import { encodeCwd } from "@jig/contracts/usage.ts";
import { which } from "@jig/contracts/util.ts";

export type Launch = {
  cmd: string;
  args: string[];
  env: Record<string, string>;
  sessionMeta?: unknown; // session/new _meta
  modeId?: string; // session/set_mode
};

/** What a stage's isolated home must contain. Pure data; `materialize` writes it. */
export type HomeSetup = { dirs: string[]; files: { path: string; content: string }[]; links: { target: string; path: string }[] };

export type McpCall = { id: string; server: string; tool: string };
type McpApproval = {
  callOf: (update: { sessionUpdate?: unknown; toolCallId?: unknown; rawInput?: { server?: unknown; tool?: unknown }; _meta?: Record<string, unknown> } | undefined) => McpCall | undefined;
  isApproval: (request: { _meta?: Record<string, unknown> } | undefined) => boolean;
};

export type HarnessAdapter = {
  id: string;
  bin: string;
  /** Env names that switch this agent to API billing. Empty: it keeps its own auth. */
  apiKeys: string[];
  hint: string; // shown by `jig check` when the binary is missing
  /** For agents that do not report agentInfo.version over ACP: `<bin> ...versionArgs` prints it. */
  versionArgs?: string[];
  /** false: the agent connects to MCP at session/new but lists tools only on the first prompt. */
  listsToolsAtSessionNew?: boolean;
  /** Normalize ACP MCP calls and their separate approval requests, when the harness sends them. */
  mcpApproval?: McpApproval;
  /**
   * Pure: classify the agent's reply text for harness-level failures that arrive as a normal
   * `end_turn` (e.g. an exhausted plan). Read in memory only; only the returned code is recorded.
   */
  replyStatus?: (reply: string) => string | undefined;
  /** Pure: the subscription limits a session/update reports. Absent for a harness that reports none. */
  limitsOf?: LimitsReader;
  /** Names of the operator's environment this agent gets as well. */
  keepEnv?: string[];
  /** Pure: where the session's transcript may be, best guess first. Absent for a harness jig reads none of. */
  transcripts?: (env: Record<string, string | undefined>, cwds: string[], sessionId: string) => string[];
  /** Pure: how to start the agent and what its isolated home (credentials only) must contain. */
  plan: (home: string, stage: Stage, binDirs: string[]) => { launch: Launch; home: HomeSetup };
};

const HOME = homedir();
const canEdit = (s: Stage) => s.allow_kinds.includes("edit") || s.allow_kinds.includes("execute");
const noHome: HomeSetup = { dirs: [], files: [], links: [] };

const opencode: HarnessAdapter = {
  id: "opencode",
  apiKeys: [],
  bin: "opencode2",
  hint: "bun add -d @opencode/cli@2.4.2",
  plan: (home, stage, dirs) => ({
    // XDG_CONFIG_HOME isolates config, rules and MCP; auth lives in XDG_DATA_HOME and is kept
    launch: { cmd: which("opencode2", dirs) ?? "opencode2", args: ["acp"], env: { XDG_CONFIG_HOME: join(home, "config") } },
    home: {
      dirs: [join(home, "config/opencode")],
      // ask for everything, the kernel answers from the stage policy; deny prefixes are a native hard wall
      files: [{
        path: join(home, "config/opencode/opencode.json"),
        content: JSON.stringify({ autoupdate: false, permission: { edit: "ask", webfetch: "ask", bash: { "*": "ask", ...native.opencode(denyPrefixes(stage.permissions)) } } }),
      }],
      links: [],
    },
  }),
};

/** Claude Code says an exhausted limit as its last line: `You've hit your 5-hour limit · resets 3:40pm`. */
const CLAUDE_LIMIT_HIT = /(?:^|\n|: )[ \t]*You['’]ve hit your [\w -]{0,40}?limit[ \t]*[·∙•|][ \t]*resets [^\n]{1,60}$/i;

/**
 * Pure: Claude Code's transcript of a session, under its config dir. The cwd's `/` and `.` become `-`;
 * versions that replace other characters too are the second guess.
 */
export const claudeTranscripts = (env: Record<string, string | undefined>, cwds: string[], sessionId: string): string[] => {
  if (!/^[\w-]+$/.test(sessionId)) return []; // an id never leads out of the directory
  const projects = join(env.CLAUDE_CONFIG_DIR || join(HOME, ".claude"), "projects");
  const names = [...cwds.map(encodeCwd), ...cwds.map((c) => c.replace(/[^a-zA-Z0-9]/g, "-"))];
  return [...new Set(names)].map((n) => join(projects, n, `${sessionId}.jsonl`));
};

const claude: HarnessAdapter = {
  id: "claude",
  replyStatus: (reply) => (CLAUDE_LIMIT_HIT.test(reply.trimEnd()) ? "harness_quota" : undefined),
  limitsOf: claudeLimits,
  keepEnv: ["CLAUDE_CONFIG_DIR"], // where it keeps its login and its transcripts
  transcripts: claudeTranscripts,
  apiKeys: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
  bin: "claude-agent-acp",
  hint: "bun add -d @agentclientprotocol/claude-agent-acp@0.113.0 (and Claude Code: `claude` on PATH)",
  plan: (home, stage, dirs) => {
    const deny = native.claude(denyPrefixes(stage.permissions));
    const settings = join(home, "settings.json");
    return {
      launch: {
        cmd: which("claude-agent-acp", dirs) ?? "claude-agent-acp",
        args: [],
        env: { CLAUDE_CODE_EXECUTABLE: which("claude", [join(HOME, ".local/bin")]) ?? "claude" },
        // no user/project settings, CLAUDE.md, plugins or user MCP; no skills (this also cuts account-synced skills)
        sessionMeta: {
          claudeCode: {
            options: { settingSources: [], extraArgs: { "strict-mcp-config": null, "disable-slash-commands": null, ...(deny.length ? { settings } : {}) } },
          },
        },
        modeId: "default", // asks before edits and shell (read-only commands excepted): the kernel decides
      },
      home: deny.length ? { dirs: [home], files: [{ path: settings, content: JSON.stringify({ permissions: { deny } }) }], links: [] } : noHome,
    };
  },
};

const codexMcpApproval: McpApproval = {
  callOf: (update) => {
    const raw = update?.rawInput;
    if (update?.sessionUpdate === "tool_call" && update._meta?.is_mcp_tool_call === true &&
      typeof raw?.server === "string" && typeof raw.tool === "string" && typeof update.toolCallId === "string")
      return { id: update.toolCallId, server: raw.server, tool: raw.tool };
  },
  isApproval: (request) => request?._meta?.is_mcp_tool_approval === true,
};

const codex: HarnessAdapter = {
  id: "codex",
  apiKeys: ["OPENAI_API_KEY", "CODEX_API_KEY"],
  bin: "codex-acp",
  hint: "bun add -d @agentclientprotocol/codex-acp@2.12.1",
  mcpApproval: codexMcpApproval,
  plan: (home, stage, dirs) => ({
    launch: {
      cmd: which("codex-acp", dirs) ?? "codex-acp",
      args: [],
      env: { CODEX_HOME: home, NO_BROWSER: "1" },
      // codex decides by sandbox mode + exec-policy rules; only `prompt` rules reach the client.
      // Not "agent": there approvals go to Codex's own LLM reviewer (Guardian), a second stochastic
      // component in the permission path (spike/permissions.ts, PRD 11.4).
      modeId: canEdit(stage) ? "workspace-write" : "read-only",
    },
    // CODEX_HOME with credentials only (+ deny prefixes as exec-policy rules)
    home: {
      dirs: [join(home, "rules")],
      files: denyPrefixes(stage.permissions).some(Boolean) ? [{ path: join(home, "rules/jig.rules"), content: `${native.codex(denyPrefixes(stage.permissions))}\n` }] : [],
      links: [{ target: join(HOME, ".codex/auth.json"), path: join(home, "auth.json") }],
    },
  }),
};

const antigravity: HarnessAdapter = {
  id: "antigravity",
  apiKeys: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  bin: "agy",
  hint: "install Antigravity CLI (https://antigravity.google), `agy` on PATH",
  plan: (home, stage, dirs) => {
    const deny = native.antigravity(denyPrefixes(stage.permissions));
    return {
      launch: { cmd: which("agy", [...dirs, join(HOME, ".local/bin")]) ?? "agy", args: ["acp", "--gemini-dir", join(home, "gemini")], env: {}, modeId: "default" },
      home: {
        dirs: [join(home, "gemini/config")],
        files: deny.length
          ? [{ path: join(home, "gemini/config/config.json"), content: JSON.stringify({ userSettings: { permissionGrantsV2Migrated: true, globalPermissionGrants: { allow: [], deny } } }) }]
          : [],
        links: [],
      },
    };
  },
};

const cursor: HarnessAdapter = {
  id: "cursor",
  apiKeys: [],
  bin: "cursor-agent",
  hint: "install Cursor CLI (curl https://cursor.com/install -fsS | bash), `cursor-agent` on PATH",
  versionArgs: ["--version"], // Cursor sends no agentInfo in ACP initialize
  listsToolsAtSessionNew: false, // MCP initialize happens at session/new, tools/list only at the first prompt
  // an exhausted plan comes back as a normal reply with stopReason end_turn
  replyStatus: (reply) => (/upgrade your plan|usage limit|out of (credits|usage)/i.test(reply) ? "harness_quota" : undefined),
  plan: (home, stage, dirs) => ({
    launch: {
      cmd: which("cursor-agent", [...dirs, join(HOME, ".local/bin")]) ?? "cursor-agent",
      // ignore the project's .cursor/cli.json: the stage config is the only source of policy
      args: ["--disable-project-configs", "acp"],
      // CURSOR_CONFIG_DIR isolates config, rules, MCP and permissions; the login is kept (spike/permissions.ts)
      env: { CURSOR_CONFIG_DIR: join(home, "cursor") },
      modeId: canEdit(stage) ? "agent" : "ask",
    },
    home: {
      dirs: [join(home, "cursor")],
      // empty allowlist and no sandbox: every command and edit asks, and the kernel decides
      files: [{
        path: join(home, "cursor/cli-config.json"),
        content: JSON.stringify({ version: 1, permissions: { allow: [], deny: native.cursor(denyPrefixes(stage.permissions)) }, approvalMode: "allowlist", sandbox: { mode: "disabled" } }),
      }],
      links: [],
    },
  }),
};

/** Edge: create the isolated home. */
export function materialize(h: HomeSetup) {
  h.dirs.forEach((d) => mkdirSync(d, { recursive: true }));
  h.files.forEach((f) => writeFileSync(f.path, f.content));
  h.links.filter((l) => existsSync(l.target) && !existsSync(l.path)).forEach((l) => symlinkSync(l.target, l.path));
}

// Tests only: a scripted ACP agent (test/fake-agent.ts), available when JIG_FAKE_AGENT points to it.
const fake: HarnessAdapter = {
  id: "fake",
  apiKeys: [],
  bin: "bun",
  hint: "tests only: set JIG_FAKE_AGENT",
  mcpApproval: codexMcpApproval,
  limitsOf: claudeLimits, // it reports limits as Claude Code does
  keepEnv: ["CLAUDE_CONFIG_DIR"],
  transcripts: claudeTranscripts, // and writes transcripts as it does
  plan: () => ({ launch: { cmd: process.execPath, args: [process.env.JIG_FAKE_AGENT ?? ""], env: {} }, home: noHome }),
};

export const HARNESSES: Record<string, HarnessAdapter> = { opencode, claude, codex, antigravity, cursor, ...(process.env.JIG_FAKE_AGENT ? { fake } : {}) };

export function adapter(id: string): HarnessAdapter {
  const a = HARNESSES[id];
  if (!a) throw new Error(`unknown harness ${id} (known: ${Object.keys(HARNESSES).join(", ")})`);
  return a;
}

// Only what an agent needs to run and authenticate. Everything else in the operator's
// environment (tokens for other services, etc.) is not passed to the agent.
const ENV_KEEP = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "TERM", "CLAUDE_CODE_OAUTH_TOKEN"]; // the OAuth token is a subscription token

/** Every env name that switches some adapter to API billing. */
export const ALL_API_KEYS: string[] = [...new Set(Object.values(HARNESSES).flatMap((a) => a.apiKeys))];

/**
 * Pure: the env an agent gets. Under subscription no API key name of any adapter passes, whatever
 * the host holds; under api only the adapter's own keys pass. `extra` (the launch's own env) is added last.
 */
export function agentEnv(
  host: Record<string, string | undefined>,
  extra: Record<string, string>,
  passThrough: string[],
  billing: Billing,
  apiKeys: string[],
  allKeys: string[] = ALL_API_KEYS,
): Record<string, string> {
  const blocked = new Set(billing === "api" ? allKeys.filter((k) => !apiKeys.includes(k)) : allKeys);
  const names = [...new Set([...ENV_KEEP, ...(billing === "api" ? apiKeys : []), ...passThrough])].filter((k) => !blocked.has(k));
  return { ...Object.fromEntries(names.flatMap((k) => (host[k] === undefined ? [] : [[k, host[k]!]]))), ...extra };
}

/** Edge: reads the operator's environment. */
export const hermeticEnv = (extra: Record<string, string>, passThrough: string[] = [], billing: Billing = "subscription", apiKeys: string[] = []): Record<string, string> =>
  agentEnv(process.env, extra, passThrough, billing, apiKeys);

export type ConfigOption = { id: string; currentValue?: string; options?: { value: string; name?: string; options?: { value: string; name?: string }[] }[] };
export type ModelInfo = { id: string; name?: string };

/** Pure: the model a session runs on, from its ACP config options (a group's options count too). No model option or no value → undefined. */
export function modelOf(configOptions: ConfigOption[]): ModelInfo | undefined {
  const o = configOptions.find((x) => x.id === "model");
  if (!o || typeof o.currentValue !== "string" || !o.currentValue) return undefined;
  const flat = (o.options ?? []).flatMap((x) => (x.options ? x.options : [x]));
  const name = flat.find((x) => x.value === o.currentValue)?.name;
  return { id: o.currentValue, ...(name ? { name } : {}) };
}
