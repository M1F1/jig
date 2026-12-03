// Opening a hermetic agent session for a stage: composed proxy + isolated harness config.
// Shared by `jig check` (no prompt, zero tokens) and `jig run`.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type Billing, type Factory, type Runner, Stage, lessonsMode, parseHarness } from "./config.ts";
import { type JudgeParams, SCORE_TOOL } from "./judge.ts";
import { historyToolNames } from "../context/lessons.ts";
import { type ConfigOption,type HarnessAdapter, type HomeSetup, type Launch, type ModelInfo, adapter, hermeticEnv, materialize, modelOf } from "./harness.ts";
import { type Check, type Plugin, resolveCheck } from "./plugins.ts";
import { type ProxyConfig, type Upstream, checkToolName } from "./proxy.ts";
import { NOTE_TOOL, VERDICT_TOOL } from "./review.ts";
import { ACP_CLIENT_CAPABILITIES, type Rpc, type RpcHandlers, spawnRpc } from "@jig/contracts/rpc.ts";
import { type DockerSpec, type McpServerSpec, containerMounts, containerName, wrapLaunch } from "./runner.ts";
import { stackToolNames } from "./stack-plan.ts";
import { type ProxyTeam, teamToolNames } from "./team.ts";
import type { Ctx } from "@jig/contracts/telemetry.ts";
import { JIG_HOME, expand, expandArgs, git } from "@jig/contracts/util.ts";
import { contextToolNames } from "../context/answers.ts";
import { workspaceDir } from "../context/project.ts";
import { loadContext, projectServers } from "../context/workspace-run.ts";
import { JIG_ROOT } from "./root.ts";

/** Pure: where a stage's project workspace is (docs/specs/context.md). */
export const contextDirOf = (stage: Pick<Stage, "context">): string | undefined => (stage.context ? workspaceDir(JIG_HOME, stage.context) : undefined);

export type StageChecks = { gates: Check[]; agentTools: Check[]; hidden: Check[] };

export function stageChecks(cfg: Factory, plugins: Map<string, Plugin>, stage: Stage, factoryDir: string, taskId?: string): StageChecks {
  const all = stage.gate.map((g) => resolveCheck(cfg, plugins, g, factoryDir, taskId));
  return {
    gates: all.filter((c) => c.visibility !== "hidden"),
    agentTools: all.filter((c) => c.visibility === "agent" && c.plugin !== "identity"),
    hidden: all.filter((c) => c.visibility === "hidden"),
  };
}

/** Pure: the stage a judge session runs as: its own harness and options, read and search only, on the judged stage's runner. */
export const judgeStage = (p: JudgeParams, judged: Pick<Stage, "runner">): Stage =>
  Stage.parse({ harness: p.harness, options: p.options, billing: p.billing, prompt: "", allow_kinds: ["read", "search"], timeout_s: p.timeout_s, ...(judged.runner ? { runner: judged.runner } : {}) });

/** Edge: `<cmd> ...args` → first version-looking token, for agents that do not report one over ACP. */
const cliVersion = (cmd: string, args: string[]) =>
  spawnSync(cmd, args, { encoding: "utf8", timeout: 10_000 }).stdout?.match(/\d+\.\d+(\.\d+)?(-[\w.]+)?/)?.[0];

export function upstreamsFor(cfg: Factory, stage: Stage, factoryDir: string): Upstream[] {
  const dir = contextDirOf(stage);
  return Object.entries(stage.mcp).map(([name, allow]) => {
    const s = cfg.mcp[name];
    const vars = { factory_dir: factoryDir };
    if (s) return { name, command: expand(s.command, vars), args: expandArgs(s.args, vars), env: s.env, allow };
    // a server of the stage's project (project.yaml): its env names are read from the operator's environment
    const own = dir ? projectServers(dir).find((x) => x.name === name) : undefined;
    if (!own) throw new Error(`mcp server ${name} is not defined in mcp:${stage.context ? ` or in project ${stage.context}` : ""}`);
    return { name, command: own.command, args: own.args, env: Object.fromEntries(own.env.map((n) => [n, `ref:env:${n}`])), allow };
  });
}

/** Env var names referenced as ref:env:NAME. They must reach the proxy, which inherits the agent's env. */
export const envRefs = (ups: Upstream[]) =>
  ups.flatMap((u) => Object.values(u.env).filter((v) => v.startsWith("ref:env:")).map((v) => v.slice(8)));

/** Tool names the proxy will expose for this stage. */
export const proxyToolNames = (checks: StageChecks, upstreams: Upstream[], team?: ProxyTeam, judge?: ProxyConfig["judge"], stage?: Pick<Stage, "verdict" | "handoff" | "lessons" | "context" | "stack">) => [
  ...checks.agentTools.map(checkToolName),
  ...upstreams.flatMap((u) => u.allow.map((t) => `${u.name}__${t}`)),
  ...(team ? teamToolNames() : []),
  ...(judge ? [SCORE_TOOL] : []),
  ...(stage?.verdict ? [VERDICT_TOOL] : []),
  ...(stage?.handoff ? [NOTE_TOOL] : []),
  ...(stage && lessonsMode(stage) ? historyToolNames() : []),
  ...(stage?.context ? contextToolNames() : []),
  ...(stage?.stack ? stackToolNames() : []),
];

