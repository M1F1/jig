#!/usr/bin/env bun
// jig: a harness-agnostic software factory for CLI coding agents.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { stringify } from "yaml";
import { HOLDOUT_REMINDER, LIMIT_STOP, SPLIT_FILTERS, renderBench } from "../lab/bench.ts";
import { mineSuite, refreshInterfaces } from "../lab/bench-mine.ts";
import { calibrate, planBench, reportOf, resumeBench, startBench, validateSuite } from "../lab/bench-run.ts";
import { JUDGE, JUDGE_PARAM_TYPES, renderCalibration } from "../flow/judge.ts";
import { INTERFACE_MODES, TASK_SOURCES, splitCommand } from "../lab/mine.ts";
import { type CiMode, bySetup, renderOutcomes, settingsOf } from "../trace/outcome.ts";
import { refreshOutcomes } from "../trace/outcome-run.ts";
import { dryRun, printFindings } from "../flow/check.ts";
import { behaviourFingerprint } from "../flow/fingerprint.ts";
import { definedElsewhere, origins, renderExplain, valueAt } from "../flow/compose.ts";
import { type Loaded, composeFile, loadFactory, topology } from "../flow/config.ts";
import { type Op, apply, applyForced, checkRaw, describe, format, mermaid, touched, value } from "../flow/graph.ts";
import { hints as lockHints, renderDifferences } from "../flow/lock.ts";
import { type LockStatus, lockPath, lockStatus, writeLock } from "../flow/lock-run.ts";
import { loadPlugins } from "../flow/plugins.ts";
import { push } from "../trace/push.ts";
import { TASK_KINDS } from "../flow/metrics.ts";
import { POLICY_FILE, type RunPolicy, coverage, renderPolicy, renderRecommendation, setupName } from "../lab/policy.ts";
import { type Advice, type PolicyContext, advise, loadPolicy, policyContext, policyPath, projectFiles, projectRoot, runCommand } from "../lab/policy-run.ts";
import { reportRuns } from "../trace/report.ts";
import { reportVariants, reportZones } from "../lab/report.ts";
import { resolveCommand } from "./names.ts";
import { stackCommand } from "./stack.ts";
import { wikiCommand } from "./wiki.ts";
import { wikiStatus } from "../context/wiki-run.ts";
import { chooseGates, contextFactory, proseFor } from "../context/gates.ts";
import { answerFlows } from "../context/answers.ts";
import { readFlows } from "../context/flows-run.ts";
import { serveContextMcp } from "../context/mcp-run.ts";
import { workspaceDir } from "../context/project.ts";
import { listProjects, onboard, refresh, repoOf, show as showContext, workspaceExists } from "../context/workspace-run.ts";
import { TELEMETRY, fingerprint, runWorkflow } from "../flow/run.ts";
import { stageChecks } from "../flow/session.ts";
import { readEvents } from "@jig/contracts/telemetry.ts";
import { serveAcp } from "./acp.ts";
import { type Live, followRun, latestRun, parseInput, readLive, readRun, reduceState, sendCommand, statusLine } from "@jig/contracts/live.ts";
import { latestLimits } from "@jig/contracts/limit-readings.ts";
import { renderLimits } from "@jig/contracts/limits.ts";
import { sweepTraces } from "@jig/contracts/machine.ts";
import { renderTodos, todoLists } from "@jig/contracts/todos.ts";
import { LEVELS, type Level, type Step, TRACE_MODES, addEvent, emptyTrace, isLevel, shows, stepsOf } from "@jig/contracts/trace.ts";
import { JIG_HOME } from "@jig/contracts/util.ts";
import { JIG_ROOT } from "../flow/root.ts";
import { renderStats, statsMarkdown, statsOf } from "@jig/contracts/stats.ts";
import { renderSubagents, subConversation, subagentsOf } from "@jig/contracts/subagents.ts";
import { helpText, ofStage, renderSubagentTrace, renderTrace, styles, watch } from "./watch.ts";

