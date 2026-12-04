// Run statistics for a person: tokens per agent instance (stage visit), tools used, files produced.
// A pure reduction over the run's live events, shared by `jig watch`, `jig stats` and the editor
// adapter. It reads the local live log, so it can name files; telemetry keeps only the numbers.
import type { FileChange, LiveEvent } from "./live.ts";
import { type ReportedModel, modelCell, modelOfUpdate, tally } from "./models.ts";
import { type Subagent, addSubagent, subagentsCell } from "./subagents.ts";
import { type Todo, todoRatio } from "./todos.ts";
import { type Usage, usageTotal } from "./usage.ts";

export type ToolUse = { calls: number; failed: number; denied: number; ms: number; findings: number; budget?: number };
export type Tokens = { in: number; out: number; total: number; cached: number };

/** Messages between agents of a swarm: sent (tells, asks and answers), received, asks sent, answers given, asks that timed out. */
export type TeamStats = { sent: number; received: number; asks: number; answered: number; timed_out: number };
const noTeam = (): TeamStats => ({ sent: 0, received: 0, asks: 0, answered: 0, timed_out: 0 });

export type StageStats = {
  key: string; // stage.visit
  stage: string;
  visit: number;
  harness: string;
  model?: string; // the model the agent was configured with (the harness option's value)
  model_name?: string;
  reported: ReportedModel[]; // the ids the harness reported while it ran, in order of first use, with their update counts
  session?: string; // fresh, resumed or fresh_fallback (agent stages)
  status: string;
  rounds: number;
  turns: number;
  ms: number; // as the kernel measured the visit; 0 while it runs
  started?: number; // the timestamps of the visit's stage.start and stage.end
  ended?: number;
  elapsed?: number; // from stage.start to stage.end, or to the `now` the caller passes while it runs
  tokens: Tokens; // what the turns reported
  live?: Usage; // the latest live reading, until the visit's own totals arrive: it stands for `tokens`
  todos?: Todo[]; // the agent's latest list
  subagents?: Subagent[]; // the agents the harness started inside the visit, at their latest
  cost?: number; // USD, as the harness reports it (cumulative per session)
  context?: { used: number; size?: number };
  kinds: Record<string, number>; // the harness's own tool calls, by kind
  jig: Record<string, ToolUse>; // calls through the jig MCP proxy: upstream tools and checks
  gates: { pass: number; fail: number };
  rejected: number; // rejected by the stage's permission rules
  messages: number; // messages from a person
  team: TeamStats; // messages between the agents of a swarm
  changes: FileChange[];
  branch: string;
};

export type RunStats = { run?: string; task?: string; status?: string; ms?: number; started?: number; ended?: number; elapsed?: number; branch?: string; stages: StageStats[] };

export const emptyStats = (): RunStats => ({ stages: [] });

const fresh = (stage: string, visit: number, harness: string): StageStats => ({
  key: `${stage}.${visit}`, stage, visit, harness, status: "running", rounds: 0, turns: 0, ms: 0, reported: [],
  tokens: { in: 0, out: 0, total: 0, cached: 0 }, kinds: {}, jig: {}, gates: { pass: 0, fail: 0 }, rejected: 0, messages: 0, team: noTeam(), changes: [], branch: "",
});

const bump = (r: Record<string, number>, k: string, n = 1) => ({ ...r, [k]: (r[k] ?? 0) + n });

/** Pure: apply one event to the stage it belongs to. */
const onStage = (s: RunStats, stage: string, visit: number, f: (x: StageStats) => StageStats): RunStats => {
  const key = `${stage}.${visit}`;
  return s.stages.some((x) => x.key === key) ? { ...s, stages: s.stages.map((x) => (x.key === key ? f(x) : x)) } : s;
};
const current = (s: RunStats) => s.stages[s.stages.length - 1];

