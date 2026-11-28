import { describe, expect, test } from "bun:test";
import { type Swarm, resolveFactory, topology } from "../../src/config.ts";
import { agentStage, parseSubtasks, swarmStatus } from "../../src/swarm.ts";

import { SW, raw, resolve } from "../support/swarm.ts";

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
