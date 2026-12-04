// jig ui: the views (runs, run, compare; projects and a project in project.js) in plain JavaScript. Every
// value that comes from a run is put into the page as text (textContent / text nodes), never as HTML.
import { createFeed } from "/feed.js";
import { contextPanel, projectHref, projectView, projectsView } from "/project.js";
import { ago, cell, distinct, filterRuns, k, secs, tone, toolTotals, usd, waitingFor } from "/lib.js";
// the contracts' own pure readers, as the server serves them: the page reads a run as the terminal does
import { age, limitText } from "/contracts/limits.ts";
import { agentModelsLine, modelCell, modelsLabel } from "/contracts/models.ts";
import { contextCell, isEstimate, tokensOf, tokensPending, withClock } from "/contracts/stats.ts";
import { shortModel, subagentCount, subagentName, subagentSummary, subagentTree } from "/contracts/subagents.ts";
import { todoMark, todoRatio } from "/contracts/todos.ts";
import { ESTIMATE_HINT, tokenAmount, usageTotal } from "/contracts/usage.ts";

const app = document.getElementById("app");
let cleanup = () => {};

// ---------- tiny DOM helpers ----------
const NS = "http://www.w3.org/2000/svg";
const make = (create) => (tag, attrs = {}, ...kids) => {
  const el = create(tag);
  for (const [name, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (name.startsWith("on")) el.addEventListener(name.slice(2), v);
    else el.setAttribute(name, v === true ? "" : String(v));
  }
  el.append(...kids.flat().filter((x) => x !== undefined && x !== null && x !== false));
  return el;
};
const h = make((t) => document.createElement(t));
const s = make((t) => document.createElementNS(NS, t));

const api = async (path, init) => {
  const res = await fetch(path, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? res.statusText);
  return body;
};

const pill = (status) => h("span", { class: `pill ${tone(status)}` }, tone(status) === "live" ? h("i", { class: "dot" }) : undefined, status);
const chip = (label, value) => (value === undefined || value === "" ? undefined : h("span", { class: "chip" }, label, h("b", {}, value)));
const mount = (...nodes) => app.replaceChildren(...nodes);
/** A token figure; an estimated one says so. */
const figure = (text, estimated) => (estimated ? h("span", { title: ESTIMATE_HINT }, `≈${text}`) : text);
const uniq = (xs) => [...new Set(xs.filter(Boolean))];
/** What the views of another module draw with. */
const ui = { h, s, api, mount, pill };

/** The latest subscription limits, one line per harness; nothing while none was reported. */
async function drawLimits(box) {
  try {
    const readings = await api("/api/limits");
    box.replaceChildren(...readings.map((r) => h("div", { class: "limits small muted" }, h("b", {}, r.harness), ` ${limitText(r, Date.now())} · read ${age(r.age_ms)}`)));
  } catch {} // the next refresh tries again
}

// ---------- runs ----------
async function runsView() {
  const filters = { factory: "", topo: "", variant: "", model: "", status: "", task: "" };
  const selected = new Set();
  let runs = [];

  const body = h("tbody");
  const compare = h("button", { class: "primary", onclick: () => (location.hash = `#/compare?runs=${[...selected].join(",")}`) }, "Compare");
  const hint = h("span", { class: "muted small" });
  const selects = Object.fromEntries(
    ["factory", "topo", "variant", "model", "status"].map((name) => [name, h("select", { "aria-label": name, onchange: (e) => { filters[name] = e.target.value; draw(); } }, h("option", { value: "" }, `any ${name}`))]),
  );
  const task = h("input", { type: "text", placeholder: "task id or text", "aria-label": "task", oninput: (e) => { filters.task = e.target.value; draw(); } });
  const options = {
    factory: (r) => r.factory, topo: (r) => r.topo, variant: (r) => r.variant, status: (r) => r.status, model: (r) => r.stages.flatMap((x) => [x.model, ...(x.reported ?? [])]),
  };
  const fill = () =>
    Object.entries(selects).forEach(([name, sel]) => {
      const values = distinct(runs, options[name]);
      if ([...sel.options].slice(1).map((o) => o.value).join("\n") === values.join("\n")) return;
      sel.replaceChildren(h("option", { value: "" }, `any ${name}`), ...values.map((v) => h("option", { value: v }, v)));
      sel.value = values.includes(filters[name]) ? filters[name] : "";
    });

  const row = (r) => {
    const box = h("input", { type: "checkbox", "aria-label": `select ${r.id}`, checked: selected.has(r.id), onchange: (e) => { e.target.checked ? selected.add(r.id) : selected.delete(r.id); sync(); } });
    return h(
      "tr", { class: "row" },
      h("td", {}, box),
      h("td", {}, pill(r.status)),
      h("td", {}, h("a", { href: `#/runs/${r.id}` }, ago(r.start)), h("div", { class: "faint mono small" }, r.id)),
      h("td", { class: "task" }, h("div", { class: "text" }, r.task.trim().split("\n")[0] || "–"), h("div", { class: "id" }, r.task_id)),
      h("td", {}, r.factory, h("div", { class: "faint small mono" }, r.topo)),
      h("td", { class: "hide-s" }, h("span", { class: "mono small" }, r.variant), h("div", { class: "faint small mono" }, r.fp)),
      h("td", { class: "hide-s" }, h("div", { class: "stagechips" }, r.stages.map((x) => h("span", { class: `sc ${tone(x.status)}`, title: `${x.key} · ${x.status}` }, `${x.stage}${x.visit > 1 ? `.${x.visit}` : ""} ${x.model ?? x.harness}${x.status === "running" && x.todo ? ` ${x.todo.done}/${x.todo.total}` : ""}`)))),
      h("td", { class: "hide-s mono small" }, modelsLabel(r.models ?? [])),
      h("td", { class: "num" }, r.pending ? "…" : figure(k(r.tokens.total), r.estimated)),
      h("td", { class: "num" }, usd(r.cost)),
      h("td", { class: "num" }, secs(r.ms)),
      h("td", { class: "num hide-s" }, r.files ? `${r.files} ` : "–", r.files ? h("span", { class: "add" }, `+${r.added}`) : undefined, r.files ? " " : undefined, r.files ? h("span", { class: "del" }, `−${r.deleted}`) : undefined),
    );
  };
  const sync = () => {
    compare.disabled = selected.size < 2 || selected.size > 6;
    hint.textContent = selected.size ? `${selected.size} selected (2 to 6)` : "select 2 to 6 runs to compare";
  };
  const draw = () => {
    const shown = filterRuns(runs, filters);
    body.replaceChildren(...(shown.length ? shown.map(row) : [h("tr", {}, h("td", { colspan: 11, class: "empty" }, runs.length ? "No run matches these filters." : "No runs yet. Start one with jig run."))]));
    sync();
  };
  const limitsBox = h("div");
  const load = async () => {
    drawLimits(limitsBox);
    try {
      runs = await api("/api/runs");
      fill();
      draw();
    } catch (e) {
      body.replaceChildren(h("tr", {}, h("td", { colspan: 11, class: "empty" }, `Could not load runs: ${e.message}`)));
    }
  };

  mount(
    limitsBox,
    h("section", { class: "card" },
      h("div", { class: "filters" }, ...Object.values(selects), task, h("span", { class: "grow" }), hint, compare),
      h("div", { class: "scroll" },
        h("table", {},
          h("thead", {}, h("tr", {}, h("th", {}), h("th", {}, "status"), h("th", {}, "started"), h("th", {}, "task"), h("th", {}, "factory · topo"), h("th", { class: "hide-s" }, "variant · fp"), h("th", { class: "hide-s" }, "stages"), h("th", { class: "hide-s" }, "models"), h("th", { class: "num" }, "tokens"), h("th", { class: "num" }, "cost"), h("th", { class: "num" }, "time"), h("th", { class: "num hide-s" }, "files"))),
          body))),
  );
  await load();
  const timer = setInterval(load, 3000);
  return () => clearInterval(timer);
}

// ---------- run ----------

function graphSvg(d, openStage) {
  const g = d.graph;
  if (!g) return h("div", { class: "muted" }, d.graph_missing);
  const byStage = new Map();
  d.stats.stages.forEach((x) => byStage.set(x.stage, [...(byStage.get(x.stage) ?? []), x]));
  const statusOf = (id) => {
    const vs = byStage.get(id) ?? [];
    return vs.length ? vs[vs.length - 1].status : "pending";
  };
  const svg = s("svg", { viewBox: `0 0 ${g.width} ${g.height}`, width: g.width, height: g.height, role: "img", "aria-label": "workflow graph" },
    s("defs", {}, s("marker", { id: "ah", viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto-start-reverse" }, s("path", { d: "M0 0 L10 5 L0 10 z", fill: "currentColor", class: "muted" }))),
  );
  g.edges.forEach((e) => {
    const path = `M${e.points.map(([x, y]) => `${x} ${y}`).join(" L")}`;
    svg.append(s("path", { d: path, class: `edge${e.status === "pass" ? "" : " fail"}`, "marker-end": "url(#ah)" }, s("title", {}, `${e.from} ${e.status} → ${e.to}`)));
    if (e.status !== "pass") svg.append(s("text", { x: e.label[0], y: e.label[1], class: "elabel", "text-anchor": "middle" }, e.status));
  });
  g.nodes.forEach((n) => {
    if (n.kind === "end") return svg.append(s("g", { class: "node" }, s("rect", { class: "box", x: n.x, y: n.y, rx: 17, width: n.w, height: n.h }), s("text", { x: n.x + n.w / 2, y: n.y + n.h / 2 + 4, "text-anchor": "middle", class: "sub" }, "end")));
    const vs = byStage.get(n.id) ?? [];
    const st = statusOf(n.id);
    const rounds = vs.reduce((a, x) => a + x.rounds, 0);
    const model = vs.find((x) => x.model)?.model;
    const side = (d.subagents ?? []).filter((x) => x.stage === n.id).length;
    const title = n.id.length > 22 ? `${n.id.slice(0, 21)}…` : n.id;
    // a stage with subagents opens into their tree
    const opens = side ? { onclick: () => openStage(n.id), onkeydown: (e) => e.key === "Enter" && openStage(n.id), tabindex: 0, role: "button" } : {};
    const group = s("g", { class: `node ${tone(st)}${side ? " opens" : ""}`, ...opens },
      s("title", {}, `${n.id} · ${st}`),
      s("rect", { class: "box", x: n.x, y: n.y, rx: 8, width: n.w, height: n.h }),
      s("path", { class: "band", d: `M${n.x + 1} ${n.y + 6} a7 7 0 0 1 7 -6 h${n.w - 16} a7 7 0 0 1 7 6 z` }),
      s("text", { x: n.x + 12, y: n.y + 24, "font-weight": 600, "font-size": 13 }, side ? `${n.id.length > 10 ? `${n.id.slice(0, 9)}…` : n.id} · ${subagentCount(side)}` : title),
      s("text", { x: n.x + 12, y: n.y + 40, class: "sub" }, `${n.harness ?? ""}${model ? ` · ${model}` : ""}`.slice(0, 30)),
      s("text", { x: n.x + 12, y: n.y + 55, class: "sub" }, vs.length ? `${vs.length} visit${vs.length > 1 ? "s" : ""} · ${rounds} round${rounds === 1 ? "" : "s"} · ${st}` : "not reached"),
    );
    n.children.forEach((c) => {
      const cs = d.stats.stages.find((x) => x.key === `${c.id}.1`)?.status ?? "pending";
      group.append(s("g", { class: `agent ${tone(cs)}` }, s("rect", { x: c.x, y: c.y, width: c.w, height: c.h, rx: 4 }), s("text", { x: c.x + 8, y: c.y + 15, class: "sub mono" }, c.id.length > 24 ? `${c.id.slice(0, 23)}…` : c.id), s("title", {}, `${c.id} · ${cs}`)));
    });
    svg.append(group);
  });
  // messages between agents, as arcs on the right edge of the swarm
  const kids = new Map(g.nodes.flatMap((n) => n.children.map((c) => [c.id, c])));
  const pairs = new Map();
  d.timeline.arrows.forEach((a) => {
    const key = `${a.from.replace(/\.\d+$/, "")}>${a.to.replace(/\.\d+$/, "")}`;
    pairs.set(key, (pairs.get(key) ?? 0) + 1);
  });
  pairs.forEach((n, key) => {
    const [from, to] = key.split(">").map((id) => kids.get(id));
    if (!from || !to || from === to) return;
    const x = from.x + from.w;
    const y1 = from.y + from.h / 2;
    const y2 = to.y + to.h / 2;
    svg.append(s("path", { class: "msgline", d: `M${x} ${y1} C${x + 10} ${y1} ${x + 10} ${y2} ${x} ${y2}`, "stroke-width": Math.min(1 + n * 0.4, 3.5), "marker-end": "url(#ah)" }, s("title", {}, `${key.replace(">", " → ")}: ${n} message(s)`)));
  });
  return h("div", { class: "svgbox" }, svg);
}

/** The subagents of one stage: a tree per visit, siblings side by side, and under it when each ran. */
function subagentPanel(d, stage, show, close) {
  const all = (d.subagents ?? []).filter((x) => x.stage === stage);
  if (!all.length) return [];
  const colour = (x) => tone(x.status === "done" ? "pass" : x.status);
  const node = (x) =>
    h("li", {},
      h("button", { type: "button", class: `subnode ${colour(x)}`, title: x.description ?? x.id, onclick: () => show(x.key, x.id) },
        h("b", {}, subagentName(x)),
        x.description ? h("span", {}, x.description) : undefined,
        h("span", { class: "small muted" }, [x.model ? shortModel(x.model) : "", x.status, secs(x.ms ?? Math.max(0, Date.now() - (x.started ?? Date.now()))), `${tokenAmount(usageTotal(x))} tokens`].filter(Boolean).join(" · "))),
      x.children.length ? h("ul", {}, x.children.map(node)) : undefined);
  const visits = uniq(all.map((x) => x.key)).map((key) => {
    const mine = all.filter((x) => x.key === key);
    const t0 = Math.min(...mine.map((x) => x.started ?? Date.now()));
    const t1 = Math.max(t0 + 1, ...mine.map((x) => x.ended ?? Date.now()));
    const rows = mine.map((x) => {
      const bar = h("i", { class: colour(x), title: `${subagentName(x)} · ${x.status}` });
      const from = (((x.started ?? t0) - t0) / (t1 - t0)) * 100;
      bar.style.left = `${from}%`; // CSSOM: allowed by the CSP
      bar.style.width = `${Math.max(0.5, (((x.ended ?? t1) - t0) / (t1 - t0)) * 100 - from)}%`;
      return h("div", { class: "subrow" }, h("span", { class: "small muted" }, subagentName(x)), h("div", { class: "subtrack" }, bar));
    });
    return h("div", {}, h("div", { class: "small mono" }, key), h("ul", { class: "subtree" }, subagentTree(mine).map(node)), rows);
  });
  return [h("section", { class: "card" }, h("h2", {}, `Subagents of ${stage}`), h("button", { type: "button", onclick: close }, "close"), visits)];
}

/** The subagents' count, tokens, share of the run's tokens and types. */
function subagentRows(d, stats) {
  const sum = subagentSummary(d.subagents);
  // while a turn runs the live figure holds the subagents'; the harness's reported totals do not
  const whole = stats.stages.reduce((a, x) => a + (x.live ? usageTotal(x.live) : x.tokens.total + subagentSummary(x.subagents ?? []).tokens), 0);
  return [["count", sum.count], ["tokens", tokenAmount(sum.tokens)], ["share of all tokens", whole ? `${Math.min(100, (sum.tokens / whole) * 100).toFixed(0)}%` : "–"], ...Object.entries(sum.types)];
}

function timelineSvg(d) {
  const t = d.timeline;
  if (!t.lanes.length) return h("div", { class: "muted" }, "Nothing has started yet.");
  const W = 1000;
  const L = 150;
  const R = 16;
  const rowH = 26;
  const H = 24 + t.lanes.length * rowH + 6;
  const x = (ms) => L + (ms / t.t1) * (W - L - R);
  const y = (key) => 24 + t.lanes.findIndex((l) => l.key === key) * rowH + rowH / 2;
  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, width: "100%", role: "img", "aria-label": "timeline", class: "tl", preserveAspectRatio: "xMinYMin meet" },
    s("defs", {}, s("marker", { id: "ta", viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 6, markerHeight: 6, orient: "auto" }, s("path", { d: "M0 0 L10 5 L0 10 z", fill: "context-stroke" }))),
  );
  for (let i = 0; i <= 5; i++) {
    const ms = (t.t1 * i) / 5;
    svg.append(s("line", { x1: x(ms), x2: x(ms), y1: 16, y2: H - 4, class: "axis" }), s("text", { x: x(ms), y: 11, "text-anchor": i === 5 ? "end" : "start", class: "lanelabel" }, secs(ms)));
  }
  t.lanes.forEach((l) => {
    const cy = y(l.key);
    const end = l.end ?? t.t1;
    svg.append(
      s("text", { x: L - 8, y: cy + 4, "text-anchor": "end", class: "lanelabel" }, l.key.length > 22 ? `${l.key.slice(0, 21)}…` : l.key),
      s("rect", { x: x(l.start), y: cy - 8, width: Math.max(2, x(end) - x(l.start)), height: 16, rx: 3, class: `lane-bar ${tone(l.status)}` }, s("title", {}, `${l.key} · ${l.status}`)),
    );
  });
  t.marks.forEach((m) => {
    const cx = x(m.t);
    const cy = y(m.lane);
    const title = s("title", {}, `${m.kind}: ${m.label}${m.ms ? ` · ${secs(m.ms)}` : ""}`);
    if (m.kind === "gate") svg.append(s("circle", { cx, cy, r: 4.5, class: `mk-gate ${m.ok ? "ok" : "bad"}` }, title));
    else if (m.kind === "turn") svg.append(s("rect", { x: cx - 3, y: cy - 8, width: 6, height: 16, rx: 1.5, class: "mk-turn" }, title));
    else if (m.kind === "permission") svg.append(s("path", { d: `M${cx - 4} ${cy - 4} l8 8 m0 -8 l-8 8`, class: "mk-perm", stroke: "var(--bad)", "stroke-width": 1.5 }, title));
    else svg.append(s("rect", { x: cx - 1, y: cy - 4, width: 2, height: 8, class: `mk-tool ${m.ok ? "" : "bad"}` }, title));
  });
  t.arrows.forEach((a) => {
    if (!t.lanes.some((l) => l.key === a.to) || !t.lanes.some((l) => l.key === a.from)) return;
    const cx = x(a.t);
    svg.append(s("line", { x1: cx, x2: cx, y1: y(a.from), y2: y(a.to) + (y(a.to) > y(a.from) ? -8 : 8), class: `arrow ${a.kind}`, "marker-end": "url(#ta)" }, s("title", {}, `${a.from} → ${a.to} ${a.kind} #${a.id}: ${a.text.split("\n")[0].slice(0, 120)}`)));
  });
  const legend = h("div", { class: "legend" },
    ...[["var(--accent)", "turn"], ["var(--ok)", "gate passed"], ["var(--bad)", "gate failed / rejected"], ["var(--faint)", "tool call"]].map(([c, label]) => h("span", {}, h("i", { class: `sw`, "data-c": c }), label)),
    h("span", {}, "arrows: messages"));
  legend.querySelectorAll("i").forEach((i) => (i.style.background = i.dataset.c)); // CSSOM: allowed by the CSP
  return h("div", {}, h("div", { class: "svgbox" }, svg), legend);
}

/** One "Todo" panel per agent that keeps a list, with when each item was completed. */
function todoPanels(d) {
  const t0 = d.summary.start;
  return (d.todos ?? []).map((l) =>
    h("section", { class: "card" },
      h("h2", {}, `Todo · ${l.key} · ${todoRatio(l.items)} done`),
      h("ul", { class: "todos" }, l.items.map((i) => h("li", { class: i.status }, `${todoMark(i.status)} ${i.text}`))),
      l.completed.length
        ? h("ol", { class: "todotimes small muted" }, l.completed.map((c) => h("li", {}, h("span", { class: "mono" }, c.ts !== undefined && t0 !== undefined ? `+${secs(c.ts - t0)}` : "–"), ` ${c.text}`)))
        : undefined));
}

function statsPanel(d, now) {
  const sm = d.summary;
  // what still runs is timed to now, so the panel ticks without new events
  const stats = withClock(d.stats, now);
  const time = sm.live ? (stats.elapsed ?? sm.ms) : sm.ms;
  const t = toolTotals(stats.stages);
  const ctx = [...stats.stages].reverse().find((x) => x.context)?.context;
  const files = new Map();
  stats.stages.forEach((x) => x.changes.forEach((c) => { const p = files.get(c.path); files.set(c.path, { status: p && p.status === "A" && c.status !== "D" ? "A" : c.status, added: (p?.added ?? 0) + c.added, deleted: (p?.deleted ?? 0) + c.deleted }); }));
  const kv = (rows) => h("dl", { class: "kv" }, rows.flatMap(([a, b]) => [h("dt", {}, a), h("dd", {}, b)]));
  const section = (title, ...kids) => h("div", { class: "sect" }, h("h2", {}, title), ...kids);
  const ctxPct = ctx?.size ? Math.min(100, (ctx.used / ctx.size) * 100) : 0;
  const bar = h("div", { class: "bar2" }, h("i"));
  bar.firstChild.style.width = `${ctxPct}%`; // CSSOM: allowed by the CSP
  return h("section", { class: "card" },
    h("h2", {}, "Stats"),
    kv([["tokens", sm.pending ? "…" : figure(k(sm.tokens.total), sm.estimated)], ["in / out", sm.pending ? "…" : figure(`${k(sm.tokens.in)} / ${k(sm.tokens.out)}`, sm.estimated)], ["cached", sm.pending ? "…" : figure(k(sm.tokens.cached), sm.estimated)], ["cost (API prices)", usd(sm.cost)], ["time", secs(time)], ["rounds", sm.rounds], ["gates", `${sm.gates.pass} passed · ${sm.gates.fail} failed`], ["messages between agents", sm.messages]]),
    ctx ? section("Context", h("div", { class: "small muted" }, `${contextCell(ctx)}${ctx.size ? ` (${ctxPct.toFixed(0)}%)` : ""}`), ctx.size ? bar : undefined) : undefined,
    d.models?.agents?.length || d.models?.judges?.length
      ? section("Models", h("table", {}, h("tbody", {}, [
          ...d.models.agents.map((a) => h("tr", {}, h("td", {}, a.key), h("td", { class: "mono small" }, agentModelsLine(a)))),
          ...d.models.judges.map((j) => h("tr", {}, h("td", {}, `${j.key} judge ${j.slot} #${j.sample}`), h("td", { class: "mono small" }, j.configured ? `${j.model} (configured)` : j.model))),
        ])))
      : undefined,
    section("Stages", h("div", { class: "scroll" }, h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "stage"), h("th", {}, "status"), h("th", { class: "num" }, "rnd"), h("th", { class: "num" }, "time"), h("th", { class: "num" }, "tokens"))),
      h("tbody", {}, stats.stages.map((x) => h("tr", {}, h("td", {}, h("div", {}, x.key), h("div", { class: "faint small" }, [x.harness, modelCell(x), x.context ? `context ${contextCell(x.context)}` : "", x.cost ? usd(x.cost) : ""].filter(Boolean).join(" · "))), h("td", {}, pill(x.status)), h("td", { class: "num" }, x.rounds), h("td", { class: "num" }, secs(x.status === "running" ? (x.elapsed ?? x.ms) : x.ms)), h("td", { class: "num" }, ["human", "identity", "swarm"].includes(x.harness) ? "–" : tokensPending(x) ? "…" : figure(k(tokensOf(x).total), isEstimate(x))))))))),
    Object.keys(t.kinds).length ? section("Tools", kv(Object.entries(t.kinds).sort((a, b) => b[1] - a[1]).map(([name, n]) => [name, n]))) : undefined,
    Object.keys(t.jig).length ? section("jig tools", kv(Object.entries(t.jig).map(([name, j]) => [name.replace(/^check__/, "check:"), `${j.calls}${j.budget !== undefined ? ` / ${j.budget}` : ""}${j.failed ? ` · ${j.failed} failed` : ""}${j.denied ? ` · ${j.denied} denied` : ""}${j.findings ? ` · ${j.findings} findings` : ""}`]))) : undefined,
    files.size ? section(`Files (${files.size})`, h("table", { class: "files" }, h("tbody", {}, [...files].sort().map(([p, f]) => h("tr", {}, h("td", {}, f.status), h("td", { class: "mono" }, p), h("td", { class: "num add" }, `+${f.added}`), h("td", { class: "num del" }, `−${f.deleted}`)))))) : undefined,
    d.subagents?.length ? section("Subagents", kv(subagentRows(d, stats))) : undefined,
    stats.branch ? section("Result", h("div", { class: "mono small" }, stats.branch)) : undefined,
  );
}

