// The kernel side of a judge check: each sample is a new ACP session of the judge's harness in a
// temporary copy of the stage worktree, with one jig tool (judge__score) and read-only permissions.
// The decisions (rubric, prompt, validation, aggregation) are in judge.ts.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Runner, Stage } from "./config.ts";
import { type Sample, type SampleResult, aggregate, judgeModel, judgeAllows, judgePrompt, parseRubric, verdictLines } from "./judge.ts";
import type { Check, CheckResult } from "./plugins.ts";
import { judgeStage, openSession } from "./session.ts";
import { type ReportedModel, modelOfUpdate, tally } from "@jig/contracts/models.ts";
import type { Ctx } from "@jig/contracts/telemetry.ts";
import { addArgs } from "@jig/contracts/util.ts";

export type JudgeInput = {
  check: Check; // a check with `judge`
  stage: Stage; // the judged stage: its runner is the judge's
  runner: NonNullable<Runner>;
  at: { stage: string; visit: number };
  task: string;
  base: string; // the commit the stage started from
  wt: string; // the stage worktree: only read
  project: string;
  linked: string[]; // workspace links in the worktree
  binDirs: string[];
  ctx: Ctx;
  stopped: () => boolean; // a person stopped the run
  onSample: (sample: number, s: Sample, model?: { id: string; configured?: true }) => void; // the reasons are content: local only; model: as the judge reported it, else the configured one
};

/** How long a session may take to end by itself once it has scored, or after a cancel. */
const GRACE_MS = 5_000;

/**
 * Edge: the stage's diff from its base, new files included. A temporary index keeps the worktree's own
 * index untouched.
 */
