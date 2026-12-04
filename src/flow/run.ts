// The kernel: runs the workflow stage by stage. Each stage gets its own git worktree
// (created from the previous stage's commit), a hermetic agent session, gates after each
// turn with feedback up to max_rounds, hidden checks at the end, and a commit as handoff.
// The kernel never calls an LLM itself and does not manage the agent's context.
//
// Style: decisions are pure functions of data (permission, gate verdict, turn summary);
// IO (agent, git, telemetry) stays at the edges.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Loaded, type Stage, type Swarm, billingFor, isHumanStage, isIdentityStage, isSwarmStage, lessonsMode, nextStage, parseHarness, swarmsFrom, topology } from "./config.ts";
import { type McpCall, adapter } from "./harness.ts";
import { trackProgress } from "./usage-run.ts";
import { todoCount } from "@jig/contracts/todos.ts";
import { subagentSummary } from "@jig/contracts/subagents.ts";
import { runJudge } from "./judge-run.ts";
import { type PoolContext, type PoolEntry, lessonsSection } from "../context/lessons.ts";
import { committedAt, lessonPool, saveDiff } from "../context/lessons-run.ts";
import { workspaceDir } from "../context/project.ts";
import { fileProposals } from "../context/wiki-run.ts";
import { promptSection, workspaceCommit } from "../context/workspace-run.ts";
import { type FileChange, type FileDiff, type Live, type LiveEvent, type SessionStart, createLive, lineCounts, liveFile } from "@jig/contracts/live.ts";
import { type ReportedModel, emptyModels, modelOfUpdate, reduceModels, runModelIds, tally } from "@jig/contracts/models.ts";
import { type Verdict, handoffText, noteBytes, resumePrompt, sections } from "./review.ts";
import type { RpcHandlers } from "@jig/contracts/rpc.ts";
import { decide, permissionsProse, subjectOf } from "./permissions.ts";
import { type Check, type CheckResult, type Plugin, loadPlugins, render, runCheck } from "./plugins.ts";
import { runnerFor } from "./runner.ts";
import { SMOKE_PLUGIN, addresses, stackSection } from "./stack-plan.ts";
import { type StackState, type UpResult, downStack, keepStack, refreshStack, serveStack, stateFile, upStack } from "./stack-run.ts";
import { type OpenedSession, openSession, proxyToolNames, stageChecks, stageFiles, upstreamsFor } from "./session.ts";
import { type Ctx, Id, type Sink, TELEMETRY, type TelemetryEvent, createSink, readEvents } from "@jig/contracts/telemetry.ts";
import { behaviourFingerprint, fingerprint } from "./fingerprint.ts";
import { isHarnessFailure } from "./metrics.ts";
import type { RunPolicy } from "./run-policy.ts";
import { describe } from "./graph.ts";
import type { GraphJson } from "@jig/contracts/run-files.ts";
import { JIG_HOME, addArgs, binDirs, git, linkWorkspace, sha } from "@jig/contracts/util.ts";
import { readMachine, traceMode } from "@jig/contracts/machine.ts";
import type { TraceMode } from "@jig/contracts/trace.ts";
import { JIG_ROOT } from "./root.ts";
import { captureEnv, envId } from "./env.ts";
import { agentStage, orchestratorBrief, parseSubtasks, pool, subtasksCheck, swarmHandoff, swarmStatus } from "./swarm.ts";
import { type ProxyTeam, deliveryText, expiryText, firstLineOf } from "./team.ts";

export { TELEMETRY, fingerprint, isHarnessFailure };
/** A resumed session rejected its prompt: the visit starts again with a new session. Never recorded. */
const REFUSED = "resume_refused";
/** What a stage with `todos: ask` is told. */
export const TODOS_ASK = "Keep a todo list with your todo tool: write it before you start, and update it as you finish each item.";
const DEBUG_PERMISSIONS = (process.env.JIG_DEBUG ?? "").split(",").includes("permissions");

// ---------- pure core ----------

/** What the agent did, as an append-only log. Turn statistics are reductions over it. */
export type AgentEvent =
  | { t: "tool_call"; id: string; kind: string; status: string }
  | { t: "tool_update"; id: string; status: string }
  | { t: "usage"; used?: number; size?: number; cost?: number }
  | { t: "permission"; key: string }
  | { t: "limit"; status: string } // what the harness says about its subscription limit
  | { t: "reply"; text: string; id?: string }; // agent message text: in memory only, never recorded

/** Pure: the agent's reply: its message chunks, one message per line start. */
export const replyOf = (events: AgentEvent[]) =>
  events.reduce(
    (a, e) => (e.t === "reply" ? { id: e.id, text: `${a.text}${a.text && e.id !== a.id ? "\n" : ""}${e.text}` } : a),
    { text: "" } as { id?: string; text: string },
  ).text;

/** Pure: did the harness last say its limit refuses requests? */
export const limitRejected = (events: AgentEvent[]) => events.flatMap((e) => (e.t === "limit" ? [e.status] : [])).at(-1) === "rejected";

/** Pure: a visit that failed while the harness's limit refused requests failed for that. */
export const quotaStatus = (status: string, rejected: boolean) => (rejected && status !== "pass" && status !== "stopped" ? "harness_quota" : status);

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
  if (u?.sessionUpdate === "agent_message_chunk" && typeof u.content?.text === "string") return [{ t: "reply", text: u.content.text, ...(typeof u.messageId === "string" ? { id: u.messageId } : {}) }];
  if (u?.sessionUpdate === "usage_update")
    return [{
      t: "usage",
      used: typeof u.used === "number" ? u.used : undefined,
      size: typeof u.size === "number" ? u.size : undefined,
      cost: u.cost?.currency === "USD" && typeof u.cost.amount === "number" ? Math.round(u.cost.amount * 1e6) : undefined,
    }];
  return [];
}

/** Runs a person stepped into (messages, pauses, stops) are kept out of comparisons, like harness failures. */
export const isSteered = (e: { interventions?: number; status?: string }) => (e.interventions ?? 0) > 0 || e.status === "stopped";

/**
 * Permission policy. Calls to jig proxy tools are already allowlisted by the proxy; everything else
 * is decided by the stage's rules (`permissions`), falling back to `allow_kinds`. The command or path
 * is inspected in memory only: the recorded key is `<kind>:<allow|reject>[:<rule id>]`.
 */
/** Edge: the worktree as the agent may name it: its path and its real path (/var → /private/var on macOS). */
const roots = (cwd: string) => {
  try {
    return [...new Set([cwd, realpathSync(cwd)])];
  } catch {
    return [cwd];
  }
};