const HELP = `jig — software factory for CLI coding agents (ACP + MCP), tuned like an ML experiment

commands, by module (every command also works under its old name, without the module: jig run, jig report, ...):

flow — workflows: compose them, check them, run them
  jig flow init <factory.yaml> [--preset python|typescript]     a minimal factory to start from
  jig flow plan <factory.yaml> [--variant exp/name]             resolved config (the merge of the factory and its imports), the files it came from,
                                                                gates per stage, fingerprint
  jig flow check <factory.yaml> [--project dir] [--static]      dry run on this machine, zero tokens; prints how the machine differs from the lock
  jig flow explain <factory.yaml> <path> [--variant exp/name]   the merged value at a path (workflow.review.gate), and every definition of it:
                                                                file, line, priority, and which one wins
  jig flow lock <factory.yaml> [--update] [--project dir]       <factory>.lock: the versions, plugin and module hashes and image digests this machine has;
                                                                without --update an existing lock is only compared
  jig flow run <factory.yaml> --project dir (--task text | --task-file f) [--task-id id] [--variant exp/name] [--skip-check] [--watch] [--locked]
            --locked: refuse to start when the machine differs from the lock
            [--keep-stack]                                      leave the stacks the stages bring up running
            [--trace keep|live]                                 keep the agents' full trace after the run (default: only while it runs)
            under a policy: [--recommend] [--policy f] [--zone z] [--kind k] [--paths a,b] [--override-policy "reason"]
            --recommend: without --variant, the recommended setup runs
  jig flow stack up <project>/<stack> [--keep]                  run parts of the system locally (also: jig stack ...);
                                                                --keep leaves a failed up for inspection
  jig flow stack status|logs|down <project>/<stack> [--id id]   logs: [service] [--tail n]
  jig flow plugins [--json]                                     available plugins: params, defaults, requirements

watch and steer a run (the same commands in the terminal and in an editor):
  jig flow watch [run | last] [--detail status|steps|full|raw]  live view; what you type goes to the agent,
                                                                /detail <level> changes how much it shows
  jig flow steer <run | last> "<message | /command>"            from another terminal or an agent
  jig flow acp <factory.yaml> [--variant exp/name]              jig as an ACP agent for Zed, JetBrains, ...
  commands: a plain message (mid-turn where the harness supports it), !message or /interrupt <message>,
            /pause, /approve [note], /reject <what should change>, /stop, /status, /help

compose the graph (every change is validated; the file is written only when the result is valid):
  jig flow graph show <factory.yaml> [--json | --mermaid] [--variant exp/name]
  jig flow graph validate <factory.yaml> [--json]
  jig flow graph stage add <factory.yaml> <id> --harness h [--prompt p] [--after stage] [--prose file]
  jig flow graph stage rm  <factory.yaml> <id>
  jig flow graph edge set  <factory.yaml> <from> <status|fail|default> <to|end>
  jig flow graph edge rm   <factory.yaml> <from> <status>
  jig flow graph slot set  <factory.yaml> <group.name> <plugin|identity> [--params yaml] [--role r] [--visibility v]
  jig flow graph slot rm   <factory.yaml> <group.name>
  jig flow graph gate add|rm <factory.yaml> <stage> <group.name>
  jig flow graph set   <factory.yaml> <dotted.path> <yaml value>      e.g. workflow.implement.max_visits 2
  jig flow graph unset <factory.yaml> <dotted.path>
  jig flow graph fmt   <factory.yaml>                                 rewrite in the canonical style the graph commands write
  (--dry-run prints the result instead of writing; --json prints the resulting graph)
  A factory with imports: the commands write the root file only. A change to a path an import defines is refused;
  --force writes it to the root as !force.

trace — what happened and what became of it
  jig trace runs [--run id] [--last n]                          numbers per run and stage, from telemetry
  jig trace stats [run | last] [--json | --md]                  tokens, time, tools and files per agent (stage visit)
  jig trace show <run | last> [--stage s] [--follow] [--detail status|steps|full|raw] [--json]
                                                                [--todos]: the agents' todo lists instead
                                                                [--subagents]: the subagents' tree; [--sub <id>]: one's conversation
                                                                a run's trace: its steps, and with the full trace its
                                                                thoughts, tool inputs and outputs
  jig trace limits [--json]                                     the latest subscription limits each harness reported
  jig trace outcomes [--project dir] [--target branch] [--horizon days] [--fix-window days] [--ci gh] [--policy f] [--json]
            what became of the changes of the project's own runs (not benchmarks), read from git: landed or abandoned,
            lines fixed and surviving, reverts, CI; lab recommend and lab report --by-zone refresh them
  jig trace push [--url u] [--token t] [--dry-run]              opt-in upload of telemetry to a jig-telemetry server
                                                                (env: JIG_TELEMETRY_URL, JIG_TELEMETRY_TOKEN)

lab — evidence and recommendations
  jig lab bench <factory.yaml> <experiment> --suite <bench.yaml> [--repeats n] [--tasks a,b] [--seed n] [--max-runs n] [--plan]
            [--split dev|holdout|all]                           which tasks (default dev; holdout only on purpose)
  jig lab bench --resume <bench-id> [--max-runs n]              continue a benchmark
            [--limit-stop 0.9]                                  new or resumed: stop before a run when a subscription
                                                                limit is this full (1: never)
  jig lab bench --report <bench-id> [--json] [--objective f]    pass rates, delivery metrics, ranking by the objective
  jig lab bench --calibrate <bench-id> --labels <labels.yaml> [--slot verification.review] [--json]
                                                                a judge check against a person's grades
  jig lab bench --validate --suite <bench.yaml> <factory.yaml>  hidden checks fail before a task and pass with its solution
  jig lab bench mine <repo> --out <dir> [--range a..b] [--max n] [--src-globs g1,g2] [--test-globs g1,g2]
            [--test-cmd "..."] [--task-from auto|message|spec|run] [--split-holdout 0.3] [--seed n]
            [--interface auto|none]                             a suite of tasks from the repo's git history
  jig lab bench mine --refresh-interface <suite.yaml>           rewrite the interface section of its task texts
  jig lab experiment <factory.yaml> <experiment> --project dir (--task ... ) [--task-id id]
  jig lab policy check [--policy f] [--project dir]             validate jig.policy.yaml; with --project, the files each zone covers
  jig lab recommend (--task text | --task-file f) [--plan f] [--policy f] [--project dir]
            [--factories f1,f2 | --factory f] [--zone z] [--kind k] [--paths a,b] [--json]
  jig lab report --by-variant [--run id]                        runs per variant of the experiments
  jig lab report --by-zone                                      under a policy: followed recommendations, pass rate, cost, time

context — what agents know beyond the task
  jig context onboard <name> <repo-path>... [--gh]              scan the repos (no agents, no tokens) into $JIG_HOME/projects/<name>/:
                                                                a map, insights, a git history of both; on an existing project, adds repos
  jig context refresh <name> [--gh]                             rescan the repos whose HEAD moved; prints what changed
  jig context show <name> [--json]                              the map and a summary of the insights
  jig context stack init <name> [--name local] [--force]        a draft of compose.yaml and stack.yaml from the scan
  jig context flows <name> [--repo id] [--level system|repo] [--json]
                                                                how data flows: entry points, sinks, settings, contracts and the system's edges
                                                                with their sources; --level prints a Mermaid diagram (also in flows/*.mmd)
  jig context list                                              the projects, their repos and when each was scanned
  jig context mcp <name>                                        the context tools as an MCP server over stdio
  jig context wiki <name> [--update] [--only page...] [--harness h] [--model m] [--max-pages n] [--plan] [--force] [--watch] [--detail level]
            an agent compiles the project's wiki in a gated run; a pass is merged into the workspace as a \`wiki:\` commit
  jig context wiki status|lint <name> [--json]                  fresh and stale pages; the lint that gates a compile
  jig context wiki proposals <name>                             what agents proposed for the wiki
  jig context wiki accept <name> <id> [--compile] | reject <name> <id>
  jig flow init <factory.yaml> --from-context <name> [--repo id] [--harness h]
                                                                a factory for one repo of the project: gates from its own commands
  a stage (or the factory) with \`context: <name>\` gets the tools context__*, the map in its first prompt and the project's MCP servers

ui
  jig ui [--port 4600] [--open] [--home dir] [--allow-host h]   browser UI on 127.0.0.1: live runs, history, comparison

ids: topo = the graph's shape (stages, edges, slots), fp = the full config. Same topo = comparable runs.

telemetry: ${TELEMETRY} (numbers and identifiers only)`;

const fail = (msg: string): never => {
  console.error(`jig: ${msg}`);
  process.exit(2);
};

