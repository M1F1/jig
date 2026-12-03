// MAP.md, INSIGHTS.md and the Mermaid diagram (docs/specs/context.md). Pure: the same data gives the same text.
import type { Edge, SameOrigin, SharedDir } from "./relations.ts";
import { type InsightKind, type RepoInsights, itemsOf } from "./insights.ts";
import { KINDS } from "./commands.ts";
import type { RepoMap } from "./map.ts";

export type ProjectMap = { name: string; repos: RepoMap[]; sameOrigin: SameOrigin[]; shared: SharedDir[]; dependsOn: Edge[]; mentions: Edge[]; scanned?: Record<string, string> /* repo id → when it was scanned (ISO time) */; stacks?: string[] /* docs/specs/stacks.md */ };

const list = (xs: string[], none = "none") => (xs.length ? xs.map((x) => `\`${x}\``).join(", ") : none);

export function renderRepo(r: RepoMap): string[] {
  const byKind = KINDS.filter((k) => k !== "other").flatMap((k) => {
    const cs = r.commands.filter((c) => c.kind === k);
    return cs.length ? [`- ${k}: ${cs.slice(0, 6).map((c) => `\`${c.run}\` (${c.found})`).join(", ")}${cs.length > 6 ? `, and ${cs.length - 6} more` : ""}`] : [];
  });
  const others = r.commands.filter((c) => c.kind === "other");
  return [
    `## ${r.id}`,
    "",
    `- path: \`${r.path}\` at \`${r.commit.slice(0, 10)}\`${r.branch ? ` (${r.branch})` : ""}`,
    ...(r.remote ? [`- remote: ${r.remote.host}/${r.remote.path}${r.remote.name ? ` (${r.remote.name})` : ""}`] : []),
    `- languages: ${r.languages.slice(0, 5).map((l) => `${l.language} ${l.files}`).join(", ") || "none"}`,
    `- manifests: ${r.manifests.map((m) => `\`${m.file}\` (${m.manager})`).join(", ") || "none"}`,
    `- activity: ${r.activity.commits} commits${r.activity.releases === undefined ? "" : ` (${r.activity.releases} release commit${r.activity.releases === 1 ? "" : "s"})`}${r.activity.first ? `, ${r.activity.first} to ${r.activity.last}` : ""}, ${r.activity.active90 ? "active in the last 90 days" : "not active in the last 90 days"}`,
    `- agent and contributor docs: ${list(r.docs)}`,
    `- architecture rules: ${list(r.archRules)}`,
    `- CI: ${r.ci.length ? r.ci.map((c) => `\`${c.file}\` (${c.triggers.join(", ") || "no triggers"}; jobs: ${c.jobs.join(", ") || "none"})`).join("; ") : "none"}`,
    `- containers and deploy: ${list(r.containers.slice(0, 8))}${r.containers.length > 8 ? `, and ${r.containers.length - 8} more` : ""}`,
    `- dev environment: ${list(r.devEnv)}`,
    "- commands:",
    ...(byKind.length ? byKind.map((l) => `  ${l}`) : ["  none classified"]),
    ...(others.length ? [`  - other: ${others.slice(0, 8).map((c) => `\`${c.run}\``).join(", ")}${others.length > 8 ? `, and ${others.length - 8} more` : ""}`] : []),
    "",
  ];
}

/** What MAP.md says of the data flow (docs/specs/context-flows.md): the system diagram, the repos that have one, the flow pages. */
export type FlowSection = { system: string; repos: string[]; pages: { path: string; title: string }[] };

/** Pure: MAP.md: the repos, then how they relate, then (when there is one) the data flow. */
export function renderMap(m: ProjectMap, flow?: FlowSection): string {
  const rel = [
    ...m.sameOrigin.map(
      (s) => `- **same origin**: \`${s.a}\` and \`${s.b}\` are clones of ${s.remote}; \`${s.a}\` is ${s.aAhead} commit(s) ahead, \`${s.b}\` ${s.bAhead}; ${s.differ} file(s) differ between their HEADs${s.drifted.length ? ` (${s.drifted.map((f) => `\`${f}\``).join(", ")}${s.differ > s.drifted.length ? `, and ${s.differ - s.drifted.length} more` : ""})` : ""}`,
    ),
    ...m.shared.map(
      (s) => `- **shared directory** \`${s.dir}/\` in \`${s.a}\` and \`${s.b}\`: ${s.identical} identical, ${s.differ} differ${s.drifted.length ? ` (${s.drifted.map((f) => `\`${f}\``).join(", ")})` : ""}, ${s.onlyA} only in \`${s.a}\`, ${s.onlyB} only in \`${s.b}\``,
    ),
    ...m.dependsOn.map((e) => `- **depends on**: \`${e.from}\` depends on the package \`${e.via}\`, which \`${e.to}\` publishes`),
    ...m.mentions.map((e) => `- **mentions**: \`${e.from}\` names \`${e.via}\` of \`${e.to}\``),
  ];
  return [
    `# Project ${m.name}`,
    "",
    `${m.repos.length} repo(s): ${m.repos.map((r) => `\`${r.id}\``).join(", ")}.`,
    "",
    "## Relations",
    "",
    ...(rel.length ? rel : ["No relations found between the repos."]),
    "",
    ...(m.stacks?.length ? ["## Stacks", "", ...m.stacks.map((s) => `- \`${m.name}/${s}\`: parts of the system that run locally (jig stack up ${m.name}/${s})`), ""] : []),
    ...m.repos.flatMap(renderRepo),
    ...(flow
      ? [
          "## Data flow",
          "",
          "How data enters, crosses and leaves the services (dashed: only a setting or a declaration says so). The facts are in `flows.json`; `context__flows` answers questions about them.",
          "",
          "```mermaid",
          flow.system.trimEnd(),
          "```",
          "",
          ...(flow.repos.length ? [`Diagrams per repo: ${flow.repos.map((r) => `[${r}](flows/${r}.mmd)`).join(", ")}.`, ""] : []),
          ...(flow.pages.length ? ["Flow pages:", ...flow.pages.map((p) => `- [${p.title}](wiki/${p.path})`), ""] : []),
        ]
      : []),
  ].join("\n");
}

