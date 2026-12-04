// The projects list, a project's page and a run's context panel. Everything from a workspace or a run is
// put into the page as text; wiki markdown becomes the elements the contracts' renderer allows.
import { diagram } from "/diagram.js";
import { repoDetail, repoDraw, systemDetail, systemDraw } from "/contracts/flows-read.ts";
import { renderMarkdown } from "/contracts/markdown.ts";
import { movedText } from "/contracts/wiki-fresh.ts";

const TABS = ["map", "flows", "wiki", "stacks", "runs"];
const when = (iso) => (iso ? new Date(iso).toLocaleString() : "–");
const short = (commit) => commit.slice(0, 7);

/** The link to a project's page at a commit, with a tab and what it shows. */
export const projectHref = (name, commit, query = {}) => {
  const q = new URLSearchParams(Object.entries(query).filter(([, v]) => v)).toString();
  return `#/projects/${name}${commit ? `@${commit}` : ""}${q ? `?${q}` : ""}`;
};

const wikiApi = (name, commit, page) => `/api/projects/${name}/wiki/${page.split("/").map(encodeURIComponent).join("/")}?at=${commit}`;

/** The renderer's tree as elements. */
export function markdownDom(ui, nodes, { pageHref, cites = {} }) {
  const { h } = ui;
  const make = (n) => {
    if (typeof n === "string") return n;
    if (n.graph) return diagram(ui, n.graph, { label: "flowchart" });
    const kids = n.kids.map(make);
    if (n.tag === "a" && n.page) return h("a", { href: pageHref(n.page) }, kids);
    if (n.tag === "a") return h("a", { href: n.href, target: "_blank", rel: "noreferrer noopener" }, kids);
    if (n.tag === "cite") return h("cite", { title: cites[n.cite] ?? n.cite, class: "mono small" }, kids);
    return h(n.tag, {}, kids);
  };
  return nodes.map(make);
}

const table = ({ h }, head, rows, empty) =>
  rows.length
    ? h("div", { class: "scroll" }, h("table", {}, h("thead", {}, h("tr", {}, head.map((x) => h("th", {}, x)))), h("tbody", {}, rows.map((r) => h("tr", {}, r.map((c) => h("td", {}, c)))))))
    : h("div", { class: "muted" }, empty);

const card = ({ h }, title, ...kids) => h("section", { class: "card" }, h("h2", {}, title), ...kids);

// ---------- the list ----------

export async function projectsView(ui) {
  const { h, api, mount } = ui;
  try {
    const rows = await api("/api/projects");
    mount(card(ui, "Projects", table(ui, ["name", "repos", "last scan", "wiki pages", "stacks", "runs"], rows.map((p) => [
      h("a", { href: projectHref(p.name) }, p.name),
      h("span", { class: "mono small" }, p.repos.join(", ")),
      when(p.scanned),
      `${p.pages}${p.stale ? ` (${p.stale} stale)` : ""}`,
      p.stacks.join(", ") || "–",
      String(p.runs),
    ]), "No project yet. Onboard one with jig context onboard.")));
  } catch (e) {
    mount(h("div", { class: "card empty" }, `Could not load projects: ${e.message}`));
  }
  return () => {};
}

// ---------- the tabs ----------

