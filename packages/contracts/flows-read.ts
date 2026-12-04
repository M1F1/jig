// Reading flows.json for a person (docs/specs/ui-context.md): the graphs to draw, what a click on a node or
// an edge says, and which flow elements cite the files a run changed. Pure.
import type { DrawEdge, DrawGraph, DrawKind, DrawNode } from "./flows-layout.ts";
import type { FlowPath, Flows, RepoFlows, SysEdge } from "./project-files.ts";

export const MAX_DRAWN = 40;

export const edgeKey = (e: SysEdge, i: number) => `edge:${i}:${e.from}>${e.to}`;

/** Pure: a merged clone node's repos, from its label `<id> (+ clone: <ids>)`. */
function cloneIds(id: string, label: string): string[] | undefined {
  const m = /\(\+ clones?: ([^)]+)\)/.exec(label);
  return m && id.startsWith("repo:") ? [id.slice(5), ...m[1].split(",").map((s) => s.trim())] : undefined;
}

/** Pure: the system graph as a graph to draw. */
export function systemDraw(flows: Pick<Flows, "system">): DrawGraph {
  return {
    nodes: flows.system.nodes.map((n): DrawNode => {
      const ids = cloneIds(n.id, n.label);
      return { id: n.id, label: ids ? ids[0] : n.label, kind: n.kind, ...(ids ? { ids } : {}), ...(n.note ? { note: n.note } : {}) };
    }),
    edges: flows.system.edges.map((e, i): DrawEdge => ({ from: e.from, to: e.to, label: e.label, key: edgeKey(e, i), ...(e.dashed ? { dashed: true } : {}), ...(e.confidence ? { low: true } : {}) })),
  };
}

const keyOf = (x: { source: string; name: string }) => `${x.source}|${x.name}`;
const partOf = (r: RepoFlows, file: string) =>
  r.modules.parts.map((p) => p.id).filter((p) => file === p || file.startsWith(`${p}/`)).sort((a, b) => b.length - a.length)[0] ?? (file.includes("/") ? file.split("/")[0] : ".");

/** Pure: one repo's graph: entry points, the parts they are in, the sinks. Cut to the ones with the most paths; `left` counts what is not drawn. */
export function repoDraw(r: RepoFlows): DrawGraph & { left: { entries: number; sinks: number; parts: number } } {
  const top = <T extends { source: string; name: string }>(xs: T[], side: "entry" | "sink", max: number) => {
    const score = (x: T) => r.paths.filter((p) => p[side] === x.source).length;
    return [...xs].sort((a, b) => score(b) - score(a) || keyOf(a).localeCompare(keyOf(b))).slice(0, max);
  };
  const room = Math.floor(MAX_DRAWN * 0.4);
  const entries = top(r.entries, "entry", room);
  const sinks = top(r.sinks, "sink", room);
  const parts = [...new Set([...entries, ...sinks].map((x) => partOf(r, x.file)))].sort().slice(0, MAX_DRAWN - entries.length - sinks.length);
  const drawn = new Set(parts);
  const shownE = entries.filter((e) => drawn.has(partOf(r, e.file)));
  const shownS = sinks.filter((s) => drawn.has(partOf(r, s.file)));
  const low = (c?: string) => (c ? { low: true, dashed: true } : {});
  const nodes: DrawNode[] = [
    ...shownE.map((e): DrawNode => ({ id: `entry:${keyOf(e)}`, label: e.name, kind: "entry", ...(e.confidence ? { note: "low confidence" } : {}) })),
    ...parts.map((p): DrawNode => ({ id: `part:${p}`, label: p === "." ? "(root)" : p, kind: "part" })),
    ...shownS.map((s): DrawNode => ({ id: `sink:${keyOf(s)}`, label: s.name, kind: (s.sink === "db" ? "store" : "sink") as DrawKind, ...(s.confidence ? { note: "low confidence" } : {}) })),
  ];
  const edges: DrawEdge[] = [
    ...shownE.map((e) => ({ from: `entry:${keyOf(e)}`, to: `part:${partOf(r, e.file)}`, ...low(e.confidence) })),
    ...shownS.map((s) => ({ from: `part:${partOf(r, s.file)}`, to: `sink:${keyOf(s)}`, ...low(s.confidence) })),
    ...r.modules.edges.filter((m) => drawn.has(m.from) && drawn.has(m.to)).map((m) => ({ from: `part:${m.from}`, to: `part:${m.to}`, label: `${m.count} import${m.count === 1 ? "" : "s"}` })),
  ];
  return { nodes, edges, left: { entries: r.entries.length - shownE.length, sinks: r.sinks.length - shownS.length, parts: r.modules.parts.filter((p) => !drawn.has(p.id)).length } };
}

