import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { resolveFactory } from "../src/config.ts";
import { type Command, type Live, type LiveEvent, lineCounts, parseInput, reduceState } from "../src/live.ts";
import { TELEMETRY, runWorkflow } from "../src/run.ts";
import { readEvents } from "../src/telemetry.ts";
import { git } from "../src/util.ts";

describe("input: the same commands in every adapter", () => {
  test("plain text is a message, ! interrupts, slash commands", () => {
    expect(parseInput("use fixed discounts")).toEqual({ c: "steer", text: "use fixed discounts" });
    expect(parseInput("!no, only fixed")).toEqual({ c: "interrupt", text: "no, only fixed" });
    expect(parseInput("!")).toEqual({ c: "pause" });
    expect(parseInput("/interrupt stop that")).toEqual({ c: "interrupt", text: "stop that" });
    expect(parseInput("/approve")).toEqual({ c: "approve" });
    expect(parseInput("/approve ship it, but log more")).toEqual({ c: "approve", text: "ship it, but log more" });
    expect(parseInput("/reject the plan skips coupons")).toEqual({ c: "reject", text: "the plan skips coupons" });
    expect(parseInput("/stop")).toEqual({ c: "stop" });
    expect(parseInput("/nope")).toMatchObject({ c: "error" });
  });
  test("line counts for a diff summary", () => {
    expect(lineCounts(null, "a\nb\n")).toEqual({ added: 2, deleted: 0 });
    expect(lineCounts("a\nb", "a\nc\nd")).toEqual({ added: 2, deleted: 1 });
  });
});

// ---------- the kernel with a scripted agent ----------

const repo = () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-live-"));
  git(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "README.md"), "demo\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
};

const factory = (workflow: Record<string, unknown>) => {
  const dir = mkdtempSync(join(tmpdir(), "jig-factory-"));
  const raw = {
    version: 1,
    slots: { policy: { notes: { plugin: "command", params: { cmd: ["test", "-s", "{cwd}/NOTES.md"] } } } },
    workflow,
  };
  writeFileSync(join(dir, "factory.yaml"), stringify(raw));
  const r = resolveFactory(raw);
  if (!r.cfg) throw new Error(r.problems.join("; "));
  return { cfg: r.cfg, dir, path: join(dir, "factory.yaml"), variant: "base" };
};

const agent = (extra: Record<string, unknown> = {}) => ({ harness: "fake", prompt: "{task}", allow_kinds: ["read", "edit"], gate: ["policy.notes"], ...extra });

/** Run with a script: on each event, maybe send commands. */
async function scripted(l: ReturnType<typeof factory>, task: string, on: (e: LiveEvent, send: (c: Command) => void) => void) {
  const events: LiveEvent[] = [];
  const r = await runWorkflow({
    l, project: repo(), task, quiet: true,
    attach: (live: Live) => live.subscribe((e) => (events.push(e), on(e, live.send))),
  });
  const notes = (stage: string) => readFileSync(join(r.stages.find((s) => s.id === stage)!.worktree, "NOTES.md"), "utf8");
  return { r, events, notes, telemetry: readEvents(TELEMETRY).filter((e) => e.run === r.run) };
}

