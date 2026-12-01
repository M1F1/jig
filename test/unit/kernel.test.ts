import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { loadFactory } from "../../src/flow/config.ts";
import type { Check, CheckResult } from "../../src/flow/plugins.ts";
import { loadPlugins } from "../../src/flow/plugins.ts";
import { adapter } from "../../src/flow/harness.ts";
import { decidePermission, diffStats, evaluateGates, finalStatus, fingerprint, isHarnessFailure, summarizeTurn, toEvents } from "../../src/flow/run.ts";
import { TelemetryEvent } from "@jig/contracts/telemetry.ts";
import { expandArgs, satisfies } from "@jig/contracts/util.ts";

const DEMO = join(import.meta.dir, "../../examples/demo/factory.yaml");
const check = (over: Partial<Check> = {}): Check => ({
  slot: "deterministic.types", plugin: "tsc", role: "block", visibility: "gate", renderer: "top_n",
  cmd: [], env: {}, output: { format: "tsc" }, timeout_ms: 1000, pluginDir: "", params: {}, requires: [], ...over,
});
const res = (status: CheckResult["status"], findings = 0): CheckResult => ({ status, findings, ms: 1, lines: ["x"], output: "x", metrics: {} });

describe("config", () => {
  test("demo factory parses and variants override by dotted path", () => {
    const base = loadFactory(DEMO);
    const off = loadFactory(DEMO, "banned_ablation/off");
    const claude = loadFactory(DEMO, "harness/claude");
    expect(base.cfg.slots.deterministic.banned.plugin).toBe("banned-patterns");
    expect(off.cfg.slots.deterministic.banned.plugin).toBe("identity");
    expect(claude.cfg.workflow.implement.harness).toBe("claude");
    expect(claude.cfg.workflow.implement.options).toEqual({ model: "haiku", effort: "low" });
    expect(base.cfg.workflow.implement.harness).toBe("opencode"); // overrides are not shared
  });
  test("fingerprint is stable and changes with the config", () => {
    const a = loadFactory(DEMO);
    const p = loadPlugins(a.cfg, a.dir);
    expect(fingerprint(a, p)).toBe(fingerprint(loadFactory(DEMO), p));
    expect(fingerprint(a, p)).not.toBe(fingerprint(loadFactory(DEMO, "banned_ablation/off"), p));
  });
  test("unknown variant fails", () => expect(() => loadFactory(DEMO, "harness/nope")).toThrow());
});

describe("gates", () => {
  test("blocking failure retries with feedback, then fails at max_rounds", () => {
    const r = [{ c: check(), r: res("fail", 2) }];
    expect(evaluateGates(r, 1, 3, false)).toMatchObject({ next: "retry", status: "fail_gate" });
    expect(evaluateGates(r, 3, 3, false)).toEqual({ next: "done", status: "fail_gate" });
  });
  test("shadow never blocks or gives feedback; warn gets one round", () => {
    expect(evaluateGates([{ c: check({ role: "shadow" }), r: res("fail") }], 1, 3, false)).toEqual({ next: "done", status: "pass" });
    expect(evaluateGates([{ c: check({ role: "warn" }), r: res("fail") }], 1, 3, false)).toMatchObject({ next: "retry", status: "pass" });
    expect(evaluateGates([{ c: check({ role: "warn" }), r: res("fail") }], 2, 3, true)).toEqual({ next: "done", status: "pass" });
  });
  test("a blocking check that cannot run stops the stage", () =>
    expect(evaluateGates([{ c: check(), r: res("error") }], 1, 3, false)).toEqual({ next: "done", status: "gate_error" }));
  test("hidden and require decide the final status", () => {
    const hidden = [{ c: check({ visibility: "hidden" }), r: res("fail") }];
    expect(finalStatus("pass", hidden, [], new Set())).toBe("fail_hidden");
    expect(finalStatus("pass", [], ["tracker__get_issue"], new Set())).toBe("fail_require");
    expect(finalStatus("pass", [], ["tracker__get_issue"], new Set(["tracker__get_issue"]))).toBe("pass");
    expect(finalStatus("fail_gate", hidden, [], new Set())).toBe("fail_gate");
  });
});

