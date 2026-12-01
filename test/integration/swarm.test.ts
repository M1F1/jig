import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import type { Live, LiveEvent } from "@jig/contracts/live.ts";
import { TELEMETRY, runWorkflow } from "../../src/flow/run.ts";
import { statsOf } from "@jig/contracts/stats.ts";
import { readEvents } from "@jig/contracts/telemetry.ts";
import { git } from "@jig/contracts/util.ts";

import { raw, resolve } from "../support/swarm.ts";

const repo = () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-swarm-"));
  git(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "README.md"), "demo\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
};

async function run(r: Record<string, unknown>, task: string) {
  const dir = mkdtempSync(join(tmpdir(), "jig-factory-"));
  writeFileSync(join(dir, "factory.yaml"), stringify(r));
  const events: LiveEvent[] = [];
  const res = await runWorkflow({ l: { cfg: resolve(r), dir, path: join(dir, "factory.yaml"), variant: "base" }, project: repo(), task, quiet: true, attach: (live: Live) => live.subscribe((e) => events.push(e)) });
  return { res, events, telemetry: readEvents(TELEMETRY).filter((e) => e.run === res.run) };
}

describe("swarm: orchestrator → agents in parallel → merge", () => {
  test("two agents, merged; telemetry names roles and indexes, never the subtasks", async () => {
    const { res, events, telemetry } = await run(raw(), "SUBTASKS plan it");
    expect(res.status).toBe("pass");
    const build = res.stages.find((s) => s.id === "build")!;
    expect(existsSync(join(build.worktree, "A.md")) && existsSync(join(build.worktree, "B.md"))).toBe(true);
    expect(readFileSync(join(build.worktree, "A.md"), "utf8")).toContain("## Your part: subtask `a`");
    expect(events.find((e) => e.e === "swarm.start")).toMatchObject({ agents: [{ id: "build/a", role: "dev" }, { id: "build/b", role: "dev" }] });
    expect(events.find((e) => e.e === "swarm.end")).toMatchObject({ merged: ["a", "b"], conflicts: [], failed: [] });
    const ends = telemetry.filter((e) => e.span === "stage.end");
    expect(ends.filter((e) => e.stage === "build").map((e) => [e.agent ?? 0, e.agent_role ?? "-"]).sort()).toEqual([[0, "-"], [1, "dev"], [2, "dev"]]);
    expect(ends.find((e) => e.stage === "build" && !e.agent)).toMatchObject({ status: "pass", agents: 2, conflicts: 0, failed: 0, tokens_total: 20 });
    expect(telemetry.some((e) => e.span === "gate" && e.slot === "swarm.build" && e.status === "pass")).toBe(true);
    expect(JSON.stringify(telemetry)).not.toContain("part a");
    const st = statsOf(events);
    expect(st.stages.map((s) => [s.key, s.harness])).toEqual([["analyze.1", "fake"], ["build.1", "swarm"], ["build/a.1", "fake"], ["build/b.1", "fake"]]);
  }, 30_000);

  test("a bad plan goes back to the orchestrator as gate feedback", async () => {
    const { res, events } = await run(raw(), "SUBTASKS_BAD plan it");
    expect(res.status).toBe("pass");
    expect(res.stages[0]).toMatchObject({ id: "analyze", rounds: 2 });
    expect(events.find((e) => e.e === "gate" && e.status === "fail")).toMatchObject({ slot: "swarm.build", plugin: "subtasks" });
  }, 30_000);

  test("a conflict: fail_merge, and the next stage is told which branch did not merge", async () => {
    const r = raw({ next: { pass: "end", fail_merge: "integrate" } });
    (r.workflow as Record<string, unknown>).integrate = { harness: "fake", prompt: "Merge what is left.", allow_kinds: ["read", "edit"] };
    const { res, events } = await run(r, "SUBTASKS_CONFLICT plan it");
    expect(res.stages.map((s) => [s.id, s.status])).toEqual([["analyze", "pass"], ["build", "fail_merge"], ["integrate", "pass"]]);
    expect(events.find((e) => e.e === "swarm.end")).toMatchObject({ merged: ["a"], conflicts: ["b"] });
    const told = readFileSync(join(res.stages[2].worktree, "NOTES.md"), "utf8");
    expect(told).toContain("## From the swarm (stage build)");
    expect(told).toMatch(/`b` \(dev\): pass, NOT merged \(conflict\): branch `jig\/\w+\/build-b`/);
  }, 30_000);
});