export function decidePermission(stage: Pick<Stage, "allow_kinds" | "permissions">, proxyTools: string[], params: any, cwd: string, mcp?: { call?: McpCall }) {
  const tc = params?.toolCall ?? {};
  const kind: string = tc.kind ?? "other";
  const proxyCall = mcp
    ? mcp.call?.server === "jig" && mcp.call.id === tc.toolCallId && proxyTools.includes(mcp.call.tool)
    : proxyTools.some((t) => {
        const name = `mcp__jig__${t}`;
        const hasCommand = tc.rawInput?.command !== undefined || tc.rawInput?.cmd !== undefined;
        return !hasCommand && (tc.name === name || tc.title === name || tc.title === `jig: ${t}`);
      });
  const d = proxyCall || mcp || kind === "think"
    ? { allow: proxyCall || !mcp, rule: "kind" }
    : decide(stage.permissions, stage.allow_kinds, kind, subjectOf(tc), roots(cwd));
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

/** One agent session of a run, as telemetry names it. */
const visitOf = (e: { run: string; stage?: string; visit?: number; agent?: number }) => `${e.run} ${e.stage} ${e.visit ?? 1} ${e.agent ?? 0}`;

/**
 * Earlier first-turn starting context sizes for the same fingerprint, stage and harness. A resumed
 * visit starts with what its session already holds, and one shown lessons with what earlier runs
 * happened to teach, so neither says anything about the config.
 */
export const contextHistory = (ev: TelemetryEvent[], key: { fp: string; stage: string; harness: string }, exceptRun: string) => {
  const apart = new Set(
    ev.flatMap((e) => ((e.span === "stage.start" && e.session === "resumed") || (e.span === "lessons" && e.shown > 0) ? [visitOf(e)] : [])),
  );
  return ev.flatMap((e) =>
    e.span === "turn" && e.round === 1 && e.run !== exceptRun && e.fp === key.fp && e.stage === key.stage && e.harness === key.harness && e.context_start !== undefined && !apart.has(visitOf(e))
      ? [e.context_start]
      : [],
  );
};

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

/**
 * Status after hidden checks, required tools and the verdict, given the status after gates.
 * `verdict` is undefined for a stage that gives none, and null when a stage that must gave no valid
 * one. A missing or rejecting verdict comes before the hidden checks: their result, which the agents
 * never see, must not change where the graph goes from a review.
 */
export function finalStatus(gateStatus: string, hidden: { c: Check; r: CheckResult }[], require: string[], usedTools: Set<string>, verdict?: { approve: boolean } | null): string {
  if (gateStatus !== "pass") return gateStatus;
  if (verdict === null) return "fail_require";
  if (verdict && !verdict.approve) return "fail_review";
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

const emitGate = (sink: Sink, ctx: Ctx, live: Live, at: { stage: string; visit: number }) => (round: number) => ({ c, r }: { c: Check; r: CheckResult }) => {
  sink.emit(ctx, { span: "gate", slot: c.slot, plugin: c.plugin, role: c.role, visibility: c.visibility, round, status: r.status, findings: r.findings, ms: r.ms });
  live.emit({
    e: "gate", ...at, round, slot: c.slot, plugin: c.plugin, visibility: c.visibility, role: c.role, status: r.status, findings: r.findings,
    ...(r.status === "fail" || r.status === "error" ? { text: render(c, r) } : {}),
    ...(Object.keys(r.metrics).length ? { metrics: r.metrics } : {}),
  });
};

export type StageResult = {
  id: string; visit: number; status: string; rounds: number; tokens: number; ms: number; sha: string; branch: string; worktree: string; context: string; next: string;
  handoff?: string; // what the next stage is told: notes, a swarm's merge report, a review
  models?: string[]; // the model ids the harness reported for this visit
};

/** An agent session kept open between a stage's visits (`session: resume`), with its worktree. */
type Kept = {
  session: OpenedSession; stageDir: string; wt: string; linked: string[];
  head: string; // the commit its last visit ended with
  to: { current?: RpcHandlers }; // where the session's updates and requests go: the visit that is running
};

/** Edge: end a kept session; its worktree lets go of its branch, so that a new one may take the name. */
async function release(k: Kept) {
  try {
    git(k.wt, ["checkout", "-q", "--detach"]);
  } catch {
    // a broken worktree holds no branch anyone needs
  }
  await k.session.conn.close();
}

/** Edge: bring a kept session's worktree to the commit the next visit starts from; false when it cannot continue. */
function reattach(k: Kept, branch: string, base: string): boolean {
  if (k.session.conn.exited()) return false;
  try {
    git(k.wt, ["checkout", "-q", "-f", "-B", branch, base]);
    return true;
  } catch {
    return false;
  }
}

/** Edge: what the proxy wrote for the kernel, if anything. */
const readJson = <T>(file: string): T | undefined => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : undefined);

/**
 * What a person can do to the stage that is running. The stage installs it while it runs; the run
 * routes commands from every adapter (terminal, editor) to it.
 */
type Controller = {
  steer: (text: string, from?: string) => void; // from: the agent a team message came from
  pause: () => void;
  interrupt: (text: string) => void;
  stop: () => void;
  answer: (approve: boolean, text?: string) => void;
};

/** A run's human side: the current controller, notes waiting for the next prompt, counters. */
type Human = { live: Live; current?: Controller; stopped: boolean; notes: string[]; total: number; stage: number };

type StageInput = {
  l: Loaded; id: string; visit: number; stage: Stage; plugins: Map<string, Plugin>; project: string; runDir: string; base: string; prevBase: string; task: string;
  ctx: Ctx; sink: Sink; human: Human; say: (s: string) => void;
  start: string; // the commit the run started from (`base` is this stage's): `{base}` in checks
  handoff?: string; // from the previous stage, added to the first prompt
  kept: Map<string, Kept>; // the run's open sessions, by stage id
  pool: PoolEntry[]; // the earlier runs stages with `lessons` learn from, chosen when the run started
  keepStack?: boolean; // stacks stay up after their stage
  source: string; // the repo the run's worktrees are copies of (a benchmark's snapshot: its origin)
  /** A swarm agent: telemetry names the swarm stage with an index and role; the live view uses `id` (swarm/subtask). */
  agent?: { swarm: string; index: number; role: string; name: string; notes: string[]; control: (c: Controller | undefined) => void; team?: ProxyTeam };
};

/** Visit 1 of "implement" lives in implement/, visit 2 in implement.2/ (branch jig/<run>/implement.2). */
const visitName = (id: string, visit: number) => (visit === 1 ? id : `${id}.${visit}`);

/** Pure: a person's notes as a prompt section. */
export const notesSection = (notes: string[]) => (notes.length ? `## Notes from a person\n${notes.map((n) => `- ${n.replaceAll("\n", "\n  ")}`).join("\n")}` : "");

/** Edge: what changed between two commits, with contents for the person to review (small text files only). */
function changes(repo: string, from: string, to: string): FileDiff[] {
  if (from === to) return [];
  const show = (rev: string, path: string) => {
    try {
      const t = git(repo, ["show", `${rev}:${path}`]);
      return t.length > 64 * 1024 ? null : t;
    } catch {
      return null;
    }
  };
  return git(repo, ["diff", "--name-only", from, to]).split("\n").filter(Boolean).slice(0, 30).map((path) => {
    const oldText = show(from, path);
    const newText = show(to, path);
    return { path, oldText, newText, ...lineCounts(oldText, newText) };
  });
}

/** What a stage produced: paths with status and line counts (local only: the live log, never telemetry). */
export function fileChanges(repo: string, from: string, to: string, renames = true): FileChange[] {
  if (from === to) return [];
  // paths as they are (no octal quoting), so that globs can match them
  const diff = (format: string) => git(repo, ["-c", "core.quotePath=false", "diff", format, renames ? "-M" : "--no-renames", from, to]);
  const status = new Map(diff("--name-status").split("\n").filter(Boolean).map((l) => {
    const [s, ...paths] = l.split("\t");
    return [paths[paths.length - 1], s[0]] as const;
  }));
  return diff("--numstat").split("\n").filter(Boolean).map((l) => {
    const [a, d, ...rest] = l.split("\t");
    const raw = rest.join("\t");
    // renames come as "old => new" or "dir/{old => new}"
    const path = raw.includes(" => ") ? raw.replace(/\{[^}]* => ([^}]*)\}/, "$1").replace(/^.* => /, "").replace("//", "/") : raw;
    return { path, status: status.get(path) ?? "M", added: a === "-" ? 0 : Number(a), deleted: d === "-" ? 0 : Number(d) };
  });
}

/**
 * Edge: the tree of the worktree as it is now, made with an index of its own, so that the agent's
 * index stays untouched. Nothing when git cannot (the turn's changes are then not recorded).
 */
function treeOf(wt: string, index: string, linked: string[]): string | undefined {
  const run = (args: string[]) => spawnSync("git", args, { cwd: wt, env: { ...process.env, GIT_INDEX_FILE: index }, encoding: "utf8" });
  const done = [["read-tree", "HEAD"], addArgs(linked)].every((args) => run(args).status === 0);
  const tree = done ? run(["write-tree"]) : undefined;
  rmSync(index, { force: true });
  return tree?.status === 0 ? tree.stdout.trim() : undefined;
}

/** Where a stage's checks run. */
type CheckSite = { at: { stage: string; visit: number }; ctx: Ctx; wt: string; linked: string[]; dirs: string[] };

/** Edge: run checks one after another on a stage's worktree: each a command, or a judge's sessions. */
function runChecks(p: Pick<StageInput, "l" | "stage" | "project" | "task" | "base" | "start" | "human">, checks: Check[], on: CheckSite): Promise<{ c: Check; r: CheckResult }[]> {
  const one = (c: Check) =>
    c.judge
      ? runJudge({
          check: c, stage: p.stage, runner: runnerFor(p.l.cfg, p.stage), at: on.at, task: p.task, base: p.base, wt: on.wt, project: p.project, linked: on.linked, binDirs: on.dirs,
          ctx: { ...on.ctx, harness: parseHarness(c.judge.params.harness).id },
          stopped: () => p.human.stopped,
          onSample: (sample, s, model) => p.human.live.emit({ e: "judge", ...on.at, slot: c.slot, sample, ...s, ...(model ? { model: model.id, ...(model.configured ? { model_configured: true } : {}) } : {}) }),
        })
      : runCheck(c, on.wt, on.dirs, p.start);
  return checks.reduce<Promise<{ c: Check; r: CheckResult }[]>>(async (acc, c) => [...(await acc), { c, r: await one(c) }], Promise.resolve([]));
}

