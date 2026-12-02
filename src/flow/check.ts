// `jig check`: is this config applicable on THIS machine? Zero tokens: no prompt is sent.
// jig does not install anything; every problem comes with an install hint where one is known.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Billing, type Loaded, type Runner, type Stage, billingFor, isHumanStage, isIdentityStage, isSwarmStage, parseHarness } from "./config.ts";
import { agentStage } from "./swarm.ts";
import { HARNESSES } from "./harness.ts";
import { parseRubric } from "./judge.ts";
import { type Check, type Plugin, checkRequires, loadPlugins } from "./plugins.ts";
import { type Upstream, resolveSecret } from "./proxy.ts";
import { runnerFor } from "./runner.ts";
import { dockerProblem, stackImages } from "./stack-run.ts";
import { type StageChecks, contextDirOf, judgeStage, openSession, proxyToolNames, stageChecks, upstreamsFor } from "./session.ts";
import { probeServer } from "../context/mcp-run.ts";
import { projectServers, workspaceCommit, workspaceExists } from "../context/workspace-run.ts";
import { readEvents } from "@jig/contracts/telemetry.ts";
import { JIG_HOME, binDirs, satisfies, which } from "@jig/contracts/util.ts";
import { JIG_ROOT } from "./root.ts";

export type Finding = { stage: string; item: string; ok: boolean; detail: string };

const finding = (stage: string) => (item: string, ok: boolean, detail = ""): Finding => ({ stage, item, ok, detail });

