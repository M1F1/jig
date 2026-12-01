// Lessons from earlier runs (docs/specs/lessons.md): the pool read from this machine's runs, the
// prompt section, the history__* tools and the snapshot and benchmark rules, wired together.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { loadState, startBench } from "../../src/lab/bench-run.ts";
import { dryRun } from "../../src/flow/check.ts";
import { loadFactory } from "../../src/flow/config.ts";
import { type LiveEvent, readLive } from "@jig/contracts/live.ts";
import { runRecord } from "../../src/flow/metrics.ts";
import { TELEMETRY, runWorkflow } from "../../src/flow/run.ts";
import { snapshotRepo } from "../../src/flow/snapshot.ts";
import { readEvents } from "@jig/contracts/telemetry.ts";
import { JIG_HOME, git } from "@jig/contracts/util.ts";

const enc = (v: unknown) => encodeURIComponent(JSON.stringify(v));

const implement = (o: Record<string, unknown> = {}) => ({ harness: "fake", prompt: "{task}", allow_kinds: ["read", "edit"], ...o });

/** A repo and, beside it, factories of one fake stage. */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "jig-lessons-test-"));
  const project = join(dir, "project");
  mkdirSync(project);
  writeFileSync(join(project, "README.md"), "demo\n");
  git(project, ["init", "-q", "-b", "main"]);
  git(project, ["add", "-A"]);
  git(project, ["commit", "-q", "-m", "init"]);
  const factory = (name: string, stage: Record<string, unknown>, rest: Record<string, unknown> = {}) => {
    const file = join(dir, `${name}.yaml`);
    writeFileSync(file, stringify({ version: 1, workflow: { implement: stage }, ...rest }));
    return file;
  };
  return { dir, project, factory };
}

const run = async (factory: string, project: string, task: string) => {
  const res = await runWorkflow({ l: loadFactory(factory), project, task, quiet: true });
  const events = readLive(join(JIG_HOME, "runs", res.run));
  const of = <K extends LiveEvent["e"]>(e: K) => events.filter((x): x is Extract<LiveEvent, { e: K }> => x.e === e);
  return { res, events, of, telemetry: readEvents(TELEMETRY).filter((e) => e.run === res.run) };
};

