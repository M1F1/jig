// The flow diagrams as Mermaid, and what the flows tool and the prompt say of them (docs/specs/context-flows.md,
// sections 1 and 3). Pure: the same facts give the same text, in a stable order.
import { type Flows, type FlowPath, type RepoFlows, type SysNode, MAX_HOPS } from "./flows.ts";
import { esc } from "./mermaid.ts";

export const MAX_NODES = 40;
export const PROMPT_PATHS = 10;

const label = (s: string) => `"${esc(s)}"`;
const shape = (kind: SysNode["kind"], text: string) =>
  kind === "store" ? `[(${label(text)})]` : kind === "broker" ? `{{${label(text)}}}` : kind === "external" ? `([${label(text)}])` : `[${label(text)}]`;

/** Pure: the system graph as a Mermaid flowchart; a dashed edge is one that rests on a setting or a declaration alone. */
export function renderSystem(flows: Pick<Flows, "system">): string {
  const { nodes, edges } = flows.system;
  const id = new Map(nodes.map((n, i) => [n.id, `n${i}`]));
  return [
    "flowchart LR",
    ...nodes.map((n) => `  ${id.get(n.id)}${shape(n.kind, n.note ? `${n.label}: ${n.note}` : n.label)}`),
    ...edges.map((e) => {
      const text = `${e.label}${e.contract ? ` (${e.contract})` : ""}`;
      return `  ${id.get(e.from)} ${e.dashed ? "-.->" : "-->"}|${label(text)}| ${id.get(e.to)}`;
    }),
    "",
  ].join("\n");
}

type Shown = { id: string; text: string; kind: "entry" | "part" | "db" | "sink"; score: number };

const entryKey = (e: { source: string; name: string }) => `${e.source}|${e.name}`;

/** Pure: a repo's flowchart: entry points, the parts on the way, the sinks; cut at 40 nodes (the entries and sinks with the most paths stay). */
export function renderRepo(r: RepoFlows): string {
  const count = (source: string, side: "entry" | "sink") => r.paths.filter((p) => p[side] === source).length;
  const partOfFile = (file: string) => r.modules.parts.map((p) => p.id).filter((p) => file === p || file.startsWith(`${p}/`)).sort((a, b) => b.length - a.length)[0] ?? (file.includes("/") ? file.split("/")[0] : ".");
  const entries: Shown[] = r.entries.map((e) => ({ id: `e:${entryKey(e)}`, text: e.name, kind: "entry", score: count(e.source, "entry") }));
  const sinks: Shown[] = r.sinks.map((s) => ({ id: `s:${entryKey(s)}`, text: s.name, kind: s.sink === "db" ? "db" : "sink", score: count(s.source, "sink") }));
  const rank = (xs: Shown[]) => [...xs].sort((a, b) => b.score - a.score || a.text.localeCompare(b.text) || a.id.localeCompare(b.id));
  const room = MAX_NODES;
  const sinkRoom = Math.min(sinks.length, Math.floor(room * 0.4));
  const entryRoom = Math.min(entries.length, Math.floor(room * 0.4));
  const shownE = rank(entries).slice(0, entryRoom + Math.max(0, Math.floor(room * 0.4) - sinkRoom));
  const shownS = rank(sinks).slice(0, sinkRoom + Math.max(0, Math.floor(room * 0.4) - entryRoom));
  const partOfNode = new Map<string, string>([
    ...r.entries.map((e): [string, string] => [`e:${entryKey(e)}`, partOfFile(e.file)]),
    ...r.sinks.map((s): [string, string] => [`s:${entryKey(s)}`, partOfFile(s.file)]),
  ]);
  const hostedParts = [...new Set([...shownE, ...shownS].map((n) => partOfNode.get(n.id)!))].sort();
  const partsLeft = Math.max(0, room - shownE.length - shownS.length);
  const parts = hostedParts.slice(0, partsLeft);
  const nodeParts = new Set(parts);
  const shown = [...shownE.filter((n) => nodeParts.has(partOfNode.get(n.id)!)), ...shownS.filter((n) => nodeParts.has(partOfNode.get(n.id)!))];
  const partNodes: Shown[] = parts.map((p) => ({ id: `p:${p}`, text: p === "." ? "(root)" : p, kind: "part", score: 0 }));
  const all = [...shown, ...partNodes];
  const ix = new Map(all.map((n, i) => [n.id, `n${i}`]));
  const cut = entries.length + sinks.length + r.modules.parts.length - all.length;
  const nodeLine = (n: Shown) =>
    `${ix.get(n.id)}${n.kind === "entry" ? `([${label(n.text)}])` : n.kind === "db" ? `[(${label(n.text)})]` : n.kind === "sink" ? `{{${label(n.text)}}}` : `[${label(n.text)}]`}`;
  const grouped = new Set(r.modules.groups.flatMap((g) => g.parts));
  const inGroup = (g: { parts: string[] }) => partNodes.filter((p) => g.parts.includes(p.id.slice(2)));
  const keyOf = (src: string) => [...entries, ...sinks].find((n) => n.id.slice(2).startsWith(`${src}|`))?.id;
  const lines = [
    "flowchart LR",
    ...[...shown, ...partNodes.filter((p) => !grouped.has(p.id.slice(2)))].map((n) => `  ${nodeLine(n)}`),
    ...r.modules.groups.flatMap((g) => {
      const members = inGroup(g);
      return members.length ? [`  subgraph g_${g.name.replace(/\W/g, "_")}[${label(g.name)}]`, ...members.map((n) => `    ${nodeLine(n)}`), "  end"] : [];
    }),
    ...shown.flatMap((n) => (n.kind === "entry" ? [`  ${ix.get(n.id)} --> ${ix.get(`p:${partOfNode.get(n.id)}`)}`] : [`  ${ix.get(`p:${partOfNode.get(n.id)}`)} --> ${ix.get(n.id)}`])),
    ...r.modules.edges.filter((e) => ix.has(`p:${e.from}`) && ix.has(`p:${e.to}`)).map((e) => `  ${ix.get(`p:${e.from}`)} -->|"${e.count} import${e.count === 1 ? "" : "s"}"| ${ix.get(`p:${e.to}`)}`),
    ...r.paths.flatMap((p) => {
      const a = keyOf(p.entry);
      const b = keyOf(p.sink);
      return a && b && ix.has(a) && ix.has(b) ? [`  ${ix.get(a)} -.->|"reach: imports"| ${ix.get(b)}`] : [];
    }),
    // a call without a host goes to the repo's own service: a loop, drawn here only
    ...r.sinks.filter((s) => s.self).flatMap((s) => {
      const n = ix.get(`s:${entryKey(s)}`);
      return n ? [`  ${n} -.->|"own service"| ${n}`] : [];
    }),
    ...(cut > 0 ? [`  %% ${cut} more node(s) not drawn: the facts are in flows.json`] : []),
    "",
  ];
  return lines.join("\n");
}