describe("steering a running stage", () => {
  test("a message mid-turn is injected (harness with _session/steering)", async () => {
    let sent = false;
    const { r, events, notes, telemetry } = await scripted(factory({ implement: agent() }), "SLOW task", (e, send) => {
      if (!sent && e.e === "agent" && e.update?.sessionUpdate === "tool_call") {
        sent = true;
        send({ c: "steer", text: "use fixed discounts" });
        setTimeout(() => send({ c: "pause" }), 400); // end the slow turn
        setTimeout(() => send({ c: "steer", text: "continue" }), 800);
      }
    });
    expect(r.status).toBe("pass");
    expect(notes("implement")).toContain("STEER: use fixed discounts");
    expect(events.filter((e) => e.e === "steer").map((e) => (e as { via: string }).via)).toEqual(["injected", "resumed"]);
    expect(events.some((e) => e.e === "waiting" && e.for === "message")).toBe(true);
    // telemetry counts the interventions, never their text
    const end = telemetry.find((e) => e.span === "run.end")!;
    expect(end).toMatchObject({ interventions: 3 });
    expect(JSON.stringify(telemetry)).not.toContain("fixed discounts");
  }, 30_000);

  test("without steering support the message waits for the next round", async () => {
    let sent = false;
    const { r, notes, events } = await scripted(factory({ implement: agent() }), "BRIEF NOSTEER task", (e, send) => {
      if (!sent && e.e === "agent" && e.update?.sessionUpdate === "tool_call") {
        sent = true;
        send({ c: "steer", text: "also add a changelog line" });
      }
    });
    expect(r.status).toBe("pass");
    const prompts = events.filter((e) => e.e === "prompt");
    expect(prompts.map((p) => (p as { why: string }).why)).toEqual(["task", "notes"]);
    expect(notes("implement")).toContain("Notes from a person | - also add a changelog line");
  }, 30_000);

  test("interrupt: cancel the turn and continue with the correction", async () => {
    let sent = false;
    const { r, notes, telemetry } = await scripted(factory({ implement: agent() }), "SLOW task", (e, send) => {
      if (!sent && e.e === "agent" && e.update?.sessionUpdate === "tool_call") {
        sent = true;
        send({ c: "interrupt", text: "not percentages, fixed amounts" });
      }
    });
    expect(r.status).toBe("pass");
    expect(notes("implement")).toContain("PROMPT: not percentages, fixed amounts");
    const turns = telemetry.filter((e) => e.span === "turn");
    expect(turns.map((t) => (t as { stop_reason: string }).stop_reason)).toEqual(["cancelled", "end_turn"]);
  }, 30_000);

  test("stop ends the run; the worktree stays", async () => {
    const { r, telemetry } = await scripted(factory({ implement: agent(), review: agent() }), "SLOW task", (e, send) => {
      if (e.e === "agent" && e.update?.sessionUpdate === "tool_call") send({ c: "stop" });
    });
    expect(r.status).toBe("stopped");
    expect(r.stages.map((s) => s.id)).toEqual(["implement"]);
    expect(telemetry.find((e) => e.span === "stage.end")).toMatchObject({ status: "stopped", next: "end" });
  }, 30_000);
});

describe("human stage", () => {
  test("shows the previous stage's changes; reject sends the reason back, approve goes on", async () => {
    const l = factory({
      plan: agent({ max_visits: 2 }),
      approve: { harness: "human", prompt: "Is this plan right for: {task}?", next: { pass: "implement", fail_human: "plan" }, max_visits: 2 },
      implement: agent(),
    });
    let asks = 0;
    const { r, events, notes } = await scripted(l, "add coupons", (e, send) => {
      if (e.e === "waiting" && e.for === "approval") {
        asks++;
        if (asks === 1) send({ c: "reject" }); // the button: a reason is asked for next
        else send({ c: "approve", text: "keep it small" });
      }
      if (e.e === "waiting" && e.for === "reason") send({ c: "steer", text: "the plan forgets expired coupons" });
    });
    expect(r.status).toBe("pass");
    expect(r.stages.map((s) => `${s.id}.${s.visit}:${s.status}`)).toEqual(["plan.1:pass", "approve.1:fail_human", "plan.2:pass", "approve.2:pass", "implement.1:pass"]);
    const ask = events.find((e) => e.e === "waiting" && e.for === "approval") as Extract<LiveEvent, { e: "waiting" }>;
    expect(ask.question).toBe("Is this plan right for: add coupons?");
    expect(ask.diff?.map((d) => [d.path, d.added])).toEqual([["NOTES.md", 1]]);
    expect(readFileSync(join(r.stages[2].worktree, "NOTES.md"), "utf8")).toContain("Changes requested at approve: the plan forgets expired coupons");
    expect(notes("implement")).toContain("Approved at approve: keep it small");
  }, 30_000);

  test("state for /status", () => {
    const s = [
      { e: "run.start", run: "r1", task: "t", variant: "base", topo: "t1", stages: [{ id: "plan", harness: "x" }, { id: "approve", harness: "human" }], project: "/p" },
      { e: "stage.start", stage: "plan", visit: 1, harness: "x" },
      { e: "stage.end", stage: "plan", visit: 1, status: "pass", next: "approve", rounds: 1, tokens: 1, ms: 1, files: 1, added: 1, deleted: 0, branch: "b" },
      { e: "stage.start", stage: "approve", visit: 1, harness: "human" },
      { e: "waiting", stage: "approve", for: "approval" },
    ].reduce(reduceState as never, { stages: {} });
    expect(s).toMatchObject({ run: "r1", stage: "approve", waiting: "approval", stages: { plan: "pass", approve: "running" } });
  });
});
