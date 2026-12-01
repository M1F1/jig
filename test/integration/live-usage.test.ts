import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LiveEvent, followRun, readLive, readRun, traceFile } from "@jig/contracts/live.ts";
import { machineFile } from "@jig/contracts/machine.ts";
import { JIG_HOME, git } from "@jig/contracts/util.ts";
import { stringify } from "yaml";
import { resolveFactory } from "../../src/flow/config.ts";
import { type RunInput, runWorkflow } from "../../src/flow/run.ts";
import { loadState, resumeBench, startBench } from "../../src/lab/bench-run.ts";
import { startUi } from "../../packages/ui/src/ui.ts";

const CLI = join(import.meta.dir, "../../src/cli/cli.ts");
const jig = (...args: string[]) => {
  const r = Bun.spawnSync([process.execPath, CLI, ...args], { env: process.env });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

const repo = (dir = mkdtempSync(join(tmpdir(), "jig-usage-"))) => {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "README.md"), "demo\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
};

const factory = () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-usage-factory-"));
  const raw = { version: 1, workflow: { implement: { harness: "fake", prompt: "{task}", allow_kinds: ["read", "edit"] } } };
  writeFileSync(join(dir, "factory.yaml"), stringify(raw));
  return { cfg: resolveFactory(raw).cfg!, dir, path: join(dir, "factory.yaml"), variant: "base" };
};

const runDirOf = (run: string) => join(JIG_HOME, "runs", run);
const run = (task: string, more: Partial<RunInput> = {}) => runWorkflow({ l: factory(), project: repo(), task, quiet: true, ...more });
const texts = (events: LiveEvent[]) => events.flatMap((e) => (e.e === "agent" && e.update?.sessionUpdate === "agent_thought_chunk" ? [e.update.content?.text] : []));

/** The fake agent reports its limits with this marker; a test removes its runs, so that others see none. */
const marker = (utilization: number) => `RATE_LIMIT=${utilization}`;

