import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLive } from "@jig/contracts/live.ts";
import { TELEMETRY, readEvents } from "@jig/contracts/telemetry.ts";
import { JIG_HOME, git } from "@jig/contracts/util.ts";
import { stringify } from "yaml";
import { startUi } from "../../packages/ui/src/ui.ts";
import { resolveFactory } from "../../src/flow/config.ts";
import { TODOS_ASK, runWorkflow } from "../../src/flow/run.ts";

const CLI = join(import.meta.dir, "../../src/cli/cli.ts");

const repo = () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-progress-"));
  git(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "README.md"), "demo\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
};
const factory = (extra: object = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "jig-progress-factory-"));
  const raw = { version: 1, workflow: { implement: { harness: "fake", prompt: "{task}", allow_kinds: ["read", "edit"], ...extra } } };
  writeFileSync(join(dir, "factory.yaml"), stringify(raw));
  return { cfg: resolveFactory(raw).cfg!, dir, path: join(dir, "factory.yaml"), variant: "base" };
};
const run = async (task: string, extra: object = {}) => {
  const r = await runWorkflow({ l: factory(extra), project: repo(), task, quiet: true });
  return { run: r.run, events: readLive(join(JIG_HOME, "runs", r.run)) };
};

beforeAll(() => {
  process.env.JIG_USAGE_MS = "50";
});
afterAll(() => {
  process.env.JIG_USAGE_MS = "";
});

describe("live tokens and the todo list", () => {
  test("a run with a transcript and a plan", async () => {
    const r = await run("TRANSCRIPT=1 PLAN=2 PACE=200 task");
    const end = r.events.findIndex((e) => e.e === "stage.end");
    const usage = r.events.slice(0, end).flatMap((e) => (e.e === "usage" ? [e] : []));
    expect(usage.length).toBeGreaterThan(1);
    expect(usage.every((u) => u.exact)).toBe(true);
    expect(usage[0].out).toBeLessThan(usage.at(-1)!.out);
    expect(usage.at(-1)).toMatchObject({ in: 3, out: 6, cache_read: 9, cache_write: 12, calls: 2, subagent_calls: 1 });
    // the harness says 10 tokens for the turn, the transcript 30
    expect(r.events.find((e) => e.e === "usage.drift")).toMatchObject({ live: { total: 30 }, reported: { total: 10 } });
    const lists = r.events.flatMap((e) => (e.e === "todos" ? [e.items] : []));
    expect(lists).toHaveLength(3);
    expect(lists.at(-1)!.every((i) => i.status === "completed")).toBe(true);
    const telemetry = readEvents(TELEMETRY).filter((e) => e.run === r.run);
    expect(telemetry.find((e) => e.span === "stage.end")).toMatchObject({ todos_total: 2, todos_done: 2 });
    expect(JSON.stringify(telemetry)).not.toContain("item 1");
    expect(readFileSync(join(JIG_HOME, "runs", r.run, "live.ndjson"), "utf8")).not.toContain("SECRETTRANSCRIPT");

    const shown = Bun.spawnSync([process.execPath, CLI, "trace", "show", r.run, "--todos"], { env: process.env }).stdout.toString();
    expect(shown).toContain("todo 2/2");
    expect(shown).toContain("✓ item 1");

    const ui = startUi({ runsDir: join(JIG_HOME, "runs"), uiDir: join(import.meta.dir, "../../packages/ui/static"), port: 0 });
    try {
      const detail = (await (await fetch(`${ui.url}/api/runs/${r.run}`)).json()) as { summary: { tokens: { total: number }; stages: unknown[] }; todos: unknown[] };
      expect(detail.summary.tokens.total).toBe(10);
      expect(detail.summary.stages[0]).toMatchObject({ todo: { done: 2, total: 2 } });
      expect(detail.todos).toHaveLength(1);
      expect((await fetch(`${ui.url}/contracts/usage.ts`)).status).toBe(200);
      expect((await fetch(`${ui.url}/contracts/todos.ts`)).status).toBe(200);
    } finally {
      ui.stop();
    }
  }, 30_000);

  test("without a transcript the figures are an estimate, marked", async () => {
    const r = await run("plain task");
    const usage = r.events.flatMap((e) => (e.e === "usage" ? [e] : []));
    expect(usage.at(-1)).toMatchObject({ exact: false, in: 1000 });
    expect(usage.filter((u) => u.note)).toHaveLength(1);
    expect(r.events.some((e) => e.e === "usage.drift" || e.e === "todos")).toBe(false);
  }, 30_000);

  test("todos: ask adds its line to the first prompt", async () => {
    const prompt = (events: ReturnType<typeof readLive>) => events.flatMap((e) => (e.e === "prompt" ? [e.text] : []))[0];
    expect(prompt((await run("plain task", { todos: "ask" })).events)).toContain(TODOS_ASK);
    expect(prompt((await run("plain task")).events)).not.toContain(TODOS_ASK);
  }, 30_000);
});
