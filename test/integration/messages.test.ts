import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { readLive } from "@jig/contracts/live.ts";
import { TELEMETRY, runWorkflow } from "../../src/flow/run.ts";
import { statsOf } from "@jig/contracts/stats.ts";
import { readEvents } from "@jig/contracts/telemetry.ts";
import { JIG_HOME, git } from "@jig/contracts/util.ts";
import { SW, raw, resolve } from "../support/swarm.ts";

const repo = () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-team-"));
  git(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "README.md"), "demo\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
};

async function run(team: Record<string, unknown> | undefined, task: string) {
  const r = raw({}, { ...SW(), ...(team ? { team } : {}) });
  const dir = mkdtempSync(join(tmpdir(), "jig-factory-"));
  writeFileSync(join(dir, "factory.yaml"), stringify(r));
  const res = await runWorkflow({ l: { cfg: resolve(r), dir, path: join(dir, "factory.yaml"), variant: "base" }, project: repo(), task, quiet: true });
  const events = readLive(join(JIG_HOME, "runs", res.run));
  return { res, events, telemetry: readEvents(TELEMETRY).filter((e) => e.run === res.run) };
}
const notesOf = (res: Awaited<ReturnType<typeof run>>["res"], file: string) => readFileSync(join(res.stages.find((s) => s.id === "build")!.worktree, file), "utf8");

describe("agents of a swarm talk to each other", () => {
  test("one asks, the other answers: the answer reaches the asker's notes, the log and the stats", async () => {
    const { res, events, telemetry } = await run({ channels: [["dev", "dev"]] }, "SUBTASKS_ASK plan it");
    expect(res.status).toBe("pass");
    expect(notesOf(res, "A.md")).toContain("ANSWER: answer to #1");
    const msgs = events.filter((e) => e.e === "message");
    expect(msgs).toMatchObject([
      { stage: "build/a", to: "build/b", kind: "ask", id: 1, text: "ping" },
      { stage: "build/b", to: "build/a", kind: "answer", reply_to: 1, text: "answer to #1" },
    ]);
    expect(notesOf(res, "B.md")).toContain("Message from build/a (ask #1; answer with team__answer({id: 1, text}))");
    // the delivery is labelled with its sender, so no UI shows it as a person's message
    expect(events.find((e) => e.e === "steer" && e.stage === "build/b")).toMatchObject({ from: "build/a" });
    expect(events[0]).toMatchObject({ e: "run.start", task_id: expect.stringMatching(/^t-[0-9a-f]{8}$/) });
    const st = statsOf(events);
    expect(st.stages.find((s) => s.key === "build/a.1")!.team).toEqual({ sent: 1, received: 1, asks: 1, answered: 0, timed_out: 0 });
    expect(st.stages.find((s) => s.key === "build/b.1")!.team).toEqual({ sent: 1, received: 1, asks: 0, answered: 1, timed_out: 0 });
    // telemetry: the calls as numbers, never the text
    expect(telemetry.flatMap((e) => (e.span === "tool" && e.server === "team" ? [e.tool] : [])).sort()).toEqual(["answer", "ask"]);
    expect(JSON.stringify(telemetry)).not.toContain("ping");
    expect(events.filter((e) => e.e === "stage.start" && e.stage === "build/a")[0]).toMatchObject({ tools: expect.arrayContaining(["team__ask", "team__tell", "team__answer", "team__agents", "team__inbox"]) });
  }, 60_000);

  test("without team there are no team__ tools", async () => {
    const { res, events } = await run(undefined, "SUBTASKS plan it");
    expect(res.status).toBe("pass");
    const tools = events.flatMap((e) => (e.e === "stage.start" ? (e.tools ?? []) : []));
    expect(tools.filter((t) => t.startsWith("team__"))).toEqual([]);
    expect(events.some((e) => e.e === "message")).toBe(false);
  }, 30_000);

  test("an ask that nobody answers ends with the timeout", async () => {
    const { res, events, telemetry } = await run({ ask_timeout_s: 10 }, "SUBTASKS_DEAF plan it");
    expect(res.status).toBe("pass");
    expect(notesOf(res, "A.md")).toContain("ANSWER: no answer within 10 s");
    expect(events.filter((e) => e.e === "message" && e.kind === "answer")).toEqual([]);
    expect(telemetry.find((e) => e.span === "tool" && e.server === "team" && e.tool === "ask")).toMatchObject({ status: "timeout" });
    expect(statsOf(events).stages.find((s) => s.key === "build/a.1")!.team.timed_out).toBe(1);
  }, 60_000);
});
