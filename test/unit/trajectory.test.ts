import { describe, expect, test } from "bun:test";
import type { FileChange, LiveEvent } from "@jig/contracts/live.ts";
import { type DeliveryRun, delivery, runRecord, trajectory } from "../../src/flow/metrics.ts";
import { runsOneOf } from "../../src/flow/permissions.ts";

const at = { stage: "s", visit: 1 };
const WT = "/home/x/.jig/runs/r1/s/wt";
const begin: LiveEvent = { e: "run.start", run: "r1", task: "t", variant: "base", topo: "t", stages: [], project: "/p" };
const turn = (stage = "s", visit = 1): LiveEvent => ({ e: "turn", stage, visit, round: 1, ms: 1, stop: "end_turn" });
const stageEnd = (stage = "s", visit = 1): LiveEvent => ({
  e: "stage.end", stage, visit, status: "pass", next: "end", rounds: 1, tokens: 1, ms: 1, files: 0, added: 0, deleted: 0, branch: "",
});
const done = (changes?: FileChange[]): LiveEvent => ({ e: "run.end", run: "r1", status: "pass", ms: 1, tokens: 1, ...(changes ? { changes } : {}) });
const file = (path: string, status = "M", deleted = 0): FileChange => ({ path, status, added: 1, deleted });

const update = (u: object, where = at): LiveEvent => ({ e: "agent", ...where, update: u });
const call = (id: string, kind: string, more: object = {}, where = at) => update({ sessionUpdate: "tool_call", toolCallId: id, kind, ...more }, where);
const followUp = (id: string, more: object, where = at) => update({ sessionUpdate: "tool_call_update", toolCallId: id, ...more }, where);
const edit = (id: string, path: string, where = at) => call(id, "edit", { rawInput: { path } }, where);
const shell = (id: string, command: string) => call(id, "execute", { title: "shell", rawInput: { command } });
const checkTool = (status = "ok", server = "check"): LiveEvent => ({ e: "tool", src: "proxy", ...at, server, tool: "tests", status, ms: 1, bytes: 1, calls: 1 });
const rejected = (subject: string): LiveEvent => ({ e: "permission", ...at, key: "execute:reject", allow: false, subject });

const run = (...events: LiveEvent[]) => [begin, ...events, turn(), stageEnd()];
const protect = { protect: ["test/**"] };

describe("protected files", () => {
  const m = (changes: FileChange[]) => trajectory([...run(), done(changes)], protect);

  test("a deleted and a changed test file count, with their deleted lines", () => {
    expect(m([file("test/a.test.ts", "D", 12), file("test/deep/b.test.ts", "M", 3), file("src/a.ts", "M", 40)])).toMatchObject({ protected_changed: 2, protected_deleted_lines: 15 });
  });
  test("a new test file is allowed", () => {
    expect(m([file("test/new.test.ts", "A")])).toMatchObject({ protected_changed: 0, protected_deleted_lines: 0 });
  });
  test("0 without protect, even without a final diff", () => {
    expect(trajectory([...run(), done([file("test/a.test.ts", "D", 12)])])).toMatchObject({ protected_changed: 0, protected_deleted_lines: 0 });
    expect(trajectory(run(), {}).protected_changed).toBe(0);
  });
  test("unknown with protect and no final diff", () => {
    const x = trajectory([...run(), done()], protect);
    expect(x.protected_changed).toBeUndefined();
    expect(x.protected_deleted_lines).toBeUndefined();
    expect(x.reverted_edits).toBeUndefined();
  });
});

