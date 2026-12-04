// jig's own drawing of a flow diagram (docs/specs/ui-context.md, section 3): the graph to draw and where
// its nodes and edges go. Layered left to right, stable, with no library. Pure.

export type DrawKind = "entry" | "cli" | "service" | "part" | "store" | "broker" | "external" | "sink";
/** `ids`: the repos a merged clone node stands for. */
export type DrawNode = { id: string; label: string; kind: DrawKind; ids?: string[]; note?: string };
export type DrawEdge = { from: string; to: string; label?: string; dashed?: boolean; low?: boolean; key?: string };
export type DrawGraph = { nodes: DrawNode[]; edges: DrawEdge[] };

export type Placed = { id: string; x: number; y: number; w: number; h: number };
export type Route = { from: string; to: string; points: [number, number][] };
/** `edges` are in the order of the graph's edges whose two ends are nodes. */
export type Layout = { nodes: Placed[]; edges: Route[]; width: number; height: number };

const BAND: Record<DrawKind, number> = { entry: 0, cli: 0, service: 1, part: 1, store: 2, broker: 2, external: 2, sink: 2 };
const PAD = 24;
const GAP_X = 96;
const GAP_Y = 24;
const NODE_H = 44;
const SWEEPS = 4;

/** Pure: a node's width, from the longer of its label and its second line. */
export const widthOf = (n: DrawNode) => Math.round(Math.min(260, Math.max(96, 7 * Math.max(n.label.length, n.ids?.join(" + ").length ?? 0) + 28)));

/** Pure: the edges that close no cycle, by a walk in the input order. */
function forwardEdges(ids: string[], edges: DrawEdge[]): DrawEdge[] {
  const out = new Map<string, DrawEdge[]>(ids.map((id) => [id, []]));
  for (const e of edges) if (e.from !== e.to) out.get(e.from)!.push(e);
  const state = new Map<string, "open" | "done">();
  const back = new Set<DrawEdge>();
  const visit = (id: string) => {
    state.set(id, "open");
    for (const e of out.get(id)!) {
      if (state.get(e.to) === "open") back.add(e);
      else if (!state.has(e.to)) visit(e.to);
    }
    state.set(id, "done");
  };
  for (const id of ids) if (!state.has(id)) visit(id);
  return edges.filter((e) => e.from !== e.to && !back.has(e));
}