const attempt = <T>(f: () => T): { ok: true; value: T } | { ok: false; error: string } => {
  try {
    return { ok: true, value: f() };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
};

/** A docker runner needs the CLI, a daemon and the image; jig only checks, never pulls or builds. */
function dockerFindings(stage: string, runner: Exclude<NonNullable<Runner>, "host">): Finding[] {
  const f = finding(stage);
  const image = runner.docker.image;
  const bin = which("docker");
  if (!bin) return [f("docker", false, "docker not found (install Docker Desktop or Docker Engine)")];
  const info = spawnSync(bin, ["info"], { encoding: "utf8", timeout: 20_000 });
  if (info.status !== 0) return [f("docker daemon", false, "docker info did not answer (start the daemon)")];
  const img = spawnSync(bin, ["image", "inspect", image], { encoding: "utf8", timeout: 20_000 });
  return [
    f("docker daemon", true),
    f(`docker image ${image}`, img.status === 0, img.status === 0 ? "" : `image is not local; hint: docker pull ${image} (jig never pulls or builds)`),
  ];
}

/** Pure: the billing line, and with `api` a failure (with a hint) when none of the adapter's keys is set. */
export function billingFindings(f: (item: string, ok: boolean, detail?: string) => Finding, billing: Billing, apiKeys: string[], host: Record<string, string | undefined>): Finding[] {
  const missing = billing === "api" && !apiKeys.some((k) => host[k]);
  return [f(`billing ${billing}`, !missing, missing ? (apiKeys.length ? `none of ${apiKeys.join(", ")} is set; export one, or use billing: subscription` : "this harness has no API key; it keeps its own auth, use billing: subscription") : "")];
}

/** Static checks: binaries, plugins, prose, MCP commands, secret refs. */
function staticChecks(l: Loaded, id: string, stage: Stage, plugins: Map<string, Plugin>, dirs: string[]) {
  const f = finding(id);
  const { id: hid } = parseHarness(stage.harness);
  const a = HARNESSES[hid];
  if (!a) return { findings: [f("harness", false, `unknown harness ${hid} (known: ${Object.keys(HARNESSES).join(", ")})`)], live: null };
  const runner = runnerFor(l.cfg, stage);
  const bin = which(a.bin, [...dirs, join(process.env.HOME ?? "", ".local/bin")]);
  const checks = attempt(() => stageChecks(l.cfg, plugins, stage, l.dir));
  const ups = attempt(() => upstreamsFor(l.cfg, stage, l.dir));

  const findings: Finding[] = [
    ...(runner === "host" ? [] : dockerFindings(id, runner)),
    ...billingFindings(f, billingFor(l.cfg, stage), a.apiKeys, process.env),
    f(`harness ${hid}`, !!bin || runner !== "host", bin ? "" : runner === "host" ? `${a.bin} not found (install: ${a.hint})` : `from image ${runner.docker.image}`),
    ...(stage.prose ? [f("prose", existsSync(resolve(l.dir, stage.prose)), `file ${stage.prose}`)] : []),
    ...(checks.ok
      ? [...checks.value.gates, ...checks.value.hidden].map((c) => {
          const problems = c.plugin === "identity" ? [] : checkRequires(c, dirs);
          return f(`gate ${c.slot} (${c.plugin}, ${c.visibility})`, problems.length === 0, problems.join("; "));
        })
      : [f("gates", false, checks.error)]),
    ...(ups.ok
      ? ups.value.flatMap((u) => [
          f(`mcp ${u.name} command`, !!which(u.command, dirs), which(u.command, dirs) ? "" : `${u.command} not found`),
          ...Object.entries(u.env)
            .filter(([, v]) => v.startsWith("ref:"))
            .map(([k, v]) => {
              const r = attempt(() => void resolveSecret(v)); // the value is discarded
              return f(`mcp ${u.name} secret ${k}`, r.ok, r.ok ? "" : r.error);
            }),
        ])
      : [f("mcp", false, ups.error)]),
  ];
  return { findings, live: (bin || runner !== "host") && checks.ok && ups.ok ? { checks: checks.value, ups: ups.value, runner } : null };
}

/** A stage's project context (docs/specs/context.md): its workspace exists, and, live, each of the project's servers the stage does not use starts and lists its tools. */
async function contextFindings(id: string, stage: Stage, live: boolean): Promise<Finding[]> {
  const dir = contextDirOf(stage);
  if (!dir || !stage.context) return [];
  const f = finding(id);
  if (!workspaceExists(dir)) return [f(`context ${stage.context}`, false, `no workspace with a scan at ${dir}; hint: jig context onboard ${stage.context} <repo-path>...`)];
  const commit = workspaceCommit(dir);
  const servers = projectServers(dir).filter((s) => !(s.name in stage.mcp));
  const probes = live ? await Promise.all(servers.map(async (s) => ({ s, r: await probeServer(s) }))) : [];
  return [
    f(`context ${stage.context}`, true, commit ? `workspace at ${commit.slice(0, 10)}` : "workspace without a commit"),
    ...probes.map(({ s, r }) => f(`context ${stage.context}: mcp ${s.name} starts and lists its tools`, r.ok, r.detail)),
  ];
}

/** A stage's stack (docs/specs/stacks.md): its definition reads, docker answers, and the images it takes as they are exist. */
function stackFindings(id: string, stage: Stage): Finding[] {
  const ref = stage.stack;
  if (!ref) return [];
  const f = finding(id);
  const read = attempt(() => stackImages(JIG_HOME, ref)); // reads the whole definition on the way
  if (!read.ok) return [f(`stack ${ref}`, false, read.error)];
  const docker = dockerProblem();
  if (docker) return [f(`stack ${ref}`, false, docker)];
  const missing = read.value.filter((i) => spawnSync("docker", ["image", "inspect", i], { stdio: "ignore", timeout: 20_000 }).status !== 0);
  return [f(`stack ${ref}`, !missing.length, missing.map((i) => `image ${i} is not local; hint: docker pull ${i} (jig never pulls or builds)`).join("; "))];
}

/** Live checks, zero tokens: initialize + session/new with the hermetic profile and the composed proxy. */
async function liveChecks(id: string, stage: Stage, checks: StageChecks, ups: Upstream[], dirs: string[], runner: NonNullable<Runner>, billing: Billing, criteria?: string[]): Promise<Finding[]> {
  const f = finding(id);
  const { id: hid, pin } = parseHarness(stage.harness);
  const tmp = mkdtempSync(join(tmpdir(), "jig-check-"));
  const cwd = join(tmp, "cwd");
  mkdirSync(cwd);
  const tel = join(tmp, "telemetry.jsonl");
  const report = join(tmp, "proxy-report.json");
  try {
    // the proxy's records must pass the telemetry schema: a stage id there has no slash (a role, a judge)
    const ctx = { run: "check", variant: "check", fp: "check", task: "check", stage: id.replace(/[^A-Za-z0-9_.:@+-]/g, ".").slice(0, 96), harness: hid };
    const judge = criteria && { criteria, out: join(tmp, "score.json") }; // a judge session's one tool
    const s = await openSession({ stage, runner, billing, checks, upstreams: ups, cwd, stageDir: tmp, ctx, telemetry: tel, binDirs: dirs, report, applyOptions: false, judge });
    // most harnesses connect to MCP and list tools during session/new; some only connect (tools come at the first prompt)
    const lazy = s.adapter.listsToolsAtSessionNew === false;
    const ready = () => (lazy ? readEvents(tel).some((e) => e.span === "harness_connected") && (ups.length === 0 || existsSync(report)) : readEvents(tel).some((e) => e.span === "tools_listed"));
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !ready()) await Bun.sleep(250);
    await s.conn.close();
    const ev = readEvents(tel);
    const listed = ev.find((e) => e.span === "tools_listed");
    const upstreamReport: { server: string; ok: boolean; missing: string[]; error?: string }[] = existsSync(report) ? JSON.parse(readFileSync(report, "utf8")) : [];
    return [
      f("acp initialize", true, s.agentVersion ? `version ${s.agentVersion}` : ""),
      ...(pin ? [f(`harness pin ${pin}`, !!s.agentVersion && satisfies(s.agentVersion, `=${pin}`), `agent reports ${s.agentVersion ?? "no version"}`)] : []),
      f("session/new (hermetic, authenticated)", true),
      ...(s.modes.length && hidMode(s.adapter.id, stage) ? [f(`mode ${hidMode(s.adapter.id, stage)}`, s.modes.includes(hidMode(s.adapter.id, stage)!), `available: ${s.modes.join(", ")}`)] : []),
      ...Object.entries(stage.options).map(([k, v]) => {
        const o = s.configOptions.find((x) => x.id === k);
        const values = o?.options?.map((x) => x.value) ?? [];
        return f(`option ${k}=${v}`, !!o && (values.length === 0 || values.includes(v)), o ? `allowed: ${values.join(", ")}` : `harness has no option ${k}`);
      }),
      f("proxy: harness connected", ev.some((e) => e.span === "harness_connected")),
      lazy
        ? f("proxy: tools listed by harness", true, `deferred: ${s.adapter.id} lists tools on the first prompt; ${proxyToolNames(checks, ups, undefined, judge, stage).length} tool(s) will be exposed`)
        : f("proxy: tools listed by harness", !!listed, listed?.span === "tools_listed" ? `${listed.tools_exposed} tool(s)` : "harness did not list tools"),
      ...upstreamReport.map((r) => f(`mcp ${r.server} upstream`, r.ok, r.error ?? (r.missing.length ? `missing tools: ${r.missing.join(", ")}` : ""))),
    ];
  } catch (e) {
    return [f("acp session", false, (e as Error).message)];
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// the mode the adapter will set at run time, if any (pure: plan() has no side effects)
const hidMode = (hid: string, stage: Stage) => HARNESSES[hid]?.plan("/nonexistent", stage, []).launch.modeId;

/** A judge check: its rubric, and its harness and options checked as a stage's. */
async function judgeFindings(l: Loaded, id: string, judged: Stage, c: Check, plugins: Map<string, Plugin>, dirs: string[], live: boolean): Promise<Finding[]> {
  const { params, rubric } = c.judge!;
  const at = `${id}/judge:${c.slot}`;
  const read = attempt(() => parseRubric(readFileSync(rubric, "utf8")));
  const criteria = read.ok ? read.value.rubric?.criteria.map((x) => x.name) : undefined;
  const problem = read.ok ? read.value.problems.join("; ") : "not found or not readable";
  const stage = judgeStage(params, { runner: runnerFor(l.cfg, judged) });
  const st = staticChecks(l, at, stage, plugins, dirs);
  const opened = live && st.live && criteria ? await liveChecks(at, stage, st.live.checks, st.live.ups, dirs, st.live.runner, params.billing, criteria) : [];
  return [finding(at)(`rubric ${rubric}`, !!criteria, criteria ? `${criteria.length} criteria` : problem), ...st.findings, ...opened];
}

/** The judges a stage gates on, one after another (live checks start agent processes). */
function judgesOf(l: Loaded, id: string, stage: Stage, plugins: Map<string, Plugin>, dirs: string[], live: boolean): Promise<Finding[]> {
  const checks = attempt(() => stageChecks(l.cfg, plugins, stage, l.dir));
  const judges = checks.ok ? [...checks.value.gates, ...checks.value.hidden].filter((c) => c.judge) : [];
  return judges.reduce<Promise<Finding[]>>(async (acc, c) => [...(await acc), ...(await judgeFindings(l, id, stage, c, plugins, dirs, live))], Promise.resolve([]));
}

export async function dryRun(l: Loaded, project: string, opts: { live?: boolean } = {}): Promise<Finding[]> {
  const plugins = loadPlugins(l.cfg, l.dir);
  const dirs = binDirs(resolve(project), JIG_ROOT);
  const forStage = async (id: string, stage: Stage): Promise<Finding[]> => {
    if (isSwarmStage(stage)) {
      // each role is checked as the stage its agents will run
      const roles = Object.keys(stage.swarm.roles);
      const head = finding(id)(`swarm: ${roles.length} role(s), subtasks from ${stage.swarm.from} (${stage.swarm.file}), ${stage.swarm.parallel} at a time`, true, "");
      const own = staticChecks(l, id, { ...stage, swarm: undefined }, plugins, dirs).findings.filter((f) => f.item.startsWith("gate"));
      const judges = await judgesOf(l, id, stage, plugins, dirs, !!opts.live);
      return roles.reduce<Promise<Finding[]>>(
        async (acc, role) => [...(await acc), ...(await forStage(`${id}/${role}`, agentStage(l.cfg, stage, { id: "check", role, task: "check" }, [])))],
        Promise.resolve([head, ...own.map((f) => ({ ...f, item: `${f.item} (after merge)` })), ...judges]),
      );
    }
    if (isIdentityStage(stage)) return [finding(id)("identity stage (no agent, no checks)", true, "")];
    if (isHumanStage(stage)) return [finding(id)("human stage (waits for /approve or /reject: jig watch, jig steer or jig acp)", true, "")];
    const st = staticChecks(l, id, stage, plugins, dirs);
    const live = opts.live && st.live ? await liveChecks(id, stage, st.live.checks, st.live.ups, dirs, st.live.runner, billingFor(l.cfg, stage)) : [];
    return [...st.findings, ...(await contextFindings(id, stage, !!opts.live)), ...stackFindings(id, stage), ...live, ...(await judgesOf(l, id, stage, plugins, dirs, !!opts.live))];
  };
  // sequential on purpose: live checks start agent processes
  return Object.entries(l.cfg.workflow).reduce<Promise<Finding[]>>(async (acc, [id, stage]) => [...(await acc), ...(await forStage(id, stage))], Promise.resolve([]));
}

export function printFindings(fs: Finding[]) {
  const stages = [...new Set(fs.map((x) => x.stage))];
  const lines = stages.flatMap((s) => [`\n${s}`, ...fs.filter((x) => x.stage === s).map((x) => `  ${x.ok ? "✓" : "✗"} ${x.item}${x.detail ? `  — ${x.detail}` : ""}`)]);
  const bad = fs.filter((x) => !x.ok).length;
  console.log(
    [...lines, bad ? `\n${bad} problem(s). jig does not install anything: fix the environment and run jig check again.` : "\nconfig is applicable on this machine"].join("\n"),
  );
}