/** Pure: a Mermaid diagram of the repos and their relations. */
export function renderMermaid(m: ProjectMap): string {
  const node = (id: string) => id.replace(/[^A-Za-z0-9_]/g, "_");
  const label = (r: RepoMap) => `${r.id}<br/>${r.languages[0]?.language ?? "no code"}, ${r.activity.commits} commits`;
  return [
    "graph LR",
    ...m.repos.map((r) => `  ${node(r.id)}["${label(r)}"]`),
    ...m.sameOrigin.map((s) => `  ${node(s.a)} <-->|same origin, ${s.aAhead}/${s.bAhead} apart| ${node(s.b)}`),
    ...m.shared.map((s) => `  ${node(s.a)} <-.->|shares ${s.dir}/ (${s.differ} differ)| ${node(s.b)}`),
    ...m.dependsOn.map((e) => `  ${node(e.from)} -->|depends on ${e.via}| ${node(e.to)}`),
    ...m.mentions.map((e) => `  ${node(e.from)} -.->|mentions| ${node(e.to)}`),
    "",
  ].join("\n");
}

const TITLES: Record<InsightKind, string> = {
  marker: "Marker comments", hotspot: "Hotspots (code)", dochotspot: "Hotspots (docs)", cochange: "Co-change", docpair: "Docs changed together", revert: "Reverts", fix: "Fixes by directory", people: "People (counts only)", stale: "Stale docs", review: "Review comments",
};

/** Why a heading has nothing under it. */
const EMPTY: Record<InsightKind, string> = {
  marker: "No marker comments: the scan looked for tagged comments in the tracked source files and found none.",
  hotspot: "None: no commit outside releases touched a tracked code file.",
  dochotspot: "None: no commit outside releases touched a tracked doc.",
  cochange: "None: no pair with code in it changed together in 5 or more commits outside releases.",
  docpair: "None: no two docs changed together in 5 or more commits outside releases.",
  revert: "None: no commit subject starts with `revert`.",
  fix: "None: no commit with `fix` in its subject changed a file.",
  people: "None: no commit in the history changed a file.",
  stale: "None: no doc older than 90 days has code beside it that changed since.",
  review: "None: no review comments were read from merged pull requests.",
};

