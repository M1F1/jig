// jig MCP proxy: one stdio MCP server per agent session, composed from the stage config.
// - spawns upstream MCP servers (any language) and exposes only the allowed tools as <server>__<tool>
// - exposes agent-visible checks as tools check__<slot>
// - enforces per-tool budgets
// - resolves secret refs itself, so secret values never reach the agent's environment
// - records numbers only: server, tool, status, ms, response bytes, findings
// - and, for the person watching the run, the same calls with a short argument summary in the run's
//   local live log (live.ndjson: never telemetry)
//
// Started by the harness as: bun src/flow/proxy.ts   (JIG_PROXY_CONFIG=<path to json>)
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SCORE_RETRIES, SCORE_TOOL, scoreSchema, validateScores } from "./judge.ts";
import { HISTORY_TOOLS, type PoolEntry, answerHistory } from "../context/lessons.ts";
import { type ContextData, FLOW_PREFIX, answerContext, flowTools } from "../context/answers.ts";
import { makeProposal, renderProposal } from "../context/wiki.ts";
import { LIVE_VERSION,type MessageKind, readLiveFile } from "@jig/contracts/live.ts";
import { type Check, render, runCheck } from "./plugins.ts";
import { type Rpc, type RpcMessage, lineReader, parseMessage, spawnRpc } from "@jig/contracts/rpc.ts";
import { NOTE_TOOL, VERDICT_TOOL, noteSchema, validateNote, validateVerdict, verdictSchema } from "./review.ts";
import { STACK_TOOLS, STACK_TOOL_PREFIX } from "./stack-plan.ts";
import { type ProxyTeam, answerRule, askOutcome, firstLineOf, messageRule, nextMessageId, reachable, teamState, unread } from "./team.ts";
import { type Ctx, type EventBody, createSink } from "@jig/contracts/telemetry.ts";

export type Upstream = { name: string; command: string; args: string[]; env: Record<string, string>; allow: string[] };
export type ProxyConfig = {
  ctx: Ctx;
  telemetry: string;
  cwd: string; // stage worktree, where checks run
  binDirs: string[];
  base?: string; // the commit the run started from: `{base}` in checks
  upstreams: Upstream[];
  checks: Check[];
  budget: Record<string, number>;
  report?: string; // dry run: per-upstream status (with tool names) is written here, not to telemetry
  live?: string; // the run's live log (local only), for jig watch and editors
  liveAt?: { stage: string; visit: number }; // how the live view names this stage (a swarm agent: swarm/subtask)
  team?: ProxyTeam; // a swarm agent whose swarm has `team`: exposes the team__* tools
  judge?: { criteria: string[]; out: string }; // a judge session: exposes judge__score, which writes `out`
  verdict?: string; // a stage with `verdict`: exposes review__verdict, which writes the last valid call here
  note?: string; // a stage with `handoff`: exposes handoff__note, which writes the last note here
  visitFile?: string; // a session that may serve several visits: the kernel writes the current one's number here
  history?: string; // a stage with `lessons`: exposes the history__* tools over the pool in this file
  context?: string; // a stage with `context`: exposes the context__* tools over this copy of the project workspace (docs/specs/context.md)
  stack?: string; // a stage with `stack`: exposes the stack__* tools; the kernel answers the requests written into this directory
  proposals?: string; // with `context`: where context__wiki_propose writes; the kernel files them into the workspace
};

/** The team__* tools: arguments are checked in the call, so a harness that ignores the schema gets an error, not a crash. */
const str = { type: "string" };
const TEAM_TOOL_DEFS: Tool[] = [
  { name: "team__agents", description: "List the agents of this swarm you may message: id, role, and the first line of their task.", inputSchema: { type: "object", properties: {} } },
  { name: "team__tell", description: "Send a message to another agent (`to`: its id, or `all`). It does not wait.", inputSchema: { type: "object", properties: { to: str, text: str }, required: ["to", "text"] } },
  { name: "team__ask", description: "Ask another agent a question and wait for its answer (or for a timeout).", inputSchema: { type: "object", properties: { to: str, question: str }, required: ["to", "question"] } },
  { name: "team__answer", description: "Answer an ask you received (`id`: the ask id in the message).", inputSchema: { type: "object", properties: { id: { type: "number" }, text: str }, required: ["id", "text"] } },
  { name: "team__inbox", description: "Messages sent to you that you have not read through this tool yet.", inputSchema: { type: "object", properties: {} } },
];

