// A flow diagram as SVG, laid out by the contracts' own layout: it fits its box at first, pans by dragging
// and zooms with the wheel. Every label is a text node.
import { layoutFlows } from "/contracts/flows-layout.ts";

let drawn = 0;
const cut = (text, n) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

function shape(s, kind, p) {
  const { x, y, w, h } = p;
  if (kind === "store") {
    return s("path", { class: "box", d: `M${x} ${y + 6} a${w / 2} 6 0 0 1 ${w} 0 v${h - 12} a${w / 2} 6 0 0 1 ${-w} 0 z M${x} ${y + 6} a${w / 2} 6 0 0 0 ${w} 0` });
  }
  const rx = kind === "broker" ? h / 2 : kind === "entry" || kind === "cli" ? 14 : 6;
  return s("rect", { class: "box", x, y, width: w, height: h, rx });
}

/** `onPick(id)`: a node's id or an edge's key was clicked. `hot`: the ids and keys to highlight. */
export function diagram({ h, s }, graph, { onPick, hot = new Set(), label = "diagram" } = {}) {
  if (!graph.nodes.length) return h("div", { class: "muted" }, "Nothing to draw.");
  const l = layoutFlows(graph);
  const marker = `fa${++drawn}`;
  const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
  const edges = graph.edges.filter((e) => nodes.has(e.from) && nodes.has(e.to));
  const svg = s("svg", { class: "flow", viewBox: `0 0 ${l.width} ${l.height}`, preserveAspectRatio: "xMidYMid meet", role: "img", "aria-label": label },
    s("defs", {}, s("marker", { id: marker, viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto-start-reverse" }, s("path", { d: "M0 0 L10 5 L0 10 z" }))),
  );
  l.edges.forEach((route, i) => {
    const e = edges[i];
    const d = `M${route.points.map(([x, y]) => `${x} ${y}`).join(" L")}`;
    const key = e.key ?? `${e.from}>${e.to}`;
    const group = s("g", { class: `fedge${e.dashed ? " dashed" : ""}${e.low ? " low" : ""}${hot.has(key) ? " hot" : ""}`, onclick: () => onPick?.(key) },
      s("title", {}, `${nodes.get(e.from).label} → ${nodes.get(e.to).label}${e.label ? `: ${e.label}` : ""}${e.low ? " (low confidence)" : ""}`),
      s("path", { class: "hit", d }),
      s("path", { class: "line", d, "marker-end": `url(#${marker})` }),
    );
    if (e.label) {
      const [a, b] = [route.points[Math.floor((route.points.length - 1) / 2)], route.points[Math.ceil(route.points.length / 2)]];
      group.append(s("text", { x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2 - 4, "text-anchor": "middle" }, cut(e.label, 28)));
    }
    svg.append(group);
  });
  l.nodes.forEach((p) => {
    const n = nodes.get(p.id);
    const second = n.ids ? n.ids.join(" + ") : n.note ?? n.kind;
    const chars = Math.floor((p.w - 16) / 7);
    svg.append(s("g", { class: `fnode ${n.kind}${hot.has(n.id) ? " hot" : ""}`, onclick: () => onPick?.(n.id) },
      s("title", {}, [n.label, n.ids?.join(" + "), n.note].filter(Boolean).join(" · ")),
      shape(s, n.kind, p),
      s("text", { x: p.x + p.w / 2, y: p.y + 21, "text-anchor": "middle" }, cut(n.label, chars)),
      s("text", { x: p.x + p.w / 2, y: p.y + 36, "text-anchor": "middle", class: "sub" }, cut(second, chars + 4)),
    ));
  });

  // ----- pan and zoom, by the viewBox -----
  let box = [0, 0, l.width, l.height];
  const set = (next) => {
    box = next;
    svg.setAttribute("viewBox", box.join(" "));
  };
  const zoom = (factor, fx = 0.5, fy = 0.5) => {
    const [x, y, w, hh] = box;
    const f = Math.min(Math.max(factor, (l.width / 20) / w), (l.width * 4) / w);
    set([x + w * fx * (1 - f), y + hh * fy * (1 - f), w * f, hh * f]);
  };
  svg.addEventListener("wheel", (ev) => {
    ev.preventDefault();
    const r = svg.getBoundingClientRect();
    zoom(ev.deltaY > 0 ? 1.15 : 1 / 1.15, (ev.clientX - r.left) / r.width, (ev.clientY - r.top) / r.height);
  });
  let from;
  svg.addEventListener("pointerdown", (ev) => (from = [ev.clientX, ev.clientY]));
  svg.addEventListener("pointermove", (ev) => {
    if (!from || !ev.buttons) return;
    const r = svg.getBoundingClientRect();
    const scale = Math.max(box[2] / r.width, box[3] / r.height);
    set([box[0] - (ev.clientX - from[0]) * scale, box[1] - (ev.clientY - from[1]) * scale, box[2], box[3]]);
    from = [ev.clientX, ev.clientY];
  });
  svg.addEventListener("pointerup", () => (from = undefined));

  return h("div", { class: "flowbox" },
    h("div", { class: "zoom" },
      h("button", { type: "button", onclick: () => zoom(1 / 1.3), "aria-label": "zoom in" }, "+"),
      h("button", { type: "button", onclick: () => zoom(1.3), "aria-label": "zoom out" }, "−"),
      h("button", { type: "button", onclick: () => set([0, 0, l.width, l.height]) }, "fit")),
    svg);
}