describe("lessons", () => {
  test("the prompt shows the other tasks' runs, not the same task's; telemetry has no text", async () => {
    const f = fixture();
    const plain = f.factory("plain", implement());
    const first = await run(plain, f.project, "SECRETFIRST write the cache notes");
    const second = await run(plain, f.project, "SECRETSECOND describe the telemetry");
    const same = await run(plain, f.project, "SECRETSAME write the release notes");
    expect(first.of("turn")[0].changes).toMatchObject([{ path: "NOTES.md", status: "A" }]);
    expect(first.of("lessons")).toEqual([]);

    const learn = f.factory("prompt", implement({ lessons: "prompt" }));
    expect((await dryRun(loadFactory(learn), f.project, { live: true })).filter((x) => !x.ok)).toEqual([]);
    const r = await run(learn, f.project, "SECRETSAME write the release notes");

    const [prompt] = r.of("prompt");
    expect(prompt.text).toContain("## Lessons from earlier runs");
    expect(prompt.text).toContain("SECRETFIRST");
    expect(prompt.text).toContain("SECRETSECOND");
    expect(prompt.text).toContain("Files changed:\n- NOTES.md");
    expect(prompt.text.match(/SECRETSAME/g)).toHaveLength(1); // the task itself
    expect(prompt.text.indexOf("## Task")).toBeLessThan(prompt.text.indexOf("## Lessons"));
    const [lessons] = r.of("lessons");
    expect(lessons).toMatchObject({ stage: "implement", visit: 1, mode: "prompt", pool: 2 });
    expect([...lessons.shown].sort()).toEqual([first.res.run, second.res.run].sort());
    expect(lessons.shown).not.toContain(same.res.run);
    expect(r.of("stage.start")[0].tools).toContain("history__search");
    expect(r.telemetry.find((e) => e.span === "lessons")).toMatchObject({ mode: "prompt", pool: 2, shown: 2, history_calls: 0 });
    expect(runRecord(r.events)!.metrics).toMatchObject({ lessons_pool: 2, lessons_shown: 2, history_calls: 0 });
    const raw = JSON.stringify(r.telemetry);
    for (const content of ["SECRET", first.res.run, second.res.run, "NOTES"]) expect(raw).not.toContain(content);
  }, 120_000);

  test("the tools return a lesson and a diff, from the saved file or, for an older run, from its repo", async () => {
    const f = fixture();
    const earlier = await run(f.factory("plain", implement()), f.project, "SECRETEARLIER write the cache notes");
    const id = earlier.res.run;
    expect(readFileSync(join(JIG_HOME, "runs", id, "diff.patch"), "utf8")).toContain("## Task | SECRETEARLIER");

    const calls = [["search", { query: "cache" }], ["run", { run: id }], ["diff", { run: id }], ["run", { run: "nope" }]] as const;
    const marks = calls.map(([tool, args]) => `HISTORY=${tool}:${enc(args)}`).join(" ");
    const learn = f.factory("tools", implement({ lessons: "tools", prompt: `{task} ${marks}` }));
    const check = async () => {
      const r = await run(learn, f.project, "read about it");
      const notes = readFileSync(join(r.res.stages[0].worktree, "NOTES.md"), "utf8");
      expect(r.of("prompt")[0].text).not.toContain("## Lessons");
      expect(notes).toContain(`TOOL history__search: - ${id}: SECRETEARLIER write the cache notes`);
      expect(notes).toContain(`TOOL history__run: ### Run ${id}: passed`);
      expect(notes).toContain("TOOL history__diff: diff --git a/NOTES.md b/NOTES.md");
      expect(notes).toContain("TOOL history__run: no earlier run nope here");
      return r;
    };
    const r = await check();
    expect(r.of("lessons")).toMatchObject([{ mode: "tools", pool: 1, shown: [] }]);
    expect(r.of("tool").map((t) => `${t.server}__${t.tool}:${t.status}`)).toEqual(["history__search:ok", "history__run:ok", "history__diff:ok", "history__run:tool_error"]);
    expect(r.telemetry.find((e) => e.span === "lessons")).toMatchObject({ mode: "tools", pool: 1, shown: 0, history_calls: 4 });
    expect(runRecord(r.events)!.metrics).toMatchObject({ lessons_pool: 1, lessons_shown: 0, history_calls: 4 });
    expect(JSON.stringify(r.telemetry)).not.toContain("SECRET");
    expect(JSON.stringify(r.telemetry)).not.toContain(id);

    // a run from before diffs were saved: the same tools, the diff from its repo
    renameSync(join(JIG_HOME, "runs", id, "diff.patch"), join(JIG_HOME, "runs", id, "diff.patch.old"));
    const again = await run(learn, f.project, "read about it once more");
    const notes = readFileSync(join(again.res.stages[0].worktree, "NOTES.md"), "utf8");
    expect(notes).toContain("TOOL history__diff: diff --git a/NOTES.md b/NOTES.md");
  }, 120_000);

  test("on a snapshot, the run that wrote the task's commit is not in the pool; a benchmark does not see itself or the holdout", async () => {
    const f = fixture();
    const plain = f.factory("plain", implement());
    const early = await run(plain, f.project, "an early task");
    const held = await runWorkflow({ l: loadFactory(plain), project: f.project, task: "the holdout task, as someone typed it", taskId: "held", quiet: true });
    // commit dates count whole seconds: the base commit comes in a later one than the runs above started
    await Bun.sleep(1100);
    writeFileSync(join(f.project, "base.txt"), "base\n");
    git(f.project, ["add", "-A"]);
    git(f.project, ["commit", "-q", "-m", "base"]);
    const base = git(f.project, ["rev-parse", "HEAD"]);
    // the dogfood run that writes the commit the task is mined from
    const writer = await run(plain, f.project, "write the answer");
    git(f.project, ["merge", "-q", "--ff-only", writer.res.stages[0].branch]);

    const task = (id: string, split: string) => ({ id, base, split, text: `mined task ${id}` });
    writeFileSync(join(f.dir, "suite.yaml"), stringify({ version: 1, project: "project", snapshot: true, tasks: [task("first", "dev"), task("second", "dev"), task("held", "holdout")] }));
    const factory = f.factory("bench", implement(), { experiments: { learn: { variants: { prompt: { "workflow.implement.lessons": "prompt" } } } } });
    const { id } = await startBench({ factory, experiment: "learn", suite: join(f.dir, "suite.yaml"), seed: 1, say: () => {} });

    const state = loadState(id);
    expect(state.cells).toHaveLength(2);
    state.cells.forEach((c) => {
      const events = readLive(join(JIG_HOME, "runs", c.run!));
      expect(events[0]).toMatchObject({ e: "run.start", origin: expect.stringContaining("project"), bench: id });
      // the later cell sees what the first one saw: not the first cell, not the writer, not the holdout's run
      expect(events.find((e) => e.e === "lessons")).toMatchObject({ pool: 1, shown: [early.res.run] });
      expect(JSON.stringify(events)).not.toContain("write the answer");
    });
    expect(held.status).toBe("pass");

    // the same snapshot run outside a benchmark: the holdout's run counts, the writer's still does not
    const snapshot = snapshotRepo(f.project, base, join(mkdtempSync(join(tmpdir(), "jig-lessons-snapshot-")), "repo"), []);
    const alone = await runWorkflow({ l: loadFactory(factory, "learn/prompt"), project: snapshot, task: "another task", origin: { project: f.project, commit: base }, quiet: true });
    const shown = readLive(join(JIG_HOME, "runs", alone.run)).flatMap((e) => (e.e === "lessons" ? e.shown : []));
    expect(shown.sort()).toEqual([early.res.run, held.run].sort());
  }, 180_000);
});