/** Pure: the files in a stage's directory through which the kernel and a session's proxy talk. */
export const stageFiles = (stageDir: string) => ({
  verdict: join(stageDir, "verdict.json"),
  note: join(stageDir, "note.json"),
  visit: join(stageDir, "visit"),
  lessons: join(stageDir, "lessons.json"), // the pool the history__* tools serve
  context: join(stageDir, "context.json"), // the project workspace the context__* tools serve
  stack: join(stageDir, "stack-rpc"), // requests of the stack__* tools and the kernel's answers
  proposals: join(stageDir, "proposals"), // what context__wiki_propose wrote, until the kernel files it
});

export type OpenedSession = {
  conn: Rpc;
  sessionId: string;
  agentVersion?: string;
  adapter: HarnessAdapter;
  pin?: string;
  configOptions: ConfigOption[];
  model?: ModelInfo; // what the agent runs on, after the stage options were applied
  modes: string[];
  exposedProxyTools: string[];
};

type DockerRunner = Exclude<NonNullable<Runner>, "host">;

export type OpenSessionParams = {
  stage: Stage;
  runner: NonNullable<Runner>;
  billing: Billing;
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
  team?: ProxyTeam; // a swarm agent with `swarm.team`: the proxy exposes the team__* tools
  applyOptions: boolean;
  base?: string; // the commit the run started from: `{base}` in the agent's checks
  judge?: ProxyConfig["judge"]; // a judge session: the proxy exposes judge__score
  handlers?: RpcHandlers;
  /** A containerised stage with a stack: the network that reaches it, instead of the runner's own. */
  network?: string;
  /** Host targets of the worktree's links (workspace.link), mounted read-only in a container. */
  links?: string[];
};

/** Edge: look up what a container needs (git dirs, ids, existing paths); no content is recorded. */
function dockerSpec(p: OpenSessionParams, runner: DockerRunner, launch: Launch, setup: HomeSetup, home: string): Omit<DockerSpec, "command"> {
  const d = runner.docker;
  const gitPath = (args: string[]): string | undefined => {
    try {
      const out = git(p.cwd, args);
      return out ? resolve(p.cwd, out) : undefined;
    } catch {
      return undefined; // a check's temporary cwd is not a git worktree
    }
  };
  const exists = (path?: string): string | undefined => (path && existsSync(path) ? path : undefined);
  const common = exists(gitPath(["rev-parse", "--git-common-dir"]));
  const own = exists(gitPath(["rev-parse", "--git-dir"]));
  const modules = join(JIG_ROOT, "node_modules");
  const jigModules = exists(modules) ? realpathSync(modules) : undefined;
  const logs = [p.live, p.telemetry].filter((f): f is string => Boolean(f));
  logs.forEach((f) => {
    // a bind-mounted file must exist on the host or Docker creates a directory
    mkdirSync(dirname(f), { recursive: true });
    appendFileSync(f, "");
  });
  const mounts = containerMounts({
    worktree: p.cwd,
    stageDir: p.stageDir,
    gitCommonDir: common,
    gitDir: own,
    jigRoot: JIG_ROOT,
    jigModules: jigModules && jigModules !== modules ? jigModules : undefined,
    logs,
    linked: [...(p.links ?? []), ...setup.links.map((l) => l.target)].filter((f) => existsSync(f)),
    extra: d.mounts,
    home: homedir(),
  });
  return {
    name: containerName(p.ctx.run, p.liveAt?.stage ?? "stage"),
    image: d.image,
    network: p.network ?? d.network,
    uid: process.getuid?.() ?? 0,
    gid: process.getgid?.() ?? 0,
    cwd: p.cwd,
    home,
    env: [...new Set([...d.env, ...envRefs(p.upstreams)])].sort(),
    launchEnv: { ...launch.env },
    mounts,
  };
}

