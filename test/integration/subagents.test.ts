import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLive } from "@jig/contracts/live.ts";
import { TELEMETRY, readEvents } from "@jig/contracts/telemetry.ts";
import { JIG_HOME, git } from "@jig/contracts/util.ts";
import { stringify } from "yaml";
import { startUi } from "../../packages/ui/src/ui.ts";
import { resolveFactory } from "../../src/flow/config.ts";
import { runWorkflow } from "../../src/flow/run.ts";

const CLI = join(import.meta.dir, "../../src/cli/cli.ts");

const run = async (task: string) => {
  const project = mkdtempSync(join(tmpdir(), "jig-subagents-"));
  git(project, ["init", "-q", "-b", "main"]);
  writeFileSync(join(project, "README.md"), "demo\n");
  git(project, ["add", "-A"]);
  git(project, ["commit", "-q", "-m", "init"]);
  const dir = mkdtempSync(join(tmpdir(), "jig-subagents-factory-"));
  const raw = { version: 1, workflow: { implement: { harness: "fake", prompt: "{task}", allow_kinds: ["read", "edit"] } } };
  writeFileSync(join(dir, "factory.yaml"), stringify(raw));
  const r = await runWorkflow({ l: { cfg: resolveFactory(raw).cfg!, dir, path: join(dir, "factory.yaml"), variant: "base" }, project, task, quiet: true });
  return { run: r.run, events: readLive(join(JIG_HOME, "runs", r.run)) };
};
const cli = (...args: string[]) => Bun.spawnSync([process.execPath, CLI, ...args], { env: process.env }).stdout.toString();

beforeAll(() => {
  process.env.JIG_USAGE_MS = "50";
});
afterAll(() => {
  process.env.JIG_USAGE_MS = "";
});

describe("the harness's subagents", () => {
  test("with their files: records, conversations, totals, telemetry, the UI", async () => {
    const r = await run("TRANSCRIPT=1 SUBAGENTS=3 PACE=200 task");
    const records = r.events.flatMap((e) => (e.e === "subagent" ? [e] : []));
    const ids = ["toolu_1_0", "toolu_1_1", "toolu_1_2"];
    for (const id of ids) {
      const mine = records.filter((x) => x.id === id);
      expect(mine[0].status).toBe("running");
      expect(mine.at(-1)).toMatchObject({ status: "done", type: "Explore", model: "claude-haiku-5-5", in: 10, out: 20, calls: 1 });
    }
    expect(records.filter((x) => x.id === ids[1]).at(-1)).toMatchObject({ parent: ids[0], depth: 2 });
    expect(r.events.some((e) => e.e === "agent" && e.sub === ids[0] && !e.via && e.update.sessionUpdate === "agent_message_chunk")).toBe(true);
    // the session's two calls and one sidechain line, and three subagents
    expect(r.events.flatMap((e) => (e.e === "usage" ? [e] : [])).at(-1)).toMatchObject({ in: 33, out: 66, calls: 2, subagent_calls: 4 });
    // the harness reports the main agent's tokens: drift is judged without the subagents
    expect(r.events.find((e) => e.e === "usage.drift")).toMatchObject({ live: { total: 30 } });
    const telemetry = readEvents(TELEMETRY).filter((e) => e.run === r.run);
    expect(telemetry.find((e) => e.span === "stage.end")).toMatchObject({ subagents: 3, subagent_tokens: 300, subagent_types: { Explore: 3 } });
    expect(JSON.stringify(telemetry)).not.toContain("SECRET");

    expect(cli("trace", "show", r.run, "--subagents")).toContain("implement.1  3 subagents");
    expect(cli("trace", "show", r.run, "--sub", ids[0])).toContain("SECRETDESCRIPTION 0");

    const ui = startUi({ runsDir: join(JIG_HOME, "runs"), uiDir: join(import.meta.dir, "../../packages/ui/static"), port: 0 });
    try {
      const detail = (await (await fetch(`${ui.url}/api/runs/${r.run}`)).json()) as { subagents: { id: string; parent?: string }[] };
      expect(detail.subagents.map((s) => s.id).sort()).toEqual(ids);
      expect(detail.subagents.find((s) => s.id === ids[1])?.parent).toBe(ids[0]);
      expect((await fetch(`${ui.url}/contracts/subagents.ts`)).status).toBe(200);
    } finally {
      ui.stop();
    }
  }, 30_000);

  test("a subagent call without files still has its record", async () => {
    const r = await run("SUBAGENTS=1 NOFILES task");
    const records = r.events.flatMap((e) => (e.e === "subagent" ? [e] : []));
    expect(records.at(-1)).toMatchObject({ id: "toolu_1_0", type: "Explore", status: "done", in: 0, calls: 0 });
  }, 30_000);
});
