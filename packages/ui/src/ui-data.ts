// Pure data for `jig ui`: what the browser shows beyond a run's summary, computed from its live
// events and its graph.json. No I/O here; ui.ts reads the files and serves the results.
import type { LiveEvent } from "@jig/contracts/live.ts";
import type { GraphJson } from "@jig/contracts/run-files.ts";
import { modelsLabel } from "@jig/contracts/models.ts";
import type { RunSummary } from "@jig/contracts/summary.ts";

// ---------- compare ----------

export type Cell = string | number | undefined;
export type CompareRow = { key: string; label: string; values: Cell[]; differs: boolean; best: number[] };
type RowDef = { key: string; label: string; get: (s: RunSummary) => Cell; better?: "lower" };

const uniq = (xs: (string | undefined)[]) => [...new Set(xs.filter(Boolean))].join(", ") || undefined;
const ROWS: RowDef[] = [
  { key: "task", label: "task", get: (s) => s.task_id },
  { key: "factory", label: "factory", get: (s) => s.factory },
  { key: "topo", label: "topo", get: (s) => s.topo },
  { key: "fp", label: "fp", get: (s) => s.fp },
  { key: "variant", label: "variant", get: (s) => s.variant },
  { key: "model", label: "models", get: (s) => (s.models.length ? modelsLabel(s.models) : uniq(s.stages.map((x) => x.model))) },
  { key: "harness", label: "harness", get: (s) => uniq(s.stages.map((x) => x.harness)) },
  { key: "status", label: "status", get: (s) => s.status },
  { key: "rounds", label: "rounds", get: (s) => s.rounds, better: "lower" },
  { key: "ms", label: "time", get: (s) => s.ms, better: "lower" },
  { key: "tokens", label: "tokens", get: (s) => s.tokens.total, better: "lower" },
  { key: "cost", label: "cost (API prices)", get: (s) => s.cost, better: "lower" },
  { key: "gates_pass", label: "gates passed", get: (s) => s.gates.pass },
  { key: "gates_fail", label: "gates failed", get: (s) => s.gates.fail, better: "lower" },
  { key: "files", label: "files", get: (s) => s.files },
  { key: "added", label: "lines added", get: (s) => s.added },
  { key: "deleted", label: "lines deleted", get: (s) => s.deleted },
  { key: "tools", label: "tool calls", get: (s) => s.tools },
  { key: "messages", label: "messages", get: (s) => s.messages },
];

/** Pure: the comparison table. A row differs exactly when its values are not all the same; the best (lowest) value is marked only on rows where better is lower and the values differ. */
export function compareRuns(runs: RunSummary[]): { rows: CompareRow[]; sameTask: boolean } {
  const rows = ROWS.map((d) => {
    const values = runs.map(d.get);
    const differs = new Set(values.map((v) => v ?? null)).size > 1;
    const nums = values.flatMap((v, i) => (typeof v === "number" ? [[i, v] as const] : []));
    const target = d.better && differs && nums.length > 1 ? Math.min(...nums.map(([, v]) => v)) : undefined;
    return { key: d.key, label: d.label, values, differs, best: target === undefined ? [] : nums.filter(([, v]) => v === target).map(([i]) => i) };
  });
  return { rows, sameTask: new Set(runs.map((r) => r.task_id)).size <= 1 };
}

// ---------- graph ----------

export type GNode = { id: string; kind: "stage" | "end"; harness?: string; x: number; y: number; w: number; h: number; children: { id: string; x: number; y: number; w: number; h: number }[] };
export type GEdge = { from: string; to: string; status: string; explicit: boolean; points: [number, number][]; label: [number, number] };
export type GraphLayout = { nodes: GNode[]; edges: GEdge[]; width: number; height: number };

const NODE_W = 176;
const NODE_H = 64;
const GAP = 76;
const PAD = 20;
const END_W = 64;
const END_H = 34;
const CHILD_H = 22;
const LANE = 16;

/** What a run's page says in place of a graph. */
export const NO_GRAPH = "No graph.json for this run, so no graph: jig writes it when a run starts, and this run has none (an older jig recorded it).";

/**
 * Pure: positions for the SVG. Stages in declaration order in one row, swarms with their agents
 * nested inside (`agents` maps a swarm stage to its agent ids, known from the run), an `end` node
 * when something leads there, and one polyline per edge: straight between neighbours, over the top
 * for jumps forward, under the bottom for jumps back.
 */