// ---------- text for people and agents ----------

/** Pure: a repo's facts as lines. */
export function factsLines(r: RepoFlows): string[] {
  return [
    `## ${r.id}`,
    ...r.entries.map((e) => `- entry [${e.entry}] ${e.name} — ${e.source}${e.confidence ? " (low confidence)" : ""}`),
    ...r.sinks.map((s) => `- sink [${s.sink}] ${s.name} — ${s.source}${s.confidence ? " (low confidence)" : ""}`),
    ...r.settings.map((s) => `- setting ${s.name}${s.value ? ` = ${s.value}` : ""} — ${s.source}`),
    ...r.contracts.map((c) => `- contract [${c.kind}] ${c.file}${c.readers.length ? `, read in ${c.readers.slice(0, 3).join(", ")}` : ""}`),
    ...(r.modules.parts.length ? [`- parts: ${r.modules.parts.map((p) => `${p.id} (${p.files})`).join(", ")}`] : []),
  ];
}

/** Pure: the system's edges as lines. */
export function systemLines(f: Pick<Flows, "system">): string[] {
  const name = new Map(f.system.nodes.map((n) => [n.id, n.label]));
  return f.system.edges.map((e) => `- ${name.get(e.from)} ${e.dashed ? "-.->" : "-->"} ${name.get(e.to)}: ${e.label}${e.contract ? ` (contract ${e.contract})` : ""} — ${e.sources.slice(0, 3).join(", ")}${e.dashed ? " [dashed: only a setting or a declaration says so]" : ""}`);
}

const pathLine = (r: RepoFlows, p: FlowPath) => {
  const e = r.entries.find((x) => x.source === p.entry);
  const s = r.sinks.find((x) => x.source === p.sink);
  return `${r.id}: ${e?.name ?? p.entry} (${p.entry}) → ${s?.name ?? p.sink} (${p.sink}), ${p.hops} hop${p.hops === 1 ? "" : "s"}${p.via.length > 1 ? ` via ${p.via.join(" → ")}` : ""} [reach: imports]`;
};

const matchesName = (x: { name: string; file: string; path?: string }, q: string) => {
  const n = q.trim().toLowerCase();
  return n !== "" && (x.name.toLowerCase() === n || x.name.toLowerCase().includes(n) || x.file === q.trim() || x.file.endsWith(`/${q.trim()}`) || x.path?.toLowerCase() === n);
};

/** Pure: the paths from the entry points named `from` to the sinks named `to` (either may be left out), as lines. */
export function pathsBetween(flows: Flows, o: { repo?: string; from?: string; to?: string }): string[] {
  return flows.repos
    .filter((r) => !o.repo || r.id === o.repo)
    .flatMap((r) =>
      r.paths.flatMap((p) => {
        const e = r.entries.find((x) => x.source === p.entry);
        const s = r.sinks.find((x) => x.source === p.sink);
        return e && s && (!o.from || matchesName(e, o.from)) && (!o.to || matchesName(s, o.to)) ? [pathLine(r, p)] : [];
      }),
    );
}

/**
 * Pure: the section of a stage's prompt for the entry points a task names: a route, a command or a file. At most 10
 * lines of the paths from each, or nothing.
 */
export function entryPathsSection(flows: Flows | undefined, task: string): string | undefined {
  if (!flows || !task.trim()) return undefined;
  const text = task.toLowerCase();
  const words = new Set(text.match(/[\p{L}\p{N}_-]+/gu) ?? []);
  const named = flows.repos.flatMap((r) =>
    r.entries.filter((e) => {
      const hit = (s: string | undefined) => !!s && s.length > 2 && text.includes(s.toLowerCase());
      return hit(e.file) || (e.path !== undefined && e.path.length > 1 && hit(e.path)) || ((e.entry === "cli" || e.entry === "consumer") && e.name.length >= 4 && words.has(e.name.toLowerCase()));
    }).map((e) => ({ r, e })),
  );
  if (!named.length) return undefined;
  const lines = named.flatMap(({ r, e }) => {
    const mine = r.paths.filter((p) => p.entry === e.source);
    return mine.length ? mine.map((p) => `- ${pathLine(r, p)}`) : [`- ${r.id}: ${e.name} (${e.source}): no sink within ${MAX_HOPS} imports`];
  });
  return `Data flow of what the task names (possible paths over imports, not proven calls; context__flows has more):\n${lines.slice(0, PROMPT_PATHS).join("\n")}`;
}

export const flowsFileName = (repo: string) => `flows/${repo}.mmd`;
