import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { type Swarm, resolveFactory, topology } from "../../src/config.ts";
import { JIG_ROOT } from "../../src/util.ts";
import { agentStage, orchestratorBrief, parseSubtasks, subtasksCheck, swarmHandoff, swarmStatus } from "../../src/swarm.ts";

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

  test("plan feedback names every problem the orchestrator must fix", () => {
    const problems = (text: string) => parseSubtasks(text, sw).problems;
    expect(parseSubtasks(null, sw)).toEqual({ problems: [`${sw.file} is missing: write it before you finish.`] });
    expect(parseSubtasks("{", sw).problems[0]).toContain("is not valid JSON");
    expect(problems(JSON.stringify({ nope: [] }))).toEqual([`${sw.file} must be {"subtasks": [...]}`]);
    expect(problems(JSON.stringify({ subtasks: [] }))).toEqual(["there are no subtasks"]);
    expect(problems(JSON.stringify({ subtasks: Array.from({ length: 9 }, (_, i) => ({ id: `s${i}`, role: "dev", task: "x" })) }))).toEqual(["9 subtasks, at most 8"]);
    expect(parseSubtasks(JSON.stringify({ subtasks: [1] }), sw)).toEqual({ problems: ["subtask 1: item: Invalid input: expected object, received number"] });
    expect(problems(JSON.stringify({ subtasks: [{ id: "a", role: "dev", task: "x", files: [1] }] }))).toEqual(["subtask 1: files.0: Invalid input: expected string, received number"]);
    expect(problems(JSON.stringify({ subtasks: [{ id: "a$", role: "dev", task: "x" }] }))).toEqual(["subtask 1: id: id: lowercase letters, digits and dashes, at most 32"]);
    expect(problems(JSON.stringify({ subtasks: [{ id: "a", role: "dev", task: "x" }, { id: "a", role: "dev", task: "y" }] }))).toEqual(["subtask id a is used twice"]);
    expect(problems(JSON.stringify({ subtasks: [{ id: "m", role: "dev", task: "x", model: "other" }] }))).toEqual(["subtask m: model other is not allowed for role dev (allowed: fast, smart)"]);
    expect(problems(JSON.stringify({ subtasks: [{ id: "m", role: "qa", task: "x", model: "fast" }] }))).toEqual(["subtask m: model fast is not allowed for role qa (it picks no model)"]);
    // A role that picks no model rejects every model name, however it is spelled.
    expect(problems(JSON.stringify({ subtasks: [{ id: "m", role: "qa", task: "x", model: "Stryker was here" }] }))).toEqual(["subtask m: model Stryker was here is not allowed for role qa (it picks no model)"]);
  });

  test("the orchestrator is told the roles, the file and the shape of a good plan", () => {
    const briefSw = resolve(raw({}, SW({ dev: { description: "writes code", models: ["fast", "smart"] }, qa: {} }))).workflow.build.swarm as Swarm;
    expect(orchestratorBrief("build", briefSw)).toBe(
      [
        "## Plan the work for the swarm (stage build)",
        "Split the task into at most 8 subtasks that agents can do in parallel, each in its own copy of the repository. Their changes are merged with git afterwards, so subtasks should not edit the same files.",
        "Write the plan to `.jig/subtasks.json`:",
        "```json",
        '{"subtasks": [{"id": "api", "role": "dev", "task": "what this agent must do, with enough context to work alone", "files": ["src/api/**"]}]}',
        "```",
        "`id`: short, lowercase, unique. `files` (optional): the paths the agent may edit. `model` (optional): only where a role lists models.",
        "Roles:",
        "- `dev`: writes code (model: one of `fast`, `smart`, optional)",
        "- `qa`",
      ].join("\n"),
    );
  });

  test("the plan is a gate on the orchestrator, run outside its worktree", () => {
    const check = subtasksCheck("build", "/factory", "main");
    expect(check).toMatchObject({
      slot: "swarm.build",
      plugin: "subtasks",
      role: "block",
      visibility: "gate",
      renderer: "raw",
      env: {},
      output: { format: "lines" },
      timeout_ms: 30_000,
      pluginDir: "",
      params: {},
    });
    expect(check.requires).toEqual([]);
    expect(check.cmd).toEqual([process.execPath, join(JIG_ROOT, "src/subtasks-check.ts"), "{cwd}", "/factory", "main", "build"]);
  });

  test("role settings override the swarm stage, and toolsets merge into its mcp allowlist", () => {
    const cfg = resolve({
      ...raw(
        {
          tools: ["kit"],
          prose: "stage.md",
          require: ["stage-req"],
          budget: { "stage-tool": 3 },
          max_rounds: 4,
          timeout_s: 100,
          mcp: { stage: ["s"] },
          permissions: { execute: { allow: ["ls"] } },
          options: { effort: "low" },
        },
        SW({
          dev: {
            prose: "role.md",
            require: ["role-req"],
            budget: { "role-tool": 2 },
            max_rounds: 7,
            timeout_s: 9,
            mcp: { shared: ["role-only"], role: ["r"] },
            allow_kinds: ["read", "edit", "execute"],
            permissions: { edit: { deny: ["secrets/**"] } },
            options: { effort: "high" },
          },
        }),
      ),
      toolsets: { kit: { shared: ["from-toolset"], role: ["r"], extra: ["e"] } },
    });
    const st = cfg.workflow.build as Parameters<typeof agentStage>[1];
    const a = agentStage(cfg, st, { id: "api", role: "dev", task: "Build", files: ["src/**"], model: "smart" }, []);
    expect(a).toMatchObject({
      swarm: undefined,
      harness: "fake",
      options: { effort: "high", model: "smart" },
      prose: "role.md",
      allow_kinds: ["read", "edit", "execute"],
      tools: [],
      mcp: { shared: ["role-only", "from-toolset"], role: ["r"], extra: ["e"] },
      permissions: { edit: { allow: ["src/**"], deny: ["secrets/**"] } },
      require: ["role-req"],
      budget: { "role-tool": 2 },
      max_rounds: 7,
      timeout_s: 9,
      next: undefined,
      max_visits: 1,
    });
  });

  test("a stage default is kept when a role sets nothing, including mcp and permissions", () => {
    const cfg = resolve(raw({ mcp: { stage: ["s"] }, require: ["stage-req"], max_rounds: 4, timeout_s: 100 }, SW({ dev: {} })));
    const st = cfg.workflow.build as Parameters<typeof agentStage>[1];
    const a = agentStage(cfg, st, { id: "solo", role: "dev", task: "Solo" }, []);
    expect(a.mcp).toEqual({ stage: ["s"] });
    expect(a.permissions).toEqual({});
    expect(a).toMatchObject({ require: ["stage-req"], max_rounds: 4, timeout_s: 100, tools: [] });
  });

  test("an agent's prompt names its part, its file scope and only the first line of each other part", () => {
    const cfg = resolve(raw({}, SW({ dev: {} })));
    const st = cfg.workflow.build as Parameters<typeof agentStage>[1];
    const sub = { id: "api", role: "dev", task: "Build the API", files: ["src/api/**", "src/api-test/**"] };
    const a = agentStage(cfg, st, sub, [sub, { id: "ui", role: "dev", task: "Build the UI\nnot this line" }, { id: "long", role: "dev", task: `${"z".repeat(200)}\nignored` }]);
    expect(a.prompt).toBe(
      [
        "Do your part.",
        "",
        "## Your part: subtask `api` (role dev)",
        "Build the API",
        "You may edit only: `src/api/**`, `src/api-test/**`.",
        "",
        "Other agents work on these at the same time, in separate copies; do not do their part:",
        "- `ui` (dev): Build the UI",
        `- \`long\` (dev): ${"z".repeat(160)}`,
      ].join("\n"),
    );
    expect(a.permissions).toEqual({ edit: { allow: sub.files, deny: [] } });
  });

  test("a lone agent has no file scope or other agents in its prompt", () => {
    const cfg = resolve(raw({}, SW({ dev: {} })));
    const st = cfg.workflow.build as Parameters<typeof agentStage>[1];
    const a = agentStage(cfg, st, { id: "solo", role: "dev", task: "Just this" }, []);
    expect(a.prompt).toBe("Do your part.\n\n## Your part: subtask `solo` (role dev)\nJust this");
    expect(a.permissions).toEqual({});
  });

  test("the handoff says which branches merged, conflicted or were left behind", () => {
    const agents = [
      { sub: { id: "api", role: "dev", task: "x" }, status: "pass", branch: "swarm/api" },
      { sub: { id: "ui", role: "dev", task: "y" }, status: "pass", branch: "swarm/ui" },
      { sub: { id: "qa", role: "qa", task: "z" }, status: "pass", branch: "swarm/qa" },
    ];
    expect(swarmHandoff("build", agents, ["api"], ["ui"])).toBe(
      [
        "## From the swarm (stage build)",
        "Agents worked in parallel; their branches were merged into this working tree:",
        "- `api` (dev): pass, merged",
        "- `ui` (dev): pass, NOT merged (conflict): branch `swarm/ui`",
        "- `qa` (qa): pass, not merged: branch `swarm/qa`",
      ].join("\n"),
    );
  });
});

// ---------- with scripted agents ----------