/** Edge: the checks as they run beside a stack: the smoke check learns where it is. */
const withStack = (checks: Check[], file: string | undefined): Check[] =>
  file ? checks.map((c) => (c.plugin === SMOKE_PLUGIN ? { ...c, env: { ...c.env, JIG_STACK_STATE: file } } : c)) : checks;

/** Edge: bring the running system up to the worktree's code before a smoke check looks at it. */
const refreshFor = async (checks: Check[], stack: StackState | undefined) => {
  if (stack && checks.some((c) => c.plugin === SMOKE_PLUGIN)) await refreshStack(stateFile(stack));
};

/** A stage's stack: how it came up, and the one way down (a second call does nothing). */
type Stacked = { up: UpResult; stats: { stack_up_ms: number; stack_ok: boolean }; down: () => Promise<void> };

/** Edge: bring the stage's stack up from its worktree. When it does not come up, the logs stay in the stage's directory. */
async function stackFor(p: StageInput, ref: string, at: { stage: string; visit: number }, wt: string, stageDir: string, linked: string[]): Promise<Stacked> {
  const { live } = p.human;
  const runner = runnerFor(p.l.cfg, p.stage);
  const up = await upStack({
    home: JIG_HOME, ref, by: "flow", worktree: wt, source: p.source, linked,
    ...(runner === "host" ? {} : { agentNetwork: runner.docker.network === "none" ? ("internal" as const) : ("open" as const) }),
  });
  if (!up.ok) {
    writeFileSync(join(stageDir, "stack-error.log"), `${up.error}\n\n${up.logs}\n`);
    p.say(`\n  ${at.stage}: stack ${ref} did not come up: ${up.error.split("\n")[0]} (${join(stageDir, "stack-error.log")})\n  `);
  }
  live.emit({ e: "stack.up", ...at, stack: ref, services: up.ok ? Object.keys(up.state.original) : [], ms: up.ms, ok: up.ok, ...(up.ok ? {} : { error: up.error }) });
  let gone = false;
  const down = async () => {
    if (gone || !up.ok) return;
    gone = true;
    if (p.keepStack) {
      keepStack(up.state);
      p.say(`\n  ${at.stage}: stack kept: jig stack down ${ref} --id ${up.state.id}\n  `);
      return;
    }
    const r = await downStack(up.state);
    if (r.error) p.say(`\n  ${at.stage}: the stack did not go down: ${r.error} (jig stack down ${ref} --id ${up.state.id})\n  `);
    live.emit({ e: "stack.down", ...at, ms: r.ms });
  };
  return { up, stats: { stack_up_ms: up.ms, stack_ok: up.ok }, down };
}

/** A human stage: show the previous stage's changes and wait for approve or reject. */
async function humanStage(p: StageInput, ctx: Ctx): Promise<StageResult> {
  const { id, human } = p;
  const t0 = Date.now();
  const at = { stage: id, visit: p.visit };
  p.sink.emit(ctx, { span: "stage.start" });
  human.live.emit({ e: "stage.start", ...at, harness: "human" });
  const question = p.stage.prompt.replaceAll("{task}", p.task);
  human.live.emit({ e: "waiting", stage: id, for: "approval", question, diff: changes(p.project, p.prevBase, p.base) });
  p.say(`waiting for approval (jig watch, or jig steer <run> /approve | /reject <why>) ... `);
  const answer = await new Promise<{ approve: boolean; text?: string } | null>((resolve) => {
    let needReason = false;
    // typing instead of choosing means "change this"
    const reject = (text: string) => resolve({ approve: false, text });
    human.current = {
      steer: (text) => reject(text),
      interrupt: (text) => reject(text),
      pause: () => {},
      stop: () => resolve(null),
      answer: (approve, text) => {
        if (approve) return resolve({ approve, text });
        if (text) return reject(text);
        if (!needReason) human.live.emit({ e: "waiting", stage: id, for: "reason" });
        needReason = true;
      },
    };
  });
  human.current = undefined;
  if (answer) human.live.emit({ e: "answer", stage: id, approve: answer.approve, ...(answer.text ? { text: answer.text } : {}) });
  if (answer?.text) human.notes.push(`${answer.approve ? `Approved at ${id}` : `Changes requested at ${id}`}: ${answer.text}`);
  const status = answer === null ? "stopped" : answer.approve ? "pass" : "fail_human";
  const next = status === "stopped" ? "end" : nextStage(p.l.cfg, id, status);
  const ms = Date.now() - t0;
  p.sink.emit(ctx, { span: "stage.end", status, rounds: 0, ms, tokens_total: 0, files_changed: 0, lines_added: 0, lines_deleted: 0, next });
  human.live.emit({ e: "stage.end", ...at, status, next, rounds: 0, tokens: 0, ms, files: 0, added: 0, deleted: 0, branch: "" });
  // what the previous stage said passes through: it is for the next agent
  return { id, visit: p.visit, status, rounds: 0, tokens: 0, ms, sha: p.base, branch: "", worktree: "", context: "unknown", next, handoff: p.handoff };
}

/** Edge: one visit of a stage. Whatever happens, a session it does not keep for a later visit is closed. */
async function runStage(p: StageInput): Promise<StageResult> {
  const closers: (() => Promise<void>)[] = [];
  const last: (() => Promise<void>)[] = []; // after the others: a stack's network is in use until the agent's container is gone
  try {
    return await visitStage(p, (close) => closers.push(close), (close) => last.push(close));
  } finally {
    await Promise.all(closers.map((close) => close()));
    await Promise.all(last.map((close) => close()));
  }
}

