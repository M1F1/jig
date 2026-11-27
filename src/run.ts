// The kernel: runs the workflow stage by stage. Each stage gets its own git worktree
// (created from the previous stage's commit), a hermetic agent session, gates after each
// turn with feedback up to max_rounds, hidden checks at the end, and a commit as handoff.
// The kernel never calls an LLM itself and does not manage the agent's context.
//
// Style: decisions are pure functions of data (permission, gate verdict, turn summary);
// IO (agent, git, telemetry) stays at the edges.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Loaded, type Stage, parseHarness } from "./config.ts";
import { type Check, type CheckResult, type Plugin, loadPlugins, render, runCheck } from "./plugins.ts";
import { openSession, proxyToolNames, stageChecks, upstreamsFor } from "./session.ts";
import { type Ctx, type Sink, createSink, readEvents } from "./telemetry.ts";
import { JIG_HOME, JIG_ROOT, binDirs, canonical, git, sha } from "./util.ts";

export const TELEMETRY = join(JIG_HOME, "telemetry.jsonl");
const VERSION = JSON.parse(readFileSync(join(JIG_ROOT, "package.json"), "utf8")).version as string;

// ---------- pure core ----------

export function fingerprint(l: Loaded, plugins: Map<string, Plugin>): string {
  const { experiments: _e, ...cfg } = l.cfg;
  const used = [...new Set(Object.values(cfg.slots).flatMap((g) => Object.values(g).map((r) => r.plugin)))].sort();
  const pl = used.map((id) => (id === "identity" ? id : `${id}@${plugins.get(id)?.manifest.version}#${plugins.get(id)?.hash}`));
  // prose is part of the config: hash its content, not its path
  const prose = Object.fromEntries(
    Object.entries(cfg.workflow).map(([id, s]) => [id, s.prose ? sha(readFileSync(resolve(l.dir, s.prose), "utf8")).slice(0, 12) : null]),
  );
  return sha(canonical({ jig: VERSION, cfg, plugins: pl, prose })).slice(0, 12);
}

/** What the agent did, as an append-only log. Turn statistics are reductions over it. */
export type AgentEvent =
  | { t: "tool_call"; id: string; kind: string; status: string }
  | { t: "tool_update"; id: string; status: string }
  | { t: "usage"; used?: number; size?: number; cost?: number }
  | { t: "permission"; key: string }
  | { t: "reply"; text: string }; // agent message text: in memory only, never recorded

const inc = (o: Record<string, number>, k: string) => ({ ...o, [k]: (o[k] ?? 0) + 1 });

export function summarizeTurn(events: AgentEvent[]) {
  const kindOf = new Map(events.flatMap((e) => (e.t === "tool_call" ? [[e.id, e.kind] as const] : [])));
  const lastStatus = new Map(events.flatMap((e) => (e.t === "tool_call" || e.t === "tool_update" ? [[e.id, e.status] as const] : [])));
  const usage = events.filter((e) => e.t === "usage").reduce((a, e) => ({ ...a, ...stripUndefined(e) }), {} as { used?: number; size?: number; cost?: number });
  return {
    kinds: events.reduce((a, e) => (e.t === "tool_call" ? inc(a, e.kind) : a), {} as Record<string, number>),
    final: [...lastStatus].reduce((a, [id, st]) => inc(a, `${kindOf.get(id) ?? "other"}:${st}`), {} as Record<string, number>),
    permissions: events.reduce((a, e) => (e.t === "permission" ? inc(a, e.key) : a), {} as Record<string, number>),
    used: usage.used,
    size: usage.size,
    cost: usage.cost,
  };
}

const stripUndefined = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([k, v]) => k !== "t" && v !== undefined));

/** Map an ACP session/update to log events. */
export function toEvents(u: any): AgentEvent[] {
  if (u?.sessionUpdate === "tool_call") return [{ t: "tool_call", id: u.toolCallId, kind: u.kind ?? "other", status: u.status ?? "pending" }];
  if (u?.sessionUpdate === "tool_call_update" && u.status) return [{ t: "tool_update", id: u.toolCallId, status: u.status }];
  if (u?.sessionUpdate === "agent_message_chunk" && typeof u.content?.text === "string") return [{ t: "reply", text: u.content.text }];
  if (u?.sessionUpdate === "usage_update")
    return [{
      t: "usage",
      used: typeof u.used === "number" ? u.used : undefined,
      size: typeof u.size === "number" ? u.size : undefined,
      cost: u.cost?.currency === "USD" && typeof u.cost.amount === "number" ? Math.round(u.cost.amount * 1e6) : undefined,
    }];
  return [];
}

