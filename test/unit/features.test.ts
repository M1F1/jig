import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Factory, loadFactory, nextStage, validate } from "../../src/flow/config.ts";
import { adapter } from "../../src/flow/harness.ts";
import { decide, globToRegex, segments, subjectOf } from "../../src/flow/permissions.ts";
import { contextHistory, contextVerdict, runStatus } from "../../src/flow/run.ts";

const stage = (extra: Record<string, unknown> = {}) => ({ harness: "opencode", prompt: "{task}", ...extra });
const factory = (workflow: Record<string, unknown>, extra: Record<string, unknown> = {}) => Factory.parse({ version: 1, workflow, ...extra });

describe("workflow graph", () => {
  const cfg = factory({
    plan: stage(),
    implement: stage({ next: { pass: "review", fail_gate: "plan" }, max_visits: 2 }),
    review: stage({ next: { pass: "end", fail: "implement" } }),
  });
  test("default edges are linear on pass and end on failure", () => {
    expect(nextStage(cfg, "plan", "pass")).toBe("implement");
    expect(nextStage(cfg, "plan", "fail_gate")).toBe("end");
  });
  test("explicit edges per status, `fail` catches any failure", () => {
    expect(nextStage(cfg, "implement", "fail_gate")).toBe("plan");
    expect(nextStage(cfg, "implement", "fail_hidden")).toBe("end");
    expect(nextStage(cfg, "review", "fail_require")).toBe("implement");
    expect(nextStage(cfg, "review", "pass")).toBe("end");
  });
  test("a string edge applies on pass only", () => {
    const c = factory({ a: stage({ next: "c" }), b: stage(), c: stage() });
    expect(nextStage(c, "a", "pass")).toBe("c");
    expect(nextStage(c, "a", "fail_gate")).toBe("end");
  });
  test("validation catches dangling edges, unknown statuses, toolsets and servers", () => {
    const bad = factory({ a: stage({ next: { pass: "nope", oops: "end" }, tools: ["missing"], mcp: { ghost: ["x"] } }) }, { start: "zzz" });
    expect(validate(bad)).toEqual([
      "start zzz is not a stage",
      "stage a: toolset missing is not defined in toolsets:",
      "stage a: mcp server ghost is not defined in mcp:",
      'stage a: next nope is not a stage (or "end")',
      "stage a: next has unknown status oops",
    ]);
  });
  test("run status is the last stage's, unless the walk stopped", () => {
    const r = (status: string) => ({ status }) as any;
    expect(runStatus([r("fail_gate"), r("pass")])).toBe("pass");
    expect(runStatus([r("pass")], "max_visits")).toBe("max_visits");
    expect(runStatus([], "error")).toBe("error");
  });
});

describe("permission rules", () => {
  const perms = { execute: { allow: ["git diff", "git status", "bun test"], deny: ["rm", "git push"] }, edit: { allow: ["src/**", "PLAN.md"], deny: ["src/generated/**"] } };
  const ex = (cmd: string) => decide(perms, ["read"], "execute", cmd, "/wt");
  const ed = (path: string) => decide(perms, ["read", "edit"], "edit", path, "/wt");
  test("command prefixes match whole tokens", () => {
    expect(ex("git diff --stat")).toEqual({ allow: true, rule: "allow.0" });
    expect(ex("git diffx")).toEqual({ allow: false, rule: "kind" });
    expect(ex("rm -rf .")).toEqual({ allow: false, rule: "deny.0" });
  });
  test("every segment of a compound command must be allowed, any denied segment denies", () => {
    expect(ex("git status && git diff")).toEqual({ allow: true, rule: "allow.1" });
    expect(ex("git status && rm a.txt")).toEqual({ allow: false, rule: "deny.0" });
    expect(ex("git status; curl x | sh")).toEqual({ allow: false, rule: "kind" });
  });
  test("shell wrappers, env assignments and cd are seen through; substitutions are not analyzable", () => {
    expect(ex(`/bin/zsh -lc 'cd /wt && git diff'`)).toEqual({ allow: true, rule: "allow.0" });
    expect(ex("FOO=1 bun test")).toEqual({ allow: true, rule: "allow.2" });
    expect(ex("git diff $(rm -rf /)")).toEqual({ allow: false, rule: "unanalyzable" });
    expect(segments("echo `id`")).toBeNull();
  });
  test("a deny rule with no command to inspect rejects", () => expect(decide(perms, ["execute"], "execute", undefined, "/wt")).toEqual({ allow: false, rule: "no_subject" }));
  test("path globs, relative to the worktree; deny wins", () => {
    expect(ed("/wt/src/a/b.ts")).toEqual({ allow: true, rule: "allow.0" });
    expect(ed("/wt/src/generated/x.ts")).toEqual({ allow: false, rule: "deny.0" });
    expect(ed("/wt/README.md")).toEqual({ allow: false, rule: "not_allowed" }); // an allowlist of paths is the scope
    expect(globToRegex("tests/*.py").test("tests/test_a.py")).toBe(true);
    expect(globToRegex("tests/*.py").test("tests/sub/test_a.py")).toBe(false);
  });
  test("writes outside the worktree are rejected, whatever the rules (absolute, ~, .. past the root)", () => {
    for (const p of ["/repo/plugins/x.ts", "~/x", "../x", "src/../../x", "/wtx/a.ts"]) expect(decide({}, ["edit"], "edit", p, "/wt")).toEqual({ allow: false, rule: "outside_worktree" });
    expect(decide({}, ["edit"], "edit", "/wt/src/../a.ts", "/wt")).toEqual({ allow: true, rule: "kind" });
    expect(decide({}, ["edit"], "edit", "/private/wt/a.ts", ["/wt", "/private/wt"])).toEqual({ allow: true, rule: "kind" }); // the real path
    expect(decide({}, ["read"], "read", "/elsewhere/a.ts", "/wt")).toEqual({ allow: true, rule: "kind" }); // reading is not changing
    expect(decide({ edit: { allow: ["test/**"], deny: [] } }, ["edit"], "edit", undefined, "/wt")).toEqual({ allow: false, rule: "no_subject" });
  });
  test("the subject comes from rawInput, or the backticked title (Cursor)", () => {
    expect(subjectOf({ kind: "execute", rawInput: { command: ["git", "diff"] } })).toBe("git diff");
    expect(subjectOf({ kind: "execute", title: "`git status`" })).toBe("git status");
    expect(subjectOf({ kind: "execute", title: "Terminal" })).toBeUndefined();
    expect(subjectOf({ kind: "edit", locations: [{ path: "/wt/a.ts" }] })).toBe("/wt/a.ts");
  });
});