async function visitStage(p: StageInput, opened: (close: () => Promise<void>) => void, afterwards: (close: () => Promise<void>) => void): Promise<StageResult> {
  const { l, id, stage, sink, human } = p;
  const { live } = human;
  const t0 = Date.now();
  const harness = parseHarness(stage.harness).id;
  const ctx: Ctx = p.agent
    ? { ...p.ctx, stage: p.agent.swarm, harness, ...(p.visit > 1 ? { visit: p.visit } : {}), agent: p.agent.index, agent_role: p.agent.role }
    : { ...p.ctx, stage: id, harness, ...(p.visit > 1 ? { visit: p.visit } : {}) };
  const at = { stage: id, visit: p.visit };
  const name = p.agent?.name ?? visitName(id, p.visit);
  if (!p.agent) human.stage = 0;
  if (isHumanStage(stage)) return humanStage(p, ctx);
  if (isSwarmStage(stage)) return runSwarm({ ...p, stage }, ctx);
  if (isIdentityStage(stage)) {
    // an empty node: no agent, no checks; the previous commit passes through
    const next = nextStage(l.cfg, id, "pass");
    sink.emit(ctx, { span: "stage.start" });
    sink.emit(ctx, { span: "stage.end", status: "pass", rounds: 0, ms: 0, tokens_total: 0, files_changed: 0, lines_added: 0, lines_deleted: 0, next });
    live.emit({ e: "stage.start", ...at, harness });
    live.emit({ e: "stage.end", ...at, status: "pass", next, rounds: 0, tokens: 0, ms: 0, files: 0, added: 0, deleted: 0, branch: "" });
    return { id, visit: p.visit, status: "pass", rounds: 0, tokens: 0, ms: 0, sha: p.base, branch: "", worktree: "", context: "unknown", next, handoff: p.handoff };
  }
  const branch = `jig/${p.ctx.run}/${name}`;
  // `session: resume`: the previous visit's session continues in its worktree, if it still can
  const prior = p.kept.get(id);
  p.kept.delete(id);
  const resumed = prior && reattach(prior, branch, p.base) ? prior : undefined;
  if (prior && !resumed) await release(prior);
  const how: SessionStart = resumed ? "resumed" : stage.session === "resume" && p.visit > 1 ? "fresh_fallback" : "fresh";
  const stageDir = resumed?.stageDir ?? join(p.runDir, name);
  const wt = resumed?.wt ?? join(stageDir, "wt");
  if (!resumed) {
    mkdirSync(stageDir, { recursive: true });
    // -B: a visit that could not resume may have made the branch already
    git(p.project, ["worktree", "add", "-q", "-B", branch, wt, p.base]);
  }
  const linked = resumed?.linked ?? linkWorkspace(p.project, wt, l.cfg.workspace.link);
  const files = stageFiles(stageDir);
  [files.verdict, files.note].forEach((f) => rmSync(f, { force: true }));
  // what the agent proposed for the project's wiki goes to the workspace, however the visit ends
  if (stage.context)
    opened(async () => {
      try {
        fileProposals(workspaceDir(JIG_HOME, stage.context!), files.proposals);
      } catch (e) {
        p.say(`  ${id}: the wiki proposals stay in ${files.proposals}: ${(e as Error).message}\n`);
      }
    });
  if (stage.session === "resume") writeFileSync(files.visit, String(p.visit));
  const mode = lessonsMode(stage);
  if (mode) writeFileSync(files.lessons, JSON.stringify(p.pool));
  // a resumed session has been shown them
  const lessons = mode === "prompt" && !resumed ? lessonsSection(p.task, p.pool) : { text: undefined, shown: [] };

  // the running system, before the agent starts: a stack that does not come up is not the agent's failure
  const stacked = stage.stack ? await stackFor(p, stage.stack, at, wt, stageDir, linked) : undefined;
  if (stacked) afterwards(stacked.down);
  if (stacked && !stacked.up.ok) {
    if (resumed) await release(resumed);
    const status = "stack_error";
    const ms = Date.now() - t0;
    sink.emit(ctx, { span: "stage.start" });
    live.emit({ e: "stage.start", ...at, harness });
    sink.emit(ctx, { span: "stage.end", status, rounds: 0, ms, tokens_total: 0, files_changed: 0, lines_added: 0, lines_deleted: 0, next: "end", ...stacked.stats });
    live.emit({ e: "stage.end", ...at, status, next: "end", rounds: 0, tokens: 0, ms, files: 0, added: 0, deleted: 0, branch: "" });
    return { id, visit: p.visit, status, rounds: 0, tokens: 0, ms, sha: p.base, branch: "", worktree: wt, context: "unknown", next: "end" };
  }
  const stack = stacked?.up.ok ? stacked.up.state : undefined;
  const stackState = stack && stateFile(stack);
  if (stackState) {
    const stop = serveStack(files.stack, stackState, !!stack.network);
    afterwards(async () => stop());
  }

  const dirs = binDirs(wt, p.project, JIG_ROOT);
  const declared = stageChecks(l.cfg, p.plugins, stage, l.dir, p.ctx.task);
  const own = { gates: withStack(declared.gates, stackState), agentTools: withStack(declared.agentTools, stackState), hidden: withStack(declared.hidden, stackState) };
  // an orchestrator: its subtask file is checked for the swarms it feeds (a bad plan is gate feedback)
  const feeds = p.agent ? [] : swarmsFrom(l.cfg, id);
  const checks = { ...own, gates: [...own.gates, ...feeds.map((f) => subtasksCheck(f.id, l.path, l.variant))] };
  const upstreams = upstreamsFor(l.cfg, stage, l.dir);
  const proxyTools = proxyToolNames(checks, upstreams, p.agent?.team, undefined, stage);
  const log: AgentEvent[] = []; // append-only, in memory
  let reported: ReportedModel[] = []; // the models the harness names in this visit's usage updates
  // Edge: ACP notifications and approval requests share call IDs within this visit.
  const mcpApproval = adapter(harness).mcpApproval;
  const mcpCalls = new Map<string, McpCall>();
  let turnActive = false;
  // a resumed visit starts once its session has taken the prompt: until then it may still fall back
  let announce = () => {};

  // live tokens and the todo list: written only once the visit has started
  const progress = trackProgress(live, at, () => announced);
  opened(async () => progress.stop());

  const handlers: RpcHandlers = {
    notification: (method, params) => {
      if (method !== "session/update") return;
      if (turnActive) announce();
      const update = params?.update;
      const mcpCall = mcpApproval?.callOf(update);
      if (mcpCall) mcpCalls.set(mcpCall.id, mcpCall);
      if (update?.sessionUpdate === "tool_call_update" && ["completed", "failed"].includes(update.status)) mcpCalls.delete(update.toolCallId);
      log.push(...toEvents(update));
      const model = modelOfUpdate(update);
      if (model) reported = tally(reported, model);
      const limit = adapter(harness).limitsOf?.(update)?.status;
      if (limit) log.push({ t: "limit", status: limit });
      live.emit({ e: "agent", ...at, ...progress.tag(update), update });
      progress.update(update);
    },
    request: (method, params) => {
      if (method !== "session/request_permission") throw new Error("not supported by jig");
      announce();
      const mcp = mcpApproval?.isApproval(params) ? { call: mcpCalls.get(params?.toolCall?.toolCallId) } : undefined;
      const d = decidePermission(stage, proxyTools, params, wt, mcp);
      log.push({ t: "permission", key: d.key });
      const subject = subjectOf(params?.toolCall ?? {});
      // the command or path stays on this machine (live log, debug log), never in telemetry
      live.emit({ e: "permission", ...at, key: d.key, allow: /:allow/.test(d.key), ...(typeof subject === "string" ? { subject } : {}) });
      if (DEBUG_PERMISSIONS) appendFileSync(join(stageDir, "permissions.log"), `${d.key}\t${JSON.stringify(subject ?? null)}\n`);
      return { outcome: d.outcome };
    },
  };
  const to: Kept["to"] = resumed?.to ?? {};
  to.current = handlers;

  const s = resumed?.session ?? (await openSession({
    stage, runner: runnerFor(l.cfg, stage), billing: billingFor(l.cfg, stage), checks, upstreams, cwd: wt, stageDir, ctx, telemetry: TELEMETRY, binDirs: dirs, applyOptions: true, live: liveFile(p.runDir), liveAt: at, team: p.agent?.team, base: p.start,
    links: linked.map((l) => join(p.project, l)),
    network: stack?.network,
    handlers: {
      notification: (method, params) => to.current?.notification?.(method, params),
      request: (method, params) => {
        if (!to.current?.request) throw new Error("no visit of this stage is running");
        return to.current.request(method, params);
      },
    },
  }));
  progress.attach(s.adapter.transcripts?.(process.env, roots(wt), s.sessionId) ?? []);
  opened(() => (p.kept.get(id)?.session === s ? Promise.resolve() : s.conn.close()));
  // the model id is an identifier and may go to telemetry; its display name is free text and stays local
  const idOk = s.model && Id.safeParse(s.model.id).success;
  let announced = false;
  let heldPrompt: LiveEvent | undefined;
  announce = () => {
    if (announced) return;
    announced = true;
    sink.emit(ctx, { span: "stage.start", billing: billingFor(l.cfg, stage), session: how, ...(s.agentVersion ? { agent_version: s.agentVersion } : {}), ...(idOk ? { model: s.model!.id } : {}) });
    live.emit({ e: "stage.start", ...at, harness, tools: proxyTools, billing: billingFor(l.cfg, stage), session: how, ...(s.model ? { model: s.model.id, ...(s.model.name ? { model_name: s.model.name } : {}) } : {}) });
    if (mode) live.emit({ e: "lessons", ...at, mode, pool: p.pool.length, shown: lessons.shown });
    if (heldPrompt) live.emit(heldPrompt);
  };
  if (!resumed) announce();
  const gate = emitGate(sink, ctx, live, at);
  let contextStart: number | undefined; // first turn's starting context, for the guard
  const site: CheckSite = { at, ctx, wt, linked, dirs };

  // ----- the person's side of this stage -----
  const queued: string[] = p.agent ? [...p.agent.notes] : human.notes.splice(0); // notes for the next prompt
  const taken = p.agent ? [] : [...queued]; // given back if this visit has to start again
  const setControl = p.agent?.control ?? ((c: Controller | undefined) => (human.current = c));
  let steering = true; // until the harness says it has no _session/steering
  let paused = false;
  let resumeWith: string | undefined;
  let wake: ((text: string | null) => void) | undefined;
  const cancelTurn = () => turnActive && s.conn.notify("session/cancel", { sessionId: s.sessionId });
  const steerEvent = (text: string, via: "injected" | "queued" | "resumed", from?: string) => live.emit({ e: "steer", stage: id, text, via, ...(from ? { from } : {}) });
  const queue = (text: string, from?: string) => {
    queued.push(text);
    steerEvent(text, "queued", from);
  };
  setControl({
    steer: (text, from) => {
      if (wake) {
        const w = wake;
        wake = undefined;
        steerEvent(text, "resumed", from);
        return w(text);
      }
      if (paused) {
        resumeWith = text;
        return steerEvent(text, "resumed", from);
      }
      if (!turnActive || !steering) return queue(text, from);
      // mid-turn: OpenCode, Claude and Codex accept it (docs/PRD.md 11.1); otherwise after the turn
      s.conn
        .request<any>("_session/steering", { sessionId: s.sessionId, prompt: [{ type: "text", text }] }, 30_000)
        .then((r) => (r?.outcome === "injected" || r?.outcome === "startedNewTurn" ? steerEvent(text, "injected", from) : queue(text, from)))
        .catch((e: Error) => {
          if (/not found|unsupported|unknown method/i.test(e.message)) steering = false;
          queue(text, from);
        });
    },
    pause: () => {
      if (paused || wake) return;
      paused = true;
      cancelTurn();
    },
    interrupt: (text) => {
      resumeWith = text;
      live.emit({ e: "steer", stage: id, text, via: "resumed" });
      if (!paused) {
        paused = true;
        cancelTurn();
      }
    },
    stop: () => {
      cancelTurn();
      if (wake) {
        const w = wake;
        wake = undefined;
        w(null);
      }
    },
    answer: () => {},
  });
  /** After a pause: the message to continue with, or null when the run was stopped. */
  const afterPause = async (): Promise<string | null> => {
    announce();
    paused = false;
    let text: string | null;
    if (resumeWith === undefined) {
      text = await new Promise<string | null>((res) => {
        wake = res;
        live.emit({ e: "waiting", stage: id, for: "message" });
      });
    } else {
      text = resumeWith;
    }
    resumeWith = undefined;
    return human.stopped ? null : text;
  };

  const turn = async (round: number, text: string) => {
    const start = log.length;
    const tt = Date.now();
    if (stage.verdict) rmSync(files.verdict, { force: true }); // only the last round's verdict counts
    const index = join(stageDir, "round.index");
    const before = treeOf(wt, index, linked);
    progress.turnStart();
    turnActive = true;
    const r = await s.conn
      .request("session/prompt", { sessionId: s.sessionId, prompt: [{ type: "text", text }] }, stage.timeout_s * 1000)
      .then((x: any) => ({ stop: String(x?.stopReason ?? "unknown"), usage: (x?.usage ?? {}) as Record<string, number>, error: "" }))
      .catch((e: Error) => ({ stop: /timeout/.test(e.message) ? "timeout" : "agent_error", usage: {} as Record<string, number>, error: e.message }))
      .finally(() => (turnActive = false));
    if (r.stop === "timeout") s.conn.notify("session/cancel", { sessionId: s.sessionId });
    // a resumed session that rejects the prompt before doing anything cannot continue
    if (!announced && r.stop === "agent_error" && !human.stopped) return { stop: r.stop, tokens: 0, refused: true };
    announce();
    progress.turnEnd(round, r.usage);
    const events = log.slice(start);
    // an exhausted plan is said in the reply, or in the error the turn failed with
    const said = s.adapter.replyStatus?.(replyOf(events)) ?? s.adapter.replyStatus?.(r.error) ?? r.stop;
    const stop = isHarnessFailure(said) ? quotaStatus(said, limitRejected(log)) : said;
    const t = summarizeTurn(events);
    const after = treeOf(wt, index, linked);
    if (round === 1) contextStart = t.start;
    sink.emit(ctx, {
      span: "turn", round, ms: Date.now() - tt, stop_reason: stop, tool_calls_by_kind: t.kinds, tool_calls_final: t.final, permissions: t.permissions,
      ...num("tokens_in", r.usage.inputTokens), ...num("tokens_out", r.usage.outputTokens), ...num("tokens_total", r.usage.totalTokens),
      ...num("tokens_cached_read", r.usage.cachedReadTokens), ...num("context_used", t.used), ...num("context_start", t.start),
      ...num("context_size", t.size), ...num("cost_micro_usd", t.cost),
    });
    live.emit({
      e: "turn", ...at, round, ms: Date.now() - tt, stop,
      ...num("tokens_in", r.usage.inputTokens), ...num("tokens_out", r.usage.outputTokens), ...num("tokens_total", r.usage.totalTokens),
      ...num("tokens_cached", r.usage.cachedReadTokens), ...num("context_used", t.used), ...num("context_size", t.size), ...(typeof t.cost === "number" ? { cost: t.cost / 1e6 } : {}), // live: USD; telemetry: micro-USD
      ...(before && after ? { changes: fileChanges(wt, before, after) } : {}),
    });
    return { stop, tokens: r.usage.totalTokens ?? 0 };
  };

  type Rounds = { status: string; rounds: number; tokens: number };
  type Why = "task" | "gates" | "notes" | "message";
  // rounds: prompt → gates → feedback, recursively, until done or max_rounds. Rounds started by a
  // person (`extra`) do not use up max_rounds.
  const rounds = async (round: number, text: string, why: Why, warnUsed: boolean, tokens: number, extra: number): Promise<Rounds> => {
    if (human.stopped) return { status: "stopped", rounds: round - 1, tokens };
    if (paused) {
      const msg = await afterPause();
      if (msg === null) return { status: "stopped", rounds: round - 1, tokens };
      return rounds(round, `${text}\n\n${notesSection([msg])}`, why, warnUsed, tokens, extra);
    }
    const prompt: LiveEvent = { e: "prompt", ...at, round, text, why };
    if (announced) live.emit(prompt);
    else heldPrompt = prompt;
    const r = await turn(round, text);
    if (r.refused) return { status: REFUSED, rounds: 0, tokens: 0 };
    const total = tokens + r.tokens;
    if (human.stopped) return { status: "stopped", rounds: round, tokens: total };
    if (paused) {
      const msg = await afterPause();
      if (msg === null) return { status: "stopped", rounds: round, tokens: total };
      return rounds(round + 1, msg, "message", warnUsed, total, extra + 1);
    }
    if (isHarnessFailure(r.stop)) return { status: r.stop, rounds: round, tokens: total };
    await refreshFor(checks.gates, stack);
    const results = await runChecks(p, checks.gates, site);
    results.forEach(gate(round));
    if (human.stopped) return { status: "stopped", rounds: round, tokens: total }; // a judge takes a while
    const v = evaluateGates(results, round - extra, stage.max_rounds, warnUsed);
    const notes = notesSection(queued.splice(0));
    if (v.next === "retry") return rounds(round + 1, `${v.feedback}${notes ? `\n\n${notes}` : ""}`, "gates", warnUsed || v.status === "pass", total, extra);
    if (notes) return rounds(round + 1, `${notes}\n\nTake these into account and finish the task.`, "notes", warnUsed, total, extra + 1);
    return { status: v.status, rounds: round, tokens: total };
  };

  const ask = stage.todos === "ask" ? `\n\n${TODOS_ASK}` : "";
  const prose = stage.prose ? `${readFileSync(resolve(l.dir, stage.prose), "utf8").trim()}\n\n` : "";
  const rules = permissionsProse(stage.allow_kinds, stage.permissions);
  const notes = notesSection(queued.splice(0));
  const projectContext = stage.context ? promptSection(workspaceDir(JIG_HOME, stage.context), stage.context, p.task) : undefined;
  const brief = feeds.map((f) => `\n\n${orchestratorBrief(f.id, f.swarm)}`).join("");
  // a resumed session has the stage's rules and the task: it is told only what is new
  const running = stack ? `\n\n${stackSection(addresses(stack.def, stack.ports), !!stack.network)}` : "";
  const first = resumed
    ? resumePrompt({ changed: git(wt, ["-c", "core.quotePath=false", "diff", "--name-only", resumed.head, p.base]).split("\n").filter(Boolean), handoff: p.handoff, notes }) + running
    :`${prose}${rules ? `${rules}\n\n` : ""}## Task\n${stage.prompt.replaceAll("{task}", p.task)}${brief}${ask}${lessons.text ? `\n\n${lessons.text}` : ""}${projectContext ? `\n\n${projectContext}` : ""}${running}${p.handoff ? `\n\n${p.handoff}` : ""}${notes ? `\n\n${notes}` : ""}`;
  const g = await rounds(1, first, "task", false, 0, 0).finally(() => {
    setControl(undefined);
    if (!p.agent) human.notes.push(...queued.splice(0)); // a late note goes to the next stage
    to.current = undefined;
  });

  if (g.status === REFUSED && resumed) {
    human.notes.unshift(...taken);
    await release(resumed);
    return runStage(p); // no session is kept for the stage now: it starts fresh (fresh_fallback)
  }
  announce();

  // a session goes on only while the run may come back to its stage
  const skipChecks = isHarnessFailure(g.status) || g.status === "stopped";
  const mayReturn = stage.session === "resume" && !p.agent && p.visit < stage.max_visits && !skipChecks;
  if (!mayReturn) await s.conn.close(); // before the hidden checks: nothing of the agent runs beside them

  // hidden checks: the agent never sees their content or result
  if (!skipChecks) await refreshFor(checks.hidden, stack);
  const hidden = skipChecks ? [] : await runChecks(p, checks.hidden, site);
  hidden.forEach(gate(g.rounds));
  await stacked?.down(); // after the stage's gates
  const ev = readEvents(TELEMETRY);
  const usedTools = new Set(
    ev.flatMap((e) =>
      e.span === "tool" && e.run === ctx.run && e.stage === ctx.stage && (e.visit ?? 1) === p.visit && e.agent === ctx.agent && e.status === "ok" ? [`${e.server}__${e.tool}`] : [],
    ),
  );
  // what the agent left for the next stage: content for the live log, numbers for telemetry
  const note = stage.handoff && !skipChecks ? readJson<{ text: string }>(files.note)?.text : undefined;
  const verdict = stage.verdict && !skipChecks ? readJson<Verdict>(files.verdict) : undefined;
  if (mode) {
    const calls = ev.filter((e) => e.span === "tool" && e.server === "history" && e.run === ctx.run && e.stage === ctx.stage && (e.visit ?? 1) === p.visit && e.agent === ctx.agent);
    sink.emit(ctx, { span: "lessons", mode, pool: p.pool.length, shown: lessons.shown.length, history_calls: calls.length });
  }
  if (note !== undefined) {
    sink.emit(ctx, { span: "handoff", bytes: noteBytes(note) });
    live.emit({ e: "handoff", ...at, text: note });
  }
  if (verdict) {
    sink.emit(ctx, { span: "verdict", approve: verdict.approve, comments: verdict.comments.length });
    live.emit({ e: "verdict", ...at, ...verdict });
  }
  const judged = g.status === "stopped" ? "stopped" : finalStatus(g.status, hidden, stage.require, usedTools, stage.verdict ? (verdict ?? null) : undefined);
  const status = quotaStatus(judged, limitRejected(log));
  const guard = l.cfg.context_guard;
  const context = guard.enabled && !resumed && !lessons.shown.length
    ? contextVerdict(contextHistory(ev, { fp: ctx.fp, stage: ctx.stage!, harness }, ctx.run), contextStart, guard.tolerance, guard.min_samples)
    : "unknown";
  const next = p.agent || isHarnessFailure(status) || status === "stopped" ? "end" : nextStage(l.cfg, id, status);

  // handoff: commit whatever the stage produced
  git(wt, addArgs(linked));
  if (git(wt, ["diff", "--cached", "--name-only"]) !== "") git(wt, ["commit", "-q", "-m", `jig: ${name} (${p.ctx.run})`]);
  const head = git(wt, ["rev-parse", "HEAD"]);
  const d = diffStats(git(wt, ["diff", "--numstat", p.base, head]));
  const ms = Date.now() - t0;
  const side = subagentSummary(progress.finish());
  progress.stop();
  const todos = progress.todos();
  sink.emit(ctx, {
    ...(todos ? { todos_total: todos.length, todos_done: todoCount(todos).done } : {}),
    ...(side.count ? { subagents: side.count, subagent_tokens: side.tokens, subagent_types: side.types } : {}),
    span: "stage.end", status, rounds: g.rounds, ms, tokens_total: g.tokens, files_changed: d.files, lines_added: d.added, lines_deleted: d.deleted, context, next,
    ...(human.stage ? { interventions: human.stage } : {}),
    ...(reported.length ? { models: reported.map((m) => m.id) } : {}),
    ...stacked?.stats,
  });
  const models = reported.map((m) => m.id);
  live.emit({ e: "stage.end", ...at, status, next, rounds: g.rounds, tokens: g.tokens, ms, files: d.files, added: d.added, deleted: d.deleted, branch, changes: fileChanges(wt, p.base, head), ...(models.length ? { models } : {}) });
  if (mayReturn && next !== "end") p.kept.set(id, { session: s, stageDir, wt, linked, head, to });
  const handoff = handoffText({ stage: id, visit: p.visit, note, verdict }) || undefined;
  return { id, visit: p.visit, status, rounds: g.rounds, tokens: g.tokens, ms, sha: head, branch, worktree: wt, context, next, handoff, models };
}