/** Stage statuses that mean the harness, not the config, failed: they end the stage and are kept out of comparisons. */
export const isHarnessFailure = (status: string) => ["timeout", "agent_error", "refusal"].includes(status) || status.startsWith("harness_");

/** Permission policy: allow the stage's tool kinds; calls to jig proxy tools are already allowlisted by the proxy. */
export function decidePermission(allowKinds: string[], proxyTools: string[], params: any) {
  const kind: string = params?.toolCall?.kind ?? "other";
  const described = JSON.stringify(params?.toolCall ?? {}); // inspected in memory only
  const proxyCall = proxyTools.some((t) => described.includes(t));
  const allow = proxyCall || kind === "think" || allowKinds.includes(kind);
  const opts: { kind: string; optionId: string }[] = params?.options ?? [];
  const opt = opts.find((o) => o.kind === (allow ? "allow_once" : "reject_once")) ?? opts.find((o) => o.kind.startsWith(allow ? "allow" : "reject"));
  return {
    key: `${proxyCall ? "jig" : kind}:${allow ? "allow" : "reject"}`,
    outcome: opt ? { outcome: "selected", optionId: opt.optionId } : { outcome: "cancelled" },
  };
}

export type GateVerdict = { next: "done"; status: string } | { next: "retry"; status: string; feedback: string };

/** After a turn: stop, or send feedback for another round. `warn` gets one non-blocking feedback round. */
export function evaluateGates(results: { c: Check; r: CheckResult }[], round: number, maxRounds: number, warnUsed: boolean): GateVerdict {
  if (results.some(({ c, r }) => c.role === "block" && r.status === "error")) return { next: "done", status: "gate_error" };
  const failed = results.filter(({ c, r }) => r.status === "fail" && c.role !== "shadow");
  const blocking = failed.some(({ c }) => c.role === "block");
  const canRetry = round < maxRounds;
  if (blocking) return canRetry ? { next: "retry", status: "fail_gate", feedback: feedback(failed) } : { next: "done", status: "fail_gate" };
  if (failed.length && canRetry && !warnUsed) return { next: "retry", status: "pass", feedback: feedback(failed) };
  return { next: "done", status: "pass" };
}

const feedback = (failed: { c: Check; r: CheckResult }[]) => `${failed.map(({ c, r }) => render(c, r)).join("\n\n")}\n\nFix these and finish the task.`;

/** Status after hidden checks and required tools, given the status after gates. */
export function finalStatus(gateStatus: string, hidden: { c: Check; r: CheckResult }[], require: string[], usedTools: Set<string>): string {
  if (gateStatus !== "pass") return gateStatus;
  if (hidden.some(({ c, r }) => c.role === "block" && r.status !== "pass" && r.status !== "identity")) return "fail_hidden";
  if (require.some((t) => !usedTools.has(t))) return "fail_require";
  return "pass";
}

export const diffStats = (numstat: string) =>
  numstat
    .split("\n")
    .filter(Boolean)
    .map((l) => l.split("\t").map(Number))
    .reduce((a, [x, y]) => ({ files: a.files + 1, added: a.added + (x || 0), deleted: a.deleted + (y || 0) }), { files: 0, added: 0, deleted: 0 });

const num = (k: string, v: number | undefined) => (typeof v === "number" && Number.isFinite(v) ? { [k]: Math.round(v) } : {});

// ---------- edges: agent, git, telemetry ----------

const emitGate = (sink: Sink, ctx: Ctx) => (round: number) => ({ c, r }: { c: Check; r: CheckResult }) =>
  sink.emit(ctx, { span: "gate", slot: c.slot, plugin: c.plugin, role: c.role, visibility: c.visibility, round, status: r.status, findings: r.findings, ms: r.ms });

export type StageResult = { id: string; status: string; rounds: number; tokens: number; ms: number; sha: string; branch: string; worktree: string };