describe("while a stage runs", () => {
  test("stats have a growing elapsed time, the context and the cost; limits are shown; the full trace is followed", async () => {
    type Stats = { stages: { status: string; elapsed: number; context?: { used: number; size: number }; cost?: number; turns: number }[] };
    const seen: Stats[] = [];
    const followed: LiveEvent[] = [];
    let limits = "";
    let stop = () => {};
    let id = "";
    const r = await run(`SLOW ${marker(0.3)} task`, {
      attach: (live, name) => {
        id = name;
        let asked = false;
        live.subscribe((e) => {
          // the fake agent has reported its usage and now works on
          if (asked || e.e !== "agent" || e.update?.sessionUpdate !== "usage_update") return;
          asked = true;
          stop = followRun(runDirOf(id), (x) => followed.push(x), { everyMs: 20 });
          const stats = () => JSON.parse(jig("trace", "stats", id, "--json").out) as Stats;
          seen.push(stats());
          Bun.sleepSync(200);
          seen.push(stats());
          limits = jig("trace", "limits").out;
          live.send({ c: "stop" });
        });
      },
    });
    const [a, b] = seen.map((s) => s.stages[0]);
    expect(a).toMatchObject({ status: "running", turns: 0, context: { used: 500, size: 200000 }, cost: 0.01 });
    expect(b.elapsed).toBeGreaterThan(a.elapsed);
    expect(limits).toContain("fake  allowed");
    expect(limits).toMatch(/five_hour {2}30% {2}resets/);
    expect(limits).toContain("seven_day  22%");

    await Bun.sleep(100);
    stop();
    expect(texts(followed)).toEqual(["Thinking about the task."]);
    // the default is `live`: the trace is gone, and the live log never had the content
    expect(existsSync(traceFile(runDirOf(r.run)))).toBe(false);
    expect(readFileSync(join(runDirOf(r.run), "live.ndjson"), "utf8")).not.toContain("Thinking about the task.");
    expect(readLive(runDirOf(r.run))[0]).toMatchObject({ e: "run.start", trace: "live" });
    const shown = jig("trace", "show", r.run, "--detail", "full").out;
    expect(shown).toContain("full trace not kept");
    expect(shown).toContain("Edit NOTES.md");
    rmSync(runDirOf(r.run), { recursive: true });
  }, 30_000);

  test("trace: keep keeps the full trace until it is older than trace_keep_days", async () => {
    const r = await run("a task", { trace: "keep" });
    const dir = runDirOf(r.run);
    expect(texts(readRun(dir))).toEqual(["Thinking about the task."]);
    expect(texts(readLive(dir))).toEqual([undefined]);
    expect(jig("trace", "show", r.run, "--detail", "full").out).toContain("Thinking about the task.");
    const steps = jig("trace", "show", r.run, "--json", "--detail", "steps").out.trim().split("\n").map((l) => JSON.parse(l) as { type: string });
    expect(steps.map((s) => s.type)).toContain("tool");
    expect(jig("trace", "show", r.run, "--follow").out).toContain("Done.");

    const ui = startUi({ runsDir: join(JIG_HOME, "runs"), uiDir: join(import.meta.dir, "../../packages/ui/static"), port: 0 });
    try {
      expect(await (await fetch(`${ui.url}/api/runs/${r.run}/events`)).text()).toContain("Thinking about the task.");
      expect(await (await fetch(`${ui.url}/api/runs/${r.run}/stream`)).text()).toContain("Thinking about the task.");
      expect(await (await fetch(`${ui.url}/api/limits`)).json()).toBeArray();
      // the page runs the contracts' own readers
      for (const name of ["trace.ts", "trace-format.ts", "limits.ts", "stats.ts"]) {
        const module = await fetch(`${ui.url}/contracts/${name}`);
        expect([name, module.status, module.headers.get("content-type")]).toEqual([name, 200, "text/javascript; charset=utf-8"]);
        expect(await module.text()).not.toContain("./live.ts");
      }
      expect((await fetch(`${ui.url}/contracts/live.ts`)).status).toBe(404);
      expect((await fetch(`${ui.url}/feed.js`)).status).toBe(200);
    } finally {
      ui.stop();
    }

    const old = new Date(Date.now() - 3 * 86_400_000);
    utimesSync(traceFile(dir), old, old);
    writeFileSync(machineFile(JIG_HOME), "trace_keep_days: 2\n");
    try {
      expect(jig("trace", "limits").err).toContain("deleted 1 kept trace(s) older than 2 day(s)");
      expect(existsSync(traceFile(dir))).toBe(false);
    } finally {
      rmSync(machineFile(JIG_HOME));
    }
  }, 30_000);

  test("a failed visit under a rejected limit is harness_quota", async () => {
    const r = await run(`${marker(1)} LIMIT_REJECTED AGENT_ERROR=/ task`);
    expect(r.status).toBe("harness_quota");
    rmSync(runDirOf(r.run), { recursive: true });
  }, 30_000);
});

describe("jig bench before the limit", () => {
  test("stops before the second cell, says why, and resumes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-usage-bench-"));
    repo(join(dir, "project"));
    writeFileSync(join(dir, "factory.yaml"), stringify({
      version: 1,
      workflow: { implement: { harness: "fake", prompt: "{task}", allow_kinds: ["read", "edit"] } },
      experiments: { ab: { variants: { a: {} } } },
    }));
    // whichever cell comes first reports 95%
    writeFileSync(join(dir, "bench.yaml"), stringify({ version: 1, project: "project", tasks: ["one", "two"].map((id) => ({ id, text: `${marker(0.95)} ${id}` })) }));
    const lines: string[] = [];
    const say = (l: string) => void lines.push(l);
    const first = await startBench({ factory: join(dir, "factory.yaml"), experiment: "ab", suite: join(dir, "bench.yaml"), repeats: 1, seed: 1, say });
    const cells = () => loadState(first.id).cells;
    try {
      expect(first.stopped).toBe("limit");
      expect(cells().map((c) => [c.status, c.failed.length])).toEqual([["done", 0], ["pending", 0]]);
      expect(lines.join("\n")).toMatch(new RegExp(`stopped: five_hour limit at 95% for fake \\(resets [^)]+\\)\\. Resume: jig bench --resume ${first.id}`));
      expect((await resumeBench(first.id, { say })).stopped).toBe("limit");
      expect(await resumeBench(first.id, { say, limitStop: 1 })).toEqual({ id: first.id });
      expect(cells().every((c) => c.status === "done")).toBe(true);
    } finally {
      for (const c of cells()) if (c.run) rmSync(runDirOf(c.run), { recursive: true });
    }
  }, 60_000);
});