const FEW_MARKERS = 5;

/** Pure: INSIGHTS.md, per repo and kind (marker comments cut at 40 each: the full list is in insights.json). */
export function renderInsights(all: RepoInsights[]): string {
  const sections = all.flatMap((i) => {
    const items = itemsOf(i);
    return [
      `## ${i.id}`,
      "",
      ...(Object.keys(TITLES) as InsightKind[]).flatMap((kind) => {
        if (kind === "review" && !i.reviews) return []; // not asked for (no --gh)
        const of = items.filter((x) => x.kind === kind);
        const shown = kind === "marker" || kind === "review" ? 40 : of.length;
        const few = kind === "marker" && of.length > 0 && of.length < FEW_MARKERS;
        return [
          `### ${TITLES[kind]}`,
          "",
          ...(few ? [`Only ${of.length} marker comment(s): the scan looked at all the tracked source files.`, ""] : []),
          ...(of.length ? of.slice(0, shown).map((x) => `- ${x.text} — ${x.source}`) : [EMPTY[kind]]),
          ...(of.length > shown ? [`- and ${of.length - shown} more, in insights.json`] : []),
          "",
        ];
      }),
    ];
  });
  return ["# Insights", "", "Every line names its source (`repo:path:line` or a commit). People are counted, never named.", "", ...sections].join("\n");
}

/** Pure: a few lines on what the insights hold, for `jig context show`. */
export function insightsSummary(all: RepoInsights[]): string {
  return all
    .map((i) => {
      const hot = i.hotspots[0];
      return `${i.id}: ${i.markers.length} marker comments, ${i.hotspots.length} hotspots${hot ? ` (top: ${hot.path})` : ""}, ${i.cochange.length} co-change pairs, ${i.fixes.reverts.length} reverts, ${i.stale.length} stale docs${i.reviews ? `, ${i.reviews.length} review comments` : ""}`;
    })
    .join("\n");
}

const keyOf = (i: RepoInsights) => new Map(itemsOf(i).map((x) => [`${x.kind} ${x.source} ${x.text}`, x]));

/** Pure: what changed in the insights of a repo between two scans: items new, and items gone, per kind. */
export function insightsDiff(before: RepoInsights | undefined, after: RepoInsights): string[] {
  const a = before ? keyOf(before) : new Map();
  const b = keyOf(after);
  const added = [...b.keys()].filter((k) => !a.has(k));
  const gone = [...a.keys()].filter((k) => !b.has(k));
  const kinds = (keys: string[]) => Object.entries(keys.reduce<Record<string, number>>((m, k) => ({ ...m, [k.split(" ")[0]]: (m[k.split(" ")[0]] ?? 0) + 1 }), {})).map(([k, n]) => `${n} ${k}`).join(", ");
  return [...(added.length ? [`${after.id}: new insights: ${kinds(added)}`] : []), ...(gone.length ? [`${after.id}: insights gone: ${kinds(gone)}`] : [])];
}

/** Pure: what changed in the map of a repo: the commit, and the commands and manifests that came or went. */
export function mapDiff(before: RepoMap | undefined, after: RepoMap): string[] {
  if (!before) return [`${after.id}: added at ${after.commit.slice(0, 10)}`];
  const set = (r: RepoMap) => new Set([...r.commands.map((c) => `command ${c.run}`), ...r.manifests.map((m) => `manifest ${m.file}`), ...r.docs.map((d) => `doc ${d}`)]);
  const [x, y] = [set(before), set(after)];
  const added = [...y].filter((k) => !x.has(k));
  const gone = [...x].filter((k) => !y.has(k));
  return [
    `${after.id}: ${before.commit.slice(0, 10)} → ${after.commit.slice(0, 10)}`,
    ...(added.length ? [`${after.id}: map gained ${added.slice(0, 8).join(", ")}${added.length > 8 ? `, and ${added.length - 8} more` : ""}`] : []),
    ...(gone.length ? [`${after.id}: map lost ${gone.slice(0, 8).join(", ")}${gone.length > 8 ? `, and ${gone.length - 8} more` : ""}`] : []),
  ];
}