export async function openSession(p: OpenSessionParams): Promise<OpenedSession> {
  const { id, pin } = parseHarness(p.stage.harness);
  const a = adapter(id);
  const home = join(p.stageDir, "home");
  mkdirSync(home, { recursive: true });

  const files = stageFiles(p.stageDir);
  // the workspace as it is now: a copy in the stage's directory, which the proxy reads (also inside a container)
  if (p.stage.context) writeFileSync(files.context, JSON.stringify(loadContext(contextDirOf(p.stage)!)));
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
    team: p.team,
    judge: p.judge,
    verdict: p.stage.verdict ? files.verdict : undefined,
    note: p.stage.handoff ? files.note : undefined,
    visitFile: p.stage.session === "resume" ? files.visit : undefined,
    history: lessonsMode(p.stage) ? files.lessons : undefined,
    context: p.stage.context ? files.context : undefined,
    proposals: p.stage.context ? files.proposals : undefined,
    stack: p.stage.stack ? files.stack : undefined,
    base: p.base,
  };
  if (p.stage.stack) mkdirSync(files.stack, { recursive: true });
  const proxyPath = join(p.stageDir, "proxy.json");
  writeFileSync(proxyPath, JSON.stringify(proxyCfg, null, 2));
  const mcpServers: McpServerSpec[] = [
    { name: "jig", command: process.execPath, args: [join(JIG_ROOT, "src/flow/proxy.ts")], env: [{ name: "JIG_PROXY_CONFIG", value: proxyPath }] },
  ];

  const { launch, home: setup } = a.plan(home, p.stage, p.binDirs);
  materialize(setup);
  let actualLaunch: Launch = launch;
  let servers = mcpServers;
  let stop: (() => Promise<void>) | undefined;
  if (p.runner !== "host") {
    const spec = dockerSpec(p, p.runner, launch, setup, home);
    const wrapped = wrapLaunch(launch, servers, spec);
    actualLaunch = wrapped.launch;
    servers = wrapped.mcpServers;
    // Edge: --rm covers a clean exit; this covers a crash, a stop or a killed client.
    stop = async () => {
      spawnSync("docker", ["rm", "-f", spec.name], { stdio: "ignore" });
    };
  }
  // The docker CLI needs its own host configuration (DOCKER_HOST and friends); the container
  // only sees the names in `-e`, never the rest of the host's environment.
  const dockerCliEnv = () =>
    Object.fromEntries(Object.entries(process.env).flatMap(([k, v]): [string, string][] => (k.startsWith("DOCKER_") && v !== undefined ? [[k, v]] : [])));
  const env =
    p.runner === "host"
      ? hermeticEnv(launch.env, [...envRefs(p.upstreams), ...(a.keepEnv ?? [])], p.billing, a.apiKeys)
      : // `docker run -e NAME` reads the value from the docker CLI's own env, so the runner's names must pass to it
        { ...hermeticEnv(launch.env, [...envRefs(p.upstreams), ...p.runner.docker.env], p.billing, a.apiKeys), ...dockerCliEnv() };
  const conn = spawnRpc(actualLaunch.cmd, actualLaunch.args, { cwd: p.cwd, env }, p.handlers);
  const end = async () => {
    try {
      await conn.close();
    } finally {
      if (stop) await stop();
    }
  };
  // once: a later session of the stage may use the same container name, which a second stop would remove
  let closed: Promise<void> | undefined;
  const close = () => (closed ??= end());
  let init: any;
  try {
    init = await conn.request("initialize", { protocolVersion: 1, clientCapabilities: ACP_CLIENT_CAPABILITIES }, 60_000);
  } catch (e) {
    await close();
    throw new Error(`${(e as Error).message}${conn.stderrTail() ? ` | ${conn.stderrTail().trim().split("\n").pop()}` : ""}`);
  }
  let sn: any;
  try {
    sn = await conn.request("session/new", { cwd: p.cwd, mcpServers: servers, ...(launch.sessionMeta ? { _meta: launch.sessionMeta } : {}) }, 120_000);
  } catch (e) {
    await close();
    throw new Error(`session/new: ${(e as Error).message.replace(/^session\/new: /, "")}`);
  }
  const sessionId: string = sn.sessionId;
  let configOptions: ConfigOption[] = sn.configOptions ?? [];
  const modes: string[] = sn.modes?.availableModes?.map((m: { id: string }) => m.id) ?? configOptions.find((o: { id: string }) => o.id === "mode")?.options?.map((o: { value: string }) => o.value) ?? [];

  const apply = async () => {
    if (launch.modeId) await conn.request("session/set_mode", { sessionId, modeId: launch.modeId }, 30_000);
    // sequential on purpose: some harnesses reject concurrent config changes
    await Object.entries(p.stage.options).reduce<Promise<unknown>>(
      (prev, [configId, value]) =>
        prev.then(async () => {
          const r: any = await conn.request("session/set_config_option", { sessionId, configId, value }, 30_000);
          // the reply carries the full, updated list; without it, record the value we set
          configOptions = Array.isArray(r?.configOptions) ? r.configOptions : configOptions.map((o) => (o.id === configId ? { ...o, currentValue: value } : o));
        }),
      Promise.resolve(),
    );
  };
  if (p.applyOptions)
    await apply().catch(async (e) => {
      await close(); // a mode or option the harness refuses must not leave the agent running
      throw e;
    });
  const exposedProxyTools = proxyToolNames(p.checks, p.upstreams, p.team, p.judge, p.stage);
  const agentVersion: string | undefined = init?.agentInfo?.version ?? (a.versionArgs ? cliVersion(launch.cmd, a.versionArgs) : undefined);
  return { conn: { ...conn, close }, sessionId, agentVersion, adapter: a, pin, configOptions, model: modelOf(configOptions), modes, exposedProxyTools };
}
