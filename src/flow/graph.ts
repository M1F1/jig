// `jig graph`: compose a factory from the command line (for people and for agents).
//
// Every operation is a pure function text → text over the YAML document, so comments and key
// order survive. The CLI validates the result (schema, edges, slots, plugins) and writes the file
// only when it is valid: an agent cannot leave a broken factory behind.
import type { GraphEdge } from "@jig/contracts/run-files.ts";
import { isMap,isSeq, parse, parseDocument, type Document, type YAMLMap } from "yaml";
import { type Factory, STAGE_STATUSES, nextStage, resolveFactory, topology } from "./config.ts";
import { JUDGE } from "./judge.ts";

export type Op =
  | { op: "stage.add"; id: string; harness: string; prompt?: string; after?: string; prose?: string }
  | { op: "stage.rm"; id: string }
  | { op: "edge.set"; from: string; status: string; to: string }
  | { op: "edge.rm"; from: string; status: string }
  | { op: "slot.set"; slot: string; plugin: string; params?: Record<string, unknown>; role?: string; visibility?: string }
  | { op: "slot.rm"; slot: string }
  | { op: "gate.add"; stage: string; slot: string }
  | { op: "gate.rm"; stage: string; slot: string }
  | { op: "set"; path: string; value: unknown }
  | { op: "unset"; path: string };

const path = (p: string) => p.split(".");
const clone = (text: string) => parseDocument(text, { keepSourceTokens: false });
const seqItems = (doc: Document, p: string[]) => {
  const n = doc.getIn(p);
  return isSeq(n) ? n.items.map((i) => (typeof i === "object" && i && "value" in i ? (i as { value: unknown }).value : i)) : [];
};

/** Pure: the canonical text of a factory (what every graph operation writes). */
export const format = (text: string) => clone(text).toString({ lineWidth: 0, flowCollectionPadding: false });

/** Pure: apply one operation to a factory.yaml text. Throws on operations that cannot apply. */
export function apply(text: string, o: Op): string {
  const doc = clone(text);
  const has = (p: string[]) => doc.hasIn(p);
  switch (o.op) {
    case "stage.add": {
      if (has(["workflow", o.id])) throw new Error(`stage ${o.id} exists`);
      if (o.id === "end") throw new Error(`"end" is reserved`);
      const wf = doc.getIn(["workflow"]);
      const stage = { harness: o.harness, ...(o.prose ? { prose: o.prose } : {}), prompt: o.prompt ?? "{task}" };
      if (!isMap(wf)) {
        doc.setIn(["workflow"], doc.createNode({ [o.id]: stage }));
        break;
      }
      const at = o.after === undefined ? wf.items.length : wf.items.findIndex((p) => String((p.key as { value?: unknown })?.value ?? p.key) === o.after) + 1;
      if (at === 0) throw new Error(`stage ${o.after} not found`);
      (wf as YAMLMap).items.splice(at, 0, doc.createPair(o.id, stage) as never);
      break;
    }
    case "stage.rm": {
      if (!has(["workflow", o.id])) throw new Error(`stage ${o.id} not found`);
      doc.deleteIn(["workflow", o.id]);
      break;
    }
    case "edge.set": {
      if (!has(["workflow", o.from])) throw new Error(`stage ${o.from} not found`);
      const cur = doc.getIn(["workflow", o.from, "next"]);
      // a string edge is normalized to { pass: <to> } so statuses can be added
      if (cur !== undefined && !isMap(cur)) doc.setIn(["workflow", o.from, "next"], doc.createNode({ pass: String(cur) }));
      doc.setIn(["workflow", o.from, "next", o.status], o.to);
      break;
    }
    case "edge.rm": {
      doc.deleteIn(["workflow", o.from, "next", o.status]);
      const n = doc.getIn(["workflow", o.from, "next"]);
      if (isMap(n) && n.items.length === 0) doc.deleteIn(["workflow", o.from, "next"]);
      break;
    }
    case "slot.set": {
      const [g, n] = path(o.slot);
      if (!g || !n) throw new Error(`slot must be <group>.<name>, got ${o.slot}`);
      const ref = {
        plugin: o.plugin,
        ...(o.params ? { params: o.params } : {}),
        ...(o.role ? { role: o.role } : {}),
        ...(o.visibility ? { visibility: o.visibility } : {}),
      };
      doc.setIn(["slots", g, n], doc.createNode(ref, { flow: true }));
      break;
    }
    case "slot.rm": {
      const [g, n] = path(o.slot);
      doc.deleteIn(["slots", g, n]);
      const grp = doc.getIn(["slots", g]);
      if (isMap(grp) && grp.items.length === 0) doc.deleteIn(["slots", g]);
      break;
    }
    case "gate.add": {
      if (!has(["workflow", o.stage])) throw new Error(`stage ${o.stage} not found`);
      const cur = seqItems(doc, ["workflow", o.stage, "gate"]);
      if (cur.includes(o.slot)) break;
      doc.setIn(["workflow", o.stage, "gate"], doc.createNode([...cur, o.slot], { flow: true }));
      break;
    }
    case "gate.rm": {
      const cur = seqItems(doc, ["workflow", o.stage, "gate"]);
      doc.setIn(["workflow", o.stage, "gate"], doc.createNode(cur.filter((s) => s !== o.slot), { flow: true }));
      break;
    }
    case "set":
      doc.setIn(path(o.path), doc.createNode(o.value, { flow: typeof o.value === "object" }));
      break;
    case "unset":
      doc.deleteIn(path(o.path));
      break;
  }
  // keep the hand-written style: one line per flow collection, no padding
  return doc.toString({ lineWidth: 0, flowCollectionPadding: false });
}