describe("permissions", () => {
  const opts = [{ kind: "allow_once", optionId: "a" }, { kind: "reject_once", optionId: "r" }];
  test("allowed kind is allowed, others rejected", () => {
    expect(decidePermission({ allow_kinds: ["read", "edit"], permissions: {} }, [], { toolCall: { kind: "edit" }, options: opts }, "/wt")).toEqual({ key: "edit:allow", outcome: { outcome: "selected", optionId: "a" } });
    expect(decidePermission({ allow_kinds: ["read"], permissions: {} }, [], { toolCall: { kind: "execute" }, options: opts }, "/wt").key).toBe("execute:reject");
  });
  test("calls to jig proxy tools are allowed regardless of kind", () =>
    expect(decidePermission({ allow_kinds: ["read"], permissions: {} }, ["tracker__get_issue"], { toolCall: { kind: "execute", title: "mcp__jig__tracker__get_issue" }, options: opts }, "/wt").key).toBe("jig:allow"));
  test("Codex MCP approvals require a matching call ID, jig server and exact exposed tool", () => {
    const st = { allow_kinds: ["execute" as const], permissions: {} };
    const normalize = adapter("codex").mcpApproval!;
    const start = { sessionUpdate: "tool_call", toolCallId: "exec-1", _meta: { is_mcp_tool_call: true }, rawInput: { server: "jig", tool: "review__verdict" } };
    const call = normalize.callOf(start)!;
    const approval = { toolCall: { kind: "execute", toolCallId: call.id }, _meta: { is_mcp_tool_approval: true }, options: opts };
    expect(normalize.isApproval(approval)).toBe(true);
    expect(normalize.callOf({ ...start, _meta: {} })).toBeUndefined();
    const key = (mcp: { call?: typeof call }, tool = "review__verdict") => decidePermission(st, [tool], approval, "/wt", mcp).key;
    expect(key({ call })).toBe("jig:allow");
    expect(key({})).toBe("execute:reject");
    expect(key({ call: { ...call, id: "exec-2" } })).toBe("execute:reject");
    expect(key({ call: { ...call, server: "other" } })).toBe("execute:reject");
    expect(key({ call }, "review__verdict_extra")).toBe("execute:reject");
  });
  test("a proxy tool name inside a shell command or argument does not grant permission", () => {
    const st = { allow_kinds: ["read" as const], permissions: {} };
    const toolCall = { kind: "execute", title: "mcp__jig__review__verdict", rawInput: { command: "printf mcp__jig__review__verdict" } };
    expect(decidePermission(st, ["review__verdict"], { toolCall, options: opts }, "/wt").key).toBe("execute:reject");
  });
  test("rules refine kinds and only the rule id is recorded", () => {
    const st = { allow_kinds: ["read" as const], permissions: { execute: { allow: ["git diff"], deny: ["rm"] } } };
    const k = (command: string) => decidePermission(st, [], { toolCall: { kind: "execute", rawInput: { command } }, options: opts }, "/wt").key;
    expect(k("git diff --stat")).toBe("execute:allow:allow.0");
    expect(k("rm -rf src")).toBe("execute:reject:deny.0");
    expect(k("ls")).toBe("execute:reject");
  });
});