/** Pure: what a `usage_update` says about the context in use and the session's cost. */
const usageOf = (u: { used?: unknown; size?: unknown; cost?: { currency?: unknown; amount?: unknown } }): Partial<StageStats> => ({
  ...(typeof u.used === "number" ? { context: { used: u.used, ...(typeof u.size === "number" ? { size: u.size } : {}) } } : {}),
  ...(u.cost?.currency === "USD" && typeof u.cost.amount === "number" ? { cost: u.cost.amount } : {}),
});

export function reduceStats(s: RunStats, e: LiveEvent): RunStats {
  switch (e.e) {
    case "run.start":
      return { ...emptyStats(), run: e.run, task: e.task, ...(e.ts !== undefined ? { started: e.ts } : {}) };
    case "stage.start":
      return { ...s, stages: [...s.stages.filter((x) => x.key !== `${e.stage}.${e.visit}`), { ...fresh(e.stage, e.visit, e.harness), ...(e.model ? { model: e.model } : {}), ...(e.model_name ? { model_name: e.model_name } : {}), ...(e.session ? { session: e.session } : {}), ...(e.ts !== undefined ? { started: e.ts } : {}) }] };
    case "usage": {
      const { in: input, out, cache_read, cache_write, calls, subagent_calls, exact } = e;
      return onStage(s, e.stage, e.visit, (x) => ({ ...x, live: { in: input, out, cache_read, cache_write, calls, ...(subagent_calls ? { subagent_calls } : {}), exact } }));
    }
    case "subagent":
      return onStage(s, e.stage, e.visit, (x) => ({ ...x, subagents: addSubagent(x.subagents ?? [], e) }));
    case "todos":
      return onStage(s, e.stage, e.visit, (x) => ({ ...x, todos: e.items }));
    case "turn":
      return onStage(s, e.stage, e.visit, (x) => ({
        ...x,
        // a turn that reports its totals replaces the live reading
        ...(e.tokens_total || e.tokens_in || e.tokens_out ? { live: undefined } : {}),
        turns: x.turns + 1,
        tokens: {
          in: x.tokens.in + (e.tokens_in ?? 0),
          out: x.tokens.out + (e.tokens_out ?? 0),
          total: x.tokens.total + (e.tokens_total ?? (e.tokens_in ?? 0) + (e.tokens_out ?? 0)),
          cached: x.tokens.cached + (e.tokens_cached ?? 0),
        },
        ...(e.cost !== undefined ? { cost: e.cost } : {}),
        ...(e.context_used !== undefined ? { context: { used: e.context_used, ...(e.context_size !== undefined ? { size: e.context_size } : {}) } } : {}),
      }));
    case "agent": {
      const u = e.update ?? {};
      if (u.sessionUpdate === "usage_update") {
        const id = modelOfUpdate(u);
        return onStage(s, e.stage, e.visit, (x) => ({ ...x, ...usageOf(u), ...(id ? { reported: tally(x.reported, id) } : {}) }));
      }
      if (u.sessionUpdate !== "tool_call" || e.sub) return s;
      return onStage(s, e.stage, e.visit, (x) => ({ ...x, kinds: bump(x.kinds, u.kind ?? "other") }));
    }
    case "message": {
      // the sender's stage carries sent/asks/answered; the recipient's (an agent runs one visit) received
      const sender = onStage(s, e.stage, e.visit, (x) => ({
        ...x, team: { ...x.team, sent: x.team.sent + 1, asks: x.team.asks + (e.kind === "ask" ? 1 : 0), answered: x.team.answered + (e.kind === "answer" ? 1 : 0) },
      }));
      return onStage(sender, e.to, 1, (x) => ({ ...x, team: { ...x.team, received: x.team.received + 1 } }));
    }
    case "tool":
      return onStage(s, e.stage, e.visit, (x) => {
        const name = `${e.server}__${e.tool}`;
        const t = x.jig[name] ?? { calls: 0, failed: 0, denied: 0, ms: 0, findings: 0 };
        const denied = e.status.startsWith("denied");
        return {
          ...x,
          team: e.server === "team" && e.tool === "ask" && e.status === "timeout" ? { ...x.team, timed_out: x.team.timed_out + 1 } : x.team,
          jig: {
            ...x.jig,
            [name]: {
              calls: t.calls + (denied ? 0 : 1), failed: t.failed + (!denied && e.status !== "ok" ? 1 : 0), denied: t.denied + (denied ? 1 : 0),
              ms: t.ms + e.ms, findings: t.findings + (e.findings ?? 0), ...(e.budget !== undefined ? { budget: e.budget } : {}),
            },
          },
        };
      });
    case "gate":
      return onStage(s, e.stage, e.visit, (x) => ({ ...x, gates: e.status === "pass" || e.status === "identity" ? { ...x.gates, pass: x.gates.pass + 1 } : { ...x.gates, fail: x.gates.fail + 1 } }));
    case "permission":
      return e.allow ? s : onStage(s, e.stage, e.visit, (x) => ({ ...x, rejected: x.rejected + 1 }));
    case "steer": {
      const c = current(s);
      return c && c.status === "running" ? onStage(s, c.stage, c.visit, (x) => ({ ...x, messages: x.messages + 1 })) : s;
    }
    case "stage.end":
      return onStage(s, e.stage, e.visit, (x) => ({
        ...x, status: e.status, rounds: e.rounds, ms: e.ms, branch: e.branch, changes: e.changes ?? [], ...(e.ts !== undefined ? { ended: e.ts } : {}),
        // the kernel's count is authoritative when the harness reported no per-turn usage
        tokens: x.tokens.total ? x.tokens : { ...x.tokens, total: e.tokens },
        ...(x.tokens.total || e.tokens ? { live: undefined } : {}),
      }));
    case "run.end":
      return { ...s, status: e.status, ms: e.ms, ...(e.ts !== undefined ? { ended: e.ts } : {}), ...(e.branch ? { branch: e.branch } : {}) };
    default:
      return s;
  }
}

