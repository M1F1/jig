import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { dryRun } from "../../src/flow/check.ts";
import { loadFactory } from "../../src/flow/config.ts";
import { type LiveEvent, readLive } from "@jig/contracts/live.ts";
import { runRecord } from "../../src/flow/metrics.ts";
import { TELEMETRY, runWorkflow } from "../../src/flow/run.ts";
import { readEvents } from "@jig/contracts/telemetry.ts";
import { JIG_HOME, git } from "@jig/contracts/util.ts";

const enc = (v: unknown) => encodeURIComponent(typeof v === "string" ? v : JSON.stringify(v));
const tmp = () => mkdtempSync(join(tmpdir(), "jig-topologies-test-"));
const reject = { approve: false, summary: "SECRETSUMMARY not yet", comments: [{ file: "NOTES.md", line: 1, text: "SECRETCOMMENT fix it" }] };
const approve = { approve: true, comments: [] };
const NOTE = "SECRETNOTE change NOTES.md";

/** A project and a factory of fake stages. */
function fixture(workflow: Record<string, unknown>) {
  const dir = tmp();
  const project = join(dir, "project");
  mkdirSync(project);
  writeFileSync(join(project, "README.md"), "demo\n");
  git(project, ["init", "-q", "-b", "main"]);
  git(project, ["add", "-A"]);
  git(project, ["commit", "-q", "-m", "init"]);
  writeFileSync(join(dir, "factory.yaml"), stringify({ version: 1, workflow }));
  return { dir, project, factory: join(dir, "factory.yaml") };
}

/** implement ⇄ review: the review rejects once, then approves. */
function pir(implement: Record<string, unknown> = {}, marks = "", plan = true) {
  const count = join(tmp(), "count");
  return fixture({
    ...(plan ? { plan: { harness: "fake", prompt: `plan it ACP_APPROVAL NOTE=${enc("an earlier note")} NOTE=${enc(NOTE)}`, handoff: true } } : {}),
    implement: { harness: "fake", prompt: `{task} ${marks}`, allow_kinds: ["read", "edit"], max_visits: 2, ...implement },
    review: {
      harness: "fake", prompt: `review it ACP_APPROVAL VERDICT=${enc(reject)}|${enc(approve)} VERDICT_COUNT=${count}`,
      verdict: true, max_visits: 2, next: { pass: "end", fail_review: "implement" },
    },
  });
}

async function run(f: ReturnType<typeof fixture>) {
  const res = await runWorkflow({ l: loadFactory(f.factory), project: f.project, task: "write the notes", quiet: true });
  const events = readLive(join(JIG_HOME, "runs", res.run));
  const telemetry = readEvents(TELEMETRY).filter((e) => e.run === res.run);
  const of = <K extends LiveEvent["e"]>(e: K) => events.filter((x): x is Extract<LiveEvent, { e: K }> => x.e === e);
  const prompts = (stage: string, visit = 1) => of("prompt").filter((p) => p.stage === stage && p.visit === visit).map((p) => p.text);
  const sessions = (stage: string) => of("stage.start").filter((s) => s.stage === stage).map((s) => s.session);
  return { res, events, telemetry, of, prompts, sessions, metrics: runRecord(events)!.metrics };
}