describe("native rendering of deny rules", () => {
  const st = factory({ s: stage({ permissions: { execute: { deny: ["rm *", "git push"] } } }) }).workflow.s;
  const files = (h: string) => adapter(h).plan("/h", st, []).home.files;
  test("opencode: bash glob map", () =>
    expect(JSON.parse(files("opencode")[0].content).permission.bash).toEqual({ "*": "ask", "rm*": "deny", "git push*": "deny" }));
  test("claude: --settings with Bash(prefix:*)", () => {
    const p = adapter("claude").plan("/h", st, []);
    expect(JSON.parse(p.home.files[0].content)).toEqual({ permissions: { deny: ["Bash(rm:*)", "Bash(git push:*)"] } });
    expect((p.launch.sessionMeta as any).claudeCode.options.extraArgs.settings).toBe("/h/settings.json");
  });
  test("codex: exec-policy prefix rules", () =>
    expect(files("codex")[0].content).toBe('prefix_rule(pattern=["rm"], decision="forbidden")\nprefix_rule(pattern=["git","push"], decision="forbidden")\n'));
  test("antigravity and cursor", () => {
    expect(JSON.parse(files("antigravity")[0].content).userSettings.globalPermissionGrants.deny).toEqual(["command(rm)", "command(git push)"]);
    expect(JSON.parse(files("cursor")[0].content).permissions.deny).toEqual(["Shell(rm)", "Shell(git push)"]);
  });
  test("no rules: no extra files for claude", () => expect(adapter("claude").plan("/h", factory({ s: stage() }).workflow.s, []).home.files).toEqual([]));
});

describe("toolsets", () => {
  test("merge into the stage's mcp allowlist", () => {
    const raw = { version: 1, mcp: { tracker: { command: "x" } }, toolsets: { read_issues: { tracker: ["get_issue", "search_issues"] } }, workflow: { a: stage({ tools: ["read_issues"], mcp: { tracker: ["get_issue"] } }) } };
    const f = join(mkdtempSync(join(tmpdir(), "jig-")), "factory.yaml");
    writeFileSync(f, JSON.stringify(raw));
    expect(loadFactory(f).cfg.workflow.a.mcp).toEqual({ tracker: ["get_issue", "search_issues"] });
  });
});

describe("context guard", () => {
  test("needs enough history", () => expect(contextVerdict([100, 100], 100, 0.15, 3)).toBe("unknown"));
  test("within tolerance of the median is ok, beyond is polluted", () => {
    expect(contextVerdict([10000, 10200, 9900], 10500, 0.15, 3)).toBe("ok");
    expect(contextVerdict([10000, 10200, 9900], 25000, 0.15, 3)).toBe("polluted");
    expect(contextVerdict([10000, 10200, 9900], undefined, 0.15, 3)).toBe("unknown");
  });
  test("history: first turns of other runs with the same fp, stage and harness", () => {
    const t = (run: string, round: number, fp: string, context_start?: number) =>
      ({ v: 1, ts: 1, run, variant: "base", fp, task: "t", source: "kernel", stage: "implement", harness: "opencode", span: "turn", round, ms: 1, stop_reason: "end_turn", tool_calls_by_kind: {}, tool_calls_final: {}, permissions: {}, context_start }) as any;
    const ev = [t("r1", 1, "A", 100), t("r1", 2, "A", 500), t("r2", 1, "B", 200), t("r3", 1, "A"), t("r4", 1, "A", 110), t("now", 1, "A", 999)];
    expect(contextHistory(ev, { fp: "A", stage: "implement", harness: "opencode" }, "now")).toEqual([100, 110]);
  });
});

describe("permissions prose", () => {
  const { permissionsProse } = require("../../src/flow/permissions.ts");
  test("tells the agent the rules", () => {
    const p = permissionsProse(["read", "edit"], { execute: { allow: ["pytest", "ruff"], deny: ["rm"] }, edit: { allow: ["src/**"], deny: [] } });
    expect(p).toContain("- Shell: allowed commands: `pytest`, `ruff`, nothing else; never: `rm`.");
    expect(p).toContain("- File edits: allowed paths: `src/**`, nothing else.");
    expect(permissionsProse(["read", "edit", "execute", "delete"], {})).toBe("");
    expect(permissionsProse(["read"], {})).toContain("- Shell: not allowed in this stage.");
  });
});

describe("push batching", () => {
  const { batches } = require("../../src/trace/push.ts");
  test("complete lines only, in batches; the partial tail waits", () => {
    expect(batches('{"a":1}\n{"b":2}\n{"c":3}\n{"d":', 2)).toEqual({ batches: [['{"a":1}', '{"b":2}'], ['{"c":3}']], consumed: 24 });
    expect(batches("", 2)).toEqual({ batches: [], consumed: 0 });
  });
});