type StageInput = { l: Loaded; id: string; stage: Stage; plugins: Map<string, Plugin>; project: string; runDir: string; base: string; task: string; ctx: Ctx; sink: Sink };

async function runStage(p: StageInput): Promise<StageResult> {
  const { l, id, stage, sink } = p;
  const t0 = Date.now();
  const ctx: Ctx = { ...p.ctx, stage: id, harness: parseHarness(stage.harness).id };
  const stageDir = join(p.runDir, id);
  const wt = join(stageDir, "wt");
  const branch = `jig/${p.ctx.run}/${id}`;
  mkdirSync(stageDir, { recursive: true });
  git(p.project, ["worktree", "add", "-q", "-b", branch, wt, p.base]);

  const dirs = binDirs(wt, p.project, JIG_ROOT);
  const checks = stageChecks(l.cfg, p.plugins, stage, l.dir);
  const upstreams = upstreamsFor(l.cfg, stage, l.dir);
  const proxyTools = proxyToolNames(checks, upstreams);
  const log: AgentEvent[] = []; // append-only

  const s = await openSession({
    stage, checks, upstreams, cwd: wt, stageDir, ctx, telemetry: TELEMETRY, binDirs: dirs, applyOptions: true,
    handlers: {
      notification: (method, params) => method === "session/update" && log.push(...toEvents(params?.update)),
      request: (method, params) => {
        if (method !== "session/request_permission") throw new Error("not supported by jig");
        const d = decidePermission(stage.allow_kinds, proxyTools, params);
        log.push({ t: "permission", key: d.key });
        return { outcome: d.outcome };
      },
    },
  });
  sink.emit(ctx, { span: "stage.start", ...(s.agentVersion ? { agent_version: s.agentVersion } : {}) });
  const gate = emitGate(sink, ctx);

  const turn = async (round: number, text: string) => {
    const start = log.length;
    const tt = Date.now();
    const r = await s.conn
      .request("session/prompt", { sessionId: s.sessionId, prompt: [{ type: "text", text }] }, stage.timeout_s * 1000)
      .then((x: any) => ({ stop: String(x?.stopReason ?? "unknown"), usage: (x?.usage ?? {}) as Record<string, number> }))
      .catch((e: Error) => ({ stop: /timeout/.test(e.message) ? "timeout" : "agent_error", usage: {} as Record<string, number> }));
    if (r.stop === "timeout") s.conn.notify("session/cancel", { sessionId: s.sessionId });
    const events = log.slice(start);
    const reply = events.flatMap((e) => (e.t === "reply" ? [e.text] : [])).join("");
    const stop = s.adapter.replyStatus?.(reply) ?? r.stop;
    const t = summarizeTurn(events);
    sink.emit(ctx, {
      span: "turn", round, ms: Date.now() - tt, stop_reason: stop, tool_calls_by_kind: t.kinds, tool_calls_final: t.final, permissions: t.permissions,
      ...num("tokens_in", r.usage.inputTokens), ...num("tokens_out", r.usage.outputTokens), ...num("tokens_total", r.usage.totalTokens),
      ...num("tokens_cached_read", r.usage.cachedReadTokens), ...num("context_used", t.used), ...num("context_size", t.size), ...num("cost_micro_usd", t.cost),
    });
    return { stop, tokens: r.usage.totalTokens ?? 0 };
  };

  // rounds: prompt → gates → feedback, recursively, until done or max_rounds
  const rounds = async (round: number, text: string, warnUsed: boolean, tokens: number): Promise<{ status: string; rounds: number; tokens: number }> => {
    const r = await turn(round, text);
    const total = tokens + r.tokens;
    if (isHarnessFailure(r.stop)) return { status: r.stop, rounds: round, tokens: total };
    const results = checks.gates.map((c) => ({ c, r: runCheck(c, wt, dirs) }));
    results.forEach(gate(round));
    const v = evaluateGates(results, round, stage.max_rounds, warnUsed);
    return v.next === "retry" ? rounds(round + 1, v.feedback, warnUsed || v.status === "pass", total) : { status: v.status, rounds: round, tokens: total };
  };

  const prose = stage.prose ? `${readFileSync(resolve(l.dir, stage.prose), "utf8").trim()}\n\n` : "";
  const g = await rounds(1, `${prose}## Task\n${stage.prompt.replaceAll("{task}", p.task)}`, false, 0).finally(() => s.conn.close());

  // hidden checks: the agent never sees their content or result
  const hidden = checks.hidden.map((c) => ({ c, r: runCheck(c, wt, dirs) }));
  hidden.forEach(gate(g.rounds));
  const usedTools = new Set(
    readEvents(TELEMETRY).flatMap((e) => (e.span === "tool" && e.run === ctx.run && e.stage === id && e.status === "ok" ? [`${e.server}__${e.tool}`] : [])),
  );
  const status = finalStatus(g.status, hidden, stage.require, usedTools);

  // handoff: commit whatever the stage produced
  git(wt, ["add", "-A"]);
  if (git(wt, ["status", "--porcelain"]) !== "") git(wt, ["commit", "-q", "-m", `jig: ${id} (${p.ctx.run})`]);
  const head = git(wt, ["rev-parse", "HEAD"]);
  const d = diffStats(git(wt, ["diff", "--numstat", p.base, head]));
  const ms = Date.now() - t0;
  sink.emit(ctx, { span: "stage.end", status, rounds: g.rounds, ms, tokens_total: g.tokens, files_changed: d.files, lines_added: d.added, lines_deleted: d.deleted });
  return { id, status, rounds: g.rounds, tokens: g.tokens, ms, sha: head, branch, worktree: wt };
}

