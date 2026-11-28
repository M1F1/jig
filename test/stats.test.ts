import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { resolveFactory } from "../src/config.ts";
import type { Live, LiveEvent } from "../src/live.ts";
import { TELEMETRY, fileChanges, runWorkflow } from "../src/run.ts";
import { readEvents } from "../src/telemetry.ts";
import { artifacts, renderStats, statsMarkdown, statsOf } from "../src/stats.ts";
import { git } from "../src/util.ts";

const at = { stage: "implement", visit: 1 };
const EVENTS: LiveEvent[] = [
  { e: "run.start", run: "r1", task: "t", variant: "base", topo: "t1", stages: [{ id: "plan", harness: "opencode" }, { id: "implement", harness: "claude" }], project: "/p" },
  { e: "stage.start", stage: "plan", visit: 1, harness: "opencode" },
  { e: "turn", stage: "plan", visit: 1, round: 1, ms: 1000, stop: "end_turn", tokens_in: 900, tokens_out: 100, tokens_total: 1000 },
  { e: "stage.end", stage: "plan", visit: 1, status: "pass", next: "implement", rounds: 1, tokens: 1000, ms: 1200, files: 1, added: 5, deleted: 0, branch: "jig/r1/plan", changes: [{ path: "PLAN.md", status: "A", added: 5, deleted: 0 }] },
  { e: "stage.start", ...at, harness: "claude", tools: ["check__types", "tracker__get_issue"] },
  { e: "agent", ...at, update: { sessionUpdate: "tool_call", toolCallId: "a", kind: "read" } },
  { e: "agent", ...at, update: { sessionUpdate: "tool_call", toolCallId: "b", kind: "edit" } },
  { e: "agent", ...at, update: { sessionUpdate: "tool_call", toolCallId: "c", kind: "edit" } },
  { e: "tool", src: "proxy", ...at, server: "check", tool: "types", status: "ok", ms: 300, bytes: 40, findings: 2, calls: 1, budget: 3 },
  { e: "tool", src: "proxy", ...at, server: "tracker", tool: "get_issue", status: "ok", ms: 20, bytes: 400, calls: 1, args: '{"id":"ENG-1"}' },
  { e: "tool", src: "proxy", ...at, server: "check", tool: "types", status: "denied_budget", ms: 0, bytes: 0, calls: 4, budget: 3 },
  { e: "turn", ...at, round: 1, ms: 2000, stop: "end_turn", tokens_in: 1800, tokens_out: 200, tokens_total: 2000, context_used: 30000, context_size: 200000, cost: 0.012 },
  { e: "gate", ...at, round: 1, slot: "deterministic.types", plugin: "tsc", visibility: "agent", status: "fail", findings: 1 },
  { e: "steer", text: "smaller", via: "injected" },
  { e: "turn", ...at, round: 2, ms: 500, stop: "end_turn", tokens_in: 400, tokens_out: 100, tokens_total: 500 },
  { e: "stage.end", ...at, status: "pass", next: "end", rounds: 2, tokens: 2500, ms: 3000, files: 2, added: 9, deleted: 1, branch: "jig/r1/implement", changes: [{ path: "PLAN.md", status: "M", added: 1, deleted: 1 }, { path: "src/a.ts", status: "M", added: 8, deleted: 0 }] },
  { e: "run.end", run: "r1", status: "pass", ms: 4300, tokens: 3500, branch: "jig/r1/implement" },
];

describe("stats: a pure reduction over the live log", () => {
  test("tokens, time and tools per agent instance", () => {
    const s = statsOf(EVENTS);
    expect(s.stages.map((x) => [x.key, x.tokens.total, x.tokens.in, x.tokens.out, x.turns, x.ms])).toEqual([["plan.1", 1000, 900, 100, 1, 1200], ["implement.1", 2500, 2200, 300, 2, 3000]]);
    const impl = s.stages[1];
    expect(impl.kinds).toEqual({ read: 1, edit: 2 });
    expect(impl.jig).toEqual({
      check__types: { calls: 1, failed: 0, denied: 1, ms: 300, findings: 2, budget: 3 },
      tracker__get_issue: { calls: 1, failed: 0, denied: 0, ms: 20, findings: 0 },
    });
    expect(impl).toMatchObject({ gates: { pass: 0, fail: 1 }, messages: 1, cost: 0.012, context: { used: 30000, size: 200000 } });
    expect(s).toMatchObject({ status: "pass", ms: 4300, branch: "jig/r1/implement" });
  });
  test("files produced by the run, merged over stages", () => {
    expect(artifacts(statsOf(EVENTS))).toEqual([
      { path: "PLAN.md", status: "A", added: 6, deleted: 1, stages: ["plan.1", "implement.1"] },
      { path: "src/a.ts", status: "M", added: 8, deleted: 0, stages: ["implement.1"] },
    ]);
  });
  test("text and markdown", () => {
    const text = renderStats(statsOf(EVENTS));
    expect(text).toContain("implement  claude");
    expect(text).toContain("2.5k (2.2k in / 300 out)");
    expect(text).toContain("edit×2 read×1 · jig: check:types×1/3 (1 denied) [2 finding(s)] tracker__get_issue×1");
    expect(text).toContain("A PLAN.md  +6 -1  (plan.1, implement.1)");
    expect(statsMarkdown(statsOf(EVENTS))).toContain("| implement.1 | claude | pass | 2 | 3.0s |");
  });
});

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
    expect(events.find((e) => e.e === "stage.start")).toMatchObject({ tools: ["check__policy_notes"] });
    // the environment: in full next to the run, as identifiers in telemetry
    const env = JSON.parse(require("node:fs").readFileSync(join(process.env.JIG_HOME!, "runs", r.run, "env.json"), "utf8"));
    expect(env).toMatchObject({ os: process.platform, arch: process.arch, bun: Bun.version, harnesses: { fake: expect.any(String) }, tools: { git: expect.stringMatching(/^\d/) } });
    expect(JSON.stringify(env)).not.toContain(require("node:os").userInfo().username);
    const start = readEvents(TELEMETRY).find((e) => e.run === r.run && e.span === "run.start")!;
    expect(start).toMatchObject({ os: process.platform, arch: process.arch, env: env.id });
  }, 30_000);
});