/**
 * A swarm stage: one agent per subtask from the orchestrator (at most `parallel` at a time), each a
 * full stage of its own (worktree, harness, role permissions and gates); then their branches are
 * merged into the swarm's worktree and the swarm stage's own gates run on the result.
 */
async function runSwarm(p: StageInput & { stage: Stage & { swarm: Swarm } }, ctx: Ctx): Promise<StageResult> {
  const { l, id, stage, human, sink } = p;
  const sw = stage.swarm;
  const live = human.live;
  const t0 = Date.now();
  const at = { stage: id, visit: p.visit };
  const name = visitName(id, p.visit);
  sink.emit(ctx, { span: "stage.start" });
  live.emit({ e: "stage.start", ...at, harness: "swarm" });

  const end = (r: Omit<StageResult, "id" | "visit" | "ms" | "context">, extra: { agents: number; conflicts: number; failed: number; files?: { files: number; added: number; deleted: number } }) => {
    const ms = Date.now() - t0;
    const d = extra.files ?? { files: 0, added: 0, deleted: 0 };
    sink.emit(ctx, {
      span: "stage.end", status: r.status, rounds: r.rounds, ms, tokens_total: r.tokens, files_changed: d.files, lines_added: d.added, lines_deleted: d.deleted, next: r.next,
      agents: extra.agents, conflicts: extra.conflicts, failed: extra.failed,
    });
    // in the live view the agents carry the tokens and files: the swarm row adds no second count
    live.emit({ e: "stage.end", ...at, status: r.status, next: r.next, rounds: 0, tokens: 0, ms, files: d.files, added: d.added, deleted: d.deleted, branch: r.branch });
    return { ...r, id, visit: p.visit, ms, context: "unknown" };
  };

  // the plan comes from the commit this stage starts from (the orchestrator's, passed through)
  const text = (() => {
    try {
      return git(p.project, ["show", `${p.base}:${sw.file}`]);
    } catch {
      return null;
    }
  })();
  const plan = parseSubtasks(text, sw);
  if (!plan.subtasks) {
    live.emit({ e: "gate", ...at, round: 1, slot: `swarm.${id}`, plugin: "subtasks", visibility: "gate", status: "fail", findings: plan.problems.length, text: `No valid plan:\n${plan.problems.join("\n")}` });
    const next = nextStage(l.cfg, id, "fail");
    return end({ status: "fail", rounds: 0, tokens: 0, sha: p.base, branch: "", worktree: "", next }, { agents: 0, conflicts: 0, failed: 0 });
  }
  const subs = plan.subtasks;
  const stages = subs.map((s) => agentStage(l.cfg, stage, s, subs));
  const liveId = (s: { id: string }) => `${id}/${s.id}`;
  live.emit({
    e: "swarm.start", ...at, parallel: sw.parallel,
    agents: subs.map((s, i) => ({ id: liveId(s), subtask: s.id, role: s.role, harness: stages[i].harness, ...(stages[i].options.model ? { model: stages[i].options.model } : {}), task: s.task, ...(s.files ? { files: s.files } : {}) })),
  });

  // a person's commands: "@<subtask> message" goes to that agent, everything else to all running agents
  const controls = new Map<string, Controller>();
  const each = (f: (c: Controller) => void) => [...controls.values()].forEach(f);
  human.current = {
    steer: (t) => {
      const m = /^@([a-z0-9-]+(?:\/[a-z0-9-]+)?)\s+([\s\S]+)$/.exec(t); // @api or @build/api
      const one = m ? controls.get(m[1].includes("/") ? m[1] : `${id}/${m[1]}`) : undefined;
      return one ? one.steer(m![2]) : each((c) => c.steer(t));
    },
    pause: () => each((c) => c.pause()),
    interrupt: (t) => each((c) => c.interrupt(t)),
    stop: () => each((c) => c.stop()),
    answer: () => {},
  };
  const notes = human.notes.splice(0);

  // agents that talk: the proxies write `message` events to the live log; this follows it and hands each
  // message to the recipient's session (Controller.steer: mid-turn where the harness can, else next round)
  const team = sw.team;
  const held = new Map<string, { text: string; from: string }[]>(); // for an agent that has not started yet
  const answered = new Set<number>();
  const finished = new Set<string>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const deliver = (to: string, text: string, from: string) => {
    const c = controls.get(to);
    if (c) c.steer(text, from);
    else if (!finished.has(to)) held.set(to, [...(held.get(to) ?? []), { text, from }]);
  };
  const stopTeam =
    team &&
    live.subscribe((e) => {
      if (e.e === "stage.end") finished.add(e.stage);
      if (e.e !== "message") return;
      if (e.kind === "answer") return void (e.reply_to !== undefined && answered.add(e.reply_to));
      deliver(e.to, deliveryText(e), e.stage);
      if (e.kind === "ask") {
        // the proxy ends the wait itself; the recipient is told once that nobody waits any more
        timers.add(setTimeout(() => !answered.has(e.id) && !finished.has(e.to) && deliver(e.to, expiryText(e), e.stage), team.ask_timeout_s * 1000));
      }
    });
  const proxyTeam: ProxyTeam | undefined = team && {
    ...team,
    agents: subs.map((s) => ({ id: liveId(s), role: s.role, task: firstLineOf(s.task) })),
  };
  const stopped = (s: { id: string }): StageResult => ({ id: liveId(s), visit: 1, status: "stopped", rounds: 0, tokens: 0, ms: 0, sha: p.base, branch: "", worktree: "", context: "unknown", next: "end" });
  const agents = await pool(subs, sw.parallel, async (s, i) => {
    if (human.stopped) return stopped(s);
    try {
      return await runStage({
        ...p, id: liveId(s), visit: 1, stage: stages[i],
        agent: {
          swarm: id, index: i + 1, role: s.role, name: `${name}-${s.id}`, notes,
          control: (c) => {
            if (!c) return void controls.delete(liveId(s));
            controls.set(liveId(s), c);
            held.get(liveId(s))?.splice(0).forEach((m) => c.steer(m.text, m.from)); // sent before this agent started
          },
          team: proxyTeam,
        },
      });
    } catch (e) {
      live.emit({ e: "stage.end", stage: liveId(s), visit: 1, status: "agent_error", next: "end", rounds: 0, tokens: 0, ms: 0, files: 0, added: 0, deleted: 0, branch: "" });
      p.say(`  ${liveId(s)}: ${(e as Error).message}\n`);
      return { ...stopped(s), status: "agent_error" };
    }
  });
  human.current = undefined;
  stopTeam?.();
  timers.forEach(clearTimeout);

  // fan-in: merge the agents that passed, in plan order; a conflicting branch is left out and reported
  const stageDir = join(p.runDir, name);
  const wt = join(stageDir, "wt");
  const branch = `jig/${p.ctx.run}/${name}`;
  mkdirSync(stageDir, { recursive: true });
  git(p.project, ["worktree", "add", "-q", "-b", branch, wt, p.base]);
  const linked = linkWorkspace(p.project, wt, l.cfg.workspace.link); // the swarm's own gates run on the merged tree
  const tryMerge = (r: StageResult) => {
    try {
      git(wt, ["merge", "--no-ff", "-q", "-m", `jig: merge ${r.id} (${p.ctx.run})`, r.branch]);
      return true;
    } catch {
      try {
        git(wt, ["merge", "--abort"]);
      } catch {
        // nothing to abort
      }
      return false;
    }
  };
  const merges = subs.map((s, i) => ({ s, r: agents[i], merged: agents[i].status === "pass" && !!agents[i].branch && tryMerge(agents[i]) }));
  const merged = merges.filter((m) => m.merged).map((m) => m.s.id);
  const conflicts = merges.filter((m) => !m.merged && m.r.status === "pass" && m.r.branch).map((m) => m.s.id);
  const failed = merges.filter((m) => m.r.status !== "pass").map((m) => m.s.id);
  const head = git(wt, ["rev-parse", "HEAD"]);
  live.emit({ e: "swarm.end", ...at, merged, conflicts, failed, branch });

  // the swarm stage's own gates check the merged result
  const dirs = binDirs(wt, p.project, JIG_ROOT);
  const checks = stageChecks(l.cfg, p.plugins, stage, l.dir, p.ctx.task);
  const anyStopped = agents.some((a) => a.status === "stopped");
  const all = [...checks.gates, ...checks.hidden];
  // the merged tree's own running system, for a smoke gate of the swarm stage
  const stacked = stage.stack && !anyStopped && all.some((c) => c.plugin === SMOKE_PLUGIN) ? await stackFor(p, stage.stack, at, wt, stageDir, linked) : undefined;
  const down = stacked?.up.ok === false;
  const results = anyStopped || down ? [] : await runChecks(p, withStack(all, stacked?.up.ok ? stateFile(stacked.up.state) : undefined), { at, ctx, wt, linked, dirs });
  await stacked?.down();
  results.forEach(emitGate(sink, ctx, live, at)(1));
  const blocking = results.filter(({ c }) => c.role === "block");
  const gateStatus = blocking.some(({ c, r }) => c.visibility !== "hidden" && r.status === "fail")
    ? "fail_gate"
    : blocking.some(({ r }) => r.status === "error")
      ? "gate_error"
      : blocking.some(({ c, r }) => c.visibility === "hidden" && r.status === "fail")
        ? "fail_hidden"
        : "pass";
  const status = swarmStatus(agents, conflicts.length, down ? "stack_error" : gateStatus);
  const next = status === "stopped" ? "end" : nextStage(l.cfg, id, status);
  const tokens = agents.reduce((a, r) => a + r.tokens, 0);
  const rounds = agents.reduce((a, r) => a + r.rounds, 0);
  // the agents' own notes (a swarm with `handoff`) come before the merge report
  const report = swarmHandoff(id, merges.map((m) => ({ sub: m.s, status: m.r.status, branch: m.r.branch })), merged, conflicts);
  const handoff = sections([...agents.map((a) => a.handoff), report]);
  return end(
    { status, rounds, tokens, sha: head, branch, worktree: wt, next, handoff },
    { agents: subs.length, conflicts: conflicts.length, failed: failed.length, files: diffStats(git(wt, ["diff", "--numstat", p.base, head])) },
  );
}

