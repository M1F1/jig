// The kernel: runs the workflow stage by stage. Each stage gets its own git worktree
// (created from the previous stage's commit), a hermetic agent session, gates after each
// turn with feedback up to max_rounds, hidden checks at the end, and a commit as handoff.
// The kernel never calls an LLM itself and does not manage the agent's context.
//
// Style: decisions are pure functions of data (permission, gate verdict, turn summary);
// IO (agent, git, telemetry) stays at the edges.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Loaded, type Stage, isIdentityStage, nextStage, parseHarness, topology } from "./config.ts";
import { decide, permissionsProse, subjectOf } from "./permissions.ts";
import { type Check, type CheckResult, type Plugin, loadPlugins, render, runCheck } from "./plugins.ts";
import { openSession, proxyToolNames, stageChecks, upstreamsFor } from "./session.ts";
import { type Ctx, type Sink, type TelemetryEvent, createSink, readEvents } from "./telemetry.ts";
import { JIG_HOME, JIG_ROOT, binDirs, canonical, git, sha } from "./util.ts";

export const TELEMETRY = join(JIG_HOME, "telemetry.jsonl");
const DEBUG_PERMISSIONS = (process.env.JIG_DEBUG ?? "").split(",").includes("permissions");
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
  const usages = events.filter((e) => e.t === "usage");
  const usage = usages.reduce((a, e) => ({ ...a, ...stripUndefined(e) }), {} as { used?: number; size?: number; cost?: number });
  return {
    start: usages.find((e) => e.used !== undefined)?.used,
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

/**
 * Permission policy. Calls to jig proxy tools are already allowlisted by the proxy; everything else
 * is decided by the stage's rules (`permissions`), falling back to `allow_kinds`. The command or path
 * is inspected in memory only: the recorded key is `<kind>:<allow|reject>[:<rule id>]`.
 */
export function decidePermission(stage: Pick<Stage, "allow_kinds" | "permissions">, proxyTools: string[], params: any, cwd: string) {
  const tc = params?.toolCall ?? {};
  const kind: string = tc.kind ?? "other";
  const described = JSON.stringify(tc);
  const proxyCall = proxyTools.some((t) => described.includes(t));
  const d = proxyCall || kind === "think" ? { allow: true, rule: "kind" } : decide(stage.permissions, stage.allow_kinds, kind, subjectOf(tc), cwd);
  const opts: { kind: string; optionId: string }[] = params?.options ?? [];
  const opt = opts.find((o) => o.kind === (d.allow ? "allow_once" : "reject_once")) ?? opts.find((o) => o.kind.startsWith(d.allow ? "allow" : "reject"));
  return {
    key: `${proxyCall ? "jig" : kind}:${d.allow ? "allow" : "reject"}${d.rule === "kind" ? "" : `:${d.rule}`}`,
    outcome: opt ? { outcome: "selected", optionId: opt.optionId } : { outcome: "cancelled" },
  };
}

/**
 * Context guard: the first context size of a stage's first turn should match earlier runs with the
 * same fingerprint, stage and harness. A deviation beyond `tolerance` means something outside the
 * config reached the agent (user config, account skills), so the run is kept out of comparisons.
 */
export function contextVerdict(history: number[], value: number | undefined, tolerance: number, minSamples: number): "ok" | "polluted" | "unknown" {
  if (value === undefined || history.length < minSamples) return "unknown";
  const s = [...history].sort((a, b) => a - b);
  const median = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  return Math.abs(value - median) <= tolerance * median ? "ok" : "polluted";
}

/** Earlier first-turn starting context sizes for the same fingerprint, stage and harness. */
export const contextHistory = (ev: TelemetryEvent[], key: { fp: string; stage: string; harness: string }, exceptRun: string) =>
  ev.flatMap((e) =>
    e.span === "turn" && e.round === 1 && e.run !== exceptRun && e.fp === key.fp && e.stage === key.stage && e.harness === key.harness && e.context_start !== undefined
      ? [e.context_start]
      : [],
  );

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

export type StageResult = {
  id: string; visit: number; status: string; rounds: number; tokens: number; ms: number; sha: string; branch: string; worktree: string; context: string; next: string;
};

type StageInput = {
  l: Loaded; id: string; visit: number; stage: Stage; plugins: Map<string, Plugin>; project: string; runDir: string; base: string; task: string; ctx: Ctx; sink: Sink;
};

/** Visit 1 of "implement" lives in implement/, visit 2 in implement.2/ (branch jig/<run>/implement.2). */
const visitName = (id: string, visit: number) => (visit === 1 ? id : `${id}.${visit}`);

async function runStage(p: StageInput): Promise<StageResult> {
  const { l, id, stage, sink } = p;
  const t0 = Date.now();
  const harness = parseHarness(stage.harness).id;
  const ctx: Ctx = { ...p.ctx, stage: id, harness, ...(p.visit > 1 ? { visit: p.visit } : {}) };
  const name = visitName(id, p.visit);
  if (isIdentityStage(stage)) {
    // an empty node: no agent, no checks; the previous commit passes through
    const next = nextStage(l.cfg, id, "pass");
    sink.emit(ctx, { span: "stage.start" });
    sink.emit(ctx, { span: "stage.end", status: "pass", rounds: 0, ms: 0, tokens_total: 0, files_changed: 0, lines_added: 0, lines_deleted: 0, next });
    return { id, visit: p.visit, status: "pass", rounds: 0, tokens: 0, ms: 0, sha: p.base, branch: "", worktree: "", context: "unknown", next };
  }
  const stageDir = join(p.runDir, name);
  const wt = join(stageDir, "wt");
  const branch = `jig/${p.ctx.run}/${name}`;
  mkdirSync(stageDir, { recursive: true });
  git(p.project, ["worktree", "add", "-q", "-b", branch, wt, p.base]);

  const dirs = binDirs(wt, p.project, JIG_ROOT);
  const checks = stageChecks(l.cfg, p.plugins, stage, l.dir);
  const upstreams = upstreamsFor(l.cfg, stage, l.dir);
  const proxyTools = proxyToolNames(checks, upstreams);
  const log: AgentEvent[] = []; // append-only, in memory

  const s = await openSession({
    stage, checks, upstreams, cwd: wt, stageDir, ctx, telemetry: TELEMETRY, binDirs: dirs, applyOptions: true,
    handlers: {
      notification: (method, params) => method === "session/update" && log.push(...toEvents(params?.update)),
      request: (method, params) => {
        if (method !== "session/request_permission") throw new Error("not supported by jig");
        const d = decidePermission(stage, proxyTools, params, wt);
        log.push({ t: "permission", key: d.key });
        // local debugging only (like run.json): the command stays on this machine, never in telemetry
        if (DEBUG_PERMISSIONS) appendFileSync(join(stageDir, "permissions.log"), `${d.key}\t${JSON.stringify(subjectOf(params?.toolCall ?? {}) ?? null)}\n`);
        return { outcome: d.outcome };
      },
    },
  });
  sink.emit(ctx, { span: "stage.start", ...(s.agentVersion ? { agent_version: s.agentVersion } : {}) });
  const gate = emitGate(sink, ctx);
  let contextStart: number | undefined; // first turn's starting context, for the guard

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
    if (round === 1) contextStart = t.start;
    sink.emit(ctx, {
      span: "turn", round, ms: Date.now() - tt, stop_reason: stop, tool_calls_by_kind: t.kinds, tool_calls_final: t.final, permissions: t.permissions,
      ...num("tokens_in", r.usage.inputTokens), ...num("tokens_out", r.usage.outputTokens), ...num("tokens_total", r.usage.totalTokens),
      ...num("tokens_cached_read", r.usage.cachedReadTokens), ...num("context_used", t.used), ...num("context_start", t.start),
      ...num("context_size", t.size), ...num("cost_micro_usd", t.cost),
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
  const rules = permissionsProse(stage.allow_kinds, stage.permissions);
  const g = await rounds(1, `${prose}${rules ? `${rules}\n\n` : ""}## Task\n${stage.prompt.replaceAll("{task}", p.task)}`, false, 0).finally(() => s.conn.close());

  // hidden checks: the agent never sees their content or result
  const hidden = isHarnessFailure(g.status) ? [] : checks.hidden.map((c) => ({ c, r: runCheck(c, wt, dirs) }));
  hidden.forEach(gate(g.rounds));
  const ev = readEvents(TELEMETRY);
  const usedTools = new Set(
    ev.flatMap((e) => (e.span === "tool" && e.run === ctx.run && e.stage === id && (e.visit ?? 1) === p.visit && e.status === "ok" ? [`${e.server}__${e.tool}`] : [])),
  );
  const status = finalStatus(g.status, hidden, stage.require, usedTools);
  const guard = l.cfg.context_guard;
  const context = guard.enabled
    ? contextVerdict(contextHistory(ev, { fp: ctx.fp, stage: id, harness }, ctx.run), contextStart, guard.tolerance, guard.min_samples)
    : "unknown";
  const next = isHarnessFailure(status) ? "end" : nextStage(l.cfg, id, status);

  // handoff: commit whatever the stage produced
  git(wt, ["add", "-A"]);
  if (git(wt, ["status", "--porcelain"]) !== "") git(wt, ["commit", "-q", "-m", `jig: ${name} (${p.ctx.run})`]);
  const head = git(wt, ["rev-parse", "HEAD"]);
  const d = diffStats(git(wt, ["diff", "--numstat", p.base, head]));
  const ms = Date.now() - t0;
  sink.emit(ctx, {
    span: "stage.end", status, rounds: g.rounds, ms, tokens_total: g.tokens, files_changed: d.files, lines_added: d.added, lines_deleted: d.deleted, context, next,
  });
  return { id, visit: p.visit, status, rounds: g.rounds, tokens: g.tokens, ms, sha: head, branch, worktree: wt, context, next };
}

export type RunResult = { run: string; status: string; fp: string; topo: string; stages: StageResult[]; ms: number };

/** Pure: the run's status once the graph reached "end" (or stopped). */
export const runStatus = (results: StageResult[], stopped?: string) => stopped ?? results.at(-1)?.status ?? "error";

export async function runWorkflow(p: { l: Loaded; project: string; task: string; taskId?: string; base?: string; quiet?: boolean }): Promise<RunResult> {
  const project = git(resolve(p.project), ["rev-parse", "--show-toplevel"]);
  const plugins = loadPlugins(p.l.cfg, p.l.dir);
  const fp = fingerprint(p.l, plugins);
  const run = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const runDir = join(JIG_HOME, "runs", run);
  mkdirSync(runDir, { recursive: true });
  const topo = topology(p.l.cfg);
  const ctx: Ctx = { run, variant: p.l.variant.replace("/", "."), fp, topo, task: p.taskId ?? `t-${sha(p.task).slice(0, 8)}` };
  const sink = createSink(TELEMETRY, "kernel");
  const say = (s: string) => p.quiet || process.stdout.write(s);
  const t0 = Date.now();
  const cfg = p.l.cfg;
  sink.emit(ctx, { span: "run.start", stages_total: Object.keys(cfg.workflow).length });

  // walk the graph from config (R4: edges come from factory.yaml, never from the agent);
  // each stage starts from the previous stage's commit
  type Walk = { results: StageResult[]; stopped?: string };
  const step = async (id: string, base: string, visits: Record<string, number>, results: StageResult[]): Promise<Walk> => {
    if (id === "end") return { results };
    const stage = cfg.workflow[id];
    const visit = (visits[id] ?? 0) + 1;
    if (visit > stage.max_visits) {
      say(`  ${id}: max_visits (${stage.max_visits}) reached\n`);
      return { results, stopped: "max_visits" };
    }
    say(`  ${visitName(id, visit)} (${stage.harness}) ... `);
    try {
      const r = await runStage({ l: p.l, id, visit, stage, plugins, project, runDir, base, task: p.task, ctx, sink });
      say(`${r.status}  rounds=${r.rounds} tokens=${r.tokens} ${(r.ms / 1000).toFixed(1)}s${r.context === "polluted" ? "  context=polluted" : ""}${r.next !== "end" && r.status !== "pass" ? `  → ${r.next}` : ""}\n`);
      return step(r.next, r.sha, { ...visits, [id]: visit }, [...results, r]);
    } catch (e) {
      say(`error: ${(e as Error).message}\n`);
      return { results, stopped: "error" };
    }
  };
  const walk = await step(cfg.start ?? Object.keys(cfg.workflow)[0], git(project, ["rev-parse", p.base ?? "HEAD"]), {}, []);
  const status = runStatus(walk.results, walk.stopped);

  const ms = Date.now() - t0;
  sink.emit(ctx, { span: "run.end", status, ms, tokens_total: walk.results.reduce((a, r) => a + r.tokens, 0), stages_run: walk.results.length });
  const result = { run, status, fp, topo, stages: walk.results, ms };
  // local run record: paths and branches stay on this machine, telemetry has none of them
  writeFileSync(join(runDir, "run.json"), JSON.stringify({ ...result, variant: p.l.variant, factory: p.l.path, project }, null, 2));
  if (sink.rejected()) console.error(`jig: ${sink.rejected()} telemetry record(s) rejected`);
  return result;
}

export const runExists = (run: string) => existsSync(join(JIG_HOME, "runs", run));