/** Pure: parse a CLI value as YAML ("2" → 2, "[a, b]" → array, "{plugin: ruff}" → object). */
export const value = (s: string): unknown => parse(s);

/** Pure: problems of a factory text: schema, graph, plus plugins that do not exist. */
export function check(text: string, knownPlugins: Set<string>): { cfg?: Factory; problems: string[] } {
  try {
    return checkRaw((parse(text) ?? {}) as Record<string, unknown>, knownPlugins);
  } catch (e) {
    return { problems: [`yaml: ${(e as Error).message}`] };
  }
}

/** Pure: the paths an operation changes, as a person would name them (`workflow.review.gate`). */
export function touched(o: Op): string[] {
  switch (o.op) {
    case "stage.add":
    case "stage.rm":
      return [`workflow.${o.id}`];
    case "edge.set":
    case "edge.rm":
      return [`workflow.${o.from}.next`];
    case "slot.set":
    case "slot.rm":
      return [`slots.${o.slot}`];
    case "gate.add":
    case "gate.rm":
      return [`workflow.${o.stage}.gate`];
    case "set":
    case "unset":
      return [o.path];
  }
}

/** Pure: the text of an edit made as `!force` (what `jig graph --force` writes where an import defines the path). */
export function applyForced(text: string, o: Op): string {
  const doc = clone(apply(text, o));
  touched(o).forEach((p) => {
    const node = doc.getIn(path(p), true) as { tag?: string } | undefined;
    if (node && typeof node === "object") node.tag = "!force";
  });
  return doc.toString({ lineWidth: 0, flowCollectionPadding: false });
}

/** Pure: problems of a merged factory (a composed one, from `composeFile`): the same as `check` for one file. */
export function checkRaw(raw: Record<string, unknown>, knownPlugins: Set<string>): { cfg?: Factory; problems: string[] } {
  const r = resolveFactory(raw);
  if (!r.cfg) return r;
  const plugins = Object.entries(r.cfg.slots).flatMap(([g, s]) =>
    Object.entries(s).flatMap(([n, ref]) => (ref.plugin === "identity" || ref.plugin === JUDGE || knownPlugins.has(ref.plugin) ? [] : [`slot ${g}.${n}: plugin ${ref.plugin} not found`])),
  );
  const variants = Object.entries(r.cfg.experiments).flatMap(([e, x]) =>
    Object.keys(x.variants).flatMap((v) => resolveFactory(raw, `${e}/${v}`).problems.filter((p) => !r.problems.includes(p)).map((p) => `variant ${e}/${v}: ${p}`)),
  );
  return { cfg: r.cfg, problems: [...r.problems, ...plugins, ...variants] };
}

export type Edge = GraphEdge;

/** Pure: all edges of the graph, the implicit (default) ones included. */
export function edges(cfg: Factory): Edge[] {
  const statuses = STAGE_STATUSES.filter((s) => s !== "fail");
  return Object.entries(cfg.workflow).flatMap(([id, st]) => {
    const n = st.next;
    const explicit = (s: string) => (typeof n === "string" ? s === "pass" : !!n && (s in n || (s !== "pass" && "fail" in n) || "default" in n));
    return statuses.map((status) => ({ from: id, status, to: nextStage(cfg, id, status), explicit: explicit(status) }));
  });
}

/** Pure: a JSON description of the graph: what an agent needs to reason about the topology. */
export function describe(cfg: Factory) {
  const ids = Object.keys(cfg.workflow);
  return {
    topo: topology(cfg),
    start: cfg.start ?? ids[0],
    stages: ids.map((id) => {
      const st = cfg.workflow[id];
      return {
        id, harness: st.harness, options: st.options, gate: st.gate, require: st.require, max_rounds: st.max_rounds, max_visits: st.max_visits,
        allow_kinds: st.allow_kinds, permissions: st.permissions, mcp: st.mcp,
        ...(st.verdict ? { verdict: true } : {}), ...(st.handoff ? { handoff: true } : {}), ...(st.session ? { session: st.session } : {}),
      };
    }),
    edges: edges(cfg).filter((e) => e.to !== "end" || e.explicit || e.status === "pass"),
    slots: Object.fromEntries(Object.entries(cfg.slots).flatMap(([g, s]) => Object.entries(s).map(([n, r]) => [`${g}.${n}`, r]))),
    experiments: Object.fromEntries(Object.entries(cfg.experiments).map(([k, e]) => [k, Object.keys(e.variants)])),
  };
}

/** Pure: Mermaid flowchart of the graph. Default failure edges to "end" are omitted. */
export function mermaid(cfg: Factory): string {
  const es = edges(cfg).filter((e) => e.status === "pass" || e.to !== "end");
  const grouped = es.reduce<Map<string, string[]>>((m, e) => m.set(`${e.from}→${e.to}`, [...(m.get(`${e.from}→${e.to}`) ?? []), e.status]), new Map());
  const ref = (id: string) => (id === "end" ? "END" : id);
  return [
    "flowchart LR",
    "  START((start))",
    "  END((end))",
    ...Object.entries(cfg.workflow).map(([id, st]) => `  ${id}["${id}<br/>${st.harness}"]`),
    `  START --> ${cfg.start ?? Object.keys(cfg.workflow)[0]}`,
    ...[...grouped].map(([k, sts]) => {
      const [from, to] = k.split("→");
      return `  ${from} -->|${sts.join(", ")}| ${ref(to)}`;
    }),
  ].join("\n");
}