export type RunResult = { run: string; status: string; fp: string; stages: StageResult[]; ms: number };

export async function runWorkflow(p: { l: Loaded; project: string; task: string; taskId?: string; base?: string; quiet?: boolean }): Promise<RunResult> {
  const project = git(resolve(p.project), ["rev-parse", "--show-toplevel"]);
  const plugins = loadPlugins(p.l.cfg, p.l.dir);
  const fp = fingerprint(p.l, plugins);
  const run = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const runDir = join(JIG_HOME, "runs", run);
  mkdirSync(runDir, { recursive: true });
  const ctx: Ctx = { run, variant: p.l.variant.replace("/", "."), fp, task: p.taskId ?? `t-${sha(p.task).slice(0, 8)}` };
  const sink = createSink(TELEMETRY, "kernel");
  const say = (s: string) => p.quiet || process.stdout.write(s);
  const t0 = Date.now();
  const stages = Object.entries(p.l.cfg.workflow);
  sink.emit(ctx, { span: "run.start", stages_total: stages.length });

  // stages run in order; each starts from the previous stage's commit; the first failure stops the run
  type Acc = { base: string; results: StageResult[]; status: string };
  const acc = await stages.reduce<Promise<Acc>>(async (prev, [id, stage]) => {
    const a = await prev;
    if (a.status !== "pass") return a;
    say(`  ${id} (${stage.harness}) ... `);
    try {
      const r = await runStage({ l: p.l, id, stage, plugins, project, runDir, base: a.base, task: p.task, ctx, sink });
      say(`${r.status}  rounds=${r.rounds} tokens=${r.tokens} ${(r.ms / 1000).toFixed(1)}s\n`);
      return { base: r.sha, results: [...a.results, r], status: r.status };
    } catch (e) {
      say(`error: ${(e as Error).message}\n`);
      return { ...a, status: "error" };
    }
  }, Promise.resolve({ base: git(project, ["rev-parse", p.base ?? "HEAD"]), results: [], status: "pass" }));

  const ms = Date.now() - t0;
  sink.emit(ctx, { span: "run.end", status: acc.status, ms, tokens_total: acc.results.reduce((a, r) => a + r.tokens, 0) });
  const result = { run, status: acc.status, fp, stages: acc.results, ms };
  // local run record: paths and branches stay on this machine, telemetry has none of them
  writeFileSync(join(runDir, "run.json"), JSON.stringify({ ...result, variant: p.l.variant, factory: p.l.path, project }, null, 2));
  if (sink.rejected()) console.error(`jig: ${sink.rejected()} telemetry record(s) rejected`);
  return result;
}

export const runExists = (run: string) => existsSync(join(JIG_HOME, "runs", run));