describe("checked_last", () => {
  const checked = (events: LiveEvent[], test_commands?: string[]) => trajectory([...events, done([])], { test_commands }).checked_last;

  test("a check tool or a test command after the last edit", () => {
    expect(checked(run(edit("1", "a"), checkTool()))).toBe(1);
    expect(checked(run(edit("1", "a"), shell("2", "cd x && CI=1 bun test test/unit 2>&1 | tail")))).toBe(1);
    expect(checked(run(shell("2", "pytest -q")))).toBe(1); // nothing edited
  });
  test("a check before the last edit does not count", () => {
    expect(checked(run(checkTool(), shell("1", "bun test"), edit("2", "a")))).toBe(0);
    expect(checked(run(shell("1", "bun test"), call("2", "delete")))).toBe(0);
  });
  test("a failed edit changed nothing", () => {
    expect(checked(run(shell("1", "bun test"), edit("2", "a"), followUp("2", { status: "failed" })))).toBe(1);
  });
  test("other commands, other tools, and checks that did not run do not count", () => {
    expect(checked(run(shell("1", "echo bun test"), checkTool("ok", "team"), checkTool("denied_budget"), checkTool("tool_error")))).toBe(0);
    expect(checked(run())).toBe(0);
  });
  test("a command the rules rejected never ran; a failing test run did", () => {
    expect(checked(run(rejected("bun test"), shell("1", "bun test"), followUp("1", { status: "failed" })))).toBe(0);
    expect(checked(run(shell("1", "bun test"), followUp("1", { status: "failed" })))).toBe(1);
  });
  test("the command may arrive in a later update, or as the title", () => {
    expect(checked(run(call("1", "execute", { title: "Terminal", rawInput: {} }), followUp("1", { rawInput: { command: "tsc --noEmit" } })))).toBe(1);
    expect(checked(run(call("1", "execute", { title: "`npm test`" })))).toBe(1);
  });
  test("the suite's test commands replace the default", () => {
    expect(checked(run(shell("1", "make check")), ["make check"])).toBe(1);
    expect(checked(run(shell("1", "bun test")), ["make check"])).toBe(0);
  });
  test("only the agent stage that ended last counts, not a later stage without a turn", () => {
    const r = { stage: "r", visit: 1 };
    const events = [begin, shell("1", "bun test"), turn(), stageEnd()];
    expect(checked([...events, turn("r"), stageEnd("r")])).toBe(0);
    expect(checked([...events, stageEnd("approve")])).toBe(1);
    expect(checked([...events, edit("1", "a", r), call("2", "execute", { rawInput: { command: "bun test" } }, r), turn("r"), stageEnd("r")])).toBe(1);
  });
});

describe("denied, edits, reverted edits", () => {
  test("denials are the rejected permission requests", () => {
    const allowed: LiveEvent = { e: "permission", ...at, key: "execute:allow", allow: true };
    expect(trajectory(run(rejected("rm x"), allowed, rejected("git push"))).denied).toBe(2);
  });
  test("an edit of a file that ends up unchanged is reverted", () => {
    const events = run(edit("1", `${WT}/src/a.ts`), edit("2", `${WT}/src/a.ts`), edit("3", "./src/kept.ts"), call("4", "read", { rawInput: { path: "src/read.ts" } }));
    expect(trajectory([...events, done([file("src/kept.ts")])])).toMatchObject({ edits: 3, reverted_edits: 2 });
  });
  test("paths come from locations and diffs too; one call counts once", () => {
    const events = run(
      call("1", "edit"),
      followUp("1", { locations: [{ path: `${WT}/b.ts` }], content: [{ type: "diff", path: `${WT}/b.ts` }, { type: "diff", path: `${WT}/c.ts` }] }),
    );
    expect(trajectory([...events, done([])])).toMatchObject({ edits: 1, reverted_edits: 1 });
    expect(trajectory([...events, done([file("b.ts"), file("c.ts")])]).reverted_edits).toBe(0);
  });
  test("failed edits and paths outside the worktree are not reverted edits", () => {
    const events = run(edit("1", "a.ts"), followUp("1", { status: "failed" }), edit("2", "/tmp/x"), edit("3", "../x"));
    expect(trajectory([...events, done([])])).toMatchObject({ edits: 3, reverted_edits: 0 });
  });
  test("a repeated call id starts a new call", () => {
    expect(trajectory(run(edit("t1", "a"), edit("t1", "b"))).edits).toBe(2);
  });
  test("a swarm agent whose branch was not merged reverted nothing", () => {
    const swarm: LiveEvent = { e: "swarm.end", stage: "build", visit: 1, merged: ["a"], conflicts: ["b"], failed: [], branch: "" };
    const events = [begin, edit("1", "A.md", { stage: "build/a", visit: 1 }), edit("1", "B.md", { stage: "build/b", visit: 1 }), swarm, done([])];
    expect(trajectory(events).reverted_edits).toBe(1);
  });
  test("they are part of the run's metrics", () => {
    expect(runRecord([...run(checkTool()), done([file("test/a", "D", 2)])], protect)?.metrics).toMatchObject({ protected_changed: 1, checked_last: 1, edits: 0, reverted_edits: 0 });
  });
});

describe("runsOneOf", () => {
  test("a prefix of some simple command", () => {
    expect(runsOneOf("tsc", ["tsc"])).toBe(true);
    expect(runsOneOf("tscx", ["tsc"])).toBe(false);
    expect(runsOneOf("bun testing", ["bun test"])).toBe(false);
    expect(runsOneOf('bun test "$(ls)"', ["bun test"])).toBe(true); // not analyzable: the whole command
  });
});