export type RunResult = { run: string; status: string; fp: string; topo: string; stages: StageResult[]; ms: number };

/** Pure: the run's status once the graph reached "end" (or stopped). */
export const runStatus = (results: StageResult[], stopped?: string) => stopped ?? results.at(-1)?.status ?? "error";

export type RunInput = {
  l: Loaded; project: string; task: string; taskId?: string; base?: string; quiet?: boolean;
  /** Called with the run's live bus before the first stage starts: adapters subscribe and send commands here. */
  attach?: (live: Live, run: string) => void;
  /** The run as the caller judged it by the project's policy; absent or null: no policy. The kernel does not judge. */
  policy?: RunPolicy | null;
  /** A benchmark's run: the policy is recorded and refuses nothing. */
  benchmark?: boolean;
  /** `project` is a snapshot: the repo and the commit it was made from. */
  origin?: { project: string; commit: string };
  /** The benchmark the run belongs to, as the lesson pool needs it: its id, start and the suite's holdout tasks. */
  bench?: PoolContext["bench"];
  /** `--keep-stack`: stacks the stages bring up stay up after them (docs/specs/stacks.md). */
  keepStack?: boolean;
  /** Whether the run keeps its full trace (`--trace`); without it the factory says, then the machine. */
  trace?: TraceMode;
  /** The factory's lock as the caller compared it with the machine (docs/specs/compose.md); absent without a lock. */
  lock?: { hash: string; ok: boolean };
};

