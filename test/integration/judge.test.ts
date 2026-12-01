import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import { calibrate, loadState, reportOf, startBench, validateSuite } from "../../src/lab/bench-run.ts";
import { dryRun } from "../../src/flow/check.ts";
import { loadFactory } from "../../src/flow/config.ts";
import { type LiveEvent, readLive } from "@jig/contracts/live.ts";
import { runRecord } from "../../src/flow/metrics.ts";
import { TELEMETRY, runWorkflow } from "../../src/flow/run.ts";
import { readEvents } from "@jig/contracts/telemetry.ts";
import { JIG_HOME, git } from "@jig/contracts/util.ts";

const write = (dir: string, files: Record<string, string>) =>
  Object.entries(files).forEach(([path, text]) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  });

const rubric = (markers: string) => `# Rubric ${markers}

## Criteria
- scope: only the task.
- tests: they catch errors.
`;

/** A factory with one fake stage and a fake judge, and a project. */
function fixture(markers: string, params: Record<string, unknown> = {}, slot: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jig-judge-test-"));
  const project = join(dir, "project");
  write(project, { "README.md": "demo\n" });
  git(project, ["init", "-q", "-b", "main"]);
  git(project, ["add", "-A"]);
  git(project, ["commit", "-q", "-m", "init"]);
  write(dir, {
    "rubric.md": rubric(markers),
    "factory.yaml": stringify({
      version: 1,
      slots: { verification: { review: { plugin: "judge", ...slot, params: { harness: "fake", options: { model: "fake-large" }, rubric: "{factory_dir}/rubric.md", ...params } } } },
      workflow: { implement: { harness: "fake", prompt: "{task}", allow_kinds: ["read", "edit"], gate: ["verification.review"] } },
      experiments: { ab: { variants: { a: {} } } },
    }),
  });
  return { dir, project, factory: join(dir, "factory.yaml") };
}

async function run(f: ReturnType<typeof fixture>, task = "write the notes") {
  const res = await runWorkflow({ l: loadFactory(f.factory), project: f.project, task, quiet: true });
  const events = readLive(join(JIG_HOME, "runs", res.run));
  const telemetry = readEvents(TELEMETRY).filter((e) => e.run === res.run);
  const of = <K extends LiveEvent["e"]>(e: K) => events.filter((x): x is Extract<LiveEvent, { e: K }> => x.e === e);
  return { res, events, telemetry, of };
}