export type Detail = { title: string; kind: string; sources: string[]; contract?: string; note?: string; confidence?: string; paths: { from: string; to: string; hops: number; via: string[] }[] };

const pathDetail = (r: RepoFlows, p: FlowPath) => ({
  from: `${r.id}: ${r.entries.find((e) => e.source === p.entry)?.name ?? p.entry}`,
  to: r.sinks.find((s) => s.source === p.sink)?.name ?? p.sink,
  hops: p.hops,
  via: p.via,
});

/** Pure: what a click on an element of the system diagram says. */
export function systemDetail(flows: Flows, id: string): Detail | undefined {
  const edge = flows.system.edges.find((e, i) => edgeKey(e, i) === id);
  const name = (n: string) => flows.system.nodes.find((x) => x.id === n)?.label ?? n;
  if (edge) return { title: `${name(edge.from)} → ${name(edge.to)}: ${edge.label}`, kind: edge.kind, sources: edge.sources, ...(edge.contract ? { contract: edge.contract } : {}), ...(edge.confidence ? { confidence: edge.confidence } : {}), ...(edge.dashed ? { note: "dashed: only a setting or a declaration says so" } : {}), paths: [] };
  const node = flows.system.nodes.find((n) => n.id === id);
  return node ? { title: node.label, kind: node.kind, sources: node.sources, ...(node.note ? { note: node.note } : {}), paths: [] } : undefined;
}

/** Pure: what a click on an element of a repo's diagram says; for an entry point or a sink, its paths. */
export function repoDetail(r: RepoFlows, id: string): Detail | undefined {
  const entry = r.entries.find((e) => `entry:${keyOf(e)}` === id);
  const sink = r.sinks.find((s) => `sink:${keyOf(s)}` === id);
  const x = entry ?? sink;
  if (x) {
    const paths = r.paths.filter((p) => (entry ? p.entry === x.source : p.sink === x.source)).map((p) => pathDetail(r, p));
    const contract = r.contracts.find((c) => x.path && c.routes?.some((route) => route.path === x.path))?.file;
    return { title: x.name, kind: entry ? `entry: ${entry.entry}` : `sink: ${sink!.sink}`, sources: [x.source], ...(contract ? { contract } : {}), ...(x.confidence ? { confidence: x.confidence } : {}), paths };
  }
  const part = r.modules.parts.find((p) => `part:${p.id}` === id);
  return part ? { title: part.id, kind: "part", sources: [], note: `${part.files} file(s)`, paths: [] } : undefined;
}

// ---------- the flows a change touched ----------

/** One flow element that cites a changed file. `id` is a node id or an edge key of the system diagram for those two kinds. */
export type Touched = { what: "node" | "edge" | "entry" | "sink" | "setting" | "contract" | "path"; id: string; label: string; file: string };

const SOURCE = /^([^:/]+):(.+?)(?::\d+)?$/;
const fileOf = (source: string): { repo: string; file: string } | undefined => {
  const m = SOURCE.exec(source);
  return m && m[1] !== "stack" ? { repo: m[1], file: m[2] } : undefined;
};

/** Pure: the flow elements whose sources (a path's `via` too) name a file that changed in `repo`. */
export function touchedFlows(flows: Flows, repo: string, changed: string[]): Touched[] {
  const files = new Set(changed);
  const hit = (what: Touched["what"], id: string, label: string, sources: string[]): Touched[] =>
    [...new Set(sources.flatMap((s) => {
      const at = fileOf(s);
      return at && at.repo === repo && files.has(at.file) ? [at.file] : [];
    }))].map((file) => ({ what, id, label, file }));
  const name = new Map(flows.system.nodes.map((n) => [n.id, n.label]));
  return [
    ...flows.system.nodes.flatMap((n) => hit("node", n.id, n.label, n.sources)),
    ...flows.system.edges.flatMap((e, i) => hit("edge", edgeKey(e, i), `${name.get(e.from) ?? e.from} → ${name.get(e.to) ?? e.to}: ${e.label}`, e.sources)),
    ...flows.repos.filter((r) => r.id === repo).flatMap((r) => [
      ...r.entries.flatMap((e) => hit("entry", e.source, e.name, [e.source])),
      ...r.sinks.flatMap((s) => hit("sink", s.source, s.name, [s.source])),
      ...r.settings.flatMap((s) => hit("setting", s.source, s.name, [s.source])),
      ...r.contracts.flatMap((c) => hit("contract", c.source, c.file, [c.source])),
      ...r.paths.flatMap((p) => {
        const d = pathDetail(r, p);
        return hit("path", `${p.entry}>${p.sink}`, `${d.from} → ${d.to}`, [p.entry, p.sink, ...p.via.map((f) => `${r.id}:${f}`)]);
      }),
    ]),
  ];
}