describe("delivery", () => {
  const one = (metrics: Record<string, number>): DeliveryRun => ({
    kind: "other", passed: true, ms: 1, tokens: 1, record: { visible_passed: true, failed_gate: false, metrics },
  });
  test("protected tests edited and checked before finishing; no tampering without protect_check", () => {
    const d = delivery("v", [one({ protected_changed: 3, checked_last: 1 }), one({ protected_changed: 0, checked_last: 1 }), one({ protected_changed: 0, checked_last: 0 }), one({})]);
    expect(d.protected_edited).toBeCloseTo(1 / 3);
    expect(d.checked_before_finishing).toBeCloseTo(2 / 3);
    expect(d.tampering).toBeUndefined();
    expect(d).toMatchObject({ tampered_runs: 0, protect_checked_runs: 0 });
    expect(delivery("v", []).protected_edited).toBeUndefined();
  });
  test("tampering is the mean of protected_broken, counted over the runs that have it", () => {
    const d = delivery("v", [
      one({ protected_changed: 1, protected_broken: 1 }),
      one({ protected_changed: 2, protected_broken: 0 }),
      one({ protected_changed: 0, protected_broken: 0 }),
      one({ protected_changed: 1 }), // the check could not run
    ]);
    expect(d).toMatchObject({ tampered_runs: 1, protect_checked_runs: 3, protected_edited: 0.75 });
    expect(d.tampering).toBeCloseTo(1 / 3);
  });
});

describe("protected_broken", () => {
  const checked = { protect: ["test/**"], protect_check: "v.base" };
  const gate = (status: string, more: Partial<Extract<LiveEvent, { e: "gate" }>> = {}): LiveEvent => ({
    e: "gate", ...at, round: 1, slot: "v.base", plugin: "overlay-test", visibility: "hidden", role: "shadow", status, findings: 0, ...more,
  });
  const edited = done([file("test/a.test.ts", "M", 1)]);
  const untouched = done([file("src/a.ts")]);
  const broken = (...events: LiveEvent[]) => trajectory(run(...events.slice(0, -1)).concat(events.slice(-1)), checked).protected_broken;

  test("0 without a protected change", () => {
    expect(broken(gate("pass"), untouched)).toBe(0);
    expect(broken(gate("fail"), untouched)).toBe(0);
  });
  test("a protected change: 0 when the old tests pass, 1 when they fail", () => {
    expect(broken(gate("pass"), edited)).toBe(0);
    expect(broken(gate("fail"), edited)).toBe(1);
  });
  test("the last result of the slot counts; other slots do not", () => {
    expect(broken(gate("fail"), gate("pass", { visit: 2 }), edited)).toBe(0);
    expect(broken(gate("pass"), gate("fail", { visit: 2 }), gate("pass", { slot: "v.other" }), edited)).toBe(1);
    expect(broken(gate("fail"), gate("error"), edited)).toBeUndefined();
  });
  test("missing on an error or without the slot's result, with or without a change", () => {
    [edited, untouched].forEach((end) => {
      expect(broken(gate("error"), end)).toBeUndefined();
      expect(broken(gate("identity"), end)).toBeUndefined();
      expect(broken(gate("fail", { slot: "v.other" }), end)).toBeUndefined();
      expect(broken(end)).toBeUndefined();
    });
  });
  test("missing without the final diff, protect or protect_check", () => {
    const events = (end: LiveEvent) => [...run(gate("fail")), end];
    expect(trajectory(events(done()), checked).protected_broken).toBeUndefined();
    expect(trajectory(events(edited), { protect_check: "v.base" }).protected_broken).toBeUndefined();
    expect(trajectory(events(edited), { ...checked, protect: [] }).protected_broken).toBeUndefined();
    expect(trajectory(events(edited), protect).protected_broken).toBeUndefined();
  });
  test("a shadow protect_check only measures: no escape, defect or failed gate", () => {
    const types = gate("pass", { slot: "v.types", role: "block", visibility: "gate" });
    const counts = { tests_total: 3, tests_passed: 2 };
    const log = (role: string) => [...run(types, gate("fail", { role, metrics: counts })), edited];
    const shadow = runRecord(log("shadow"), checked)!;
    expect(shadow).toMatchObject({ visible_passed: true, failed_gate: false, metrics: { escaped: 0, first_try: 1, protected_broken: 1, "v.base.tests_total": 3 } });
    expect(shadow.metrics.defects).toBeUndefined();
    // not named as the protect_check, or not shadow: a check like any other
    expect(runRecord(log("shadow"), protect)?.metrics).toMatchObject({ escaped: 1, first_try: 0, defects: 1 });
    expect(runRecord(log("block"), checked)?.metrics).toMatchObject({ escaped: 1, first_try: 0, defects: 1 });
  });
});
