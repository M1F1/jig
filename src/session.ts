// Opening a hermetic agent session for a stage: composed proxy + isolated harness config.
// Shared by `jig check` (no prompt, zero tokens) and `jig run`.
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Factory, type Stage, parseHarness } from "./config.ts";
import { type HarnessAdapter, adapter, hermeticEnv, materialize } from "./harness.ts";
import { type Check, resolveCheck, type Plugin } from "./plugins.ts";
import { type ProxyConfig, type Upstream, checkToolName } from "./proxy.ts";
import { ACP_CLIENT_CAPABILITIES, type Rpc, type RpcHandlers, spawnRpc } from "./rpc.ts";
import type { Ctx } from "./telemetry.ts";
import { JIG_ROOT, expand, expandArgs } from "./util.ts";

export type StageChecks = { gates: Check[]; agentTools: Check[]; hidden: Check[] };

export function stageChecks(cfg: Factory, plugins: Map<string, Plugin>, stage: Stage, factoryDir: string): StageChecks {
  const all = stage.gate.map((g) => resolveCheck(cfg, plugins, g, factoryDir));
  return {
    gates: all.filter((c) => c.visibility !== "hidden"),
    agentTools: all.filter((c) => c.visibility === "agent" && c.plugin !== "identity"),
    hidden: all.filter((c) => c.visibility === "hidden"),
  };
}

/** Edge: `<cmd> ...args` → first version-looking token, for agents that do not report one over ACP. */
const cliVersion = (cmd: string, args: string[]) =>
  spawnSync(cmd, args, { encoding: "utf8", timeout: 10_000 }).stdout?.match(/\d+\.\d+(\.\d+)?(-[\w.]+)?/)?.[0];

export function upstreamsFor(cfg: Factory, stage: Stage, factoryDir: string): Upstream[] {
  return Object.entries(stage.mcp).map(([name, allow]) => {
    const s = cfg.mcp[name];
    if (!s) throw new Error(`mcp server ${name} is not defined in mcp:`);
    const vars = { factory_dir: factoryDir };
    return { name, command: expand(s.command, vars), args: expandArgs(s.args, vars), env: s.env, allow };
  });
}

/** Env var names referenced as ref:env:NAME. They must reach the proxy, which inherits the agent's env. */
export const envRefs = (ups: Upstream[]) =>
  ups.flatMap((u) => Object.values(u.env).filter((v) => v.startsWith("ref:env:")).map((v) => v.slice(8)));

/** Tool names the proxy will expose for this stage. */
export const proxyToolNames = (checks: StageChecks, upstreams: Upstream[]) => [
  ...checks.agentTools.map(checkToolName),
  ...upstreams.flatMap((u) => u.allow.map((t) => `${u.name}__${t}`)),
];

export type OpenedSession = {
  conn: Rpc;
  sessionId: string;
  agentVersion?: string;
  adapter: HarnessAdapter;
  pin?: string;
  configOptions: { id: string; currentValue?: string; options?: { value: string }[] }[];
  modes: string[];
  exposedProxyTools: string[];
};

export async function openSession(p: {
  stage: Stage;
  checks: StageChecks;
  upstreams: Upstream[];
  cwd: string; // agent cwd (worktree)
  stageDir: string; // holds home/ and proxy.json, outside the worktree
  ctx: Ctx;
  telemetry: string;
  binDirs: string[];
  report?: string;
  live?: string; // the run's live log: the proxy appends tool calls to it
  liveAt?: { stage: string; visit: number };
  applyOptions: boolean;
  handlers?: RpcHandlers;
}): Promise<OpenedSession> {
  const { id, pin } = parseHarness(p.stage.harness);
  const a = adapter(id);
  const home = join(p.stageDir, "home");
  mkdirSync(home, { recursive: true });

  const proxyCfg: ProxyConfig = {
    ctx: p.ctx,
    telemetry: p.telemetry,
    cwd: p.cwd,
    binDirs: p.binDirs,
    upstreams: p.upstreams,
    checks: p.checks.agentTools,
    budget: p.stage.budget,
    report: p.report,
    live: p.live,
    liveAt: p.liveAt,
  };
  const proxyPath = join(p.stageDir, "proxy.json");
  writeFileSync(proxyPath, JSON.stringify(proxyCfg, null, 2));
  const mcpServers = [
    { name: "jig", command: process.execPath, args: [join(JIG_ROOT, "src/proxy.ts")], env: [{ name: "JIG_PROXY_CONFIG", value: proxyPath }] },
  ];

  const { launch, home: setup } = a.plan(home, p.stage, p.binDirs);
  materialize(setup);
  const conn = spawnRpc(launch.cmd, launch.args, { cwd: p.cwd, env: hermeticEnv(launch.env, envRefs(p.upstreams)) }, p.handlers);
  let init: any;
  try {
    init = await conn.request("initialize", { protocolVersion: 1, clientCapabilities: ACP_CLIENT_CAPABILITIES }, 60_000);
  } catch (e) {
    await conn.close();
    throw new Error(`${(e as Error).message}${conn.stderrTail() ? ` | ${conn.stderrTail().trim().split("\n").pop()}` : ""}`);
  }
  let sn: any;
  try {
    sn = await conn.request("session/new", { cwd: p.cwd, mcpServers, ...(launch.sessionMeta ? { _meta: launch.sessionMeta } : {}) }, 120_000);
  } catch (e) {
    await conn.close();
    throw new Error(`session/new: ${(e as Error).message.replace(/^session\/new: /, "")}`);
  }
  const sessionId: string = sn.sessionId;
  const configOptions = sn.configOptions ?? [];
  const modes: string[] = sn.modes?.availableModes?.map((m: { id: string }) => m.id) ?? configOptions.find((o: { id: string }) => o.id === "mode")?.options?.map((o: { value: string }) => o.value) ?? [];

  if (p.applyOptions) {
    if (launch.modeId) await conn.request("session/set_mode", { sessionId, modeId: launch.modeId }, 30_000);
    // sequential on purpose: some harnesses reject concurrent config changes
    await Object.entries(p.stage.options).reduce<Promise<unknown>>(
      (prev, [configId, value]) => prev.then(() => conn.request("session/set_config_option", { sessionId, configId, value }, 30_000)),
      Promise.resolve(),
    );
  }
  const exposedProxyTools = proxyToolNames(p.checks, p.upstreams);
  const agentVersion: string | undefined = init?.agentInfo?.version ?? (a.versionArgs ? cliVersion(launch.cmd, a.versionArgs) : undefined);
  return { conn, sessionId, agentVersion, adapter: a, pin, configOptions, modes, exposedProxyTools };
}
