import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLive } from "@jig/contracts/live.ts";
import { JIG_HOME, git } from "@jig/contracts/util.ts";
import { stringify } from "yaml";
import { resolveFactory } from "../../src/flow/config.ts";
import { runWorkflow } from "../../src/flow/run.ts";
import { startUi } from "../../packages/ui/src/ui.ts";

const CLI = join(import.meta.dir, "../../src/cli/cli.ts");
const jig = (...args: string[]) => {
  const r = Bun.spawnSync([process.execPath, CLI, ...args], { env: process.env });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

const repo = () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-models-"));
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "README.md"), "demo\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
};

const factory = () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-models-factory-"));
  const raw = { version: 1, workflow: { implement: { harness: "fake", prompt: "{task}", allow_kinds: ["read", "edit"] } } };
  writeFileSync(join(dir, "factory.yaml"), stringify(raw));
  return { cfg: resolveFactory(raw).cfg!, dir, path: join(dir, "factory.yaml"), variant: "base" };
};

describe("a run shows the models it used", () => {
  test("run.end, stage.end, jig trace runs, jig trace stats --json and the UI", async () => {
    const r = await runWorkflow({ l: factory(), project: repo(), task: "MODEL_REPORT=claude-sonnet-5-5 MODEL_REPORT_THEN=claude-haiku-5-5 task", quiet: true });
    const dir = join(JIG_HOME, "runs", r.run);
    try {
      const events = readLive(dir);
      expect(events.find((e) => e.e === "stage.end")).toMatchObject({ models: ["claude-sonnet-5-5", "claude-haiku-5-5"] });
      expect(events.find((e) => e.e === "run.end")).toMatchObject({ models: ["claude-sonnet-5-5", "claude-haiku-5-5"] });
      expect(r.stages[0].models).toEqual(["claude-sonnet-5-5", "claude-haiku-5-5"]);

      const runs = jig("trace", "runs", "--run", r.run).out;
      expect(runs).toContain("models=claude-sonnet-5-5,claude-haiku-5-5");

      const stats = JSON.parse(jig("trace", "stats", r.run, "--json").out);
      expect(stats.stages[0]).toMatchObject({ model: "fake-small", reported: [{ id: "claude-sonnet-5-5", updates: 1 }, { id: "claude-haiku-5-5", updates: 1 }] });
      expect(jig("trace", "stats", r.run).out).toContain("claude-sonnet-5-5, claude-haiku-5-5 (fake-small)");

      const ui = startUi({ runsDir: join(JIG_HOME, "runs"), uiDir: join(import.meta.dir, "../../packages/ui/static"), port: 0 });
      try {
        const list = (await (await fetch(`${ui.url}/api/runs`)).json()) as { id: string; models: unknown[] }[];
        expect(list.find((x) => x.id === r.run)?.models).toEqual([{ id: "claude-sonnet-5-5" }, { id: "claude-haiku-5-5" }]);
        const detail = (await (await fetch(`${ui.url}/api/runs/${r.run}`)).json()) as { summary: { models: unknown[] }; models: { agents: { reported: unknown[] }[] } };
        expect(detail.summary.models).toHaveLength(2);
        expect(detail.models.agents[0].reported).toHaveLength(2);
        expect((await fetch(`${ui.url}/contracts/models.ts`)).status).toBe(200);
      } finally {
        ui.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