/** Pure: a short, single-line summary of tool arguments for the live view. */
export const argsSummary = (args: unknown) => {
  const s = args && typeof args === "object" && Object.keys(args).length ? JSON.stringify(args) : "";
  return s.length > 120 ? `${s.slice(0, 119)}…` : s;
};

type Tool = { name: string; description?: string; inputSchema: unknown };
type Route = { kind: "upstream"; rpc: Rpc; server: string; tool: string } | { kind: "check"; check: Check } | { kind: "team"; tool: string } | { kind: "judge" } | { kind: "review" } | { kind: "note" } | { kind: "history"; tool: string } | { kind: "context"; tool: string } | { kind: "stack"; tool: string };
type UpstreamReport = { server: string; ok: boolean; missing: string[]; error?: string };
type Composed = { tools: Tool[]; routes: [string, Route][]; report: UpstreamReport; event: EventBody; rpc?: Rpc };

/** Resolve "ref:env:NAME" / "ref:keychain:service/account". Errors never contain the value. */
export function resolveSecret(v: string): string {
  if (!v.startsWith("ref:")) return v;
  const [, kind, ...rest] = v.split(":");
  const ref = rest.join(":");
  if (kind === "env") {
    const val = process.env[ref];
    if (val === undefined) throw new Error(`env ${ref} is not set`);
    return val;
  }
  if (kind === "keychain") {
    const [service, account] = ref.split("/");
    const r = spawnSync("security", ["find-generic-password", "-s", service, ...(account ? ["-a", account] : []), "-w"], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`keychain item ${service} not found`);
    return r.stdout.replace(/\n$/, "");
  }
  throw new Error(`unknown secret ref kind ${kind}`);
}

export const checkToolName = (c: Check) => `check__${c.slot.replaceAll(".", "_")}`;

const checkTool = (c: Check): [Tool, [string, Route]] => [
  { name: checkToolName(c), description: `Run the ${c.slot} check (${c.plugin}) on the current working tree and return its findings.`, inputSchema: { type: "object", properties: {} } },
  [checkToolName(c), { kind: "check", check: c }],
];

const failed = (up: Upstream, status: string, error: string, ms: number): Composed => ({
  tools: [],
  routes: [],
  report: { server: up.name, ok: false, missing: up.allow, error },
  event: { span: "upstream", server: up.name, status, ms, tools_total: 0, tools_exposed: 0 },
});