// `jig <module> <command>` is turned into the command's old name before anything reads the arguments
const asked = resolveCommand(Bun.argv.slice(2));
if (asked.do === "help") console.log(HELP);
if (asked.do === "say") console.log(asked.text);
if (asked.do === "help" || asked.do === "say") process.exit(0);
const argv = asked.do === "run" ? asked.argv : fail(asked.why);
const { values: o, positionals: pos } = parseArgs({
  // `--plan` is a switch of `jig bench` and a file of `jig recommend`
  args: argv[0] === "recommend" ? argv.map((a) => a.replace(/^--plan(?==|$)/, "--plan-file")) : argv,
  allowPositionals: true,
  options: {
    variant: { type: "string" },
    project: { type: "string" },
    "plan-file": { type: "string" },
    policy: { type: "string" },
    factory: { type: "string" },
    factories: { type: "string" },
    zone: { type: "string" },
    kind: { type: "string" },
    paths: { type: "string" },
    recommend: { type: "boolean", default: false },
    "override-policy": { type: "string" },
    "by-zone": { type: "boolean", default: false },
    target: { type: "string" },
    horizon: { type: "string" },
    "fix-window": { type: "string" },
    ci: { type: "string" },
    task: { type: "string" },
    "task-file": { type: "string" },
    "task-id": { type: "string" },
    "skip-check": { type: "boolean", default: false },
    force: { type: "boolean", default: false },
    locked: { type: "boolean", default: false },
    update: { type: "boolean", default: false },
    static: { type: "boolean", default: false },
    run: { type: "string", multiple: true },
    last: { type: "string", default: "1" },
    "by-variant": { type: "boolean", default: false },
    harness: { type: "string" },
    gh: { type: "boolean", default: false },
    repo: { type: "string" },
    level: { type: "string" },
    "from-context": { type: "string" },
    only: { type: "string", multiple: true },
    model: { type: "string" },
    "max-pages": { type: "string" },
    compile: { type: "boolean", default: false },
    keep: { type: "boolean", default: false },
    "keep-stack": { type: "boolean", default: false },
    tail: { type: "string" },
    id: { type: "string" },
    name: { type: "string" },
    prompt: { type: "string" },
    after: { type: "string" },
    prose: { type: "string" },
    params: { type: "string" },
    role: { type: "string" },
    visibility: { type: "string" },
    preset: { type: "string", default: "typescript" },
    json: { type: "boolean", default: false },
    mermaid: { type: "boolean", default: false },
    md: { type: "boolean", default: false },
    "dry-run": { type: "boolean", default: false },
    watch: { type: "boolean", default: false },
    port: { type: "string", default: "4600" },
    open: { type: "boolean", default: false },
    home: { type: "string" },
    "allow-host": { type: "string", multiple: true },
    url: { type: "string" },
    token: { type: "string" },
    suite: { type: "string" },
    repeats: { type: "string" },
    tasks: { type: "string" },
    seed: { type: "string", default: "1" },
    "max-runs": { type: "string" },
    plan: { type: "boolean", default: false },
    resume: { type: "string" },
    report: { type: "string" },
    validate: { type: "boolean", default: false },
    objective: { type: "string" },
    calibrate: { type: "string" },
    labels: { type: "string" },
    slot: { type: "string" },
    split: { type: "string" },
    out: { type: "string" },
    range: { type: "string" },
    max: { type: "string" },
    "src-globs": { type: "string" },
    "test-globs": { type: "string" },
    "test-cmd": { type: "string" },
    "task-from": { type: "string" },
    "split-holdout": { type: "string" },
    interface: { type: "string" },
    "refresh-interface": { type: "string" },
    detail: { type: "string" },
    follow: { type: "boolean", default: false },
    todos: { type: "boolean", default: false },
    subagents: { type: "boolean", default: false },
    sub: { type: "string" },
    stage: { type: "string" },
    trace: { type: "string" },
    "limit-stop": { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  },
});

const factoryArg = () => pos[1] ?? fail("missing <factory.yaml>");
const variant = o.variant ?? "base";
const project = o.project ?? ".";
const taskText = () => o.task ?? (o["task-file"] ? readFileSync(o["task-file"], "utf8") : fail("missing --task or --task-file"));

function plan(l: Loaded) {
  const plugins = loadPlugins(l.cfg, l.dir);
  const { experiments, ...rest } = l.cfg;
  console.log(stringify(rest).trimEnd());
  if (l.sources && l.sources.length > 1) console.log(`\nbuilt from:\n${l.sources.map((s) => `  ${s.file}  ${s.hash}`).join("\n")}`);
  console.log("\nstages:");
  Object.entries(l.cfg.workflow).forEach(([id, st]) => {
    const c = stageChecks(l.cfg, plugins, st, l.dir);
    const fmt = (xs: { slot: string; plugin: string; role: string }[]) => xs.map((x) => `${x.slot}=${x.plugin}(${x.role})`).join(", ") || "-";
    console.log(`  ${id}: harness=${st.harness} gates=[${fmt(c.gates)}] agent-tools=[${c.agentTools.map((x) => x.slot).join(", ") || "-"}] hidden=[${fmt(c.hidden)}] max_rounds=${st.max_rounds}`);
  });
  console.log(`\nexperiments: ${Object.entries(experiments).map(([k, e]) => `${k}{${Object.keys(e.variants).join(",")}}×${e.repeats}`).join(" ") || "-"}`);
  const fp = fingerprint(l, plugins);
  const bfp = behaviourFingerprint(l, plugins);
  console.log(`variant: ${l.variant}\ntopo: ${topology(l.cfg)}\nfingerprint: ${fp}${bfp === fp ? "" : `  bfp: ${bfp}`}`);
}

/** Edge: the problems of a factory file as it would be with `text` as its content: the root merged with its imports. */
function checkedFactory(file: string, text: string) {
  try {
    const c = composeFile(file, (abs) => (abs === resolve(file) ? text : readFileSync(abs, "utf8")));
    const first = checkRaw(c.raw, new Set());
    const known = new Set(loadPlugins(first.cfg ?? ({ plugin_dirs: [] } as never), dirname(resolve(file))).keys());
    return { ...checkRaw(c.raw, known), defs: c.defs };
  } catch (e) {
    return { problems: [(e as Error).message], defs: [] };
  }
}

/** Edge: the definition in an imported file that an edit of `file` would collide with, if any. */
function importedDefinition(file: string, text: string, op: Op): string | undefined {
  const defs = checkedFactory(file, text).defs;
  const root = basename(resolve(file));
  return touched(op).flatMap((p) => {
    const d = definedElsewhere(defs, root, p.split("."));
    return d ? [`${p} is defined in ${d.file}:${d.line} (priority ${d.priority}); jig graph writes ${root} only`] : [];
  })[0];
}

/** Edge: `jig flow explain`: a path's merged value and where each definition of it is. */
function explain(file: string, at: string) {
  const c = composeFile(file);
  const l = loadFactory(file, variant);
  const path = at.split(".");
  const [exp, name] = variant.split("/");
  const overrides = variant === "base" ? {} : ((c.raw.experiments as Record<string, { variants?: Record<string, Record<string, unknown>> }>)?.[exp]?.variants?.[name] ?? {});
  const hit = Object.keys(overrides).filter((k) => k === at || k.startsWith(`${at}.`) || at.startsWith(`${k}.`));
  const found = [
    ...origins(c.defs, c.won, path),
    ...hit.map((k) => ({ path: k, file: `variant ${variant}`, line: 0, priority: 0, value: overrides[k], won: true })),
  ];
  console.log(renderExplain(path, valueAt(l.cfg, path) ?? valueAt(c.raw, path), found));
}

/** Edge: say how the machine differs from the factory's lock (nothing without one). */
function reportLock(s: LockStatus | undefined) {
  if (!s) return;
  if (s.problem) return console.log(`\nlock: ${s.problem}`);
  if (s.ok) return console.log("\nlock: the machine matches it");
  console.log(`\nlock: the machine differs from ${s.hash}:\n${renderDifferences(s.differences).map((d) => `  ✗ ${d}`).join("\n")}`);
}

/** Edge: `jig flow lock`: write the lock, or (it exists, no --update) compare with it. */
function lock(file: string) {
  const l = loadFactory(file, variant);
  if (existsSync(lockPath(l.path)) && !o.update) {
    const s = lockStatus(l, project)!;
    reportLock(s);
    if (!s.ok) console.log(`${lockPath(l.path)} is kept: jig flow lock ${file} --update rewrites it from this machine`);
    process.exit(s.ok ? 0 : 1);
  }
  const w = writeLock(l, project);
  console.log(`✓ ${w.path}`);
  lockHints(w.lock).forEach((h) => console.log(`  hint: ${h}`));
}

function graph(args: string[]) {
  const [sub, ...rest] = args;
  const grouped = ["stage", "edge", "slot", "gate"].includes(sub);
  const action = grouped ? rest[0] : undefined;
  const [file, ...a] = grouped ? rest.slice(1) : rest;
  if (!file) fail("missing <factory.yaml>");
  if (!existsSync(file)) fail(`${file} not found (jig init ${file} creates one)`);
  const text = readFileSync(file, "utf8");
  const need = (n: number, usage: string) => (a.length >= n ? a : fail(`usage: jig graph ${usage}`));

  if (sub === "fmt") {
    writeFileSync(file, format(text));
    return console.log(`✓ fmt  ${file}`);
  }
  if (sub === "show" || sub === "validate") {
    const r = checkedFactory(file, text);
    if (sub === "validate") {
      if (o.json) console.log(JSON.stringify({ ok: r.problems.length === 0, problems: r.problems, ...(r.cfg ? { topo: topology(r.cfg) } : {}) }));
      else console.log(r.problems.length ? r.problems.map((p) => `✗ ${p}`).join("\n") : `✓ valid  topo=${topology(r.cfg!)}`);
      process.exit(r.problems.length ? 1 : 0);
    }
    const l = loadFactory(file, variant);
    if (o.mermaid) return console.log(mermaid(l.cfg));
    const d = describe(l.cfg);
    if (o.json) return console.log(JSON.stringify(d, null, 2));
    console.log(`topo ${d.topo}  start=${d.start}`);
    d.stages.forEach((s) => console.log(`  ${s.id} [${s.harness}] gate=[${s.gate.join(", ")}] max_rounds=${s.max_rounds} max_visits=${s.max_visits}`));
    console.log("edges:");
    d.edges.forEach((e) => console.log(`  ${e.from} --${e.status}--> ${e.to}${e.explicit ? "" : "  (default)"}`));
    return;
  }

  const op: Op = (() => {
    const k = `${sub}${action ? `.${action}` : ""}`;
    switch (k) {
      case "stage.add": {
        const [id] = need(1, "stage add <factory.yaml> <id> --harness h");
        return { op: k, id, harness: o.harness ?? fail("missing --harness"), prompt: o.prompt, after: o.after, prose: o.prose };
      }
      case "stage.rm":
        return { op: k, id: need(1, "stage rm <factory.yaml> <id>")[0] };
      case "edge.set": {
        const [from, status, to] = need(3, "edge set <factory.yaml> <from> <status> <to>");
        return { op: k, from, status, to };
      }
      case "edge.rm": {
        const [from, status] = need(2, "edge rm <factory.yaml> <from> <status>");
        return { op: k, from, status };
      }
      case "slot.set": {
        const [slot, plugin] = need(2, "slot set <factory.yaml> <group.name> <plugin>");
        return { op: k, slot, plugin, params: o.params ? (value(o.params) as Record<string, unknown>) : undefined, role: o.role, visibility: o.visibility };
      }
      case "slot.rm":
        return { op: k, slot: need(1, "slot rm <factory.yaml> <group.name>")[0] };
      case "gate.add":
      case "gate.rm": {
        const [stage, slot] = need(2, `gate ${action} <factory.yaml> <stage> <group.name>`);
        return { op: k, stage, slot };
      }
      case "set": {
        const [p, v] = need(2, "set <factory.yaml> <dotted.path> <yaml value>");
        return { op: k, path: p, value: value(v) };
      }
      case "unset":
        return { op: k, path: need(1, "unset <factory.yaml> <dotted.path>")[0] };
      default:
        return fail(`unknown graph command ${k}\n\n${HELP}`);
    }
  })();

  // an edit of a path an import defines is refused, or (--force) written to the root as !force
  const imported = importedDefinition(file, text, op);
  if (imported && !o.force) fail(`${imported}; --force writes it to ${basename(file)} as !force`);
  let next: string;
  try {
    next = imported ? applyForced(text, op) : apply(text, op);
  } catch (e) {
    return fail((e as Error).message);
  }
  const r = checkedFactory(file, next);
  if (r.problems.length) {
    if (o.json) console.log(JSON.stringify({ ok: false, problems: r.problems }));
    else console.error(`not written, the result would be invalid:\n${r.problems.map((p) => `  ✗ ${p}`).join("\n")}`);
    process.exit(1);
  }
  if (o["dry-run"]) return console.log(next);
  writeFileSync(file, next);
  if (o.json) console.log(JSON.stringify({ ok: true, ...describe(r.cfg!) }));
  else console.log(`✓ ${op.op}  topo=${topology(r.cfg!)}`);
}

function plugins() {
  const ps = [...loadPlugins({ plugin_dirs: [] } as never, process.cwd()).values()].map(({ manifest: m }) => ({
    id: m.id, version: m.version, description: m.description, output: m.output.format, defaults: m.defaults,
    params: m.params, requires: m.requires.map((r) => `${r.bin}${r.version ? ` ${r.version}` : ""}`),
  }));
  const judge = {
    id: JUDGE, description: "Built in: a judge model grades the stage's diff with a rubric, over ACP (never visible to the agent).",
    defaults: { role: "shadow", visibility: "hidden" }, params: JUDGE_PARAM_TYPES,
  };
  if (o.json) return console.log(JSON.stringify([{ id: "identity", description: "Binds a slot to nothing: always passes. Keeps the topology." }, judge, ...ps], null, 2));
  ps.forEach((p) => console.log(`${p.id}@${p.version}  ${p.description ?? ""}\n    params: ${Object.entries(p.params).map(([k, v]) => `${k}:${v.type}`).join(" ") || "-"}  defaults: ${p.defaults.role}/${p.defaults.visibility}  requires: ${p.requires.join(", ") || "-"}`));
  console.log(`${judge.id}  ${judge.description}\n    params: ${Object.entries(judge.params).map(([k, v]) => `${k}:${v.type}`).join(" ")}  defaults: ${judge.defaults.role}/${judge.defaults.visibility}  requires: the judge's harness`);
  console.log("identity  binds a slot to nothing (always passes); the topology stays the same");
}

/** Edge: `jig flow init --from-context`: a factory for one repo of a project, with gates from the repo's own commands (docs/specs/context.md). */
function initFromContext(file: string, name: string) {
  const dir = workspaceDir(JIG_HOME, name);
  if (!workspaceExists(dir)) fail(`no project ${name} with a scan (jig context onboard ${name} <repo-path>...)`);
  const repo = attemptValue(() => repoOf(dir, o.repo));
  const { chosen, left } = chooseGates(repo.commands);
  const proseFile = `${basename(file).replace(/\.ya?ml$/, "")}.prose.md`;
  writeFileSync(join(dirname(resolve(file)), proseFile), proseFor(name, repo.id, repo.docs));
  writeFileSync(file, stringify(contextFactory({ project: name, harness: o.harness ?? "claude", chosen, prose: proseFile })));
  try {
    loadFactory(file);
  } catch (e) {
    fail(`the factory written to ${file} does not load: ${(e as Error).message}`);
  }
  console.log(`✓ ${file}  topo=${topology(loadFactory(file).cfg)}  (repo ${repo.id} of project ${name})`);
  console.log(chosen.length ? "gates, in order:" : "no gate: the repo's commands name no lint, typecheck, arch or test command");
  chosen.forEach((c) => console.log(`  ${c.gate.padEnd(9)} ${c.command.run}  — ${c.why}`));
  if (left.length) console.log("found, and left out:");
  left.forEach((c) => console.log(`  ${c.command.kind.padEnd(9)} ${c.command.run}  (${c.command.found}) — ${c.why}`));
  console.log(`next: jig flow check ${file} --project ${repo.path}`);
}

function init(file: string) {
  if (existsSync(file)) fail(`${file} exists`);
  if (o["from-context"] !== undefined) return initFromContext(file, o["from-context"]);
  const preset = o.preset === "python" ? PY_PRESET : o.preset === "typescript" ? TS_PRESET : fail(`unknown preset ${o.preset} (python, typescript)`);
  writeFileSync(file, preset);
  console.log(`✓ ${file}  topo=${topology(loadFactory(file).cfg)}\nnext: jig check ${file} --project <your repo>`);
}

const TS_PRESET = `# jig factory (TypeScript preset). Compose with: jig graph --help
version: 1
slots:
  quality:
    types: { plugin: tsc, visibility: agent }
workflow:
  implement:
    harness: opencode
    prompt: "{task}"
    allow_kinds: [read, search, edit]
    permissions:
      execute: { deny: [rm, git push] }
    gate: [quality.types]
    max_rounds: 3
`;

const PY_PRESET = `# jig factory (Python preset). Compose with: jig graph --help
version: 1
slots:
  quality:
    lint:  { plugin: ruff, visibility: agent }
    types: { plugin: mypy, visibility: agent }
    tests: { plugin: pytest, visibility: agent }
workflow:
  implement:
    harness: opencode
    prompt: "{task}"
    allow_kinds: [read, search, edit]
    permissions:
      execute: { allow: [pytest, ruff, mypy, git diff, git status], deny: [rm, git push, pip, uv add] }
    gate: [quality.lint, quality.types, quality.tests]
    max_rounds: 3
`;

const traceFlag = () => (o.trace === undefined ? undefined : (TRACE_MODES.find((m) => m === o.trace) ?? fail(`bad --trace ${o.trace} (${TRACE_MODES.join(", ")})`)));
const detailFlag = (): Level | undefined => (o.detail === undefined ? undefined : isLevel(o.detail) ? o.detail : fail(`bad --detail ${o.detail} (${LEVELS.join(", ")})`));

/** Edge: a command that lists runs also deletes the kept traces that are too old (`trace_keep_days`). */
function sweep() {
  const said = sweepTraces(JIG_HOME);
  if (said) console.error(`jig: ${said}`);
}

async function check(l: Loaded, live: boolean) {
  const f = await dryRun(l, project, { live });
  printFindings(f);
  return f.every((x) => x.ok);
}

/** Edge: the machine against the lock before a run: printed; with --locked, a difference (or no lock) refuses the run. */
function lockedRun(l: Loaded): { hash: string; ok: boolean } | undefined {
  const s = lockStatus(l, project);
  if (o.locked && !s) fail(`--locked needs a lock: jig flow lock ${basename(l.path)} writes ${basename(lockPath(l.path))}`);
  reportLock(s);
  if (o.locked && s && !s.ok) fail("--locked: the machine differs from the lock; not starting the run (jig flow lock --update rewrites the lock)");
  return s && { hash: s.hash, ok: s.ok };
}

const commaList = (value: string) => value.split(",").map((x) => x.trim()).filter(Boolean);

/** Edge: the task under a policy, with the hints a person gave about it. */
const taskInput = (policy: string) => ({
  policy: loadPolicy(policy), project, task: taskText(),
  ...(o["plan-file"] === undefined ? {} : { plan: readFileSync(o["plan-file"], "utf8") }),
  ...(o.paths === undefined ? {} : { paths: commaList(o.paths) }),
  ...(o.zone === undefined ? {} : { zone: o.zone }),
  ...(o.kind === undefined ? {} : { kind: TASK_KINDS.find((k) => k === o.kind) ?? fail(`bad --kind ${o.kind} (${TASK_KINDS.join(", ")})`) }),
});

/** The arguments of the `jig run` a recommendation suggests: the same project, task, policy and hints. */
function sameTask(paths: string[]): string[] {
  const given = (["project", "task", "task-file", "policy", "zone", "kind"] as const).flatMap((k) => {
    const value = o[k];
    return value === undefined ? [] : [`--${k}`, value];
  });
  // a run reads no plan: the paths the plan added are passed on instead
  const from = o.paths ?? (o["plan-file"] !== undefined && paths.length ? paths.join(",") : undefined);
  return [...given, ...(from === undefined ? [] : ["--paths", from])];
}

const readyCommand = (a: Advice) => (a.recommendation.recommended ? runCommand(a.recommendation.recommended, sameTask(a.profile.paths)) : undefined);

const printAdvice = (a: Advice) => console.log(renderRecommendation(a.profile, a.recommendation, { run: readyCommand(a), bench: a.bench }, a.problems));

const policyFile = () => policyPath(project, o.policy) ?? fail(`no ${POLICY_FILE} in the project (or --policy <file>)`);

/** Edge: bring the project's outcomes up to date before they are read. It never stops the command. */
function refreshStale(policy?: string) {
  try {
    const path = policyPath(project, policy);
    const { hints } = refreshOutcomes(projectRoot(project), settingsOf({}, path ? loadPolicy(path).outcomes : undefined));
    hints.forEach((h) => console.error(`jig: ${h}`));
  } catch (e) {
    console.error(`jig: outcomes are not refreshed: ${(e as Error).message}`);
  }
}

const days = (name: "horizon" | "fix-window") => {
  const v = o[name];
  if (v === undefined) return undefined;
  return Number(v) > 0 && Number.isFinite(Number(v)) ? Number(v) : fail(`bad --${name} ${v} (days, more than 0)`);
};

function outcomesCommand() {
  sweep();
  const path = policyPath(project, o.policy);
  const ci: CiMode | undefined = o.ci === undefined ? undefined : ((["gh", "none"] as const).find((m) => m === o.ci) ?? fail(`bad --ci ${o.ci} (gh, none)`));
  const [horizon, fixWindow] = [days("horizon"), days("fix-window")];
  const given = {
    ...(o.target === undefined ? {} : { target: o.target }),
    ...(horizon === undefined ? {} : { horizon }),
    ...(fixWindow === undefined ? {} : { fix_window: fixWindow }),
    ...(ci ? { ci } : {}),
  };
  const r = refreshOutcomes(projectRoot(project), settingsOf(given, path ? loadPolicy(path).outcomes : undefined));
  if (o.json) {
    const outcomes = r.rows.map(({ outcome, ...row }) => ({ ...row, ...outcome }));
    return console.log(JSON.stringify({ outcomes, setups: bySetup(r.rows), skipped: r.skipped, hints: r.hints }, null, 2));
  }
  console.log(renderOutcomes(r.rows));
  if (r.skipped.length) console.log(`\nnot evaluated\n${r.skipped.map((s) => `  ${s.run}: ${s.why}`).join("\n")}`);
  r.hints.forEach((h) => console.log(`\n${h}`));
}

function recommendCommand() {
  if (o.factory !== undefined && o.factories !== undefined) fail("give --factory or --factories, not both");
  sweep();
  const path = policyFile();
  const factories = o.factories === undefined ? (o.factory === undefined ? undefined : [o.factory]) : commaList(o.factories);
  const missing = factories?.find((f) => !existsSync(f));
  if (missing !== undefined) fail(`${missing} not found`);
  const input = taskInput(path);
  refreshStale(path);
  const a = advise({ ...input, ...(factories ? { factories } : {}) });
  if (!o.json) return printAdvice(a);
  console.log(JSON.stringify({ ...a, run: readyCommand(a) }, null, 2));
}

function policyCommand() {
  if (pos[1] !== "check") fail(`unknown policy command ${pos[1] ?? ""}\n\n${HELP}`);
  const path = policyFile();
  const policy = loadPolicy(path);
  console.log(`✓ ${path}\n${renderPolicy(policy, o.project === undefined ? undefined : coverage(policy, projectFiles(o.project)))}`);
}

function attempt(command: () => void) {
  try {
    command();
  } catch (e) {
    fail((e as Error).message);
  }
}

function attemptValue<T>(command: () => T): T {
  try {
    return command();
  } catch (e) {
    return fail((e as Error).message);
  }
}

/** Edge: `jig context ...` (docs/specs/context.md): the project workspaces of this machine. */
async function contextCommand(sub: string) {
  const name = () => pos[1] ?? fail(`missing <name> (jig context ${sub} <name>)`);
  const say = (line: string) => console.error(line);
  if (sub === "wiki") {
    const flags = {
      json: o.json, update: o.update, only: o.only, harness: o.harness, model: o.model, maxPages: o["max-pages"], plan: o.plan,
      force: o.force, compile: o.compile, skipCheck: o["skip-check"], watch: o.watch || o.detail !== undefined, detail: detailFlag(), trace: traceFlag(),
    };
    process.exit(await wikiCommand(pos.slice(1), flags).catch((e: Error) => fail(e.message)));
  }
  if (sub === "list") {
    const all = listProjects(JIG_HOME);
    if (!all.length) return console.log("no projects: jig context onboard <name> <repo-path>...");
    return all.forEach((p) => {
      console.log(p.name);
      p.repos.forEach((r) => console.log(`  ${r.id}  ${r.path}  at ${r.commit?.slice(0, 10) ?? "-"}  scanned ${r.scanned ?? "never"}`));
    });
  }
  if (sub === "mcp") {
    const dir = workspaceDir(JIG_HOME, name());
    if (!workspaceExists(dir)) fail(`no project ${name()} with a scan (jig context onboard ${name()} <repo-path>...)`);
    return serveContextMcp(dir);
  }
  if (sub === "flows") {
    const dir = workspaceDir(JIG_HOME, name());
    if (!workspaceExists(dir)) fail(`no project ${name()} with a scan (jig context onboard ${name()} <repo-path>...)`);
    const flows = readFlows(dir) ?? fail(`${name()} has no flow facts: jig context refresh ${name()}`);
    if (o.repo !== undefined && !flows.repos.some((r) => r.id === o.repo)) fail(`no repo ${o.repo} in the project (${flows.repos.map((r) => r.id).join(", ")})`);
    if (o.json) return console.log(JSON.stringify(o.repo ? { ...flows, repos: flows.repos.filter((r) => r.id === o.repo) } : flows, null, 2));
    const a = answerFlows(flows, { ...(o.repo ? { repo: o.repo } : {}), ...(o.level ? { level: o.level } : {}) });
    if (!a.ok) fail(a.text.replace(/\. Call the tool again\.$/, ""));
    return console.log(a.text);
  }
  if (sub === "show") {
    const s = attemptValue(() => showContext(workspaceDir(JIG_HOME, name())));
    if (o.json) return console.log(JSON.stringify({ map: s.stored.map, insights: s.stored.insights.map(({ markers, ...rest }) => ({ ...rest, markers: markers.length })) }, null, 2));
    return console.log(`${s.map}\n## Insights\n\n${s.insights}\n\nThe full list: ${join(workspaceDir(JIG_HOME, name()), "INSIGHTS.md")}`);
  }
  const options = { gh: o.gh, say };
  if (sub === "onboard") {
    const paths = pos.slice(2).map((p) => resolve(p));
    const r = attemptValue(() => onboard(JIG_HOME, name(), paths, options));
    console.log(`✓ project ${name()} at ${r.dir}`);
    r.changes.forEach((c) => console.log(`  ${c}`));
    return console.log(`next: jig context show ${name()}; jig flow init <factory.yaml> --from-context ${name()}`);
  }
  if (sub !== "refresh") fail(`unknown command context ${sub}`);
  const r = attemptValue(() => refresh(JIG_HOME, name(), options));
  // a refresh says what became stale; it never compiles
  const staleLine = () => {
    const pages = wikiStatus(r.dir).pages;
    if (pages.length) console.log(`wiki: ${pages.filter((p) => p.stale).length} page(s) stale (jig context wiki ${name()} --update)`);
  };
  if (!r.rescanned.length) {
    console.log(`project ${name()}: no repo moved since its last scan`);
    return staleLine();
  }
  console.log(`✓ rescanned ${r.rescanned.join(", ")}`);
  r.changes.forEach((c) => console.log(`  ${c}`));
  staleLine();
}

/** Edge: the policy in effect for the runs of this command, if there is one. */
function policyOf(factory: string): PolicyContext | undefined {
  if (o["override-policy"] !== undefined && !o["override-policy"].trim()) fail("--override-policy needs a reason");
  const path = policyPath(project, o.policy);
  if (path) return policyContext({ ...taskInput(path), factory });
  const needs = (["recommend", "zone", "kind", "paths", "override-policy"] as const).find((k) => o[k]);
  return needs ? fail(`--${needs} needs a policy: no ${POLICY_FILE} in the project (or --policy <file>)`) : undefined;
}

/** Edge: say what the policy makes of a setup, before it runs. */
function judged(context: PolicyContext, l: Loaded): RunPolicy {
  const r = context.judge(l, o["override-policy"]);
  const { policy, zone, kind, recommended, followed, override } = r.live;
  const advice = recommended ? `recommended ${setupName(recommended)}${followed ? " (this setup)" : ""}` : "no recommendation";
  console.log(`policy ${policy}  ${l.variant}: zone ${zone ?? "-"}, kind ${kind}, ${advice}`);
  r.lacks.forEach((x) => console.log(`  warning: ${x}`));
  if (override) console.log("  the policy is overridden; the reason stays in the live log");
  return r;
}

/** Edge: the setup to run: with --recommend and no --variant, the recommended one (maybe another factory's). */
function chosenSetup(given: string, context: PolicyContext | undefined): Loaded {
  if (!o.recommend || o.variant !== undefined || !context) return loadFactory(given, variant);
  const top = context.advice.recommendation.recommended ?? fail("no recommendation to run: choose a --variant, or run without --recommend");
  return loadFactory(top.factory, top.variant);
}

async function run() {
  const given = factoryArg();
  const trace = traceFlag();
  const context = policyOf(given);
  if (context && o.recommend) printAdvice(context.advice);
  const l = chosenSetup(given, context);
  const policy = context ? judged(context, l) : null;
  if (policy?.refusal) fail(policy.refusal);
  const locked = lockedRun(l);
  if (!o["skip-check"]) {
    console.log(`dry run (${l.variant})`);
    if (!(await check(l, true))) fail("dry run failed; not starting the run (use --skip-check to override)");
  }
  console.log(`\nrun (${l.variant})`);
  // --watch: the live view in this terminal, and what you type goes to the agent
  let watching: Promise<string> | undefined;
  const attach = o.watch
    ? (live: Live, run: string) => (watching = watch({ runDir: runDir(run), subscribe: live.subscribe, send: live.send, input: !!process.stdin.isTTY, color: !!process.stdout.isTTY }))
    : undefined;
  const r = await runWorkflow({ l, project, task: taskText(), taskId: o["task-id"], quiet: o.watch, attach, policy, trace, lock: locked, keepStack: o["keep-stack"] });
  await watching;
  console.log(`\n${r.status}  run=${r.run} topo=${r.topo} fp=${r.fp} ${(r.ms / 1000).toFixed(1)}s`);
  r.stages.filter((s) => s.branch).forEach((s) => console.log(`  ${s.visit > 1 ? `${s.id}.${s.visit}` : s.id}: branch ${s.branch}  worktree ${s.worktree}`));
  return r;
}

async function experiment(path: string, name: string) {
  const trace = traceFlag();
  const base = loadFactory(path);
  const e = base.cfg.experiments[name] ?? fail(`unknown experiment ${name}`);
  const variants = Object.keys(e.variants).flatMap((v) => Array.from({ length: e.repeats }, () => `${name}/${v}`));
  const context = policyOf(path);
  if (context && o.recommend) printAdvice(context.advice);
  // an enforced policy refuses the experiment before any variant runs
  const policies = new Map([...new Set(variants)].map((v) => [v, context ? judged(context, loadFactory(path, v)) : null]));
  const refused = [...policies].flatMap(([v, p]) => (p?.refusal ? [`${v}: ${p.refusal}`] : []));
  if (refused.length) fail(refused.join("\n"));
  // dry run every variant first: a run must not start on a config that cannot work here
  const locks = new Map([...policies.keys()].map((v) => [v, lockedRun(loadFactory(path, v))]));
  for (const v of policies.keys()) {
    console.log(`dry run ${v}`);
    if (!(await check(loadFactory(path, v), true))) fail(`dry run failed for ${v}`);
  }
  const runs = await variants.reduce<Promise<string[]>>(async (acc, v) => {
    const done = await acc;
    console.log(`\n${v}`);
    const r = await runWorkflow({ l: loadFactory(path, v), project, task: taskText(), taskId: o["task-id"], policy: policies.get(v), trace, lock: locks.get(v), keepStack: o["keep-stack"] });
    return [...done, r.run];
  }, Promise.resolve([]));
  console.log("");
  reportVariants(readEvents(TELEMETRY).filter((x) => runs.includes(x.run)));
}

const integer = (name: string, v: string, min: number) => (/^\d+$/.test(v) && Number(v) >= min ? Number(v) : fail(`bad --${name} ${v} (a whole number, at least ${min})`));

function mine() {
  const refresh = o["refresh-interface"];
  if (refresh !== undefined) {
    if (pos[2] !== undefined || o.out !== undefined) fail("--refresh-interface rewrites an existing suite: it takes no <repo> and no --out");
    return refreshInterfaces({ suite: refresh });
  }
  const mode = o.interface ?? "auto";
  const list = (name: "src-globs" | "test-globs") => {
    const globs = o[name]?.split(",").map((g) => g.trim()).filter(Boolean);
    return globs && !globs.length ? fail(`empty --${name}`) : globs;
  };
  const from = o["task-from"] ?? "auto";
  const share = o["split-holdout"] === undefined ? undefined : Number(o["split-holdout"] || Number.NaN);
  if (share !== undefined && !(share >= 0 && share <= 1)) fail(`bad --split-holdout ${o["split-holdout"]} (a share from 0 to 1)`);
  const cmd = o["test-cmd"] === undefined ? undefined : splitCommand(o["test-cmd"]);
  if (cmd && !cmd.length) fail("empty --test-cmd");
  const r = mineSuite({
    repo: pos[2] ?? fail("missing <repo>"), out: o.out ?? fail("missing --out <dir>"), range: o.range,
    max: o.max === undefined ? undefined : integer("max", o.max, 1), srcGlobs: list("src-globs"), testGlobs: list("test-globs"), testCmd: cmd,
    taskFrom: TASK_SOURCES.find((s) => s === from) ?? fail(`bad --task-from ${from} (${TASK_SOURCES.join(", ")})`),
    interface: INTERFACE_MODES.find((m) => m === mode) ?? fail(`bad --interface ${mode} (${INTERFACE_MODES.join(", ")})`),
    splitHoldout: share, seed: integer("seed", o.seed!, 0),
  });
  process.exit(r.tasks.length ? 0 : 1);
}

async function bench() {
  if (pos[1] === "mine") return mine();
  const suite = () => o.suite ?? fail("missing --suite <bench.yaml>");
  const maxRuns = o["max-runs"] === undefined ? undefined : integer("max-runs", o["max-runs"], 1);
  const share = o["limit-stop"] === undefined ? LIMIT_STOP : Number(o["limit-stop"] || Number.NaN);
  const limitStop = share > 0 && share <= 1 ? share : fail(`bad --limit-stop ${o["limit-stop"]} (a share above 0, at most 1; 1 turns it off)`);
  const print = (id: string, objective?: string) => console.log(`\nbench ${id}\n${renderBench(reportOf(id, objective))}`);
  if (o.objective !== undefined && o.report === undefined) fail("--objective re-reads a benchmark: use it with --report <bench-id> (a suite file holds its own objective:)");
  if (o.split !== undefined && o.report !== undefined) fail("--split chooses the tasks of a new benchmark: a report covers those it ran");
  if (o.report !== undefined) return o.json ? console.log(JSON.stringify(reportOf(o.report, o.objective), null, 2)) : print(o.report, o.objective);
  if (o.calibrate !== undefined) {
    const rows = calibrate(o.calibrate, o.labels ?? fail("missing --labels <labels.yaml>"), o.slot ?? "verification.review");
    return console.log(o.json ? JSON.stringify(rows, null, 2) : renderCalibration(rows));
  }
  const split = o.split === undefined ? undefined : (SPLIT_FILTERS.find((s) => s === o.split) ?? fail(`bad --split ${o.split} (${SPLIT_FILTERS.join(", ")})`));
  if (split && o.resume !== undefined) fail("--split chooses the tasks of a new benchmark: a resumed one keeps those it started with");
  if (o.validate) process.exit(validateSuite({ factory: factoryArg(), suite: suite(), variant, tasks: o.tasks, split }) ? 0 : 1);
  const input = () => ({
    factory: factoryArg(), experiment: pos[2] ?? fail("missing <experiment>"), suite: suite(), tasks: o.tasks, split,
    repeats: o.repeats === undefined ? undefined : integer("repeats", o.repeats, 1), seed: integer("seed", o.seed!, 0),
  });
  if (o.plan) {
    const b = planBench(input());
    console.log(`split: ${b.split}`);
    b.plan.forEach((c, i) => console.log(`${String(i + 1).padStart(4)}  repeat ${c.repeat}  ${c.task}  ${c.variant}${b.holdout.includes(c.task) ? "  (holdout)" : ""}`));
    if (b.holdout.length) console.log(HOLDOUT_REMINDER);
    return console.log(b.summary);
  }
  const r = await (o.resume !== undefined ? resumeBench(o.resume, { maxRuns, limitStop }) : startBench({ ...input(), maxRuns, limitStop }));
  print(r.id);
  // --max-runs and a limit are planned stops; harness failures and a changed config are not
  process.exit(r.stopped && r.stopped !== "max_runs" && r.stopped !== "limit" ? 1 : 0);
}

const runDir = (run: string) => join(JIG_HOME, "runs", run);
const pickRun = (arg: string | undefined) => {
  if (!arg || arg === "last") sweep();
  const run = !arg || arg === "last" ? latestRun(join(JIG_HOME, "runs")) : arg;
  if (!run || !existsSync(join(runDir(run), "live.ndjson"))) fail(run ? `run ${run} has no live log` : "no runs yet");
  return run!;
};

function steer(run: string, line: string) {
  const dir = runDir(run);
  const state = readLive(dir).reduce(reduceState, { stages: {} });
  const i = parseInput(line);
  if (i.c === "help") return console.log(helpText());
  if (i.c === "status") return console.log(statusLine(state));
  if (i.c === "stats") return process.stdout.write(renderStats(statsOf(readLive(dir), Date.now())));
  if (i.c === "todos") return process.stdout.write(renderTodos(todoLists(readLive(dir))));
  if (i.c === "subagents") return process.stdout.write(renderSubagents(subagentsOf(readLive(dir))));
  if (i.c === "detail") return fail("/detail changes what a viewer shows: type it in jig watch, or use jig trace show --detail");
  if (i.c === "error") fail(i.message);
  if (state.ended) fail(`run ${run} ended (${state.ended})`);
  sendCommand(dir, i as never);
  console.log(`✓ sent to ${run}${state.stage ? ` (${state.stage})` : ""}`);
}

/** Edge: `jig trace show --todos`: the lists as they are at the end, or with --follow as they change. */
async function showTodos(dir: string, of: (e: Parameters<typeof ofStage>[0]) => boolean) {
  const print = (lists: ReturnType<typeof todoLists>) => process.stdout.write(o.json ? `${JSON.stringify(lists)}\n` : renderTodos(lists));
  if (!o.follow) return void print(todoLists(readLive(dir).filter(of)));
  await new Promise<void>((done) => {
    let over = false;
    let stop = () => {};
    stop = followRun(dir, (e) => {
      if (over) return;
      if (e.e === "todos" && of(e)) print(todoLists([e]));
      if (e.e !== "run.end") return;
      over = true;
      stop();
      done();
    });
    if (over) stop();
  });
}

/** Edge: `jig trace show`: a run's trace at a level, once or (with --follow) as it grows. */
async function show(run: string) {
  const dir = runDir(run);
  const level = detailFlag();
  const stage = o.stage;
  const of = (e: Parameters<typeof ofStage>[0]) => stage === undefined || ofStage(e, stage);
  const color = !!process.stdout.isTTY;
  if (o.todos) return showTodos(dir, of);
  if (o.subagents) {
    const subs = subagentsOf(readLive(dir).filter(of));
    return void process.stdout.write(o.json ? `${JSON.stringify(subs)}\n` : renderSubagents(subs));
  }
  if (o.sub !== undefined) {
    const events = readRun(dir).filter(of);
    if (!o.json) return void process.stdout.write(renderSubagentTrace(events, o.sub, level ?? "steps", styles(color)));
    return void process.stdout.write(stepsOf(subConversation(events, o.sub)).map(({ events: _, ...step }) => `${JSON.stringify(step)}\n`).join(""));
  }
  if (!o.json) {
    if (o.follow) return void (await watch({ runDir: dir, input: false, color, level, stage }));
    return void process.stdout.write(renderTrace(readRun(dir).filter(of), level ?? "steps", styles(color)));
  }
  // without --detail the JSON holds every step; the events a step was made of are shown at `raw`
  const wanted = (step: Step) => shows(level ?? "raw", step);
  const line = ({ events, ...step }: Step) => `${JSON.stringify(level === "raw" ? { ...step, events } : step)}\n`;
  if (!o.follow) return void process.stdout.write(stepsOf(readRun(dir).filter(of)).filter(wanted).map(line).join(""));
  // as it grows: a step is printed each time it changes, under the same `key`
  let trace = emptyTrace();
  await new Promise<void>((done) => {
    let over = false;
    let stop = () => {};
    stop = followRun(dir, (e) => {
      if (over || !of(e)) return;
      const [next, i] = addEvent(trace, e);
      trace = next;
      if (wanted(next.steps[i])) process.stdout.write(line(next.steps[i]));
      if (e.e !== "run.end") return;
      over = true;
      stop();
      done();
    });
    if (over) stop();
  });
}

function limits() {
  sweep();
  const readings = latestLimits(join(JIG_HOME, "runs"));
  const now = Date.now();
  if (o.json) return console.log(JSON.stringify(readings.map((r) => ({ ...r, age_ms: Math.max(0, now - r.ts) })), null, 2));
  process.stdout.write(renderLimits(readings, now));
}

function report() {
  sweep();
  const ev = readEvents(TELEMETRY);
  if (o["by-zone"]) {
    refreshStale(o.policy);
    return reportZones(ev);
  }
  if (o["by-variant"]) return reportVariants(ev);
  const all = [...new Set(ev.filter((e) => e.span === "run.start").map((e) => e.run))];
  reportRuns(ev, o.run?.length ? o.run : all.slice(-Number(o.last)));
}

/** Edge: `jig ui` is this checkout's `jig-ui` (packages/ui), with its flags; it ends when that does. */
async function ui() {
  const flags = [`--port=${o.port}`, ...(o.open ? ["--open"] : []), ...(o.home === undefined ? [] : [`--home=${o.home}`]), ...(o["allow-host"] ?? []).map((h) => `--allow-host=${h}`)];
  const child = Bun.spawn([process.execPath, join(JIG_ROOT, "packages/ui/src/cli.ts"), ...flags], { stdio: ["inherit", "inherit", "inherit"], env: process.env });
  (["SIGINT", "SIGTERM", "SIGHUP"] as const).forEach((signal) => process.on(signal, () => child.kill(signal)));
  process.exit(await child.exited);
}

const cmd = pos[0];
if (o.home !== undefined && cmd !== "ui") fail("--home is a flag of jig ui");
if (o["allow-host"] !== undefined && cmd !== "ui") fail("--allow-host is a flag of jig ui");
if (o.help || !cmd) console.log(HELP);
else if (cmd === "plan") plan(loadFactory(factoryArg(), variant));
else if (cmd === "check") {
  const l = loadFactory(factoryArg(), variant);
  const ok = await check(l, !o.static);
  reportLock(lockStatus(l, project));
  process.exit(ok ? 0 : 1);
} else if (cmd === "explain") attempt(() => explain(factoryArg(), pos[2] ?? fail("missing <path>")));
else if (cmd === "lock") attempt(() => lock(factoryArg()));
else if (cmd === "run") process.exit((await run().catch((e: Error) => fail(e.message))).status === "pass" ? 0 : 1);
else if (cmd === "experiment") await experiment(factoryArg(), pos[2] ?? fail("missing <experiment>")).catch((e: Error) => fail(e.message));
else if (cmd === "recommend") attempt(recommendCommand);
else if (cmd === "policy") attempt(policyCommand);
else if (cmd === "report") report();
else if (cmd === "outcomes") attempt(outcomesCommand);
else if (cmd === "bench") await bench().catch((e: Error) => fail(e.message));
else if (cmd === "graph") graph(pos.slice(1));
else if (cmd === "push") {
  const url = o.url ?? process.env.JIG_TELEMETRY_URL ?? fail("no server: --url or JIG_TELEMETRY_URL");
  const token = o.token ?? process.env.JIG_TELEMETRY_TOKEN ?? fail("no token: --token or JIG_TELEMETRY_TOKEN");
  const r = await push({ file: TELEMETRY, url, token, dryRun: o["dry-run"] }).catch((e: Error) => fail(e.message));
  console.log(`${o["dry-run"] ? "would push" : "pushed"} ${r.events} event(s) in ${r.batches} batch(es)${o["dry-run"] ? "" : `: accepted=${r.accepted} duplicates=${r.duplicates} rejected=${r.rejected}`}`);
}
else if (cmd === "stack" || cmd === "context-stack") {
  // `jig stack <sub>`, `jig flow stack <sub>`, and `jig context stack init <project>`
  const flags = { keep: o.keep, tail: o.tail, id: o.id, name: o.name, force: o.force };
  process.exit(await stackCommand(pos.slice(1), flags).catch((e: Error) => fail(e.message)));
} else if (cmd.startsWith("context-")) await contextCommand(cmd.slice("context-".length));
else if (cmd === "plugins") plugins();
else if (cmd === "watch") {
  const run = pickRun(pos[1]);
  await watch({ runDir: runDir(run), send: (c) => sendCommand(runDir(run), c), input: !!process.stdin.isTTY, color: !!process.stdout.isTTY, level: detailFlag() });
  process.exit(0);
} else if (cmd === "ui") await ui();
else if (cmd === "stats") {
  const s = statsOf(readLive(runDir(pickRun(pos[1]))), Date.now());
  if (o.json) console.log(JSON.stringify(s, null, 2));
  else process.stdout.write(o.md ? statsMarkdown(s) : renderStats(s));
} else if (cmd === "show") {
  await show(pickRun(pos[1] ?? fail("missing <run | last>")));
  if (o.follow) process.exit(0);
} else if (cmd === "limits") limits();
else if (cmd === "steer") steer(pickRun(pos[1]), pos.slice(2).join(" ") || fail("missing <message | /command>"));
else if (cmd === "acp") {
  const version = JSON.parse(readFileSync(join(JIG_ROOT, "package.json"), "utf8")).version as string;
  const file = resolve(factoryArg());
  loadFactory(file, variant); // fail early, before the editor connects
  await serveAcp({ factory: file, variant, version });
}
else if (cmd === "init") init(pos[1] ?? fail("missing <factory.yaml>"));
else fail(`unknown command ${cmd}\n\n${HELP}`);