export function graphLayout(d: GraphJson, agents: Record<string, string[]> = {}): GraphLayout {
  const ids = d.stages.map((s) => s.id);
  const hasEnd = d.edges.some((e) => e.to === "end");
  const order = (id: string) => (id === "end" ? ids.length : ids.indexOf(id));
  const jumpsForward = d.edges.filter((e) => order(e.to) - order(e.from) > 1).length;
  const top = PAD + jumpsForward * LANE;
  const heightOf = (id: string) => NODE_H + (agents[id]?.length ? agents[id].length * (CHILD_H + 6) + 4 : 0);
  const tallest = Math.max(NODE_H, ...ids.map(heightOf));
  const stageNodes: GNode[] = d.stages.map((s, i) => {
    const x = PAD + i * (NODE_W + GAP);
    return {
      id: s.id, kind: "stage", harness: s.harness, x, y: top, w: NODE_W, h: heightOf(s.id),
      children: (agents[s.id] ?? []).map((a, j) => ({ id: a, x: x + 10, y: top + NODE_H - 6 + j * (CHILD_H + 6), w: NODE_W - 20, h: CHILD_H })),
    };
  });
  const endNode: GNode[] = hasEnd ? [{ id: "end", kind: "end", x: PAD + ids.length * (NODE_W + GAP), y: top + (NODE_H - END_H) / 2, w: END_W, h: END_H, children: [] }] : [];
  const nodes = [...stageNodes, ...endNode];
  const at = (id: string) => nodes[order(id)];
  const bottom = top + tallest;
  const lanes = { up: 0, down: 0 };
  const edges: GEdge[] = d.edges.map((e) => {
    const a = at(e.from);
    const b = at(e.to);
    const step = order(e.to) - order(e.from);
    const ay = top + NODE_H / 2;
    if (step === 1) return { ...e, points: [[a.x + a.w, ay], [b.x, ay]], label: [(a.x + a.w + b.x) / 2, ay - 6] };
    if (step > 1) {
      const y = top - LANE * ++lanes.up;
      const x1 = a.x + a.w / 2;
      const x2 = b.x + b.w / 2;
      return { ...e, points: [[x1, top], [x1, y], [x2, y], [x2, b.y]], label: [(x1 + x2) / 2, y - 4] };
    }
    const y = bottom + LANE * ++lanes.down;
    const x1 = a.x + a.w / 2 + (step === 0 ? 24 : 0);
    const x2 = b.x + b.w / 2 - (step === 0 ? 24 : 0);
    return { ...e, points: [[x1, a.y + a.h], [x1, y], [x2, y], [x2, b.y + b.h]], label: [(x1 + x2) / 2, y - 4] };
  });
  const last = nodes[nodes.length - 1];
  return { nodes, edges, width: last.x + last.w + PAD, height: bottom + LANE * (lanes.down + 1) + PAD };
}

// ---------- timeline ----------

export type Lane = { key: string; stage: string; visit: number; start: number; end?: number; status: string };
export type Mark = { lane: string; t: number; kind: "turn" | "gate" | "tool" | "permission"; label: string; ok: boolean; ms?: number };
export type Arrow = { from: string; to: string; t: number; kind: string; id: number; reply_to?: number; text: string };
export type Timeline = { t1: number; lanes: Lane[]; marks: Mark[]; arrows: Arrow[] };

/** Pure: one lane per stage visit (and swarm agent), marks for turns, gates and tool calls, arrows for messages. Times are milliseconds since the run started. */
export function timelineOf(events: LiveEvent[]): Timeline {
  const t0 = events.find((e) => e.ts !== undefined)?.ts ?? 0;
  const latest = events.reduce((m, e) => Math.max(m, e.ts ?? 0), t0);
  const lane = (e: { stage: string; visit: number }) => `${e.stage}.${e.visit}`;
  const rel = (e: LiveEvent) => Math.max(0, (e.ts ?? t0) - t0);
  const lanes = events.reduce<Lane[]>((ls, e) => {
    if (e.e === "stage.start") return [...ls.filter((l) => l.key !== lane(e)), { key: lane(e), stage: e.stage, visit: e.visit, start: rel(e), status: "running" }];
    if (e.e === "stage.end") return ls.map((l) => (l.key === lane(e) ? { ...l, end: rel(e), status: e.status } : l));
    return ls;
  }, []);
  const known = new Set(lanes.map((l) => l.key));
  // a call's real title may come only in a later update: the latest one it has names it
  const titles = new Map(events.flatMap((e) => (e.e === "agent" && e.update?.toolCallId && e.update.title ? [[`${lane(e)}/${e.update.toolCallId}`, String(e.update.title)] as const] : [])));
  const marks = events.flatMap((e): Mark[] => {
    const t = rel(e);
    switch (e.e) {
      case "turn":
        return known.has(lane(e)) ? [{ lane: lane(e), t, kind: "turn", label: `round ${e.round}`, ok: e.stop !== "refusal", ms: e.ms }] : [];
      case "gate":
        return known.has(lane(e)) ? [{ lane: lane(e), t, kind: "gate", label: e.slot, ok: e.status === "pass" || e.status === "identity" }] : [];
      case "tool":
        return known.has(lane(e)) ? [{ lane: lane(e), t, kind: "tool", label: `${e.server}__${e.tool}`, ok: e.status === "ok" && !(e.findings ?? 0), ms: e.ms }] : [];
      case "agent":
        return !e.sub && e.update?.sessionUpdate === "tool_call" && known.has(lane(e)) ? [{ lane: lane(e), t, kind: "tool", label: titles.get(`${lane(e)}/${e.update.toolCallId}`) ?? String(e.update.title ?? e.update.kind ?? "tool"), ok: true }] : [];
      case "permission":
        return !e.allow && known.has(lane(e)) ? [{ lane: lane(e), t, kind: "permission", label: e.key, ok: false }] : [];
      default:
        return [];
    }
  });
  const arrows = events.flatMap((e): Arrow[] => (e.e === "message" ? [{ from: lane(e), to: `${e.to}.1`, t: rel(e), kind: e.kind, id: e.id, ...(e.reply_to !== undefined ? { reply_to: e.reply_to } : {}), text: e.text }] : []));
  return { t1: Math.max(1, latest - t0), lanes, marks, arrows };
}