/** Edge: the lesson pool of a run; empty, and nothing read, when no stage of the factory asks for lessons. */
function poolFor(p: RunInput, run: { run: string; taskId: string; task: string }, project: string): PoolEntry[] {
  if (!Object.values(p.l.cfg.workflow).some(lessonsMode)) return [];
  const before = p.origin ? committedAt(p.origin.project, p.origin.commit) : undefined;
  return lessonPool(join(JIG_HOME, "runs"), run, { project: realpathSync(project), ...(before === undefined ? {} : { before }), ...(p.bench ? { bench: p.bench } : {}) });
}

export async function runWorkflow(p: RunInput): Promise<RunResult> {
  const project = git(resolve(p.project), ["rev-parse", "--show-toplevel"]);
  const plugins = loadPlugins(p.l.cfg, p.l.dir);
  const fp = fingerprint(p.l, plugins);
  const bfp = behaviourFingerprint(p.l, plugins);
  // before anything is written: a run an enforced policy refuses never starts
  const policy = p.policy;
  if (policy?.refusal && !p.benchmark) throw new Error(policy.refusal);
  const trace = traceMode(p.trace, p.l.cfg.trace, readMachine(JIG_HOME).trace);
  const run = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const runDir = join(JIG_HOME, "runs", run);
  mkdirSync(runDir, { recursive: true });
  const topo = topology(p.l.cfg);
  const ctx: Ctx = { run, variant: p.l.variant.replace("/", "."), fp, topo, task: p.taskId ?? `t-${sha(p.task).slice(0, 8)}` };
  const sink = createSink(TELEMETRY, "kernel");
  const origin = p.origin ? realpathSync(p.origin.project) : undefined;
  // chosen once, at the start: every stage sees the same pool
  const lessonRuns = poolFor(p, { run, taskId: ctx.task, task: p.task }, origin ?? project);
  const say = (s: string) => p.quiet || process.stdout.write(s);
  const t0 = Date.now();
  const cfg = p.l.cfg;

  // commands from every adapter go to the stage that is running (or wait for the next prompt)
  // the config this run used, resolved (variant applied), next to the run: what `fp` stands for
  writeFileSync(join(runDir, "factory.json"), JSON.stringify({ fp, topo: topology(p.l.cfg), variant: p.l.variant, factory: p.l.path, config: p.l.cfg, ...(p.l.sources ? { sources: p.l.sources } : {}) }, null, 2));
  // its graph, so a reader draws it without knowing how edges follow from a config
  writeFileSync(join(runDir, "graph.json"), JSON.stringify(describe(p.l.cfg) satisfies GraphJson, null, 2));
  const live = createLive(runDir, { keepTrace: trace === "keep" });
  let modelsSeen = emptyModels(); // what agents and judges used, for run.end
  live.subscribe((e) => {
    modelsSeen = reduceModels(modelsSeen, e);
  });
  const human: Human = { live, stopped: false, notes: [], total: 0, stage: 0 };
  live.onCommand((c) => {
    if (c.c !== "approve" && c.c !== "reject") {
      human.total++;
      human.stage++;
    }
    const cur = human.current;
    switch (c.c) {
      case "stop":
        human.stopped = true;
        return cur?.stop();
      case "steer":
      case "interrupt":
        if (cur) return c.c === "steer" ? cur.steer(c.text) : cur.interrupt(c.text);
        human.notes.push(c.text);
        return live.emit({ e: "steer", text: c.text, via: "queued" });
      case "pause":
        return cur?.pause();
      case "approve":
      case "reject":
        return cur?.answer(c.c === "approve", c.text);
    }
  });
  p.attach?.(live, run);
  say(`  run ${run}  (watch: jig watch ${run})\n`);
  const env = captureEnv(cfg, plugins, binDirs(project, JIG_ROOT));
  writeFileSync(join(runDir, "env.json"), JSON.stringify({ id: envId(env), ...env }, null, 2));
  const head = git(project, ["rev-parse", p.base ?? "HEAD"]); // where the run starts from
  // the project workspace the stages read, as it is when the run starts (the first stage that has one, if projects differ)
  const contextName = Object.values(cfg.workflow).find((s) => s.context)?.context;
  const contextCommit = contextName ? workspaceCommit(workspaceDir(JIG_HOME, contextName)) : undefined;
  sink.emit(ctx, { span: "run.start", stages_total: Object.keys(cfg.workflow).length, os: env.os, arch: env.arch, container: env.container, jig_version: env.jig, env: envId(env), ...policy?.telemetry });
  live.emit({ e: "run.start", run, task: p.task, task_id: ctx.task, variant: p.l.variant, topo, stages: Object.entries(cfg.workflow).map(([id, s]) => ({ id, harness: s.harness })), project, base: head, bfp, trace, ...(p.lock ? { lock: p.lock.hash, lock_ok: p.lock.ok } : {}), ...(contextCommit ? { context_commit: contextCommit } : {}), ...(origin ? { origin } : {}), ...(p.bench ? { bench: p.bench.id } : {}), ...policy?.live });

  // walk the graph from config (R4: edges come from factory.yaml, never from the agent);
  // each stage starts from the previous stage's commit
  type Walk = { results: StageResult[]; stopped?: string };
  const kept = new Map<string, Kept>(); // sessions of `session: resume` stages, between their visits
  const step = async (id: string, base: string, prevBase: string, visits: Record<string, number>, results: StageResult[], handoff?: string): Promise<Walk> => {
    if (id === "end") return { results };
    if (human.stopped) return { results, stopped: "stopped" };
    const stage = cfg.workflow[id];
    const visit = (visits[id] ?? 0) + 1;
    if (visit > stage.max_visits) {
      say(`  ${id}: max_visits (${stage.max_visits}) reached\n`);
      return { results, stopped: "max_visits" };
    }
    say(`  ${visitName(id, visit)} (${stage.harness}) ... `);
    try {
      const r = await runStage({ l: p.l, id, visit, stage, plugins, project, runDir, base, start: head, prevBase, task: p.task, ctx, sink, human, say, handoff, kept, pool: lessonRuns, keepStack: p.keepStack, source: origin ?? project });
      say(`${r.status}  rounds=${r.rounds} tokens=${r.tokens} ${(r.ms / 1000).toFixed(1)}s${r.context === "polluted" ? "  context=polluted" : ""}${r.next !== "end" && r.status !== "pass" ? `  → ${r.next}` : ""}${r.models?.length ? `  models=${r.models.join(",")}` : ""}\n`);
      return step(r.next, r.sha, base, { ...visits, [id]: visit }, [...results, r], r.handoff);
    } catch (e) {
      say(`error: ${(e as Error).message}\n`);
      return { results, stopped: "error" };
    }
  };
  const walk = await step(cfg.start ?? Object.keys(cfg.workflow)[0], head, head, {}, []);
  await Promise.all([...kept.values()].map((k) => k.session.conn.close())); // the run is over
  const status = runStatus(walk.results, walk.stopped);

  const ms = Date.now() - t0;
  const tokens = walk.results.reduce((a, r) => a + r.tokens, 0);
  sink.emit(ctx, { span: "run.end", status, ms, tokens_total: tokens, stages_run: walk.results.length, ...(human.total ? { interventions: human.total } : {}) });
  const branch = walk.results.filter((r) => r.branch).at(-1)?.branch;
  const last = walk.results.at(-1)?.sha ?? head;
  const changes = fileChanges(project, head, last, false);
  saveDiff(runDir, project, head, last); // before run.end: a run that can be in a pool has its diff
  const models = runModelIds(modelsSeen);
  live.emit({ e: "run.end", run, status, ms, tokens, ...(branch ? { branch } : {}), changes, ...(models.length ? { models } : {}) });
  live.close();
  const result = { run, status, fp, topo, stages: walk.results, ms };
  // local run record: paths and branches stay on this machine, telemetry has none of them
  writeFileSync(join(runDir, "run.json"), JSON.stringify({ ...result, base: head, bfp, variant: p.l.variant, factory: p.l.path, project }, null, 2));
  if (sink.rejected()) console.error(`jig: ${sink.rejected()} telemetry record(s) rejected`);
  return result;
}

export const runExists = (run: string) => existsSync(join(JIG_HOME, "runs", run));