type Seen = { pid: number; session: string; cwd: string; prompts: number; text: string };
const seenIn = (file: string): Seen[] => readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("plan → implement → review", () => {
  test("the note reaches implement, the rejection comes back to it, the second review approves", async () => {
    const f = pir();
    expect((await dryRun(loadFactory(f.factory), f.project, { live: true })).filter((x) => !x.ok)).toEqual([]);
    const { res, telemetry, of, prompts, sessions, metrics } = await run(f);

    expect(res.status).toBe("pass");
    expect(res.stages.map((s) => `${s.id}:${s.status}`)).toEqual(["plan:pass", "implement:pass", "review:fail_review", "implement:pass", "review:pass"]);
    // the last note wins; it follows the task
    expect(prompts("implement")[0]).toContain(`## Notes from plan\n${NOTE}`);
    expect(prompts("implement")[0]).not.toContain("an earlier note");
    expect(prompts("implement")[0].indexOf("## Task")).toBeLessThan(prompts("implement")[0].indexOf("## Notes from plan"));
    expect(prompts("implement", 2)[0]).toContain("## Review from review (visit 1)\nSECRETSUMMARY not yet\n\n- NOTES.md:1: SECRETCOMMENT fix it");
    expect(prompts("implement", 2)[0]).toContain("## Task");
    expect(sessions("implement")).toEqual(["fresh", "fresh"]);
    expect(metrics).toMatchObject({ review_rejections: 1, review_comments: 1, resumed_visits: 0 });

    expect(of("handoff")).toMatchObject([{ stage: "plan", visit: 1, text: NOTE }]);
    expect(of("verdict")).toMatchObject([{ stage: "review", visit: 1, ...reject }, { stage: "review", visit: 2, approve: true, comments: [] }]);
    expect(of("permission").filter((e) => e.key === "jig:allow").map((e) => e.stage)).toEqual(["plan", "plan", "review", "review"]);
    expect(of("stage.start")[0].tools).toContain("handoff__note");
    expect(telemetry.filter((e) => e.span === "handoff")).toMatchObject([{ stage: "plan", bytes: NOTE.length }]);
    expect(telemetry.filter((e) => e.span === "verdict")).toMatchObject([{ approve: false, comments: 1 }, { approve: true, comments: 0, visit: 2 }]);
    expect(telemetry.filter((e) => e.span === "stage.start").every((e) => e.span === "stage.start" && e.session === "fresh")).toBe(true);
    expect(JSON.stringify(telemetry)).not.toContain("SECRET");
    // the note is no file: the plan's commit holds only what its agent wrote in the worktree
    expect(git(res.stages[0].worktree, ["show", "--name-only", "--format=", "HEAD"])).toBe("NOTES.md");
    expect(git(res.stages[0].worktree, ["status", "--porcelain"])).toBe("");
  }, 60_000);

  test("without a valid verdict the review ends in fail_require; bad arguments are answered with what is wrong", async () => {
    const f = fixture({ review: { harness: "fake", prompt: `VERDICT=${enc({ approve: false, comments: [] })}`, verdict: true } });
    const { res, of, telemetry } = await run(f);
    expect(res.status).toBe("fail_require");
    expect(of("verdict")).toEqual([]);
    expect(telemetry.find((e) => e.span === "tool")).toMatchObject({ server: "review", tool: "verdict", status: "tool_error" });
    expect(readFileSync(join(res.stages[0].worktree, "NOTES.md"), "utf8")).toContain("comments may be empty only when approve is true");
  }, 60_000);

  test("only the last round's verdict counts", async () => {
    // the gate fails in round 1, so there is a second round; the review calls only in the first
    const once = join(tmp(), "count");
    const f = fixture({
      review: { harness: "fake", prompt: `VERDICT=${enc(approve)} VERDICT_COUNT=${once}`, verdict: true, max_rounds: 2, gate: ["t.second"] },
    });
    const flag = join(f.dir, "flag");
    const check = { plugin: "command", params: { cmd: ["sh", "-c", `test -f ${flag} || { touch ${flag}; exit 1; }`] } };
    writeFileSync(f.factory, stringify({ ...(Bun.YAML.parse(readFileSync(f.factory, "utf8")) as object), slots: { t: { second: check } } }));
    const { res, of } = await run(f);
    expect(of("turn")).toHaveLength(2);
    expect(res.status).toBe("fail_require"); // round 2's prompt (gate feedback) has no marker: no call
    expect(of("verdict")).toEqual([]);
  }, 60_000);

  test("a note passes through a stage without an agent", async () => {
    const { prompts } = await run(
      fixture({ plan: { harness: "fake", prompt: `NOTE=${enc(NOTE)}`, handoff: true }, skip: { harness: "identity", prompt: "" }, implement: { harness: "fake", prompt: "{task}" } }),
    );
    expect(prompts("implement")[0]).toContain(`## Notes from plan\n${NOTE}`);
  }, 60_000);
});

