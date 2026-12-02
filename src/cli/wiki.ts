// `jig context wiki` (docs/specs/context-wiki.md): composes the context module, which makes the factory, the
// task and the gate, with the flow module, which runs it.
import { join } from "node:path";
import { workspaceDir } from "../context/project.ts";
import { MAX_PAGES, estimate, limitRefusal, renderPlan, targets } from "../context/wiki-plan.ts";
import { acceptProposal, lintAt, listProposals, mergeCompile, prepareCompile, rejectProposal, wikiPlan, wikiStatus } from "../context/wiki-run.ts";
import { findingText, movedText } from "../context/wiki.ts";
import { workspaceExists } from "../context/workspace-run.ts";
import { dryRun, printFindings } from "../flow/check.ts";
import { loadFactory } from "../flow/config.ts";
import { runWorkflow } from "../flow/run.ts";
import { latestLimits } from "@jig/contracts/limit-readings.ts";
import type { Live } from "@jig/contracts/live.ts";
import type { Level, TraceMode } from "@jig/contracts/trace.ts";
import { JIG_HOME } from "@jig/contracts/util.ts";
import { watch } from "./watch.ts";

export type WikiFlags = {
  json?: boolean; update?: boolean; only?: string[]; harness?: string; model?: string; maxPages?: string; plan?: boolean;
  force?: boolean; compile?: boolean; skipCheck?: boolean; watch?: boolean; detail?: Level; trace?: TraceMode;
};

const SUBCOMMANDS = ["status", "lint", "proposals", "accept", "reject"];

const maxPagesOf = (v: string | undefined) => {
  if (v === undefined) return MAX_PAGES;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new Error("--max-pages must be a whole number of pages");
  return n;
};

/** Edge: compile pages of a project's wiki, and merge them into the workspace when the run passes. The exit code. */
async function compile(name: string, dir: string, o: WikiFlags, only?: string[], fold?: string): Promise<number> {
  const harness = o.harness ?? "claude";
  const refusal = limitRefusal(latestLimits(join(JIG_HOME, "runs")), harness, Date.now());
  if (refusal && !o.force) throw new Error(refusal);
  const ready = prepareCompile(dir, { harness, model: o.model, update: fold ? false : o.update, only, maxPages: maxPagesOf(o.maxPages), fold });
  if (!ready) {
    console.log(`wiki of ${name}: nothing to compile`);
    return 0;
  }
  console.log(`compile ${ready.targets.length} page(s): ${ready.targets.map((t) => `${t.page} (${t.why})`).join(", ")}`);
  const l = loadFactory(ready.factory);
  if (!o.skipCheck) {
    const findings = await dryRun(l, dir, { live: true });
    printFindings(findings);
    if (findings.some((f) => !f.ok)) throw new Error("dry run failed; not starting the compile (use --skip-check to override)");
  }
  let watching: Promise<string> | undefined;
  const attach = o.watch
    ? (live: Live, run: string) =>
        (watching = watch({ runDir: join(JIG_HOME, "runs", run), subscribe: live.subscribe, send: live.send, input: !!process.stdin.isTTY, color: !!process.stdout.isTTY, level: o.detail }))
    : undefined;
  const r = await runWorkflow({ l, project: dir, task: ready.task, taskId: "wiki", quiet: o.watch, attach, trace: o.trace });
  await watching;
  const last = r.stages.filter((s) => s.branch).at(-1);
  console.log(`\n${r.status}  run=${r.run} ${(r.ms / 1000).toFixed(1)}s`);
  if (r.status !== "pass" || !last) {
    console.log(`nothing is merged into the workspace${last ? `; the compile is in branch ${last.branch}, worktree ${last.worktree}` : ""}`);
    return 1;
  }
  const merged = mergeCompile(dir, r.run, last.branch, last.worktree);
  const pages = (files: string[]) => files.filter((f) => f !== "index.md").length;
  console.log(`wiki: ${pages(merged.added)} page(s) added, ${pages(merged.changed)} changed (${join(dir, "wiki")})`);
  return 0;
}

