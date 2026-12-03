// A light parser for the subset of Mermaid that jig draws and asks agents to write (docs/specs/context-flows.md):
// sequence diagrams (participants, messages, notes, alt/opt/loop blocks) and flowcharts (nodes, edges, subgraphs).
// It finds what Mermaid would refuse and the statements that need a citation. Pure.

export type Statement = { line: number /* in the block, from 1 */; text: string; cite?: string /* the `%%` comment line right after it */ };
export type Parsed = { kind: "sequence" | "flowchart" | "unknown"; statements: Statement[]; problems: { line: number; message: string }[] };

/** Pure: a label made safe for a quoted Mermaid label. */
export const esc = (s: string) =>
  s.replace(/#/g, "#35;").replace(/"/g, "#quot;").replace(/</g, "#lt;").replace(/>/g, "#gt;").replace(/\|/g, "#124;").replace(/[\r\n]+/g, " ");

/** Pure: the fenced ```mermaid blocks of a markdown text: where the first line of each is (from 1), and its text. */
export function mermaidBlocks(text: string): { start: number; text: string }[] {
  const lines = text.split("\n");
  const blocks: { start: number; text: string }[] = [];
  let open: { fence: string; start: number; body: string[] } | undefined;
  lines.forEach((line, i) => {
    if (open) {
      if (new RegExp(`^\\s*${open.fence}\\s*$`).test(line)) {
        blocks.push({ start: open.start, text: open.body.join("\n") });
        open = undefined;
      } else open.body.push(line);
      return;
    }
    const m = /^\s*(```+|~~~+)\s*mermaid\s*$/.exec(line);
    if (m) open = { fence: m[1], start: i + 2, body: [] };
  });
  return blocks;
}

const ARROW = String.raw`(?:-->>|->>|-->|->|--x|-x|--\)|-\))`;
const MESSAGE = new RegExp(String.raw`^([\w.-]+)\s*(${ARROW})\s*[+-]?([\w.-]+)\s*:\s*(\S.*)$`);
const NOTE = /^note\s+(?:left of|right of|over)\s+[\w.-]+(?:\s*,\s*[\w.-]+)?\s*:\s*\S.*$/i;
const OPENERS = /^(alt|opt|loop|par|critical|break|rect)\b/i;
const MIDDLE = /^(else|and|option)\b/i;
const SEQ_OTHER = /^(participant|actor)\s+[\w.-]+(\s+as\s+.+)?$|^(activate|deactivate)\s+[\w.-]+$|^autonumber\b.*$|^title\b.*$|^box\b.*$/i;

const cited = (lines: string[], i: number): string | undefined => {
  const next = lines[i + 1]?.trim();
  return next !== undefined && /^%%/.test(next) ? next.replace(/^%%\s*/, "") : undefined;
};

function parseSequence(lines: string[], first: number): Parsed {
  const out: Parsed = { kind: "sequence", statements: [], problems: [] };
  const depth: number[] = [];
  lines.forEach((raw, i) => {
    if (i <= first) return;
    const line = raw.trim();
    if (!line || line.startsWith("%%")) return;
    const bad = (message: string) => out.problems.push({ line: i + 1, message });
    const m = MESSAGE.exec(line);
    if (m) return void out.statements.push({ line: i + 1, text: m[4].trim(), cite: cited(lines, i) });
    if (NOTE.test(line) || SEQ_OTHER.test(line)) return;
    if (OPENERS.test(line)) return void depth.push(i + 1);
    if (MIDDLE.test(line)) return depth.length ? undefined : bad(`"${line.split(/\s/)[0]}" outside a block`);
    if (/^end$/i.test(line)) return depth.length ? void depth.pop() : bad('"end" without a block');
    bad(`cannot parse "${line.slice(0, 60)}"`);
  });
  depth.forEach((at) => out.problems.push({ line: at, message: "block is never closed with end" }));
  return out;
}

const ID = String.raw`[A-Za-z_][\w-]*`;
const SHAPE = String.raw`(?:(?:\[\(|\(\[|\[\[|\(\(|\{\{|\[|\(|\{|>)"[^"]*"(?:\)\]|\]\)|\]\]|\)\)|\}\}|\]|\)|\})|\[\[[^\]]*\]\]|\(\([^)]*\)\)|\(\[[^\]]*\]\)|\[\([^)]*\)\]|\{\{[^}]*\}\}|\[[^\]]*\]|\([^)]*\)|\{[^}]*\}|>[^\]]*\])`;
const NODE = new RegExp(`^(${ID})(${SHAPE})?`);
const LINKS = [/^(?:<-->|-->|---|-\.->|-\.-|==>|===|--[xo]|<-\.->)(\|[^|]*\|)?/, /^--\s+[^>\s-][^>]*?\s+(?:-->|---)/, /^-\.\s+[^.\s][^.]*?\s+\.->/, /^==\s+\S.*?\s+==>/];

/** Pure: one flowchart statement → its links' count, or what is wrong. */
function flowStatement(s: string): { edges: number } | { problem: string } {
  const node = (rest: string): { rest: string; count: number } | undefined => {
    let at = rest.trim();
    let count = 0;
    for (;;) {
      const m = NODE.exec(at);
      if (!m) return undefined;
      count++;
      at = at.slice(m[0].length).trim();
      if (!at.startsWith("&")) return { rest: at, count };
      at = at.slice(1).trim();
    }
  };
  let cur = node(s);
  if (!cur) return { problem: `cannot parse "${s.slice(0, 60)}"` };
  let edges = 0;
  while (cur.rest) {
    const link = LINKS.map((re) => re.exec(cur!.rest)).find(Boolean);
    if (!link) return { problem: `cannot parse "${cur.rest.slice(0, 60)}"` };
    const next = node(cur.rest.slice(link[0].length));
    if (!next) return { problem: `a link without a node after it: "${s.slice(0, 60)}"` };
    edges += cur.count * next.count;
    cur = next;
  }
  return { edges };
}

function parseFlowchart(lines: string[], first: number): Parsed {
  const out: Parsed = { kind: "flowchart", statements: [], problems: [] };
  const open: number[] = [];
  lines.forEach((raw, i) => {
    if (i <= first) return;
    const line = raw.trim().replace(/;$/, "");
    if (!line || line.startsWith("%%")) return;
    if (/^subgraph\b/.test(line)) return void open.push(i + 1);
    if (line === "end") return open.length ? void open.pop() : void out.problems.push({ line: i + 1, message: '"end" without a subgraph' });
    if (/^(direction|classDef|class|style|linkStyle|click)\b/.test(line)) return;
    const r = flowStatement(line);
    if ("problem" in r) return void out.problems.push({ line: i + 1, message: r.problem });
    // each link of the statement is one edge that needs a citation: they share the line's comment
    for (let k = 0; k < r.edges; k++) out.statements.push({ line: i + 1, text: line, cite: cited(lines, i) });
  });
  open.forEach((at) => out.problems.push({ line: at, message: "subgraph is never closed with end" }));
  return out;
}

/** Pure: a Mermaid block → what it draws, and what Mermaid would refuse. Only the diagram types above are known. */
export function parseMermaid(text: string): Parsed {
  const lines = text.split("\n");
  const first = lines.findIndex((l) => l.trim() && !l.trim().startsWith("%%"));
  if (first < 0) return { kind: "unknown", statements: [], problems: [{ line: 1, message: "the diagram is empty" }] };
  const head = lines[first].trim();
  if (/^sequenceDiagram$/.test(head)) return parseSequence(lines, first);
  if (/^(flowchart|graph)(\s+(TB|TD|BT|LR|RL))?$/.test(head)) return parseFlowchart(lines, first);
  return { kind: "unknown", statements: [], problems: [{ line: first + 1, message: `unknown diagram type "${head.slice(0, 30)}": use sequenceDiagram or flowchart` }] };
}