function stageDiff(wt: string, base: string, linked: string[], index: string): string {
  const git = (args: string[]) => {
    const r = spawnSync("git", args, { cwd: wt, env: { ...process.env, GIT_INDEX_FILE: index }, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || r.error?.message || "").trim().split("\n").pop()}`);
    return r.stdout;
  };
  git(["read-tree", "HEAD"]);
  git(addArgs(linked));
  return git(["diff", "--cached", "--no-ext-diff", "--no-textconv", base]);
}

/** Edge: copy the worktree without its git link, so nothing done in the copy reaches the worktree. */
const copyWorktree = (from: string, to: string) =>
  cpSync(from, to, { recursive: true, verbatimSymlinks: true, filter: (src) => src === from || basename(src) !== ".git" });

/** Edge: wait for the promise, at most `ms`. */
async function within(p: Promise<unknown>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([p, new Promise((res) => (timer = setTimeout(res, ms)))]);
  clearTimeout(timer);
}

/** Edge: what the proxy wrote: the valid scores, or that the judge used up its calls. */
const readScore = (file: string): { sample?: Sample; failed?: boolean } => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});

/** Edge: one judge session. */
async function runSample(p: JudgeInput, prompt: string, criteria: string[]): Promise<SampleResult> {
  const spec = p.check.judge!;
  const tmp = mkdtempSync(join(tmpdir(), "jig-judge-"));
  let turned = false;
  let tokens: number | undefined;
  let cost: number | undefined;
  let reported: ReportedModel[] = [];
  try {
    const cwd = join(tmp, "wt");
    const stageDir = join(tmp, "session");
    const out = join(stageDir, "score.json");
    mkdirSync(stageDir, { recursive: true });
    copyWorktree(p.wt, cwd);
    const s = await openSession({
      stage: judgeStage(spec.params, p.stage),
      runner: p.runner,
      billing: spec.params.billing,
      checks: { gates: [], agentTools: [], hidden: [] },
      upstreams: [],
      cwd,
      stageDir,
      ctx: p.ctx,
      // the judge's own calls are no part of the run: they are not recorded
      telemetry: join(stageDir, "telemetry.jsonl"),
      binDirs: p.binDirs,
      applyOptions: true,
      // names the container; without `live` nothing of the session goes to the run's log
      liveAt: { stage: `${p.at.stage}-${basename(tmp)}`, visit: p.at.visit },
      judge: { criteria, out },
      links: p.linked.map((l) => join(p.project, l)),
      handlers: {
        notification: (method, params) => {
          const u = method === "session/update" ? params?.update : undefined;
          const named = modelOfUpdate(u);
          if (named) reported = tally(reported, named);
          if (u?.sessionUpdate === "usage_update" && u.cost?.currency === "USD" && typeof u.cost.amount === "number") cost = u.cost.amount; // cumulative
        },
        request: (method, params) => {
          if (method !== "session/request_permission") throw new Error("not supported by jig");
          const kind = judgeAllows(params?.toolCall) ? "allow" : "reject";
          const options: { kind: string; optionId: string }[] = params?.options ?? [];
          const option = options.find((o) => o.kind === `${kind}_once`) ?? options.find((o) => o.kind.startsWith(kind));
          return { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } };
        },
      },
    });
    try {
      turned = true;
      let ended = false;
      let failure: string | undefined;
      const turn = s.conn
        .request<{ usage?: Record<string, number | undefined> }>("session/prompt", { sessionId: s.sessionId, prompt: [{ type: "text", text: prompt }] }, spec.params.timeout_s * 1000)
        .then((r) => {
          const u = r?.usage ?? {};
          tokens = u.totalTokens ?? (u.inputTokens === undefined && u.outputTokens === undefined ? undefined : (u.inputTokens ?? 0) + (u.outputTokens ?? 0));
        })
        .catch((e: Error) => {
          failure = /timeout/.test(e.message) ? `timeout after ${spec.params.timeout_s} s` : e.message;
        })
        .finally(() => (ended = true));
      while (!ended && !existsSync(out) && !p.stopped()) await within(turn, 100);
      // the session ends at the score; give the turn a moment to report its usage first
      if (!ended && existsSync(out)) await within(turn, GRACE_MS);
      if (!ended || failure?.startsWith("timeout")) {
        s.conn.notify("session/cancel", { sessionId: s.sessionId });
        await within(turn, GRACE_MS);
      }
      const score = readScore(out);
      if (score.sample) return { turned, tokens, cost, sample: score.sample, model: judgeModel(reported, s.model?.id) };
      const error = p.stopped() ? "the run was stopped" : score.failed ? "no valid judge__score call" : (failure ?? "the judge ended without calling judge__score");
      return { turned, tokens, cost, error };
    } finally {
      await s.conn.close();
    }
  } catch (e) {
    return { turned, tokens, cost, error: (e as Error).message };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Edge: run a judge check: its samples one after another, then their aggregate. It never throws. */
export async function runJudge(p: JudgeInput): Promise<CheckResult> {
  const t0 = Date.now();
  const { params, rubric: file } = p.check.judge!;
  const error = (why: string): CheckResult => ({ status: "error", findings: 0, ms: Date.now() - t0, lines: [why], output: why, metrics: { samples_ok: 0 } });
  const index = mkdtempSync(join(tmpdir(), "jig-judge-index-"));
  try {
    const parsed = parseRubric(readFileSync(file, "utf8"));
    if (!parsed.rubric) return error(`rubric ${file}: ${parsed.problems.join("; ")}`);
    const criteria = parsed.rubric.criteria.map((c) => c.name);
    const prompt = judgePrompt(parsed.rubric.text, p.task, stageDiff(p.wt, p.base, p.linked, join(index, "index")));
    // one after another: they share a quota, and a stop takes effect between them
    const samples = await Array.from({ length: params.samples }, (_, i) => i + 1).reduce<Promise<SampleResult[]>>(async (acc, n) => {
      const done = await acc;
      if (p.stopped()) return done;
      const r = await runSample(p, prompt, criteria);
      if (r.sample) p.onSample(n, r.sample, r.model);
      return [...done, r];
    }, Promise.resolve([]));
    const v = aggregate(samples, criteria, params.pass_at);
    const lines = verdictLines(v, samples, criteria, params.pass_at);
    return { status: v.status, findings: v.status === "fail" ? 1 : 0, ms: Date.now() - t0, lines, output: lines.join("\n"), metrics: v.metrics };
  } catch (e) {
    return error((e as Error).message);
  } finally {
    rmSync(index, { recursive: true, force: true });
  }
}