async function runView(id) {
  let detail;
  let events = [];
  try {
    [detail, { events }] = await Promise.all([api(`/api/runs/${id}`), api(`/api/runs/${id}/events?after=0`)]);
  } catch (e) {
    mount(h("div", { class: "card empty" }, `Run ${id}: ${e.message}. `, h("a", { href: "#/" }, "Back to runs")));
    return () => {};
  }

  const headBox = h("section", { class: "card head" });
  const graphBox = h("div");
  const timelineBox = h("div");
  const statsBox = h("div");
  const todoBox = h("div", { class: "todobox" });
  const feed = createFeed(h);
  const subBox = h("div");
  let opened; // the stage whose subagents are shown
  const openStage = (stage) => {
    opened = opened === stage ? undefined : stage;
    drawSubagents();
  };
  const showSub = (key, sub) => {
    feed.show(key, sub);
    feed.node.scrollIntoView({ block: "start" });
  };
  const drawSubagents = () => subBox.replaceChildren(...(opened ? subagentPanel(detail, opened, showSub, () => openStage(opened)) : []));
  const limitsBox = h("div");
  const steerBox = h("div");
  const drawStats = () => statsBox.replaceChildren(statsPanel(detail, Date.now()));
  // a run that read a project's context: the link to it, and what the run did with it
  const contextBox = h("section", { class: "card contextbox" });
  const contextLink = h("div", { class: "small" });
  const usesContext = events.some((e) => e.e === "run.start" && e.context_commit);
  let contextSeen = "";
  const drawContext = async () => {
    if (!usesContext) return;
    try {
      const c = await api(`/api/runs/${id}/context`);
      if (!c) throw new Error("The project's workspace, or the commit this run read, is not on this machine.");
      const seen = JSON.stringify(c);
      if (seen === contextSeen) return; // redraw only on news: a diagram keeps its zoom
      contextSeen = seen;
      contextLink.replaceChildren(h("a", { href: projectHref(c.project, c.commit) }, `context: ${c.project} @ ${c.commit.slice(0, 7)}`));
      contextBox.replaceChildren(...contextPanel(ui, c));
    } catch (e) {
      if (!contextSeen) contextBox.replaceChildren(h("h2", {}, "Context"), h("div", { class: "muted small" }, e.message));
    }
  };

  const drawDetail = () => {
    drawContext();
    const sm = detail.summary;
    const env = detail.env;
    headBox.replaceChildren(
      h("div", { class: "chips" }, pill(sm.status), h("a", { href: "#/", class: "muted small" }, "← runs"), h("span", { class: "mono faint small" }, sm.id)),
      h("h1", {}, sm.task_id),
      contextLink,
      h("div", { class: "task" }, sm.task.trim()),
      h("div", { class: "chips" },
        chip("factory", sm.factory), chip("topo", sm.topo), chip("fp", sm.fp), chip("variant", sm.variant),
        chip("models", sm.models?.length ? modelsLabel(sm.models) : undefined), chip("harness", uniq(sm.stages.map((x) => x.harness)).join(", ")),
        chip("billing", uniq(sm.stages.map((x) => x.billing)).join(", ") || undefined),
        env ? chip("env", `${env.os ?? "?"} ${env.arch ?? ""}${env.container && env.container !== "none" ? ` · ${env.container}` : ""} · jig ${env.jig ?? "?"}`) : undefined),
    );
    graphBox.replaceChildren(graphSvg(detail, openStage));
    drawSubagents();
    timelineBox.replaceChildren(timelineSvg(detail));
    drawStats();
    todoBox.replaceChildren(...todoPanels(detail));
    drawLimits(limitsBox);
    drawSteer();
  };

  // ----- steering -----
  const err = h("div", { class: "err" });
  const input = h("input", { type: "text", placeholder: "message the agent, or /pause /stop /interrupt <message> …", "aria-label": "steer", autocomplete: "off" });
  const send = async (line) => {
    err.textContent = "";
    if (/^\/(help|status|stats|todos|subagents|detail)\b/.test(line.trim())) {
      err.textContent = line.trim().startsWith("/detail") ? "Use the level switch above the feed." : line.trim().startsWith("/help") ? "Commands: a message · !message or /interrupt <message> · /pause · /approve [note] · /reject <what should change> · /stop" : line.trim().startsWith("/todos") ? "The todo lists are in the Todo panels above." : line.trim().startsWith("/subagents") ? "Open a stage in the graph to see its subagents." : `status: ${detail.summary.status}; ${events.length} events`;
      return;
    }
    try {
      await api(`/api/runs/${id}/inbox`, { method: "POST", headers: { "content-type": "application/json", "x-jig-ui": "1" }, body: JSON.stringify({ text: line }) });
      input.value = "";
    } catch (e) {
      err.textContent = e.message;
    }
  };
  const drawSteer = () => {
    if (!detail.summary.live) return steerBox.replaceChildren();
    const waiting = waitingFor(events);
    steerBox.replaceChildren(
      h("form", { class: "steer", onsubmit: (ev) => { ev.preventDefault(); if (input.value.trim()) send(input.value); } },
        input,
        h("button", { type: "submit", class: "primary" }, "Send"),
        waiting === "approval" ? h("button", { type: "button", class: "good", onclick: () => send(input.value.trim() ? `/approve ${input.value.trim()}` : "/approve") }, "/approve") : undefined,
        waiting === "approval" ? h("button", { type: "button", class: "badbtn", onclick: () => send(input.value.trim() ? `/reject ${input.value.trim()}` : "/reject") }, "/reject") : undefined),
      err,
    );
  };

  mount(
    headBox,
    limitsBox,
    todoBox,
    ...(usesContext ? [contextBox] : []),
    h("section", { class: "card" }, h("h2", {}, "Graph"), graphBox),
    subBox,
    h("section", { class: "card" }, h("h2", {}, "Timeline"), timelineBox),
    h("div", { class: "grid2" }, h("section", { class: "card" }, h("h2", {}, "Live feed"), feed.node, steerBox), statsBox),
  );
  feed.load(events);
  drawDetail();

  // ----- following a live run -----
  let source;
  let timer;
  let closed = false;
  let refreshed = Date.now();
  const refresh = async () => {
    timer = undefined;
    refreshed = Date.now();
    try {
      detail = await api(`/api/runs/${id}`);
      drawDetail();
    } catch {}
  };
  // any event, an agent's too, brings fresh numbers: at most every 2 s, and never starved by a stream
  const later = () => {
    timer ??= setTimeout(refresh, Math.max(0, 2000 - (Date.now() - refreshed)));
  };
  const tick = setInterval(() => {
    if (!detail.summary.live) return;
    drawStats();
    drawSubagents(); // running ones tick
  }, 1000);
  const follow = () => {
    if (closed || !detail.summary.live) return;
    source = new EventSource(`/api/runs/${id}/stream?after=${events.length}`);
    source.onmessage = (m) => {
      const e = JSON.parse(m.data);
      events.push(e);
      feed.add(e);
      later();
      if (["waiting", "steer", "answer"].includes(e.e)) drawSteer();
      if (e.e === "run.end") {
        source.close();
        closed = true;
        setTimeout(refresh, 300);
      }
    };
    source.onerror = () => {
      source.close();
      if (!closed) setTimeout(follow, 1500);
    };
  };
  follow();
  return () => {
    closed = true;
    source?.close();
    clearTimeout(timer);
    clearInterval(tick);
  };
}