/** Pure: the time from `started` to `ended`, or to `now` for what still runs; unknown without them. */
const span = (x: { started?: number; ended?: number }, running: boolean, now: number | undefined) => {
  const to = x.ended ?? (running ? now : undefined);
  return x.started === undefined || to === undefined ? {} : { elapsed: Math.max(0, to - x.started) };
};

/** Pure: the stats with the elapsed time of the run and of every visit, as of `now`. */
export const withClock = (s: RunStats, now?: number): RunStats => ({
  ...s,
  ...span(s, s.status === undefined, now),
  stages: s.stages.map((x) => ({ ...x, ...span(x, x.status === "running", now) })),
});

export const statsOf = (events: LiveEvent[], now?: number) => withClock(events.reduce(reduceStats, emptyStats()), now);

/** Pure: the files a run produced, merged over its stages (later stages win on status). */
export function artifacts(s: RunStats): (FileChange & { stages: string[] })[] {
  const merged = s.stages.reduce((m, st) => {
    st.changes.forEach((c) => {
      const prev = m.get(c.path);
      m.set(c.path, {
        ...c,
        status: prev && prev.status === "A" && c.status !== "D" ? "A" : c.status,
        added: (prev?.added ?? 0) + c.added,
        deleted: (prev?.deleted ?? 0) + c.deleted,
        stages: [...(prev?.stages ?? []), st.key],
      });
    });
    return m;
  }, new Map<string, FileChange & { stages: string[] }>());
  return [...merged.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/** Pure: a visit's tokens as known now: the live reading while there is one. */
export const tokensOf = (x: StageStats): Tokens => (x.live ? { in: x.live.in, out: x.live.out, total: usageTotal(x.live), cached: x.live.cache_read } : x.tokens);
/** Pure: is a visit's figure an estimate? */
export const isEstimate = (x: StageStats) => x.live?.exact === false;

export const totals = (s: RunStats) =>
  s.stages.reduce(
    (t, x) => ({
      rounds: t.rounds + x.rounds, ms: t.ms + x.ms, tokens: { in: t.tokens.in + tokensOf(x).in, out: t.tokens.out + tokensOf(x).out, total: t.tokens.total + tokensOf(x).total, cached: t.tokens.cached + tokensOf(x).cached },
      calls: t.calls + Object.values(x.kinds).reduce((a, b) => a + b, 0), jig: t.jig + Object.values(x.jig).reduce((a, b) => a + b.calls, 0),
    }),
    { rounds: 0, ms: 0, tokens: { in: 0, out: 0, total: 0, cached: 0 }, calls: 0, jig: 0 },
  );

/**
 * Pure: one visit per agent session, the one whose cost stands for it. A harness reports cost
 * cumulatively per session, so a visit that the next one resumed is already counted there.
 */
export const sessionEnds = (stages: StageStats[]) => {
  const spoke = (x: StageStats) => x.turns > 0 || x.cost !== undefined; // a cost is known before the first turn ends
  return stages.filter((x) => spoke(x) && !stages.some((y) => y.stage === x.stage && y.visit === x.visit + 1 && y.session === "resumed" && spoke(y)));
};

// ---------- rendering ----------

export const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n));
export const secs = (ms: number) => (ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`);
const tokensCell = (t: Tokens) => `${k(t.total)}${t.in || t.out ? ` (${k(t.in)} in / ${k(t.out)} out${t.cached ? ` / ${k(t.cached)} cached` : ""})` : ""}`;
/** Pure: an amount of context: `281k`, `1M`. */
const amount = (n: number) => (n >= 1_000_000 ? `${Number((n / 1_000_000).toFixed(1))}M` : k(n));
export const contextCell = (c: { used: number; size?: number }) => `${amount(c.used)}${c.size ? `/${amount(c.size)}` : ""}`;
// stages without an agent of their own (a swarm's tokens are its agents' rows)
const NO_AGENT = new Set(["human", "identity", "swarm"]);
/** Pure: a visit whose agent runs and has not ended a turn: its tokens are not known yet. */
export const tokensPending = (x: StageStats) => x.status === "running" && x.turns === 0 && !x.live && !NO_AGENT.has(x.harness);
/** Pure: a live figure is marked `live`, and `≈` when it is estimated. */
const marked = (cell: string, live: boolean, estimate: boolean) => `${estimate ? "≈" : ""}${cell}${live ? " live" : ""}`;
export const stageTokens = (x: StageStats) => (NO_AGENT.has(x.harness) ? "-" : tokensPending(x) ? "…" : marked(tokensCell(tokensOf(x)), !!x.live, isEstimate(x)));
export const stageTime = (x: StageStats) => secs(x.status === "running" ? (x.elapsed ?? x.ms) : x.ms);
const totalTokens = (s: RunStats, t: Tokens) => (!t.total && s.stages.some(tokensPending) ? "…" : marked(tokensCell(t), s.stages.some((x) => !!x.live), s.stages.some(isEstimate)));
const totalTime = (s: RunStats, ms: number) => secs(s.ms ?? s.elapsed ?? ms);
const short = (name: string) => name.replace(/^check__/, "check:");

/** One line: the tools a stage used. */
export const toolsLine = (x: StageStats) => {
  const own = Object.entries(x.kinds).sort((a, b) => b[1] - a[1]).map(([kind, n]) => `${kind}×${n}`).join(" ");
  const jig = Object.entries(x.jig)
    .map(([name, t]) => `${short(name)}×${t.calls}${t.budget !== undefined ? `/${t.budget}` : ""}${t.failed ? ` (${t.failed} failed)` : ""}${t.denied ? ` (${t.denied} denied)` : ""}${t.findings ? ` [${t.findings} finding(s)]` : ""}`)
    .join(" ");
  return [own, jig && `jig: ${jig}`, teamLine(x.team)].filter(Boolean).join(" · ");
};

/** Pure: the team's messages of a stage, or "" when there are none. */
export const teamLine = (t: TeamStats) =>
  t.sent || t.received || t.timed_out ? `messages: ${t.sent} sent, ${t.received} received, ${t.asks} ask(s), ${t.answered} answered, ${t.timed_out} timed out` : "";

const pad = (rows: string[][]) => {
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  return rows.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(w[i]))).join("  ").trimEnd());
};

/** Pure: the stats as plain text for a terminal. */
export function renderStats(s: RunStats): string {
  if (!s.stages.length) return "no stages yet\n";
  const t = totals(s);
  const rows = [
    ["stage", "harness", "model", "status", "rounds", "time", "tokens", "files"],
    ...s.stages.map((x) => [
      x.visit > 1 ? `${x.stage} (${x.visit})` : x.stage, x.harness, modelCell(x), x.status, String(x.rounds), stageTime(x), stageTokens(x),
      x.changes.length ? `${x.changes.length} +${x.changes.reduce((a, c) => a + c.added, 0)}/-${x.changes.reduce((a, c) => a + c.deleted, 0)}` : "-",
    ]),
    ["total", "", "", s.status ?? "running", String(t.rounds), totalTime(s, t.ms), totalTokens(s, t.tokens), String(artifacts(s).length)],
  ];
  const detail = s.stages.flatMap((x) => {
    const tools = toolsLine(x);
    const extra = [
      x.todos?.length ? `todo ${todoRatio(x.todos)}` : "",
      x.subagents?.length ? subagentsCell(x.subagents) : "",
      x.gates.pass + x.gates.fail ? `gates ${x.gates.pass} pass / ${x.gates.fail} fail` : "",
      x.rejected ? `${x.rejected} rejected by rules` : "",
      x.messages ? `${x.messages} message(s) from you` : "",
      x.context ? `context ${contextCell(x.context)}` : "",
      x.cost ? `cost at API prices $${x.cost.toFixed(4)}` : "",
    ].filter(Boolean).join(" · ");
    return tools || extra ? [`  ${x.key}: ${[tools, extra].filter(Boolean).join(" · ")}`] : [];
  });
  const files = artifacts(s).map((f) => `  ${f.status} ${f.path}  +${f.added} -${f.deleted}  (${f.stages.join(", ")})`);
  return `${[
    ...pad(rows),
    ...(detail.length ? ["", "tools", ...detail] : []),
    ...(files.length ? ["", "files", ...files] : []),
    ...(s.branch ? ["", `result: branch ${s.branch}  (git merge ${s.branch})`] : []),
  ].join("\n")}\n`;
}

/** Pure: the same stats as Markdown (editors). */
export function statsMarkdown(s: RunStats): string {
  if (!s.stages.length) return "_no stages yet_\n";
  const t = totals(s);
  const row = (c: string[]) => `| ${c.join(" | ")} |`;
  const table = [
    row(["stage", "harness", "model", "status", "rounds", "time", "tokens", "context", "tools", "cost at API prices"]),
    row(["---", "---", "---", "---", "---:", "---:", "---:", "---:", "---", "---:"]),
    ...s.stages.map((x) => row([x.key, x.harness, modelCell(x), [x.status, x.todos?.length ? `todo ${todoRatio(x.todos)}` : "", x.subagents?.length ? subagentsCell(x.subagents) : ""].filter(Boolean).join(" · "), String(x.rounds), stageTime(x), stageTokens(x), x.context ? contextCell(x.context) : "-", toolsLine(x) || "-", x.cost ? `$${x.cost.toFixed(4)}` : "-"])),
    row(["**total**", "", "", s.status ?? "running", String(t.rounds), totalTime(s, t.ms), totalTokens(s, t.tokens), "", "", ""]),
  ];
  const files = artifacts(s).map((f) => `- \`${f.status}\` \`${f.path}\` +${f.added} −${f.deleted} _(${f.stages.join(", ")})_`);
  return `${[...table, ...(files.length ? ["", "**files**", ...files] : []), ...(s.branch ? ["", `result: branch \`${s.branch}\``] : [])].join("\n")}\n`;
}
