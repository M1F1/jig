// Editor adapter: jig as an ACP agent (Zed, JetBrains, any ACP client). The editor sees one agent;
// behind it the factory runs its graph, and every stage's harness streams through. The editor's own
// UI does the rest: the chat is the task and your messages, the stop button pauses the agent, the
// permission buttons approve a human stage, the plan shows the graph's progress.
//
//   first message          → the task: a run starts in the session's directory (a git repo)
//   message while running  → steering (mid-turn where the harness supports it)
//   stop, then a message   → interrupt: the agent's turn is cancelled, your message continues it
//   /approve, /reject, ... → the same commands as `jig watch` (announced as slash commands)
import { join } from "node:path";
import { loadFactory } from "../flow/config.ts";
import { COMMANDS, type Live, type LiveEvent, type LiveState, handoffLine, parseInput, reduceState, statusLine, verdictLine } from "@jig/contracts/live.ts";
import { createPeer, lineReader } from "@jig/contracts/rpc.ts";
import { runWorkflow } from "../flow/run.ts";
import { policyRunFor } from "../lab/policy-run.ts";
import { type RunStats, emptyStats, reduceStats, statsMarkdown, toolsLine, withClock } from "@jig/contracts/stats.ts";
import { renderTodos } from "@jig/contracts/todos.ts";
import { renderSubagents } from "@jig/contracts/subagents.ts";
import { helpText } from "./watch.ts";

type PlanEntry = { content: string; priority: "high" | "medium" | "low"; status: "pending" | "in_progress" | "completed" };
export type MapState = { stages: { id: string; status: string }[]; current?: string; agentPlan: PlanEntry[]; n: number; stats: RunStats };
export const emptyMap = (): MapState => ({ stages: [], agentPlan: [], n: 0, stats: emptyStats() });

const text = (t: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } });
const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** The graph as an ACP plan: one entry per stage, the running stage's own plan nested under it. */
export const planUpdate = (m: MapState) => ({
  sessionUpdate: "plan",
  entries: m.stages.flatMap((s): PlanEntry[] => [
    {
      content: s.status === "pending" || s.status === "running" ? s.id : `${s.id}: ${s.status}`,
      priority: "high",
      status: s.status === "pending" ? "pending" : s.status === "running" ? "in_progress" : "completed",
    },
    ...(s.id === m.current ? m.agentPlan.map((x) => ({ ...x, content: `↳ ${x.content}` })) : []),
  ]),
});

const setStage = (m: MapState, id: string, status: string): MapState => ({ ...m, stages: m.stages.map((s) => (s.id === id ? { ...s, status } : s)) });

// harness updates the editor should not get: jig owns the session's commands, modes and options
const DROPPED = new Set(["available_commands_update", "current_mode_update", "config_option_update", "user_message_chunk", "session_info_update"]);