function mapTab(ui, p) {
  const { h } = ui;
  if (!p.map) return [card(ui, "Map", h("div", { class: "muted" }, "This commit has no map."))];
  const repo = (r) => {
    const i = p.insights.find((x) => x.id === r.id);
    const clone = p.map.sameOrigin.flatMap((s) => (s.a === r.id ? [s.b] : s.b === r.id ? [s.a] : []));
    const kinds = [...new Set(r.commands.map((c) => c.kind))];
    return card(ui, r.id,
      h("dl", { class: "kv" }, [
        ["languages", r.languages.map((l) => `${l.language} ${l.files}`).join(", ") || "–"],
        ["remote", r.remote ? `${r.remote.host}/${r.remote.path}` : "–"],
        ["clone of", clone.join(", ") || "–"],
        ...kinds.map((k) => [k, r.commands.filter((c) => c.kind === k).map((c) => h("div", { class: "mono small", title: c.found }, c.run))]),
      ].flatMap(([a, b]) => [h("dt", {}, a), h("dd", {}, b)])),
      h("h2", {}, "Hotspots"),
      table(ui, ["path", "180 days", "all", "source"], (i?.hotspots ?? []).map((x) => [h("span", { class: "mono small" }, x.path), String(x.recent), String(x.total), h("span", { class: "mono faint small" }, `${r.id}:${x.path}`)]), "None."),
      h("h2", {}, "Markers"),
      table(ui, ["tag", "text", "source"], (i?.markers ?? []).slice(0, 100).map((m) => [m.tag, m.text, h("span", { class: "mono faint small" }, m.source)]), "None."),
      (i?.markers.length ?? 0) > 100 ? h("div", { class: "muted small" }, `${i.markers.length - 100} more in insights.json`) : undefined,
    );
  };
  const relations = [
    ...p.map.shared.map((s) => [`shared directory ${s.dir}/`, `${s.a} · ${s.b}`, `${s.identical} identical, ${s.differ} differ`]),
    ...p.map.dependsOn.map((e) => ["depends on", `${e.from} → ${e.to}`, e.via]),
    ...p.map.mentions.map((e) => ["mentions", `${e.from} → ${e.to}`, e.via]),
    ...p.map.sameOrigin.map((s) => ["same origin", `${s.a} · ${s.b}`, `${s.remote}: ${s.differ} file(s) differ`]),
  ];
  return [card(ui, "Relations", table(ui, ["relation", "repos", "detail"], relations, "No relations found.")), ...p.map.repos.map(repo)];
}

function detailPanel(ui, d) {
  const { h } = ui;
  if (!d) return h("div", { class: "muted small" }, "Click a node or an edge.");
  return h("div", {},
    h("div", {}, h("b", {}, d.title)),
    h("div", { class: "muted small" }, [d.kind, d.confidence ? `confidence: ${d.confidence}` : "", d.note].filter(Boolean).join(" · ")),
    d.contract ? h("div", { class: "small" }, "contract ", h("span", { class: "mono" }, d.contract)) : undefined,
    d.sources.length ? h("ul", { class: "mono small" }, d.sources.map((x) => h("li", {}, x))) : undefined,
    d.paths.map((x) => h("div", { class: "small path" }, h("div", {}, `${x.from} → ${x.to} · ${x.hops} hop(s)`), h("div", { class: "mono faint" }, x.via.join(" → ")))),
  );
}