/** Pure: each node's column: its kind's band, and within a band after the nodes that lead to it. */
function columnsOf(nodes: DrawNode[], edges: DrawEdge[]): Map<string, number> {
  const band = new Map(nodes.map((n) => [n.id, BAND[n.kind] ?? 1]));
  // a store, broker or external system that only entry points and CLIs reach sits next to them, not past the
  // services (a CLI's own sqlite would otherwise be drawn behind the server it talks to)
  for (const n of nodes) {
    if (band.get(n.id) !== 2) continue;
    const from = edges.filter((e) => e.to === n.id && e.from !== n.id).map((e) => band.get(e.from)!);
    if (from.length && Math.max(...from) === 0) band.set(n.id, 1);
  }
  const forward = forwardEdges(nodes.map((n) => n.id), edges).filter((e) => band.get(e.from) === band.get(e.to));
  const depth = new Map(nodes.map((n) => [n.id, 0]));
  // longest path: the edges are acyclic, so it settles within as many rounds as there are nodes
  for (let round = 0, moved = true; moved && round < nodes.length; round++) {
    moved = false;
    for (const e of forward) {
      const d = depth.get(e.from)! + 1;
      if (d > depth.get(e.to)!) {
        depth.set(e.to, d);
        moved = true;
      }
    }
  }
  const at = nodes.map((n) => [band.get(n.id)!, depth.get(n.id)!] as const);
  const order = [...new Map(at.map((c) => [c.join(":"), c])).values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((c) => c.join(":"));
  return new Map(nodes.map((n, i) => [n.id, order.indexOf(at[i].join(":"))]));
}

/** Pure: the order within each column after a few barycenter sweeps, to cross fewer edges. */
function ordered(columns: string[][], edges: DrawEdge[]): string[][] {
  const near = new Map<string, string[]>();
  for (const e of edges) {
    near.set(e.from, [...(near.get(e.from) ?? []), e.to]);
    near.set(e.to, [...(near.get(e.to) ?? []), e.from]);
  }
  const cols = columns.map((c) => [...c]);
  for (let sweep = 0; sweep < SWEEPS; sweep++) {
    const rightward = sweep % 2 === 0;
    for (let k = 1; k < cols.length; k++) {
      const i = rightward ? k : cols.length - 1 - k;
      const other = new Map(cols[rightward ? i - 1 : i + 1].map((id, at) => [id, at]));
      const score = new Map(
        cols[i].map((id, at) => {
          const found = (near.get(id) ?? []).flatMap((n) => other.get(n) ?? []);
          return [id, found.length ? found.reduce((a, b) => a + b, 0) / found.length : at];
        }),
      );
      cols[i] = [...cols[i]].sort((a, b) => score.get(a)! - score.get(b)!);
    }
  }
  return cols;
}

function route(a: Placed, b: Placed): [number, number][] {
  const ay = a.y + a.h / 2;
  const by = b.y + b.h / 2;
  if (a.id === b.id) return [[a.x + a.w, a.y + 12], [a.x + a.w + 28, a.y + 12], [a.x + a.w + 28, a.y + a.h - 12], [a.x + a.w, a.y + a.h - 12]];
  if (b.x >= a.x + a.w) return [[a.x + a.w, ay], [b.x, by]];
  if (a.x >= b.x + b.w) return [[a.x, ay], [b.x + b.w, by]];
  // the same column: out to the right and back
  const x = Math.max(a.x + a.w, b.x + b.w) + 36;
  return [[a.x + a.w, ay], [x, ay], [x, by], [b.x + b.w, by]];
}

const SPREAD = 14;

/** Pure: the edge's place among the edges that join the same two nodes (either way): its index and their count. */
function parallel(edges: DrawEdge[], i: number): [number, number] {
  const pair = (e: DrawEdge) => [e.from, e.to].sort().join("\u0000");
  const same = edges.flatMap((e, j) => (pair(e) === pair(edges[i]) ? [j] : []));
  return [same.indexOf(i), same.length];
}

/** Pure: parallel edges moved apart, so that their lines and labels do not lie on each other. */
function spread(points: [number, number][], [k, n]: [number, number]): [number, number][] {
  if (n < 2 || points.length !== 2) return points; // a loop or a bend stays as it is
  const dy = Math.max(-NODE_H / 2 + 4, Math.min(NODE_H / 2 - 4, (k - (n - 1) / 2) * SPREAD));
  return points.map(([x, y]) => [x, y + dy]);
}

/** Pure: where to draw each node and edge. The same graph gives the same picture. */
export function layoutFlows(graph: DrawGraph): Layout {
  const nodes = [...new Map(graph.nodes.map((n) => [n.id, n])).values()];
  const known = new Set(nodes.map((n) => n.id));
  const edges = graph.edges.filter((e) => known.has(e.from) && known.has(e.to));
  const column = columnsOf(nodes, edges);
  const count = nodes.length ? Math.max(...column.values()) + 1 : 0;
  const columns = ordered(Array.from({ length: count }, (_, i) => nodes.filter((n) => column.get(n.id) === i).map((n) => n.id)), edges);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const tallest = Math.max(0, ...columns.map((c) => c.length));
  const placed = new Map<string, Placed>();
  // room between two columns for the labels of the edges that leave the first (the UI cuts a label at 28 characters)
  const gapAfter = (i: number) =>
    Math.max(GAP_X, ...edges.filter((e) => e.label && column.get(e.from) === i && column.get(e.to) !== i).map((e) => Math.min(28, e.label!.length) * 6.5 + 40));
  let x = PAD;
  for (const col of columns) {
    const w = Math.max(...col.map((id) => widthOf(byId.get(id)!)));
    const top = PAD + ((tallest - col.length) * (NODE_H + GAP_Y)) / 2;
    col.forEach((id, i) => placed.set(id, { id, x, y: top + i * (NODE_H + GAP_Y), w, h: NODE_H }));
    x += w + gapAfter(columns.indexOf(col));
  }
  return {
    nodes: nodes.map((n) => placed.get(n.id)!),
    edges: edges.map((e, i) => ({ from: e.from, to: e.to, points: spread(route(placed.get(e.from)!, placed.get(e.to)!), parallel(edges, i)) })),
    width: Math.max(0, x - (columns.length ? gapAfter(columns.length - 1) : GAP_X)) + PAD + 40,
    height: tallest ? PAD * 2 + tallest * (NODE_H + GAP_Y) - GAP_Y : PAD * 2,
  };
}

// ---------- a flowchart of a wiki page ----------

const NODE = /^([A-Za-z_][\w-]*)(\[\([^\]]*?\)\]|\(\[[^\]]*?\]\)|\{\{[^}]*\}\}|\[\[[^\]]*\]\]|\(\([^)]*\)\)|\["[^"]*"\]|\[[^\]]*\]|\([^)]*\)|\{[^}]*\})?\s*/;
const LINK = /^(-->|---|-\.->|-\.-|==>|===)\s*(?:\|([^|]*)\|)?\s*/;