// ---------- compare ----------
async function compareView(ids) {
  let data;
  try {
    data = await api(`/api/compare?runs=${ids.join(",")}`);
  } catch (e) {
    mount(h("div", { class: "card empty" }, `Cannot compare: ${e.message}. `, h("a", { href: "#/" }, "Back to runs")));
    return () => {};
  }
  const { runs, rows, sameTask } = data;
  mount(
    ...(sameTask ? [] : [h("div", { class: "banner" }, "Not the same task: these runs have different task ids, so the numbers are not directly comparable.")]),
    h("section", { class: "card" }, h("h2", {}, "Compare"),
      h("div", { class: "scroll" }, h("table", { class: "cmp" },
        h("thead", {}, h("tr", {}, h("th", {}), runs.map((r) => h("th", {}, h("a", { href: `#/runs/${r.id}` }, r.id))))),
        h("tbody", {}, rows.map((row) => h("tr", { class: row.differs ? "diff" : "" }, h("td", { class: "lab" }, row.label), row.values.map((v, i) => h("td", { class: `${typeof v === "number" ? "num" : "mono"} ${row.best.includes(i) ? "best" : ""}` }, row.key === "status" && v ? pill(v) : cell(row.key, v))))))))),
    h("section", { class: "card" }, h("h2", {}, "Stages"),
      h("div", { class: "grid2", id: "stages" }, runs.map((r) => h("div", {}, h("div", { class: "small muted" }, `${r.id} · ${r.variant}`),
        h("table", {}, h("tbody", {}, r.stages.map((x) => h("tr", {}, h("td", {}, x.key), h("td", { class: "faint" }, x.model ?? x.harness), h("td", {}, pill(x.status)))))))))),
  );
  const grid = document.getElementById("stages");
  grid.style.gridTemplateColumns = `repeat(${Math.min(runs.length, 3)}, minmax(0, 1fr))`; // CSSOM: allowed by the CSP
  return () => {};
}

// ---------- router ----------
async function route() {
  cleanup();
  cleanup = () => {};
  const hash = location.hash.replace(/^#/, "") || "/";
  const [path, query = ""] = hash.split("?");
  const m = /^\/runs\/([^/]+)$/.exec(path);
  const p = /^\/projects\/([^/@]+)(?:@([0-9a-f]{7,40}))?$/.exec(path);
  const params = new URLSearchParams(query);
  const view = m ? () => runView(decodeURIComponent(m[1]))
    : p ? () => projectView(ui, p[1], p[2], Object.fromEntries(params))
      : path === "/projects" ? () => projectsView(ui)
        : path === "/compare" ? () => compareView((params.get("runs") ?? "").split(",").filter(Boolean))
          : runsView;
  const section = path.startsWith("/projects") ? "projects" : "runs";
  document.querySelectorAll("[data-nav]").forEach((a) => a.setAttribute("aria-current", String(a.getAttribute("data-nav") === section)));
  const stop = await view();
  cleanup = stop;
  window.scrollTo(0, 0);
}
window.addEventListener("hashchange", route);
route();
