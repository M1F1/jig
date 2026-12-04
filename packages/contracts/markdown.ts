// A renderer of a safe subset of markdown (docs/specs/ui-context.md, section 4): headings, paragraphs,
// lists, emphasis, inline and fenced code, links, tables and citations. It makes a tree of known tags and
// text, never HTML, so that nothing of a page can become markup. Pure.
import { type DrawGraph, flowchartGraph } from "./flows-layout.ts";
import { cutFront } from "./wiki-fresh.ts";

export const TAGS = ["h1", "h2", "h3", "h4", "h5", "h6", "p", "ul", "ol", "li", "em", "strong", "code", "pre", "a", "table", "thead", "tbody", "tr", "th", "td", "cite", "figure"] as const;
export type Tag = (typeof TAGS)[number];
/** `href`: an http(s) link that leaves the UI. `page`: a link to a page of the wiki. `cite`: `repo:path:line`. `graph`: a flowchart to draw. */
export type El = { tag: Tag; kids: MdNode[]; href?: string; page?: string; cite?: string; graph?: DrawGraph };
export type MdNode = string | El;

const el = (tag: Tag, kids: MdNode[], more: Partial<El> = {}): El => ({ tag, kids, ...more });

/** Pure: a link's path from wiki/, as seen from `page`; nothing when it leaves the wiki. */
function wikiTarget(page: string, href: string): string | undefined {
  const file = href.split("#")[0];
  if (!file.endsWith(".md") || file.startsWith("/")) return undefined;
  const out: string[] = page.split("/").slice(0, -1);
  for (const part of file.split("/")) {
    if (part === "..") {
      if (!out.length) return undefined;
      out.pop();
    } else if (part !== "." && part) out.push(part);
  }
  return out.join("/");
}

function linkOf(page: string, label: MdNode[], href: string): MdNode[] {
  if (/^https?:\/\//i.test(href)) return [el("a", label, { href })];
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return label; // javascript:, data:, file:, ...: only the words
  const target = wikiTarget(page, href);
  return target ? [el("a", label, { page: target })] : label;
}

const INLINE = /(`+)([\s\S]*?[^`])\1(?!`)|\[([a-z][a-z0-9_-]*(?::[^\]\s]+?:\d+(?:-\d+)?|@[0-9a-f]{7,40}))\](?!\()|\[((?:[^[\]]|\[[^\]]*\])*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)|\*\*(?=\S)([\s\S]*?\S)\*\*|\*(?=[^\s*])([^*]*[^\s*])\*|(?<![A-Za-z0-9])_(?=[^\s_])([^_]*[^\s_])_(?![A-Za-z0-9])/;

function inline(page: string, text: string, depth = 0): MdNode[] {
  const out: MdNode[] = [];
  let rest = text;
  while (rest) {
    const m = depth < 6 ? INLINE.exec(rest) : null;
    if (!m) break;
    if (m.index) out.push(rest.slice(0, m.index));
    const [all, , code, cite, label, href, strong, star, under] = m;
    if (code !== undefined) out.push(el("code", [code]));
    else if (cite !== undefined) out.push(el("cite", [`[${cite}]`], { cite }));
    else if (href !== undefined) out.push(...linkOf(page, inline(page, label, depth + 1), href));
    else if (strong !== undefined) out.push(el("strong", inline(page, strong, depth + 1)));
    else out.push(el("em", inline(page, star ?? under, depth + 1)));
    rest = rest.slice(m.index + all.length);
  }
  if (rest) out.push(rest);
  return out;
}

const FENCE = /^\s*(```+|~~~+)\s*([\w-]*)\s*$/;
const HEADING = /^(#{1,6})\s+(.*)$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const RULE_ROW = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const cells = (line: string) => line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));

type Item = { indent: number; ordered: boolean; text: string };

/** Pure: list items, nested by their indent. */
function list(page: string, items: Item[]): El {
  const base = items[0].indent;
  const groups: { text: string; under: Item[] }[] = [];
  for (const i of items) {
    if (i.indent <= base || !groups.length) groups.push({ text: i.text, under: [] });
    else groups[groups.length - 1].under.push(i);
  }
  return el(items[0].ordered ? "ol" : "ul", groups.map((g) => el("li", [...inline(page, g.text), ...(g.under.length ? [list(page, g.under)] : [])])));
}

function fenced(lang: string, text: string): El {
  const graph = lang === "mermaid" ? flowchartGraph(text) : undefined;
  return graph?.nodes.length ? el("figure", [], { graph }) : el("pre", [el("code", [text])]);
}

/** Pure: a page's markdown (its front matter left out) → the tree to show. `page` is its path from wiki/, for relative links. */
export function renderMarkdown(text: string, page = "index.md"): MdNode[] {
  const lines = cutFront(text).body.replace(/\r\n?/g, "\n").split("\n");
  const out: MdNode[] = [];
  const isTable = (i: number) => lines[i].includes("|") && i + 1 < lines.length && lines[i + 1].includes("-") && RULE_ROW.test(lines[i + 1]);
  const starts = (i: number) => FENCE.test(lines[i]) || HEADING.test(lines[i]) || ITEM.test(lines[i]) || isTable(i);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = FENCE.exec(line);
    const heading = HEADING.exec(line);
    if (!line.trim()) i++;
    else if (fence) {
      const body: string[] = [];
      for (i++; i < lines.length && !(lines[i].trim().startsWith(fence[1]) && /^(`+|~+)$/.test(lines[i].trim())); i++) body.push(lines[i]);
      i++;
      out.push(fenced(fence[2], body.join("\n")));
    } else if (heading) {
      out.push(el(`h${heading[1].length}` as Tag, inline(page, heading[2].trim())));
      i++;
    } else if (isTable(i)) {
      const row = (l: string, tag: "th" | "td") => el("tr", cells(l).map((c) => el(tag, inline(page, c))));
      const head = row(line, "th");
      const body: El[] = [];
      for (i += 2; i < lines.length && lines[i].includes("|"); i++) body.push(row(lines[i], "td"));
      out.push(el("table", [el("thead", [head]), el("tbody", body)]));
    } else if (ITEM.test(line)) {
      const items: Item[] = [];
      for (; i < lines.length; i++) {
        const m = ITEM.exec(lines[i]);
        if (m) items.push({ indent: m[1].length, ordered: /\d/.test(m[2]), text: m[3] });
        else if (/^\s+\S/.test(lines[i]) && items.length && !FENCE.test(lines[i])) items[items.length - 1].text += ` ${lines[i].trim()}`;
        else break;
      }
      out.push(list(page, items));
    } else {
      const para = [line.trim()];
      for (i++; i < lines.length && lines[i].trim() && !starts(i); i++) para.push(lines[i].trim());
      out.push(el("p", inline(page, para.join(" "))));
    }
  }
  return out;
}