function flowsTab(ui, p, query) {
  const { h } = ui;
  if (!p.flows) return [card(ui, "Flows", h("div", { class: "muted" }, "This commit has no flow facts."))];
  const side = h("aside", { class: "side" });
  const box = h("div", { class: "grow" });
  const show = (which) => {
    const repo = p.flows.repos.find((r) => r.id === which);
    const graph = repo ? repoDraw(repo) : systemDraw(p.flows);
    const left = graph.left && Object.entries(graph.left).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`);
    side.replaceChildren(detailPanel(ui));
    box.replaceChildren(
      diagram(ui, graph, { label: repo ? `flows of ${repo.id}` : "system diagram", onPick: (id) => side.replaceChildren(detailPanel(ui, repo ? repoDetail(repo, id) : systemDetail(p.flows, id))) }),
      h("div", { class: "muted small" }, "Dashed: only a setting or a declaration says so, or low confidence.", left?.length ? ` Not drawn: ${left.join(", ")}.` : ""),
    );
  };
  const select = h("select", { "aria-label": "diagram", onchange: (e) => show(e.target.value) },
    h("option", { value: "" }, "system"), p.flows.repos.map((r) => h("option", { value: r.id }, r.id)));
  select.value = query.repo ?? "";
  show(query.repo ?? "");
  return [card(ui, "Flows", h("div", { class: "filters" }, select), h("div", { class: "split" }, box, side))];
}

async function wikiTab(ui, p, query, commit) {
  const { h, api } = ui;
  const pageHref = (page) => projectHref(p.name, commit, { tab: "wiki", page });
  const path = query.page ?? "index.md";
  let body;
  if (path === "index.md" && p.wiki.index === undefined) body = h("div", { class: "muted" }, "No wiki at this commit.");
  else {
    try {
      const page = await api(wikiApi(p.name, p.commit, path));
      body = h("article", { class: "md" },
        path === "index.md" ? undefined : h("div", { class: `small ${page.moved.length ? "stale" : "muted"}` }, page.moved.length ? `stale: its sources moved: ${movedText(page.moved)}` : "fresh"),
        markdownDom(ui, renderMarkdown(page.text, path), { pageHref, cites: page.cites }));
    } catch (e) {
      body = h("div", { class: "muted" }, `${path}: ${e.message}`);
    }
  }
  return [
    card(ui, path,
      h("div", { class: "small" }, h("a", { href: pageHref("index.md") }, "index")),
      body),
    card(ui, "Pages", table(ui, ["page", "title", "freshness"], p.wiki.pages.map((x) => [h("a", { href: pageHref(x.path) }, x.path), x.title, x.moved.length ? h("span", { class: "stale", title: movedText(x.moved) }, "stale") : "fresh"]), "No pages.")),
    card(ui, "Proposals waiting", table(ui, ["page", "title", "text", "run"], p.wiki.proposals.map((x) => [x.page, x.title, h("div", { class: "prewrap small" }, x.text), x.run]), "None.")),
  ];
}

function stacksTab(ui, p) {
  const { h } = ui;
  if (!p.stacks.length) return [card(ui, "Stacks", h("div", { class: "muted" }, "No stacks."))];
  return p.stacks.map((stack) => card(ui, stack.name,
    stack.problem ? h("div", { class: "err" }, stack.problem) : undefined,
    stack.compose ? h("div", { class: "small muted" }, `compose file ${stack.compose.repo}:${stack.compose.path}`) : undefined,
    table(ui, ["service", "kind", "port"], Object.entries(stack.services).map(([n, v]) => [n, v.kind ?? "–", String(v.port ?? "–")]), "No services."),
    h("h2", {}, "Builds"),
    table(ui, ["repo", "image", "command"], stack.builds.map((b) => [b.repo, b.image, h("span", { class: "mono small" }, b.command)]), "None."),
    h("h2", {}, "Smoke"),
    table(ui, ["repo", "command"], stack.smoke.map((x) => [x.repo, h("span", { class: "mono small" }, x.command)]), "None."),
    h("h2", {}, "Up now"),
    table(ui, ["up", "by", "addresses"], p.ups.filter((u) => u.stack === stack.name).map((u) => [u.id, u.by, u.services.map((x) => h("div", { class: "mono small" }, `${x.name}  ${x.address}`))]), "Not up."),
  ));
}

const runsTab = (ui, p) => {
  const { h } = ui;
  return [card(ui, "Runs", table(ui, ["run", "status", "task", "context at"], p.runs.map((r) => [
    h("a", { href: `#/runs/${r.id}` }, r.id), ui.pill(r.status), r.task.trim().split("\n")[0], h("a", { class: "mono", href: projectHref(p.name, r.context_commit) }, short(r.context_commit)),
  ]), "No run has used this project."))];
};