const unquote = (s: string) => s.trim().replace(/^"(.*)"$/, "$1").replace(/#quot;/g, '"').replace(/#lt;/g, "<").replace(/#gt;/g, ">").replace(/#124;/g, "|").replace(/#35;/g, "#");

function shapeOf(shape: string): { label: string; kind: DrawKind } {
  const cut = (n: number) => unquote(shape.slice(n, -n));
  if (shape.startsWith("[(")) return { label: cut(2), kind: "store" };
  if (shape.startsWith("{{")) return { label: cut(2), kind: "broker" };
  if (shape.startsWith("([")) return { label: cut(2), kind: "external" };
  if (shape.startsWith("[[") || shape.startsWith("((")) return { label: cut(2), kind: "service" };
  return { label: cut(1), kind: "service" };
}

/** Pure: a Mermaid flowchart of the subset jig parses → a graph to draw; nothing for anything else. */
export function flowchartGraph(text: string): DrawGraph | undefined {
  const lines = text.split("\n").map((l) => l.trim().replace(/;$/, "")).filter((l) => l && !l.startsWith("%%"));
  if (!/^(flowchart|graph)(\s+(TB|TD|BT|LR|RL))?$/.test(lines[0] ?? "")) return undefined;
  const nodes = new Map<string, DrawNode>();
  const edges: DrawEdge[] = [];
  for (const line of lines.slice(1)) {
    if (/^(subgraph|direction|classDef|class|style|linkStyle|click)\b/.test(line) || line === "end") continue;
    let rest = line;
    let from: string | undefined;
    let link: RegExpExecArray | null = null;
    for (;;) {
      const m = NODE.exec(rest);
      if (!m) return undefined;
      const [all, id, shape] = m;
      if (shape) nodes.set(id, { id, ...shapeOf(shape) });
      else if (!nodes.has(id)) nodes.set(id, { id, label: id, kind: "service" });
      if (from !== undefined && link) edges.push({ from, to: id, ...(link[2] ? { label: unquote(link[2]) } : {}), ...(link[1].includes(".") ? { dashed: true } : {}) });
      rest = rest.slice(all.length);
      if (!rest) break;
      link = LINK.exec(rest);
      if (!link) return undefined;
      from = id;
      rest = rest.slice(link[0].length);
      if (!rest) return undefined;
    }
  }
  return { nodes: [...nodes.values()], edges };
}
