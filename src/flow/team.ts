// Team: the agents of a swarm talk to each other (`swarm.team`). Pure rules over the run's live log:
// who may message whom, how many messages, who waits for whom. The proxy (one per agent) and the
// kernel both derive their state from the same log, so no process needs shared memory.
import type { LiveEvent } from "@jig/contracts/live.ts";

/** The `swarm.team` config (see config.ts). Without `channels`, every pair of agents may talk. */
export type Team = { channels?: [string, string][]; ask_timeout_s: number; max_messages: number };
/** What the proxy of a swarm agent is given: the team's rules and every agent of the swarm. */
export type ProxyTeam = Team & { agents: { id: string; role: string; task: string }[] };
export type Message = Extract<LiveEvent, { e: "message" }>;

export const TEAM_TOOLS = ["agents", "tell", "ask", "answer", "inbox"] as const;
export const teamToolNames = () => TEAM_TOOLS.map((t) => `team__${t}`);

const first = (s: string) => s.trim().split("\n")[0] ?? "";
export const firstLineOf = (s: string, n = 160) => (first(s).length > n ? `${first(s).slice(0, n - 1)}…` : first(s));

/** Pure: the channels as sorted, de-duplicated pairs (or "all"): the part of the topology that `team` adds. */
export const channelPairs = (team: Pick<Team, "channels">): [string, string][] | "all" => {
  if (team.channels === undefined) return "all";
  const keys = [...new Set(team.channels.map(([a, b]) => JSON.stringify([a, b].sort())))].sort();
  return keys.map((k) => JSON.parse(k) as [string, string]);
};

/** Pure: may agents of these two roles talk? Both ways. */
export const channelOpen = (team: Pick<Team, "channels">, a: string, b: string) =>
  team.channels === undefined || team.channels.some(([x, y]) => (x === a && y === b) || (x === b && y === a));

export type TeamState = {
  sent: Record<string, number>; // messages sent per agent: tells, asks and answers
  waits: Record<string, string>; // agent -> the agent it waits on (an open ask)
  ended: string[]; // agents whose stage ended
  asks: Record<number, { from: string; to: string; answered: boolean; ts: number }>;
};

/** Pure: the team's state, reduced from the live log. An ask stays open until answered, expired, or until either side ended. */
export function teamState(events: LiveEvent[], now: number, timeoutMs: number): TeamState {
  const base = events.reduce<TeamState>(
    (s, e) => {
      if (e.e === "stage.end") return { ...s, ended: [...s.ended, e.stage] };
      if (e.e !== "message") return s;
      const asks =
        e.kind === "ask"
          ? { ...s.asks, [e.id]: { from: e.stage, to: e.to, answered: false, ts: e.ts ?? 0 } }
          : e.kind === "answer" && e.reply_to !== undefined && s.asks[e.reply_to]
            ? { ...s.asks, [e.reply_to]: { ...s.asks[e.reply_to], answered: true } }
            : s.asks;
      return { ...s, asks, sent: { ...s.sent, [e.stage]: (s.sent[e.stage] ?? 0) + 1 } };
    },
    { sent: {}, waits: {}, ended: [], asks: {} },
  );
  const waits = Object.fromEntries(
    Object.values(base.asks)
      .filter((a) => !a.answered && a.ts + timeoutMs > now && !base.ended.includes(a.to) && !base.ended.includes(a.from))
      .map((a) => [a.from, a.to]),
  );
  return { ...base, waits };
}

/** Pure: the chain of agents that `start` waits on, in order (stops at a repeat). */
export const waitChain = (waits: Record<string, string>, start: string): string[] => {
  const walk = (at: string, seen: string[]): string[] => (waits[at] === undefined || seen.includes(waits[at]) ? seen : walk(waits[at], [...seen, waits[at]]));
  return walk(start, []);
};

export type Verdict = { ok: true } | { ok: false; reason: string };

/**
 * Pure: may `from` send a message to `to`? `roles` maps every agent id of the swarm to its role.
 * The reason of a rejection is what the agent reads.
 */
export function messageRule(
  team: Team,
  roles: Record<string, string>,
  from: string,
  to: string,
  state: Pick<TeamState, "sent" | "waits"> = { sent: {}, waits: {} },
  kind: "tell" | "ask" | "answer" = "tell",
): Verdict {
  if (from === to) return { ok: false, reason: "you cannot message yourself" };
  if (roles[to] === undefined) return { ok: false, reason: `unknown agent ${to} (team__agents lists the agents you may message)` };
  if (!channelOpen(team, roles[from] ?? "", roles[to])) return { ok: false, reason: `no channel between ${from} (${roles[from]}) and ${to} (${roles[to]})` };
  if ((state.sent[from] ?? 0) >= team.max_messages) return { ok: false, reason: `you have used your ${team.max_messages} messages` };
  if (kind === "ask" && waitChain(state.waits, to).includes(from))
    return {
      ok: false,
      reason: state.waits[to] === from ? `${to} is waiting for your answer; answer it with team__answer` : `asking ${to} would wait in a cycle (${[to, ...waitChain(state.waits, to)].join(" → ")}); answer what is waiting for you with team__answer`,
    };
  return { ok: true };
}

/** Pure: the agents `from` may message (open channel, not itself). */
export const reachable = (team: Team, roles: Record<string, string>, from: string) =>
  Object.keys(roles).filter((id) => id !== from && channelOpen(team, roles[from] ?? "", roles[id]));

/** Pure: what the recipient's session is told. An ask says how to answer. */
export const deliveryText = (e: Pick<Message, "stage" | "kind" | "id" | "text">) =>
  `Message from ${e.stage}${e.kind === "ask" ? ` (ask #${e.id}; answer with team__answer({id: ${e.id}, text}))` : ""}\n${e.text}`;

/** Pure: what the recipient is told when an ask ran out of time. */
export const expiryText = (e: Pick<Message, "stage" | "id">) => `The ask #${e.id} from ${e.stage} expired: they stopped waiting, no need to answer it.`;

/** Pure: the outcome of an ask, from the log: the answer, the recipient's end, or still open. */
export function askOutcome(events: LiveEvent[], id: number, to: string): { answer: string } | { finished: string } | null {
  const answer = events.find((e): e is Message => e.e === "message" && e.kind === "answer" && e.reply_to === id);
  if (answer) return { answer: answer.text };
  return events.some((e) => e.e === "stage.end" && e.stage === to) ? { finished: `${to} has finished without answering` } : null;
}

/** Pure: may `self` answer ask `id`? Gives the ask, or why not. */
export function answerRule(events: LiveEvent[], self: string, id: number): { ok: true; ask: Message } | { ok: false; reason: string } {
  const ask = events.find((e): e is Message => e.e === "message" && e.kind === "ask" && e.id === id);
  if (!ask) return { ok: false, reason: `there is no ask #${id}` };
  if (ask.to !== self) return { ok: false, reason: `ask #${id} was not sent to you` };
  if (askOutcome(events, id, "")) return { ok: false, reason: `ask #${id} is already answered` };
  return { ok: true, ask };
}

/** Pure: messages to `self` (tells and asks) that it has not read through team__inbox yet. */
export const unread = (events: LiveEvent[], self: string, seen: number[]): Message[] =>
  events.filter((e): e is Message => e.e === "message" && e.to === self && e.kind !== "answer" && !seen.includes(e.id));

/** Pure: the next message id: above every id in the log. */
export const nextMessageId = (events: LiveEvent[]) => events.reduce((m, e) => (e.e === "message" ? Math.max(m, e.id) : m), 0) + 1;
