import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { type Swarm, resolveFactory, topology } from "../src/config.ts";
import type { Live, LiveEvent } from "../src/live.ts";
import { TELEMETRY, runWorkflow } from "../src/run.ts";
import { statsOf } from "../src/stats.ts";
import { agentStage, parseSubtasks, swarmStatus } from "../src/swarm.ts";
import { readEvents } from "../src/telemetry.ts";
import { git } from "../src/util.ts";

const SW = (roles: Record<string, unknown> = { dev: {} }) => ({ from: "analyze", roles, parallel: 2 });

const raw = (extra: Record<string, unknown> = {}, swarm: Record<string, unknown> = SW()) => ({
  version: 1,
  workflow: {
    analyze: { harness: "fake", prompt: "{task}", allow_kinds: ["read", "edit"], max_rounds: 2 },
    build: { harness: "fake", prompt: "Do your part.", allow_kinds: ["read", "edit"], swarm, ...extra },
  },
});
const resolve = (r: Record<string, unknown>) => {
  const x = resolveFactory(r);
  if (!x.cfg) throw new Error(x.problems.join("; "));
  return x.cfg;
};

describe("swarm: pure parts", () => {
  const sw = resolve(raw({}, SW({ dev: { models: ["fast", "smart"] }, qa: {} }))).workflow.build.swarm as Swarm;
  test("the orchestrator's plan is validated, with feedback it can act on", () => {
    expect(parseSubtasks(null, sw).problems[0]).toContain("is missing");
    expect(parseSubtasks("{", sw).problems[0]).toContain("not valid JSON");
    const bad = parseSubtasks(JSON.stringify({ subtasks: [{ id: "A b", role: "dev", task: "x" }, { id: "c", role: "ops", task: "y" }, { id: "d", role: "qa", task: "z", model: "fast" }] }), sw);
    expect(bad.problems.join("\n")).toContain("subtask 1: id");
    expect(bad.problems.join("\n")).toContain("role ops does not exist (roles: dev, qa)");
    expect(bad.problems.join("\n")).toContain("model fast is not allowed for role qa");
    expect(parseSubtasks(JSON.stringify({ subtasks: [{ id: "a", role: "dev", task: "x", model: "smart", files: ["src/**"] }] }), sw)).toMatchObject({ problems: [], subtasks: [{ id: "a" }] });
  });
  test("an agent's stage: role over the swarm's defaults, narrowed by the subtask", () => {
    const cfg = resolve(raw({ options: { effort: "low" } }, SW({ dev: { harness: "claude", models: ["smart"], allow_kinds: ["read", "edit", "execute"], permissions: { edit: { deny: ["secrets/**"] } } } })));
    const st = cfg.workflow.build as Parameters<typeof agentStage>[1];
    const a = agentStage(cfg, st, { id: "api", role: "dev", task: "Build the API", files: ["src/api/**"], model: "smart" }, [
      { id: "api", role: "dev", task: "Build the API" },
      { id: "ui", role: "dev", task: "Build the UI" },
    ]);
    expect(a).toMatchObject({ harness: "claude", options: { effort: "low", model: "smart" }, allow_kinds: ["read", "edit", "execute"], permissions: { edit: { allow: ["src/api/**"], deny: ["secrets/**"] } }, gate: [], swarm: undefined });
    expect(a.prompt).toContain("## Your part: subtask `api` (role dev)");
    expect(a.prompt).toContain("- `ui` (dev): Build the UI");
  });
  test("status: stopped, then conflicts, then failed agents, then the gates after the merge", () => {
    expect(swarmStatus([{ status: "pass" }, { status: "pass" }], 0, "pass")).toBe("pass");
    expect(swarmStatus([{ status: "pass" }, { status: "fail_gate" }], 0, "pass")).toBe("fail_agent");
    expect(swarmStatus([{ status: "pass" }, { status: "pass" }], 1, "pass")).toBe("fail_merge");
    expect(swarmStatus([{ status: "pass" }], 0, "fail_gate")).toBe("fail_gate");
    expect(swarmStatus([{ status: "stopped" }], 1, "pass")).toBe("stopped");
  });
  test("topology: the roles are the shape, not the bindings or the subtasks", () => {
    const base = topology(resolve(raw()));
    expect(topology(resolve(raw({}, SW({ dev: { harness: "claude", models: ["x"] } }))))).toBe(base);
    expect(topology(resolve(raw({}, { ...SW(), parallel: 5 })))).toBe(base);
    expect(topology(resolve(raw({}, SW({ dev: {}, qa: {} }))))).not.toBe(base);
  });
  test("validation", () => {
    expect(resolveFactory(raw({}, { from: "nope", roles: { dev: {} } })).problems).toContain("stage build: swarm.from nope is not a stage");
    expect(resolveFactory(raw({}, { from: "analyze", roles: {} })).problems).toContain("stage build: swarm.roles is empty");
  });
});

// ---------- with scripted agents ----------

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
