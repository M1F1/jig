// The flow pages of the wiki's plan (docs/specs/context-flows.md, section 2). Pure.
import type { Flows } from "./flows.ts";
import { systemLines } from "./flows-render.ts";
import type { PlannedPage, TreeFile } from "./wiki-plan.ts";

export const FLOW_PAGES = 8;
const FLOW_FACT_LINES = 30;

const uniq = <T>(xs: T[]) => [...new Set(xs)];
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "flow";
const ENTRY_TITLE: Record<string, string> = { http: "an HTTP request", cli: "a CLI command", consumer: "a message from a queue", schedule: "a scheduled job" };

/**
 * Pure: the flow pages: one per system edge that crosses a service boundary, then one per entry point kind of each
 * repo; at most 8. Each names the files it starts from and the facts it must explain.
 */
export function planFlowPages(flows: Flows, trees: Map<string, TreeFile[]>): PlannedPage[] {
  const has = new Map([...trees].map(([id, fs]) => [id, new Set(fs.map((f) => f.path))]));
  const cited = (sources: string[]) =>
    uniq(sources.flatMap((s) => {
      const m = /^([^:]+):(.+):\d+$/.exec(s);
      return m && has.get(m[1])?.has(m[2]) ? [`${m[1]}:${m[2]}`] : [];
    }));
  const name = new Map(flows.system.nodes.map((n) => [n.id, n.label]));
  // a page keeps its name when a clone of a repo joins the project
  const short = (label: string | undefined) => label?.replace(/ \(\+ clones?: [^)]*\)$/, "");
  const edges = flows.system.edges.filter((e) => e.kind !== "depends" && e.kind !== "setting" && !/^store:(embedded|unknown):/.test(e.to)).map((e): PlannedPage => ({
    page: `flows/${slug(`${short(name.get(e.from))}-to-${short(name.get(e.to))}${e.kind === "http" ? "" : `-${e.kind}`}`)}.md`,
    kind: "flow",
    title: `${name.get(e.from)} to ${name.get(e.to)}: ${e.label}`,
    sources: cited(e.sources),
    commands: [],
    facts: systemLines({ system: { nodes: flows.system.nodes, edges: [e] } }),
  }));
  const kinds = flows.repos.flatMap((r) =>
    uniq(r.entries.map((e) => e.entry)).map((kind): PlannedPage => {
      const mine = r.entries.filter((e) => e.entry === kind);
      const sinks = uniq(r.paths.filter((p) => mine.some((e) => e.source === p.entry)).map((p) => p.sink));
      return {
        page: `flows/${slug(`${r.id}-${kind}`)}.md`, kind: "flow", repo: r.id, title: `${ENTRY_TITLE[kind] ?? kind} in ${r.id}`,
        sources: cited([...mine.map((e) => e.source), ...sinks].slice(0, 12)), commands: [],
        facts: [...mine.slice(0, 15).map((e) => `entry [${e.entry}] ${e.name} — ${e.source}`), ...r.sinks.filter((s) => sinks.includes(s.source)).slice(0, 15).map((s) => `sink [${s.sink}] ${s.name} — ${s.source}`)],
      };
    }),
  );
  const all = [...edges, ...kinds];
  return all.filter((p, i) => all.findIndex((q) => q.page === p.page) === i).slice(0, FLOW_PAGES).map((p) => ({ ...p, facts: p.facts?.slice(0, FLOW_FACT_LINES) }));
}