/** A project's page: `commit` from the URL (the current one without it). */
export async function projectView(ui, name, commit, query) {
  const { h, api, mount } = ui;
  let p;
  let commits;
  const at = commit ? `?at=${encodeURIComponent(commit)}` : "";
  try {
    [p, commits] = await Promise.all([api(`/api/projects/${encodeURIComponent(name)}${at}`), api(`/api/projects/${encodeURIComponent(name)}/commits${at}`)]);
  } catch (e) {
    mount(h("div", { class: "card empty" }, `Project ${name}: ${e.message}. `, h("a", { href: "#/projects" }, "Back to projects")));
    return () => {};
  }
  const tab = TABS.includes(query.tab) ? query.tab : "map";
  const select = h("select", { "aria-label": "commit", onchange: (e) => (location.hash = projectHref(name, e.target.value, query)) },
    h("option", { value: "" }, "current"), commits.map((c) => h("option", { value: c.commit }, `${short(c.commit)} ${c.subject} · ${when(c.ts)}`)));
  select.value = commit ? p.commit : "";
  const content = tab === "map" ? mapTab(ui, p) : tab === "flows" ? flowsTab(ui, p, query) : tab === "wiki" ? await wikiTab(ui, p, query, commit) : tab === "stacks" ? stacksTab(ui, p) : runsTab(ui, p);
  mount(
    h("section", { class: "card head" },
      h("div", { class: "chips" }, h("a", { href: "#/projects", class: "muted small" }, "← projects"), h("span", { class: "mono faint small" }, `${short(p.commit)}${p.current ? " (current)" : ""}`)),
      h("h1", {}, p.name),
      h("div", { class: "filters" }, select),
      h("nav", { class: "tabs" }, TABS.map((t) => h("a", { href: projectHref(name, commit, { tab: t }), "aria-current": String(t === tab) }, t)))),
    ...content,
  );
  return () => {};
}

// ---------- a run's context ----------

/** The panel "Context" of a run's page, from `/api/runs/<run>/context`. */
export function contextPanel(ui, c) {
  const { h } = ui;
  const link = (query) => projectHref(c.project, c.commit, query);
  const reached = (r) =>
    r.page ? h("a", { href: link({ tab: "wiki", page: r.page }) }, r.page)
      : r.flow ? h("a", { href: link({ tab: "flows", repo: r.repo }) }, r.flow)
        : [r.repo, r.file, r.query].filter(Boolean).join(" · ");
  const stages = [...new Set(c.calls.map((x) => `${x.stage}.${x.visit}`))];
  const hot = new Set(c.touched.filter((t) => t.what === "node" || t.what === "edge").map((t) => t.id));
  return [
    h("h2", {}, "Context"),
    stages.length
      ? stages.map((key) => h("div", {}, h("div", { class: "small muted" }, key),
          table(ui, ["tool", "arguments", "reached"], c.calls.filter((x) => `${x.stage}.${x.visit}` === key).map((x) => [
            `context__${x.tool}${x.status === "ok" ? "" : ` (${x.status})`}`, h("span", { class: "mono small" }, x.args ?? ""), reached(x.reached),
          ]), "")))
      : h("div", { class: "muted small" }, "No context tool was called."),
    c.proposals.length
      ? [h("h2", {}, "Proposals"), table(ui, ["page", "title", "state"], c.proposals.map((x) => [h("a", { href: link({ tab: "wiki", page: x.page }) }, x.page), x.title, x.state]), "")]
      : undefined,
    h("h2", {}, "Flows the change touched"),
    h("div", { class: "muted small" }, c.repo
      ? `${c.changed.files.length} changed file(s) in ${c.repo}${c.changed.from === "live" ? " (edits so far)" : ""}`
      : "The run's repository is not one of the project's repos, so nothing can be matched."),
    table(ui, ["element", "what", "file"], c.touched.map((t) => [t.what, t.label, h("span", { class: "mono small" }, t.file)]), "No flow element cites a changed file."),
    c.system && hot.size ? diagram(ui, systemDraw({ system: c.system }), { hot, label: "system diagram with the touched flows" }) : undefined,
  ].flat().filter(Boolean);
}