describe("session: resume", () => {
  test("the second visit goes on in the same process, session and worktree, with only what is new", async () => {
    const seen = join(tmp(), "seen");
    // the required tool shows that the kept proxy records its calls under the visit that made them
    const f = pir({ session: "resume", handoff: true, require: ["handoff__note"] }, `WHOAMI=${seen} NOTE_ALWAYS=done`, false);
    const { res, events, of, telemetry, prompts, sessions, metrics } = await run(f);

    expect(res.status).toBe("pass");
    expect(res.stages.map((s) => `${s.id}:${s.status}`)).toEqual(["implement:pass", "review:fail_review", "implement:pass", "review:pass"]);
    const [first, second] = seenIn(seen);
    expect(second).toMatchObject({ pid: first.pid, session: first.session, cwd: first.cwd, prompts: 2 });
    expect(second.text).toContain("## Review from review (visit 1)");
    expect(second.text).toContain("Files changed since your last turn: NOTES.md");
    expect(second.text).not.toContain("## Task");
    expect(second.text).not.toContain("write the notes");
    expect(prompts("implement", 2)).toEqual([second.text]);
    expect(sessions("implement")).toEqual(["fresh", "resumed"]);
    expect(telemetry.flatMap((e) => (e.span === "stage.start" && e.stage === "implement" ? [e.session] : []))).toEqual(["fresh", "resumed"]);
    expect(telemetry.flatMap((e) => (e.span === "tool" && e.stage === "implement" ? [e.visit ?? 1] : []))).toEqual([1, 2]);
    expect(of("tool").filter((t) => t.stage === "implement").map((t) => t.visit)).toEqual([1, 2]);
    // the visit's stage.start comes before everything else it says
    // (the proxy's lines come from another process and may arrive out of order)
    const ownOfVisit2 = events.filter((e) => "stage" in e && e.stage === "implement" && "visit" in e && e.visit === 2 && !("src" in e));
    expect(ownOfVisit2.slice(0, 2).map((e) => e.e)).toEqual(["stage.start", "prompt"]);
    expect(metrics).toMatchObject({ resumed_visits: 1, review_rejections: 1 });
    expect(metrics.cost_usd).toBeCloseTo(3 * 0.0123); // one implement session, two review sessions
    // one commit per visit, each on its own branch, in one worktree
    const [one, , two] = res.stages;
    expect(two.worktree).toBe(one.worktree);
    expect(two.branch).toBe(`${one.branch}.2`);
    expect(git(two.worktree, ["rev-parse", "HEAD"])).toBe(two.sha);
    expect(alive(first.pid)).toBe(false); // closed at the run's end
  }, 60_000);

  for (const [name, marker] of [["the agent process dies after the first visit", "DIE"], ["the session rejects the next prompt", "REFUSE_RESUME"]]) {
    test(`${name}: the second visit starts fresh`, async () => {
      const seen = join(tmp(), "seen");
      const { res, of, prompts, sessions, metrics, telemetry } = await run(pir({ session: "resume" }, `WHOAMI=${seen} ${marker}`));

      expect(res.status).toBe("pass");
      const visits = seenIn(seen).filter((s) => s.text.includes("## Task"));
      expect(visits).toHaveLength(2);
      expect(visits[1].pid).not.toBe(visits[0].pid);
      expect(visits[1].prompts).toBe(1);
      expect(visits[1].cwd).not.toBe(visits[0].cwd);
      expect(sessions("implement")).toEqual(["fresh", "fresh_fallback"]);
      expect(of("stage.start").filter((s) => s.stage === "implement" && s.visit === 2)).toHaveLength(1);
      expect(prompts("implement", 2)).toHaveLength(1);
      expect(prompts("implement", 2)[0]).toContain("## Review from review (visit 1)");
      expect(telemetry.filter((e) => e.span === "turn" && e.stage === "implement")).toHaveLength(2);
      expect(metrics.resumed_visits).toBe(0);
      expect(res.stages[3].branch).toEndWith("/implement.2");
      expect(existsSync(res.stages[3].worktree)).toBe(true);
      expect(visits.some((v) => alive(v.pid))).toBe(false);
    }, 60_000);
  }
});

describe("a swarm with handoff", () => {
  test("its agents' notes come before the merge report", async () => {
    const f = fixture({
      analyze: { harness: "fake", prompt: "SUBTASKS", allow_kinds: ["read", "edit"] },
      build: { harness: "fake", prompt: `NOTE=${enc("from an agent")}`, allow_kinds: ["read", "edit"], handoff: true, swarm: { from: "analyze", roles: { dev: {} } } },
      integrate: { harness: "fake", prompt: "{task}" },
    });
    const { prompts } = await run(f);
    const text = prompts("integrate")[0];
    expect(text).toContain("## Notes from build/a\nfrom an agent");
    expect(text.indexOf("## Notes from build/b")).toBeLessThan(text.indexOf("## From the swarm"));
  }, 60_000);
});