describe("a judge slot in a run", () => {
  test("a judge sample names the model it reported, else its configured one; run.end lists it", async () => {
    const named = await run(fixture("JUDGE_MODEL=claude-opus-5-5 JUDGE_SCORES=scope:5,tests:1"));
    expect(named.of("judge")).toMatchObject([{ model: "claude-opus-5-5" }]);
    expect(named.of("judge")[0].model_configured).toBeUndefined();
    expect(named.of("run.end")[0].models).toContain("claude-opus-5-5");
    const plain = await run(fixture("JUDGE_SCORES=scope:5,tests:1"));
    expect(plain.of("judge")).toMatchObject([{ model: "fake-large", model_configured: true }]);
  }, 30_000);

  test("metrics and judge events; the judge's tokens are not the run's, its reasons not telemetry's", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-judge-seen-"));
    const seen = join(dir, "seen");
    const f = fixture(`JUDGE_SEEN=${seen} JUDGE_COUNT=${join(dir, "count")} JUDGE_SCORES=scope:5,tests:1;scope:3,tests:1`, { samples: 2 });
    const { res, telemetry, of } = await run(f);
    expect(res.status).toBe("pass");

    expect(of("judge")).toMatchObject([
      { stage: "implement", visit: 1, slot: "verification.review", sample: 1, scores: { scope: 5, tests: 1 }, reasons: { scope: "SECRETREASON scope", tests: "SECRETREASON tests" } },
      { sample: 2, scores: { scope: 3, tests: 1 } },
    ]);
    expect(of("gate")).toMatchObject([
      { plugin: "judge", role: "shadow", visibility: "hidden", status: "pass", metrics: { scope: 0.75, tests: 0, score: 0.375, spread: 0.5, samples_ok: 2, judge_tokens: 1400, judge_cost_usd: 1 } },
    ]);
    const record = runRecord(readLive(join(JIG_HOME, "runs", res.run)))!;
    expect(record.metrics).toMatchObject({ "verification.review.score": 0.375, tokens: 10, cost_usd: 0.0123 });
    expect(telemetry.find((e) => e.span === "run.end")).toMatchObject({ tokens_total: 10 });
    expect(telemetry.filter((e) => e.span === "turn")).toHaveLength(1);
    expect(telemetry.filter((e) => e.span === "tool")).toEqual([]);
    expect(telemetry.find((e) => e.span === "gate")).toMatchObject({ slot: "verification.review", plugin: "judge", status: "pass" });
    expect(JSON.stringify(telemetry)).not.toContain("SECRETREASON");

    // what the judge got: its own model, a copy of the worktree, the task and the diff with the new file
    const got = readFileSync(seen, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(got).toHaveLength(2);
    expect(got[0].model).toBe("fake-large");
    expect(got[0].cwd).not.toBe(got[1].cwd);
    expect(got[0].cwd).not.toContain(res.run);
    expect(got[0].prompt).toContain("## Task\nwrite the notes");
    expect(got[0].prompt).toContain("+++ b/NOTES.md");
    expect(existsSync(got[0].cwd)).toBe(false);
    // the agent never saw the rubric or the score
    const prompts = of("prompt").map((p) => p.text).join();
    expect(prompts).not.toContain("JUDGE_");
    expect(res.stages[0].worktree && git(res.stages[0].worktree, ["status", "--porcelain"])).toBe("");
  }, 60_000);

  test("the judge cannot edit or run commands, and what it writes stays in its copy", async () => {
    const { res, of } = await run(fixture("JUDGE_EDIT JUDGE_SCORES=scope:4,tests:4"));
    expect(of("judge")[0].reasons.scope).toBe("edit=no execute=no read=yes ");
    const wt = res.stages[0].worktree;
    expect(existsSync(join(wt, "ROGUE.md"))).toBe(false);
    expect(git(wt, ["show", "--name-only", "--format=", "HEAD"])).toBe("NOTES.md");
  }, 60_000);

  test("linked workspace paths stay out of the diff, and a changed rubric changes the fingerprint", async () => {
    const seen = join(mkdtempSync(join(tmpdir(), "jig-judge-seen-")), "seen");
    const f = fixture(`JUDGE_SEEN=${seen} JUDGE_SCORES=scope:3,tests:3`);
    write(f.project, { "deps/lib.txt": "untracked dependency\n" });
    writeFileSync(f.factory, `${readFileSync(f.factory, "utf8")}workspace:\n  link: [deps]\n`);
    const first = await run(f);
    expect(first.of("gate")[0]).toMatchObject({ status: "pass", metrics: { samples_ok: 1 } });
    expect(readFileSync(seen, "utf8")).not.toContain("deps");
    writeFileSync(join(f.dir, "rubric.md"), rubric("JUDGE_SCORES=scope:4,tests:4"));
    expect((await run(f)).res.fp).not.toBe(first.res.fp);
  }, 60_000);

  test("invalid calls get an error that says what is wrong, and the judge may call again", async () => {
    const seen = join(mkdtempSync(join(tmpdir(), "jig-judge-seen-")), "seen");
    const { of } = await run(fixture(`JUDGE_SEEN=${seen} JUDGE_BAD_FIRST JUDGE_SCORES=scope:2,tests:2`));
    const answers = readFileSync(`${seen}.answers`, "utf8");
    expect(answers).toContain("error: missing score for scope; missing score for tests");
    expect(answers).toContain("error: score for scope must be a whole number from 1 to 5, got 9");
    expect(answers).toContain("ok: scores recorded");
    expect(of("gate")[0].metrics).toMatchObject({ score: 0.25, samples_ok: 1 });
  }, 60_000);

  test("after the last retry no call is accepted: the sample is an error", async () => {
    const seen = join(mkdtempSync(join(tmpdir(), "jig-judge-seen-")), "seen");
    const { res, of } = await run(fixture(`JUDGE_SEEN=${seen} JUDGE_NEVER_VALID JUDGE_SCORES=scope:2,tests:2`));
    expect(readFileSync(`${seen}.answers`, "utf8")).toContain("this session has ended");
    expect(of("judge")).toEqual([]);
    expect(of("gate")[0]).toMatchObject({ status: "error", metrics: { samples_ok: 0 }, text: expect.any(String) });
    expect(res.status).toBe("pass"); // shadow: it does not block
  }, 60_000);

  test("a judge that never calls the tool gives an error after the timeout", async () => {
    const t0 = Date.now();
    const { res, of } = await run(fixture("JUDGE_HANG", { timeout_s: 1 }));
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1000);
    expect(of("gate")).toMatchObject([{ status: "error", metrics: { samples_ok: 0 } }]);
    expect(of("judge")).toEqual([]);
    expect(res.status).toBe("pass");
  }, 60_000);

  test("a blocking judge below pass_at fails the run as a hidden check", async () => {
    const { res, of } = await run(fixture("JUDGE_SCORES=scope:2,tests:2", { pass_at: 0.6 }, { role: "block" }));
    expect(of("gate")).toMatchObject([{ status: "fail" }]);
    expect(res.status).toBe("fail_hidden");
  }, 60_000);

  test("jig check validates the rubric, and the judge's harness and options", async () => {
    const f = fixture("");
    const good = await dryRun(loadFactory(f.factory), f.project, { live: true });
    expect(good.filter((x) => !x.ok)).toEqual([]);
    expect(good.filter((x) => x.stage === "implement/judge:verification.review").map((x) => x.item)).toEqual(
      expect.arrayContaining([expect.stringContaining("rubric "), "harness fake", "option model=fake-large", "proxy: tools listed by harness"]),
    );
    writeFileSync(join(f.dir, "rubric.md"), "no criteria");
    const bad = await dryRun(loadFactory(f.factory), f.project);
    expect(bad.filter((x) => !x.ok).map((x) => x.detail)).toEqual(["no `## Criteria` section"]);
    const wrong = fixture("", { options: { model: "nope" } });
    expect((await dryRun(loadFactory(wrong.factory), wrong.project, { live: true })).filter((x) => !x.ok).map((x) => x.item)).toEqual(["option model=nope"]);
  }, 60_000);

  test("bench: judge metrics per run, calibration against labels; validate leaves the judge out", async () => {
    const f = fixture("JUDGE_SCORES=scope:4,tests:2");
    write(f.dir, { "bench.yaml": stringify({ version: 1, project: "project", tasks: [{ id: "t1", text: "first task" }] }) });
    const suite = join(f.dir, "bench.yaml");
    const lines: string[] = [];
    expect(validateSuite({ factory: f.factory, suite, say: (l) => lines.push(l) })).toBe(false);
    expect(lines).toEqual(["t1: no hidden check: the task measures nothing"]);

    const { id } = await startBench({ factory: f.factory, experiment: "ab", suite, repeats: 1, seed: 1, say: () => {} });
    expect(reportOf(id).cells.done).toBe(1);
    const runId = loadState(id).cells[0].run!;
    write(f.dir, { "labels.yaml": stringify([{ run: runId, scores: { scope: 1, tests: 2 } }]) });
    const labels = join(f.dir, "labels.yaml");
    expect(calibrate(id, labels, "verification.review")).toEqual([
      { criterion: "scope", runs: 1, too_few: true, disagreements: [{ run: runId, judge: 4, person: 1 }] },
      { criterion: "tests", runs: 1, too_few: true, disagreements: [] },
    ]);
    const cli = Bun.spawnSync(["bun", join(import.meta.dir, "../../src/cli/cli.ts"), "bench", "--calibrate", id, "--labels", labels], { env: process.env });
    expect(cli.stdout.toString()).toContain("too few labels");
    expect(() => calibrate(id, labels, "verification.other")).toThrow("no labelled run has scores");
    write(f.dir, { "labels.yaml": stringify([{ run: "rnone", scores: { scope: 1 } }]) });
    expect(() => calibrate(id, labels, "verification.review")).toThrow(`not a run of ${id}: rnone`);
  }, 60_000);
});