async function composeUpstream(up: Upstream, protocolVersion: string): Promise<Composed> {
  const t0 = Date.now();
  let env: Record<string, string>;
  try {
    env = Object.fromEntries(Object.entries(up.env).map(([k, v]) => [k, resolveSecret(v)]));
  } catch (e) {
    return failed(up, "secret_error", (e as Error).message, Date.now() - t0);
  }
  const rpc = spawnRpc(up.command, up.args, { env: { ...(process.env as Record<string, string>), ...env }, stderr: "ignore" });
  try {
    await rpc.request("initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "jig-proxy", version: "0.0.1" } }, 30_000);
    rpc.notify("notifications/initialized");
    const all: Tool[] = (await rpc.request<{ tools?: Tool[] }>("tools/list", {}, 30_000)).tools ?? [];
    const allowed = all.filter((t) => up.allow.includes(t.name));
    const missing = up.allow.filter((n) => !all.some((t) => t.name === n));
    return {
      rpc,
      tools: allowed.map((t) => ({ ...t, name: `${up.name}__${t.name}` })),
      routes: allowed.map((t) => [`${up.name}__${t.name}`, { kind: "upstream", rpc, server: up.name, tool: t.name }]),
      report: { server: up.name, ok: missing.length === 0, missing },
      event: { span: "upstream", server: up.name, status: missing.length ? "missing_tools" : "ok", ms: Date.now() - t0, tools_total: all.length, tools_exposed: allowed.length },
    };
  } catch (e) {
    void rpc.close();
    return failed(up, "error", (e as Error).message, Date.now() - t0);
  }
}

const splitName = (name: string) => {
  const [server, ...rest] = name.split("__");
  return { server: server || "unknown", tool: rest.join("__") || "unknown" };
};
const textResult = (text: string, isError = false) => ({ result: { content: [{ type: "text", text }], isError } });

export function startProxy(cfg: ProxyConfig) {
  const sink = createSink(cfg.telemetry, "proxy");
  /** Edge: the visit a call belongs to, when the session serves more than its first one. */
  const visitNow = () => (cfg.visitFile && existsSync(cfg.visitFile) ? Number(readFileSync(cfg.visitFile, "utf8")) : undefined);
  const emit = (b: EventBody) => {
    const visit = visitNow();
    sink.emit(visit === undefined ? cfg.ctx : { ...cfg.ctx, visit: visit > 1 ? visit : undefined }, b);
  };
  const named = cfg.liveAt ?? { stage: cfg.ctx.stage ?? "-", visit: cfg.ctx.visit ?? 1 };
  const here = () => ({ stage: named.stage, visit: visitNow() ?? named.visit });
  const live = (e: Record<string, unknown>) => {
    if (!cfg.live) return;
    try {
      appendFileSync(cfg.live, `${JSON.stringify({ v: LIVE_VERSION, ts: Date.now(), ...e, ...here(), src: "proxy" })}\n`);
    } catch {
      // the live view is best effort; the agent's tool call must not fail because of it
    }
  };
  const calls = new Map<string, number>(); // the only mutable state: per-tool call counts for budgets
  const callKey = (name: string) => `${here().visit} ${name}`; // a budget is per visit
  const record = (b: Extract<EventBody, { span: "tool" }>, extra: { args?: string; summary?: string } = {}) => {
    emit(b);
    const name = `${b.server}__${b.tool}`;
    live({
      e: "tool", server: b.server, tool: b.tool, status: b.status, ms: b.ms, bytes: b.bytes, ...(b.findings !== undefined ? { findings: b.findings } : {}),
      calls: calls.get(callKey(name)) ?? 0, ...(cfg.budget[name] !== undefined ? { budget: cfg.budget[name] } : {}), ...extra,
    });
  };
  let composed: Promise<{ tools: Tool[]; routes: Map<string, Route>; rpcs: Rpc[] }> | null = null;

  const compose = async (protocolVersion: string) => {
    const ups = await Promise.all(cfg.upstreams.map((u) => composeUpstream(u, protocolVersion)));
    ups.forEach((u) => {
      emit(u.event);
      if (u.event.span === "upstream") live({ e: "upstream", server: u.event.server, status: u.event.status, tools_exposed: u.event.tools_exposed, tools_total: u.event.tools_total, ms: u.event.ms });
    });
    if (cfg.report) writeFileSync(cfg.report, JSON.stringify(ups.map((u) => u.report)));
    const checks = cfg.checks.map(checkTool);
    const team = cfg.team ? TEAM_TOOL_DEFS : [];
    const judge: Tool[] = cfg.judge
      ? [{ name: SCORE_TOOL, description: "Give your scores (1 to 5) and a reason for every criterion of the rubric. Call it once.", inputSchema: scoreSchema(cfg.judge.criteria) }]
      : [];
    const review: Tool[] = cfg.verdict
      ? [{ name: VERDICT_TOOL, description: "Give your verdict on the change: approve it, or list what must change. The last call counts.", inputSchema: verdictSchema }]
      : [];
    const note: Tool[] = cfg.note
      ? [{ name: NOTE_TOOL, description: "Leave a note for the next stage (it is not a file and is not committed). The last call counts.", inputSchema: noteSchema }]
      : [];
    const history: Tool[] = cfg.history ? HISTORY_TOOLS : [];
    const context: Tool[] = cfg.context ? flowTools() : [];
    const stack: Tool[] = cfg.stack ? STACK_TOOLS : [];
    return {
      tools: [...checks.map(([t]) => t), ...ups.flatMap((u) => u.tools), ...team, ...judge, ...review, ...note, ...history, ...context, ...stack],
      routes: new Map<string, Route>([
        ...checks.map(([, r]) => r),
        ...ups.flatMap((u) => u.routes),
        ...team.map((t): [string, Route] => [t.name, { kind: "team", tool: t.name.slice("team__".length) }]),
        ...judge.map((t): [string, Route] => [t.name, { kind: "judge" }]),
        ...review.map((t): [string, Route] => [t.name, { kind: "review" }]),
        ...note.map((t): [string, Route] => [t.name, { kind: "note" }]),
        ...history.map((t): [string, Route] => [t.name, { kind: "history", tool: t.name.slice("history__".length) }]),
        ...context.map((t): [string, Route] => [t.name, { kind: "context", tool: t.name.slice(FLOW_PREFIX.length) }]),
        ...stack.map((t): [string, Route] => [t.name, { kind: "stack", tool: t.name.slice(STACK_TOOL_PREFIX.length) }]),
      ]),
      rpcs: ups.flatMap((u) => (u.rpc ? [u.rpc] : [])),
    };
  };

  const callCheck = (c: Check, server: string, tool: string) => {
    const t0 = Date.now();
    const r = runCheck(c, cfg.cwd, cfg.binDirs, cfg.base);
    const text = r.status === "pass" ? `${c.slot}: no findings.` : r.status === "error" ? `${c.slot}: check could not run.` : render(c, r);
    record({ span: "tool", server, tool, status: r.status === "error" ? "tool_error" : "ok", ms: Date.now() - t0, bytes: text.length, findings: r.findings }, { summary: `${r.status}` });
    return textResult(text);
  };

  const callUpstream = async (route: Extract<Route, { kind: "upstream" }>, args: unknown, server: string, tool: string) => {
    const t0 = Date.now();
    try {
      const result = await route.rpc.request<{ isError?: boolean }>("tools/call", { name: route.tool, arguments: args ?? {} }, 120_000);
      record({ span: "tool", server, tool, status: result?.isError ? "tool_error" : "ok", ms: Date.now() - t0, bytes: JSON.stringify(result ?? {}).length }, { args: argsSummary(args) });
      return { result };
    } catch (e) {
      record({ span: "tool", server, tool, status: "error", ms: Date.now() - t0, bytes: 0 }, { args: argsSummary(args) });
      return { error: { code: -32603, message: (e as Error).message } };
    }
  };

  // ----- team: messages between the agents of a swarm. State is read from the run's live log on every call. -----
  const readSeen: number[] = []; // ids this agent has read through team__inbox
  /** Edge: a message id nobody else has: the log's next id, claimed with an atomic mkdir (several proxies write the log). */
  const claimId = (floor: number): number => {
    const dir = join(dirname(cfg.live!), "message-ids");
    mkdirSync(dir, { recursive: true });
    for (let n = floor; ; n++) {
      try {
        mkdirSync(join(dir, String(n)));
        return n;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
    }
  };
  const sendMessage = (to: string, kind: MessageKind, text: string, reply_to?: number) => {
    const id = claimId(nextMessageId(readLiveFile(cfg.live!)));
    appendFileSync(cfg.live!, `${JSON.stringify({ v: LIVE_VERSION, ts: Date.now(), e: "message", to, kind, id, ...(reply_to !== undefined ? { reply_to } : {}), text, ...here(), src: "proxy" })}\n`);
    return id;
  };

  const callTeam = async (tool: string, args: unknown) => {
    const t0 = Date.now();
    const team = cfg.team!;
    const self = named.stage;
    const roles = Object.fromEntries(team.agents.map((a) => [a.id, a.role]));
    const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
    const done = (status: "ok" | "tool_error" | "denied_rule" | "timeout", text: string, isError = false) => {
      record({ span: "tool", server: "team", tool, status, ms: Date.now() - t0, bytes: text.length }, { args: argsSummary(args) });
      return textResult(text, isError);
    };
    const deny = (reason: string) => done("denied_rule", reason, true);
    if (!cfg.live) return done("tool_error", "team messages need the run's live log, which this session does not have", true);
    const timeoutMs = team.ask_timeout_s * 1000;
    const state = () => teamState(readLiveFile(cfg.live!), Date.now(), timeoutMs);
    const need = (k: string) => (typeof a[k] === "string" && (a[k] as string).trim() ? (a[k] as string) : undefined);

    switch (tool) {
      case "agents": {
        const ended = state().ended;
        const lines = reachable(team, roles, self).filter((id) => !ended.includes(id)).map((id) => `- ${id} (${roles[id]}): ${firstLineOf(team.agents.find((x) => x.id === id)!.task)}`);
        return done("ok", lines.length ? lines.join("\n") : "no agents you may message");
      }
      case "tell": {
        const to = need("to");
        const text = need("text");
        if (!to || !text) return deny("team__tell needs `to` and `text`");
        const s = state();
        const targets = to === "all" ? reachable(team, roles, self).filter((id) => !s.ended.includes(id)) : [to];
        if (!targets.length) return deny("there is no one to tell");
        if (to !== "all" && s.ended.includes(to)) return deny(`${to} has finished`);
        // every recipient counts as a message; check them all before sending any
        const verdicts = targets.map((t, i) => messageRule(team, roles, self, t, { sent: { ...s.sent, [self]: (s.sent[self] ?? 0) + i }, waits: s.waits }, "tell"));
        const bad = verdicts.find((v) => !v.ok);
        if (bad && !bad.ok) return deny(bad.reason);
        targets.forEach((t) => sendMessage(t, "tell", text));
        return done("ok", `sent to ${targets.join(", ")}`);
      }
      case "ask": {
        const to = need("to");
        const question = need("question");
        if (!to || !question) return deny("team__ask needs `to` and `question`");
        const s = state();
        if (s.ended.includes(to)) return deny(`${to} has finished`);
        const v = messageRule(team, roles, self, to, s, "ask");
        if (!v.ok) return deny(v.reason);
        const id = sendMessage(to, "ask", question);
        const deadline = Date.now() + timeoutMs;
        for (;;) {
          const out = askOutcome(readLiveFile(cfg.live), id, to);
          if (out) return "answer" in out ? done("ok", out.answer) : done("tool_error", out.finished);
          if (Date.now() >= deadline) return done("timeout", `no answer within ${team.ask_timeout_s} s`);
          await new Promise((r) => setTimeout(r, 200));
        }
      }
      case "answer": {
        const id = typeof a.id === "number" ? a.id : Number(a.id);
        const text = need("text");
        if (!Number.isInteger(id) || !text) return deny("team__answer needs the ask `id` and `text`");
        const events = readLiveFile(cfg.live);
        const r = answerRule(events, self, id);
        if (!r.ok) return deny(r.reason);
        const v = messageRule(team, roles, self, r.ask.stage, teamState(events, Date.now(), timeoutMs), "answer");
        if (!v.ok) return deny(v.reason);
        sendMessage(r.ask.stage, "answer", text, id);
        return done("ok", "answered");
      }
      case "inbox": {
        const msgs = unread(readLiveFile(cfg.live), self, readSeen);
        readSeen.push(...msgs.map((m) => m.id));
        return done("ok", msgs.length ? msgs.map((m) => `#${m.id} from ${m.stage} (${m.kind}): ${m.text}`).join("\n") : "no new messages");
      }
      default:
        return deny(`unknown team tool ${tool}`);
    }
  };

  // ----- judge: the first valid call is the sample; the kernel reads it from `out` -----
  let badScores = 0;
  /** Edge: the kernel reads the file (and polls for a judge's): it appears whole. */
  const writeOut = (out: string, v: unknown) => {
    writeFileSync(`${out}.tmp`, JSON.stringify(v));
    renameSync(`${out}.tmp`, out);
  };
  const callScore = (args: unknown) => {
    const { criteria, out } = cfg.judge!;
    const done = (status: "ok" | "tool_error" | "denied_rule", text: string) => {
      record({ span: "tool", server: "judge", tool: "score", status, ms: 0, bytes: text.length });
      return textResult(text, status !== "ok");
    };
    if (existsSync(out)) return done("denied_rule", "this session has ended: no further score is accepted");
    const r = validateScores(args, criteria);
    if (r.sample) {
      writeOut(out, { sample: r.sample });
      return done("ok", "scores recorded; you are done");
    }
    const left = SCORE_RETRIES - badScores++;
    if (left <= 0) writeOut(out, { failed: true });
    return done("tool_error", `${r.problems.join("; ")}. ${left > 0 ? `Call ${SCORE_TOOL} again with every criterion (${left} more call(s)).` : "No call is left."}`);
  };

  // ----- review and handoff: the last valid call counts; the kernel reads it from the file -----
  const keep = (server: string, tool: string, out: string, value: object | undefined, problems: string[], done: string) => {
    if (value) writeOut(out, value);
    const text = value ? done : `${problems.join("; ")}. Call ${server}__${tool} again.`;
    record({ span: "tool", server, tool, status: value ? "ok" : "tool_error", ms: 0, bytes: text.length });
    return textResult(text, !value);
  };
  const callVerdict = (args: unknown) => {
    const r = validateVerdict(args);
    return keep("review", "verdict", cfg.verdict!, r.verdict, r.problems, "verdict recorded");
  };
  const callNote = (args: unknown) => {
    const r = validateNote(args);
    return keep("handoff", "note", cfg.note!, r.text === undefined ? undefined : { text: r.text }, r.problems, "note recorded for the next stage");
  };

  // ----- history: the kernel chose the pool; this only serves what its file holds -----
  const callHistory = (tool: string, args: unknown) => {
    const t0 = Date.now();
    const pool = existsSync(cfg.history!) ? (JSON.parse(readFileSync(cfg.history!, "utf8")) as PoolEntry[]) : [];
    const r = answerHistory(pool, tool, args);
    record({ span: "tool", server: "history", tool, status: r.ok ? "ok" : "tool_error", ms: Date.now() - t0, bytes: r.text.length }, { args: argsSummary(args) });
    return textResult(r.text, !r.ok);
  };

  /** Edge: a proposal for the wiki, written beside the stage: the proxy never touches the workspace or a page. */
  const propose = (data: ContextData, args: unknown) => {
    const id = `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const r = makeProposal(args, data.map.repos.map((x) => x.id), { id, run: cfg.ctx.run, stage: here().stage, created: new Date().toISOString() });
    if (!r.proposal || !cfg.proposals) return { ok: false, text: `${r.problems.join("; ")}. Call the tool again.` };
    mkdirSync(cfg.proposals, { recursive: true });
    writeFileSync(join(cfg.proposals, `${id}.md`), renderProposal(r.proposal));
    return { ok: true, text: `proposal ${id} filed: a person decides whether it goes into the wiki` };
  };

  // ----- context: the kernel copied the project workspace; this only serves what the file holds -----
  const callContext = (tool: string, args: unknown) => {
    const t0 = Date.now();
    const data = JSON.parse(readFileSync(cfg.context!, "utf8")) as ContextData;
    const r = tool === "wiki_propose" ? propose(data, args) : answerContext(data, tool, args);
    record({ span: "tool", server: "context", tool, status: r.ok ? "ok" : "tool_error", ms: Date.now() - t0, bytes: r.text.length }, { args: argsSummary(args) });
    return textResult(r.text, !r.ok);
  };

  // ----- stack: the kernel, on the host, does what is asked (this proxy may run without docker) -----
  const callStack = async (tool: string, args: unknown) => {
    const t0 = Date.now();
    const at = join(cfg.stack!, `${process.pid.toString(36)}-${t0.toString(36)}${Math.random().toString(36).slice(2, 6)}`);
    writeOut(`${at}.req`, { tool, args: args ?? {} });
    const deadline = t0 + 35 * 60_000; // a rebuild runs the project's build
    while (!existsSync(`${at}.res`) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    const r = existsSync(`${at}.res`) ? (JSON.parse(readFileSync(`${at}.res`, "utf8")) as { ok: boolean; text: string }) : { ok: false, text: "the stack did not answer" };
    record({ span: "tool", server: "stack", tool, status: r.ok ? "ok" : "tool_error", ms: Date.now() - t0, bytes: r.text.length }, { args: argsSummary(args) });
    return textResult(r.text, !r.ok);
  };

  const callTool = async (name: string, args: unknown) => {
    const { server, tool } = splitName(name);
    const route = (await composed)?.routes.get(name);
    if (!route) {
      record({ span: "tool", server, tool, status: "denied_not_exposed", ms: 0, bytes: 0 });
      return { error: { code: -32602, message: "tool not available in this stage" } };
    }
    const n = (calls.get(callKey(name)) ?? 0) + 1;
    calls.set(callKey(name), n);
    if (cfg.budget[name] !== undefined && n > cfg.budget[name]) {
      record({ span: "tool", server, tool, status: "denied_budget", ms: 0, bytes: 0 });
      return textResult(`Budget for ${name} is exhausted in this stage.`, true);
    }
    if (route.kind === "team") return callTeam(route.tool, args);
    if (route.kind === "judge") return callScore(args);
    if (route.kind === "review") return callVerdict(args);
    if (route.kind === "note") return callNote(args);
    if (route.kind === "history") return callHistory(route.tool, args);
    if (route.kind === "context") return callContext(route.tool, args);
    if (route.kind === "stack") return callStack(route.tool, args);
    return route.kind === "check" ? callCheck(route.check, server, tool) : callUpstream(route, args, server, tool);
  };

  const handle = async (m: RpcMessage): Promise<Partial<RpcMessage>> => {
    const pv = m.params?.protocolVersion ?? "2025-06-18";
    switch (m.method) {
      case "initialize":
        emit({ span: "harness_connected" });
        composed = compose(pv);
        return { result: { protocolVersion: pv, capabilities: { tools: {} }, serverInfo: { name: "jig", version: "0.0.1" } } };
      case "tools/list": {
        const tools = (await composed)?.tools ?? [];
        emit({ span: "tools_listed", tools_exposed: tools.length });
        return { result: { tools } };
      }
      case "tools/call":
        return callTool(m.params?.name ?? "", m.params?.arguments);
      case "ping":
        return { result: {} };
      case "resources/list":
        return { result: { resources: [] } };
      case "prompts/list":
        return { result: { prompts: [] } };
      default:
        return { error: { code: -32601, message: "method not found" } };
    }
  };

  process.stdin.on(
    "data",
    lineReader(async (line) => {
      const m = parseMessage(line);
      if (!m || m.id === undefined) return; // notifications need no answer
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: m.id, ...(await handle(m)) })}\n`);
    }),
  );
  const shutdown = async () => {
    await Promise.all(((await composed)?.rpcs ?? []).map((r) => r.close()));
    process.exit(0);
  };
  process.stdin.on("end", shutdown);
  process.on("SIGTERM", shutdown);
}

if (import.meta.main) {
  const path = process.env.JIG_PROXY_CONFIG;
  if (!path) throw new Error("JIG_PROXY_CONFIG is not set");
  startProxy(JSON.parse(readFileSync(path, "utf8")) as ProxyConfig);
}