/** Edge: `jig context wiki ...`; `args` are what follows `wiki`. The exit code. */
export async function wikiCommand(args: string[], o: WikiFlags): Promise<number> {
  const sub = SUBCOMMANDS.includes(args[0]) ? args[0] : undefined;
  const [name, ...rest] = sub ? args.slice(1) : args;
  if (!name) throw new Error(`missing <name> (jig context wiki ${sub ? `${sub} ` : ""}<name>)`);
  const dir = workspaceDir(JIG_HOME, name);
  if (!workspaceExists(dir)) throw new Error(`no project ${name} with a scan (jig context onboard ${name} <repo-path>...)`);
  const id = () => {
    if (!rest[0]) throw new Error(`missing <id> (jig context wiki ${sub} ${name} <id>)`);
    return rest[0];
  };

  if (sub === "status") {
    const s = wikiStatus(dir);
    if (o.json) console.log(JSON.stringify(s, null, 2));
    else {
      const stale = s.pages.filter((p) => p.stale);
      console.log(`${s.pages.length - stale.length} page(s) fresh, ${stale.length} stale`);
      stale.forEach((p) => console.log(`  stale  ${p.page}  ${movedText(p.moved)}`));
      s.pages.filter((p) => !p.stale).forEach((p) => console.log(`  fresh  ${p.page}`));
      if (s.missing.length) console.log(`planned and missing:\n${s.missing.map((p) => `  ${p}`).join("\n")}`);
      if (s.proposals.length) console.log(`proposals waiting:\n${s.proposals.map((p) => `  ${p.id}  ${p.page}  ${p.title}`).join("\n")}`);
      console.log(s.compiled ? `last compiled ${s.compiled.at} by run ${s.compiled.run}` : "never compiled");
    }
    return 0;
  }
  if (sub === "lint") {
    const lint = lintAt(dir);
    if (o.json) console.log(JSON.stringify(lint, null, 2));
    else {
      lint.errors.forEach((f) => console.log(`error    ${findingText(f)}`));
      lint.warnings.forEach((f) => console.log(`warning  ${findingText(f)}`));
      console.log(`${lint.errors.length} error(s), ${lint.warnings.length} warning(s)`);
    }
    return lint.errors.length ? 1 : 0;
  }
  if (sub === "proposals") {
    const all = listProposals(dir);
    if (o.json) console.log(JSON.stringify(all, null, 2));
    else if (!all.length) console.log("no proposals waiting");
    else all.forEach((p) => console.log(`${p.id}  ${p.page}  ${p.title}  (run ${p.run}, stage ${p.stage})\n  ${p.text.replaceAll("\n", "\n  ")}`));
    return 0;
  }
  if (sub === "reject") {
    console.log(`rejected ${rejectProposal(dir, id()).id}`);
    return 0;
  }
  if (sub === "accept") {
    const p = acceptProposal(dir, id());
    console.log(`accepted ${p.id} into wiki/${p.page}`);
    lintAt(dir).errors.filter((f) => f.page === p.page).forEach((f) => console.log(`  lint: ${findingText(f)}`));
    return o.compile ? compile(name, dir, o, [p.page], p.title) : 0;
  }

  const only = o.only?.length ? [...o.only, ...rest] : undefined;
  if (!only && rest.length) throw new Error(`unexpected ${rest.join(" ")} (pages are named with --only)`);
  if (o.plan) {
    const { plan, trees } = wikiPlan(dir, maxPagesOf(o.maxPages));
    const status = wikiStatus(dir);
    const chosen =
      o.update || only
        ? targets(plan, status.pages.map((p) => p.page), status.pages.filter((p) => p.stale), { update: o.update, only }).map((t) => t.plan ?? { page: t.page, kind: "concept" as const, sources: [], commands: [] })
        : plan;
    console.log(renderPlan(chosen, estimate(chosen, trees)));
    return 0;
  }
  return compile(name, dir, o, only);
}
