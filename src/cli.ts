#!/usr/bin/env bun
// jig: a harness-agnostic software factory for CLI coding agents.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { stringify } from "yaml";
import { dryRun, printFindings } from "./check.ts";
import { type Loaded, loadFactory } from "./config.ts";
import { loadPlugins } from "./plugins.ts";
import { reportRuns, reportVariants } from "./report.ts";
import { TELEMETRY, fingerprint, runWorkflow } from "./run.ts";
import { stageChecks } from "./session.ts";
import { readEvents } from "./telemetry.ts";

const HELP = `jig — software factory for CLI coding agents (ACP + MCP), tuned like an ML experiment

usage:
  jig plan  <factory.yaml> [--variant exp/name]          resolved config, gates per stage, fingerprint
  jig check <factory.yaml> [--project dir] [--static]    dry run on this machine, zero tokens
  jig run   <factory.yaml> --project dir (--task text | --task-file f) [--task-id id] [--variant exp/name] [--skip-check]
  jig experiment <factory.yaml> <experiment> --project dir (--task ... ) [--task-id id]
  jig report [--run id] [--last n] [--by-variant]

telemetry: ${TELEMETRY} (numbers and identifiers only)`;

const { values: o, positionals: pos } = parseArgs({
  allowPositionals: true,
  options: {
    variant: { type: "string", default: "base" },
    project: { type: "string", default: "." },
    task: { type: "string" },
    "task-file": { type: "string" },
    "task-id": { type: "string" },
    "skip-check": { type: "boolean", default: false },
    static: { type: "boolean", default: false },
    run: { type: "string", multiple: true },
    last: { type: "string", default: "1" },
    "by-variant": { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

const fail = (msg: string): never => {
  console.error(`jig: ${msg}`);
  process.exit(2);
};
const factoryArg = () => pos[1] ?? fail("missing <factory.yaml>");
const taskText = () => o.task ?? (o["task-file"] ? readFileSync(o["task-file"], "utf8") : fail("missing --task or --task-file"));

function plan(l: Loaded) {
  const plugins = loadPlugins(l.cfg, l.dir);
  const { experiments, ...rest } = l.cfg;
  console.log(stringify(rest).trimEnd());
  console.log("\nstages:");
  Object.entries(l.cfg.workflow).forEach(([id, st]) => {
    const c = stageChecks(l.cfg, plugins, st, l.dir);
    const fmt = (xs: { slot: string; plugin: string; role: string }[]) => xs.map((x) => `${x.slot}=${x.plugin}(${x.role})`).join(", ") || "-";
    console.log(`  ${id}: harness=${st.harness} gates=[${fmt(c.gates)}] agent-tools=[${c.agentTools.map((x) => x.slot).join(", ") || "-"}] hidden=[${fmt(c.hidden)}] max_rounds=${st.max_rounds}`);
  });
  console.log(`\nexperiments: ${Object.entries(experiments).map(([k, e]) => `${k}{${Object.keys(e.variants).join(",")}}×${e.repeats}`).join(" ") || "-"}`);
  console.log(`variant: ${l.variant}\nfingerprint: ${fingerprint(l, plugins)}`);
}

async function check(l: Loaded, live: boolean) {
  const f = await dryRun(l, o.project!, { live });
  printFindings(f);
  return f.every((x) => x.ok);
}

async function run(l: Loaded) {
  if (!o["skip-check"]) {
    console.log(`dry run (${l.variant})`);
    if (!(await check(l, true))) fail("dry run failed; not starting the run (use --skip-check to override)");
  }
  console.log(`\nrun (${l.variant})`);
  const r = await runWorkflow({ l, project: o.project!, task: taskText(), taskId: o["task-id"] });
  console.log(`\n${r.status}  run=${r.run} fp=${r.fp} ${(r.ms / 1000).toFixed(1)}s`);
  r.stages.forEach((s) => console.log(`  ${s.id}: branch ${s.branch}  worktree ${s.worktree}`));
  return r;
}

async function experiment(path: string, name: string) {
  const base = loadFactory(path);
  const e = base.cfg.experiments[name] ?? fail(`unknown experiment ${name}`);
  const variants = Object.keys(e.variants).flatMap((v) => Array.from({ length: e.repeats }, () => `${name}/${v}`));
  // dry run every variant first: a run must not start on a config that cannot work here
  for (const v of [...new Set(variants)]) {
    console.log(`dry run ${v}`);
    if (!(await check(loadFactory(path, v), true))) fail(`dry run failed for ${v}`);
  }
  const runs = await variants.reduce<Promise<string[]>>(async (acc, v) => {
    const done = await acc;
    console.log(`\n${v}`);
    const r = await runWorkflow({ l: loadFactory(path, v), project: o.project!, task: taskText(), taskId: o["task-id"] });
    return [...done, r.run];
  }, Promise.resolve([]));
  console.log("");
  reportVariants(readEvents(TELEMETRY).filter((x) => runs.includes(x.run)));
}

function report() {
  const ev = readEvents(TELEMETRY);
  if (o["by-variant"]) return reportVariants(ev);
  const all = [...new Set(ev.filter((e) => e.span === "run.start").map((e) => e.run))];
  reportRuns(ev, o.run?.length ? o.run : all.slice(-Number(o.last)));
}

const cmd = pos[0];
if (o.help || !cmd) console.log(HELP);
else if (cmd === "plan") plan(loadFactory(factoryArg(), o.variant));
else if (cmd === "check") process.exit((await check(loadFactory(factoryArg(), o.variant), !o.static)) ? 0 : 1);
else if (cmd === "run") process.exit((await run(loadFactory(factoryArg(), o.variant))).status === "pass" ? 0 : 1);
else if (cmd === "experiment") await experiment(factoryArg(), pos[2] ?? fail("missing <experiment>"));
else if (cmd === "report") report();
else fail(`unknown command ${cmd}\n\n${HELP}`);