describe("turn summary", () => {
  test("reduces the event log", () => {
    const ev = [
      ...toEvents({ sessionUpdate: "tool_call", toolCallId: "1", kind: "read", status: "pending" }),
      ...toEvents({ sessionUpdate: "tool_call_update", toolCallId: "1", status: "completed" }),
      ...toEvents({ sessionUpdate: "tool_call", toolCallId: "2", kind: "edit" }),
      ...toEvents({ sessionUpdate: "tool_call_update", toolCallId: "2", status: "failed" }),
      ...toEvents({ sessionUpdate: "usage_update", used: 100, size: 1000, cost: { amount: 0.01, currency: "USD" } }),
      ...toEvents({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "secret" } }),
      { t: "permission" as const, key: "edit:allow" },
    ];
    expect(summarizeTurn(ev)).toEqual({
      start: 100, kinds: { read: 1, edit: 1 }, final: { "read:completed": 1, "edit:failed": 1 }, permissions: { "edit:allow": 1 }, used: 100, size: 1000, cost: 10000,
    });
  });
});

describe("harness adapters", () => {
  const stage = loadFactory(DEMO, "harness/cursor").cfg.workflow.implement;
  test("cursor: hermetic config dir, kernel decides every permission, project config ignored", () => {
    const { launch, home } = adapter("cursor").plan("/h", stage, []);
    expect(launch.args).toEqual(["--disable-project-configs", "acp"]);
    expect(launch.env).toEqual({ CURSOR_CONFIG_DIR: "/h/cursor" });
    expect(launch.modeId).toBe("agent");
    expect(JSON.parse(home.files[0].content).permissions).toEqual({ allow: [], deny: [] });
  });
  test("a harness failure in the reply text becomes a status, not a gate failure", () => {
    const cls = adapter("cursor").replyStatus!;
    expect(cls("\n\nUpgrade your plan to continue")).toBe("harness_quota");
    expect(cls("Fixed the type error in src/index.ts.")).toBeUndefined();
    expect(isHarnessFailure("harness_quota")).toBe(true);
    expect(isHarnessFailure("fail_gate")).toBe(false);
  });
  test("reply text stays out of turn statistics", () =>
    expect(summarizeTurn(toEvents({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "secret" } }))).toEqual({ start: undefined, kinds: {}, final: {}, permissions: {}, used: undefined, size: undefined, cost: undefined }));
});

describe("telemetry schema", () => {
  const base = { v: 1, ts: 1, run: "r1", variant: "base", fp: "abc", task: "ENG-1", source: "kernel", stage: "implement", harness: "opencode" };
  test("accepts numbers and identifiers", () =>
    expect(TelemetryEvent.safeParse({ ...base, span: "gate", slot: "deterministic.types", plugin: "tsc", role: "block", visibility: "gate", round: 1, status: "fail", findings: 2, ms: 10 }).success).toBe(true));
  test("rejects anything that looks like content", () => {
    const gate = { ...base, span: "gate", plugin: "tsc", role: "block", visibility: "gate", round: 1, status: "fail", findings: 2, ms: 10 };
    expect(TelemetryEvent.safeParse({ ...gate, slot: "src/index.ts" }).success).toBe(false); // path
    expect(TelemetryEvent.safeParse({ ...gate, slot: "error TS2345: Argument" }).success).toBe(false); // compiler output
    expect(TelemetryEvent.safeParse({ ...gate, slot: "deterministic.types", message: "x" }).success).toBe(false); // unknown field
  });
});

describe("util", () => {
  test("version ranges", () => {
    expect(satisfies("Version 5.9.3", ">=5")).toBe(true);
    expect(satisfies("9.12.0", ">=9 <10")).toBe(true);
    expect(satisfies("10.0.0", ">=9 <10")).toBe(false);
    expect(satisfies("2.4.2", "=2.4.2")).toBe(true);
  });
  test("array params expand into several arguments", () =>
    expect(expandArgs(["{params.cmd}"], { params: { cmd: ["test", "-s", "{cwd}/PLAN.md"] }, cwd: "/w" })).toEqual(["test", "-s", "/w/PLAN.md"]));
  test("diff stats", () => expect(diffStats("1\t2\tsrc/a.ts\n3\t0\tb.ts")).toEqual({ files: 2, added: 4, deleted: 2 }));
});
