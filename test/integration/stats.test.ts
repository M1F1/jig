import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { resolveFactory } from "../../src/flow/config.ts";
import type { Live, LiveEvent } from "@jig/contracts/live.ts";
import { TELEMETRY, fileChanges, runWorkflow } from "../../src/flow/run.ts";
import { readEvents } from "@jig/contracts/telemetry.ts";
import { renderStats, statsOf } from "@jig/contracts/stats.ts";
import { git } from "@jig/contracts/util.ts";


const repo = () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-stats-"));
  git(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "README.md"), "demo\nold\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
};

describe("stats from a real run (scripted agent)", () => {
  test("file changes with status", () => {
    const dir = repo();
    const from = git(dir, ["rev-parse", "HEAD"]);
    writeFileSync(join(dir, "README.md"), "demo\nnew\nmore\n");
    writeFileSync(join(dir, "NEW.md"), "x\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "c"]);
    expect(fileChanges(dir, from, git(dir, ["rev-parse", "HEAD"]))).toEqual([
      { path: "NEW.md", status: "A", added: 1, deleted: 0 },
      { path: "README.md", status: "M", added: 2, deleted: 1 },
    ]);
  });

  test("jig MCP calls reach the live view from the proxy process; usage per turn", async () => {
    const fdir = mkdtempSync(join(tmpdir(), "jig-factory-"));
    const raw = {
      version: 1,
      slots: { policy: { notes: { plugin: "command", visibility: "agent", params: { cmd: ["test", "-s", "{cwd}/NOTES.md"] } } } },
      workflow: { implement: { harness: "fake", prompt: "{task}", allow_kinds: ["read", "edit", "other"], gate: ["policy.notes"], budget: { check__policy_notes: 3 } } },
    };
    writeFileSync(join(fdir, "factory.yaml"), stringify(raw));
    const cfg = resolveFactory(raw).cfg!;
    const events: LiveEvent[] = [];
    const r = await runWorkflow({ l: { cfg, dir: fdir, path: join(fdir, "factory.yaml"), variant: "base" }, project: repo(), task: "MCP task", quiet: true, attach: (live: Live) => live.subscribe((e) => events.push(e)) });
    expect(r.status).toBe("pass");
    const s = statsOf(events);
    expect(s.stages[0].jig.check__policy_notes).toMatchObject({ calls: 1, budget: 3 });
    expect(s.stages[0].tokens).toMatchObject({ in: 8, out: 2, total: 10 });
    expect(s.stages[0].changes.map((c) => [c.path, c.status])).toEqual([["NOTES.md", "A"]]);
    expect(events.find((e) => e.e === "stage.start")).toMatchObject({ tools: ["check__policy_notes"], model: "fake-small", model_name: "Fake Small" });
    expect(s.stages[0]).toMatchObject({ model: "fake-small", model_name: "Fake Small" });
    expect(renderStats(s)).toContain("fake-small");
    // cost: USD in the live log and stats, micro-USD in telemetry
    expect(s.stages[0].cost).toBe(0.0123);
    expect(renderStats(s)).toContain("cost at API prices $0.0123");
    expect(readEvents(TELEMETRY).find((e) => e.run === r.run && e.span === "turn")).toMatchObject({ cost_micro_usd: 12300 });
    // the environment: in full next to the run, as identifiers in telemetry
    const env = JSON.parse(require("node:fs").readFileSync(join(process.env.JIG_HOME!, "runs", r.run, "env.json"), "utf8"));
    expect(env).toMatchObject({ os: process.platform, arch: process.arch, bun: Bun.version, harnesses: { fake: expect.any(String) }, tools: { git: expect.stringMatching(/^\d/) } });
    expect(JSON.stringify(env)).not.toContain(require("node:os").userInfo().username);
    const start = readEvents(TELEMETRY).find((e) => e.run === r.run && e.span === "run.start")!;
    expect(start).toMatchObject({ os: process.platform, arch: process.arch, env: env.id });
  }, 30_000);
});