/** Pure: a live event → the session/update notifications for the editor. */
export function toUpdates(m0: MapState, e: LiveEvent): [MapState, unknown[]] {
  const m = { ...m0, stats: reduceStats(m0.stats, e) };
  switch (e.e) {
    case "run.start": {
      const next = { ...emptyMap(), stats: m.stats, stages: e.stages.map((s) => ({ id: s.id, status: "pending" })) };
      return [next, [text(`**jig** run \`${e.run}\` · ${e.variant} · topo \`${e.topo}\`\n`), planUpdate(next)]];
    }
    case "stage.start": {
      const next = { ...setStage(m, e.stage, "running"), current: e.stage, agentPlan: [] };
      return [next, [text(`\n\n### ${e.stage}${e.visit > 1 ? ` (visit ${e.visit})` : ""} · ${e.harness}\n\n`), planUpdate(next)]];
    }
    case "swarm.start": {
      // the agents go into the plan under the swarm stage
      const i = m.stages.findIndex((s) => s.id === e.stage);
      const agents = e.agents.map((a) => ({ id: a.id, status: "pending" }));
      const next = { ...m, stages: [...m.stages.slice(0, i + 1), ...agents, ...m.stages.slice(i + 1).filter((s) => !s.id.startsWith(`${e.stage}/`))] };
      const list = e.agents.map((a) => `- **${a.subtask}** · ${a.role} · ${a.harness}${a.model ? `/${a.model}` : ""}: ${a.task.split("\n")[0]}`).join("\n");
      return [next, [text(`\n**swarm:** ${e.agents.length} agent(s), ${e.parallel} at a time\n${list}\n`), planUpdate(next)]];
    }
    case "swarm.end":
      return [m, [text(`\n\n**${e.stage}:** ${[e.merged.length ? `merged ${e.merged.join(", ")}` : "", e.conflicts.length ? `conflicts ${e.conflicts.join(", ")}` : "", e.failed.length ? `failed ${e.failed.join(", ")}` : ""].filter(Boolean).join(" · ") || "nothing to merge"}\n`)]];
    case "prompt": {
      const title = e.why === "task" ? `jig → ${e.stage}: task` : e.why === "gates" ? `jig → ${e.stage}: gate feedback` : `jig → ${e.stage}: your ${e.why === "notes" ? "notes" : "message"}`;
      const id = `jig/${e.stage}.${e.visit}/prompt/${e.round}`;
      return [m, [{ sessionUpdate: "tool_call", toolCallId: id, title, kind: "other", status: "completed", content: [{ type: "content", content: { type: "text", text: e.text } }] }]];
    }
    case "agent": {
      const u = e.update ?? {};
      // a subagent's transcript is not the editor's conversation (what the harness sends itself still is)
      if (!u.sessionUpdate || DROPPED.has(u.sessionUpdate) || (e.sub && !e.via)) return [m, []];
      if (u.sessionUpdate === "plan") {
        const next = { ...m, agentPlan: (u.entries ?? []) as PlanEntry[] };
        return [next, [planUpdate(next)]];
      }
      // tool call ids are per harness session: make them unique across stages and visits
      if (u.toolCallId) return [m, [{ ...u, toolCallId: `${e.stage}.${e.visit}/${u.toolCallId}` }]];
      return [m, [u]];
    }
    case "gate": {
      const ok = e.status === "pass" || e.status === "identity";
      return [m, [{
        sessionUpdate: "tool_call",
        toolCallId: `jig/${e.stage}.${e.visit}/gate/${e.round}/${e.slot}`,
        title: `gate ${e.slot} (${e.plugin}${e.visibility === "hidden" ? ", hidden" : ""}): ${ok ? e.status : `${e.findings} finding(s)`}`,
        kind: "execute",
        status: ok ? "completed" : "failed",
        ...(e.text ? { content: [{ type: "content", content: { type: "text", text: e.text } }] } : {}),
      }]];
    }
    case "permission":
      if (e.allow) return [m, []];
      return [{ ...m, n: m.n + 1 }, [{
        sessionUpdate: "tool_call", toolCallId: `jig/${e.stage}.${e.visit}/rule/${m.n}`, title: `rejected by the stage's rules: ${e.key}${e.subject ? ` (${e.subject.slice(0, 80)})` : ""}`,
        kind: "other", status: "failed",
      }]];
    case "tool": {
      // the editor already shows the harness's own tool call; jig adds what only the proxy knows
      if (e.status === "ok" && !e.findings) return [m, []];
      const name = e.server === "check" ? `check:${e.tool}` : `${e.server}__${e.tool}`;
      const why = e.status.startsWith("denied") ? `${e.status}${e.budget !== undefined ? ` (budget ${e.budget})` : ""}` : e.findings ? `${e.findings} finding(s)` : e.status;
      return [{ ...m, n: m.n + 1 }, [{ sessionUpdate: "tool_call", toolCallId: `jig/${e.stage}.${e.visit}/mcp/${m.n}`, title: `jig ${name}: ${why}`, kind: "other", status: "failed" }]];
    }
    case "steer":
      return [m, [text(`\n> ✉ ${e.via === "injected" ? "delivered to the agent now" : e.via === "queued" ? "the agent gets it after this turn" : "continuing with your message"}\n\n`)]];
    case "verdict":
      return [m, [text(`\n${verdictLine(e)}${e.summary ? `\n\n${e.summary}` : ""}${e.comments.map((c) => `\n- ${c.file ? `\`${c.file}${c.line ? `:${c.line}` : ""}\`: ` : ""}${c.text}`).join("")}\n`)]];
    case "handoff":
      return [m, [text(`\n✎ ${handoffLine(e)}\n`)]];
    case "answer":
      return [m, [text(`\n${e.approve ? "✓ approved" : "↩ changes requested"}${e.text ? `: ${e.text}` : ""}\n`)]];
    case "stage.end": {
      const next = { ...setStage(m, e.stage, e.status), agentPlan: [] };
      const diff = e.files ? ` · ${e.files} file(s) +${e.added}/-${e.deleted}` : "";
      const x = m.stats.stages.find((s) => s.key === `${e.stage}.${e.visit}`);
      const tools = x && toolsLine(x) ? `\n\ntools: ${toolsLine(x)}` : "";
      const files = (e.changes ?? []).length ? `\n\nfiles: ${(e.changes ?? []).map((c) => `\`${c.status} ${c.path}\` +${c.added}/−${c.deleted}`).join(", ")}` : "";
      return [next, [text(`\n\n**${e.stage}: ${e.status}** · ${e.rounds} round(s) · ${k(e.tokens)} tokens · ${Math.round(e.ms / 1000)}s${diff}${e.next !== "end" ? ` → ${e.next}` : ""}${tools}${files}\n`), planUpdate(next)]];
    }
    case "run.end":
      return [{ ...m, current: undefined }, [text(`\n\n---\n**${e.status}** · ${Math.round(e.ms / 1000)}s · ${k(e.tokens)} tokens\n\n${statsMarkdown(m.stats)}${e.branch ? `\n\`git merge ${e.branch}\`` : ""}\n`)]];
    default:
      return [m, []];
  }
}

type Session = { id: string; cwd: string; live?: Live; state: LiveState; map: MapState; harness?: string; turn?: (stop: string) => void; asks: number };

const promptText = (blocks: any[]) =>
  (blocks ?? []).map((b) => (b?.type === "text" ? b.text : b?.type === "resource_link" ? ` ${b.uri} ` : b?.type === "resource" && typeof b.resource?.text === "string" ? `\n${b.resource.text}\n` : "")).join("").trim();

/** Serve ACP on stdin/stdout. Nothing else may write to stdout. */
export function serveAcp(p: { factory: string; variant: string; version: string }) {
  const sessions = new Map<string, Session>();
  const send = (s: Session, update: unknown) => peer.notify("session/update", { sessionId: s.id, update });
  const say = (s: Session, t: string) => send(s, text(t));
  const endTurn = (s: Session, stop = "end_turn") => s.turn?.(stop);
  const openTurn = (s: Session) =>
    new Promise<{ stopReason: string }>((res) => {
      s.turn = (stop) => {
        s.turn = undefined;
        res({ stopReason: stop });
      };
    });
  const sayDone = (s: Session, t: string): { stopReason: "end_turn" } => {
    say(s, t);
    return { stopReason: "end_turn" };
  };

  const askApproval = (s: Session, e: Extract<LiveEvent, { e: "waiting" }>) => {
    const toolCallId = `jig/${e.stage}/approval/${++s.asks}`;
    const content = (e.diff ?? []).map((d) => ({ type: "diff", path: join(s.cwd, d.path), oldText: d.oldText, newText: d.newText ?? "" }));
    send(s, { sessionUpdate: "tool_call", toolCallId, title: e.question ?? "Approve?", kind: "other", status: "pending", content });
    peer
      .request<any>("session/request_permission", {
        sessionId: s.id,
        toolCall: { toolCallId, title: e.question, kind: "other", status: "pending", content },
        options: [{ optionId: "approve", name: "Approve", kind: "allow_once" }, { optionId: "changes", name: "Request changes", kind: "reject_once" }],
      }, 0)
      .then((r) => {
        const choice = r?.outcome?.outcome === "selected" ? r.outcome.optionId : undefined;
        send(s, { sessionUpdate: "tool_call_update", toolCallId, status: choice === "approve" ? "completed" : "failed" });
        if (choice === "approve") s.live?.send({ c: "approve" });
        else if (choice === "changes") s.live?.send({ c: "reject" }); // the kernel asks for the reason next
        else {
          say(s, "\nStill waiting: write what should change, or /approve.\n");
          endTurn(s, "cancelled");
        }
      })
      .catch(() => endTurn(s));
  };

  const onEvent = (s: Session, e: LiveEvent) => {
    s.state = reduceState(s.state, e);
    if (e.e === "stage.start") s.harness = e.harness;
    const [map, updates] = toUpdates(s.map, e);
    s.map = map;
    updates.forEach((u) => send(s, u));
    if (e.e === "waiting") {
      if (e.for === "approval") askApproval(s, e);
      else if (s.turn) {
        say(s, e.for === "message" ? "\n⏸ Paused. Write a message to continue, or /stop.\n" : "\nWhat should change? Write it in your next message.\n");
        endTurn(s);
      }
    }
    if (e.e === "run.end") {
      s.live = undefined;
      endTurn(s);
    }
  };

  const startRun = (s: Session, task: string) => {
    try {
      const l = loadFactory(p.factory, p.variant);
      // async: what the policy cannot be read for is reported like any other failure to run
      const start = async () =>
        runWorkflow({
          l,
          project: s.cwd,
          task,
          quiet: true,
          policy: policyRunFor({ l, project: s.cwd, task }),
          attach: (live) => {
            s.live = live;
            return live.subscribe((e) => onEvent(s, e));
          },
        });
      start().catch((err: Error) => {
        say(s, `\njig: ${err.message}\n`);
        s.live = undefined;
        endTurn(s);
      });
    } catch (err) {
      say(s, `jig: ${(err as Error).message}\n`);
      return false;
    }
    return true;
  };

  const onPrompt = async (s: Session, blocks: any[]) => {
    const t = promptText(blocks);
    const input = parseInput(t);
    if (input.c === "help") return sayDone(s, helpText());
    if (input.c === "status") return sayDone(s, s.live ? statusLine(s.state) : "No run yet: your first message is the task.");
    if (input.c === "error") return sayDone(s, input.message);
    if (input.c === "stats") return sayDone(s, `\n${statsMarkdown(withClock(s.map.stats, Date.now()))}`);
    if (input.c === "detail") return sayDone(s, "/detail changes what jig watch shows; the editor shows everything.");
    if (input.c === "subagents") return sayDone(s, `\n${renderSubagents(s.map.stats.stages.flatMap((x) => x.subagents ?? []))}`);
    if (input.c === "todos") return sayDone(s, `\n${renderTodos(s.map.stats.stages.flatMap((x) => (x.todos ? [{ key: x.key, items: x.todos }] : [])))}`);
    if (!s.live) {
      if (input.c !== "steer") return sayDone(s, "No run is active: write the task to start one.");
      s.state = { stages: {} };
      s.map = emptyMap();
      const turn = openTurn(s);
      if (!startRun(s, t)) endTurn(s);
      return turn;
    }
    // a run is active: the message goes to the kernel, which routes it to the running stage
    const busy = !!s.turn;
    s.live.send(input);
    if (busy) return { stopReason: "end_turn" }; // the run's own turn keeps streaming
    return openTurn(s); // continue after a pause, an approval or a reason
  };

  const onCancel = (s: Session) => {
    if (!s.turn) return;
    // stop while an agent works: pause it, your next message continues (nothing to pause at a human stage)
    if (s.live && s.harness !== "human" && !s.state.waiting) s.live.send({ c: "pause" });
    endTurn(s, "cancelled");
  };

  const peer = createPeer((l) => process.stdout.write(l), {
    notification: (method, params) => {
      const s = sessions.get(params?.sessionId);
      if (method === "session/cancel" && s) onCancel(s);
    },
    request: async (method, params) => {
      switch (method) {
        case "initialize":
          return {
            protocolVersion: 1,
            agentInfo: { name: "jig", title: "jig", version: p.version },
            agentCapabilities: { loadSession: false, promptCapabilities: { image: false, audio: false, embeddedContext: false } },
            authMethods: [],
          };
        case "authenticate":
          return {};
        case "session/new": {
          const s: Session = { id: `jig-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, cwd: String(params?.cwd ?? process.cwd()), state: { stages: {} }, map: emptyMap(), asks: 0 };
          sessions.set(s.id, s);
          setTimeout(() => send(s, { sessionUpdate: "available_commands_update", availableCommands: COMMANDS.map((c) => ({ name: c.name, description: c.description, ...(c.hint ? { input: { hint: c.hint } } : {}) })) }), 0);
          return { sessionId: s.id };
        }
        case "session/prompt": {
          const s = sessions.get(params?.sessionId);
          if (!s) throw new Error("unknown session");
          return onPrompt(s, params?.prompt);
        }
        default:
          throw new Error(`Method not found: ${method}`);
      }
    },
  });
  process.stdin.on("data", lineReader(peer.onLine));
  return new Promise<void>((res) => process.stdin.on("end", () => res()));
}
