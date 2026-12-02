// Marker comments (NOTE, HACK, FIXME, ...): the comments of a source file that carry tribal knowledge
// (docs/specs/context.md, section 3). A small lexer per comment syntax, so that a marker inside a string is not found. Pure.

export type Syntax = { line: string[]; block: [string, string][]; quotes: string[]; triple: boolean; hashAfterSpace: boolean };

const HASH: Syntax = { line: ["#"], block: [], quotes: ['"', "'"], triple: false, hashAfterSpace: true };
const SLASH: Syntax = { line: ["//"], block: [["/*", "*/"]], quotes: ['"', "'", "`"], triple: false, hashAfterSpace: false };

const BY_EXT: Record<string, Syntax> = {
  py: { ...HASH, triple: true },
  rb: HASH, sh: HASH, bash: HASH, zsh: HASH, yml: HASH, yaml: HASH, toml: HASH, mk: HASH, r: HASH, pl: HASH, ex: HASH, exs: HASH, cfg: HASH, ini: HASH,
  ts: SLASH, tsx: SLASH, js: SLASH, jsx: SLASH, mjs: SLASH, cjs: SLASH, java: SLASH, kt: SLASH, swift: SLASH, scala: SLASH, cs: SLASH, dart: SLASH, php: SLASH, css: { ...SLASH, line: [] }, scss: SLASH,
  go: { ...SLASH, quotes: ['"', "`"] }, rs: { ...SLASH, quotes: ['"'] }, c: { ...SLASH, quotes: ['"'] }, h: { ...SLASH, quotes: ['"'] }, cc: { ...SLASH, quotes: ['"'] }, cpp: { ...SLASH, quotes: ['"'] }, hpp: { ...SLASH, quotes: ['"'] },
  sql: { line: ["--"], block: [["/*", "*/"]], quotes: ["'"], triple: false, hashAfterSpace: false },
  lua: { line: ["--"], block: [["--[[", "]]"]], quotes: ['"', "'"], triple: false, hashAfterSpace: false },
};
const BY_NAME: Record<string, Syntax> = { Makefile: HASH, makefile: HASH, justfile: HASH, Dockerfile: HASH };

/** Pure: the comment syntax of a path, from its extension or name; none for other files. */
export const syntaxOf = (path: string): Syntax | undefined => {
  const base = path.split("/").pop() ?? path;
  return BY_NAME[base] ?? (base.includes(".") ? BY_EXT[base.split(".").pop()!.toLowerCase()] : undefined);
};

/** One comment, one line of it: the line number (1-based) and the text without its opening. */
export type Comment = { line: number; text: string; doc?: number /* a line of a Python docstring: which one */ };

/** Pure: the comments of a text, split into lines, and the lines of Python docstrings. Other strings are skipped; `$#` and `${#x}` of shell are no comment. */
export function commentsOf(text: string, s: Syntax): Comment[] {
  const out: Comment[] = [];
  let i = 0;
  let line = 1;
  let code = ""; // the last character of code seen, comments aside
  let before = ""; // the same, as the current line began
  let docs = 0;
  while (i < text.length) {
    const rest = text.slice(i, i + 3);
    const ch = text[i];
    if (ch === "\n") {
      line++;
      i++;
      before = code;
      continue;
    }
    const block = s.block.find(([open]) => text.startsWith(open, i));
    if (block && !s.line.some((l) => text.startsWith(l, i) && l.length > block[0].length)) {
      const end = text.indexOf(block[1], i + block[0].length);
      const body = text.slice(i + block[0].length, end === -1 ? text.length : end);
      body.split("\n").forEach((t, k) => out.push({ line: line + k, text: t }));
      line += body.split("\n").length - 1;
      i = end === -1 ? text.length : end + block[1].length;
      continue;
    }
    const lc = s.line.find((l) => text.startsWith(l, i));
    if (lc && (!s.hashAfterSpace || i === 0 || /[\s;]/.test(text[i - 1]))) {
      const end = text.indexOf("\n", i);
      out.push({ line, text: text.slice(i + lc.length, end === -1 ? text.length : end) });
      i = end === -1 ? text.length : end;
      continue;
    }
    const q = s.quotes.find((c) => text[i] === c);
    if (q) {
      const triple = s.triple && (rest === `${q}${q}${q}`);
      const close = triple ? rest : q;
      // a docstring: a triple quote that starts its line, opening the module or a block
      const opens = triple && (before === "" || before === ":") && /^[ \t]*[rRuU]?$/.test(text.slice(text.lastIndexOf("\n", i) + 1, i));
      const start = line;
      let j = i + close.length;
      while (j < text.length && !text.startsWith(close, j)) {
        if (text[j] === "\\") j++;
        else if (text[j] === "\n") {
          line++;
          if (!triple && q !== "`") break; // an unterminated quote ends at the line: an apostrophe in prose or a lifetime
        }
        j++;
      }
      if (opens) {
        docs++;
        text.slice(i + close.length, j).split("\n").forEach((t, k) => out.push({ line: start + k, text: t, doc: docs }));
      }
      code = q;
      i = j + close.length;
      continue;
    }
    if (!/\s/.test(ch)) code = ch;
    i++;
  }
  return out;
}

export const MARKERS = ["NOTE", "HACK", "FIXME", "TODO", "XXX", "WARNING", "IMPORTANT", "WHY", "SAFETY", "INVARIANT"] as const;
export type Marker = { line: number; tag: string; text: string };

// a tag word that opens the text; an `(name)` and a `:` may follow
const TAG = new RegExp(`^(${MARKERS.join("|")})(?![\\w'-])`);
const DONT = /^(Do not|Don['’]t|Never|Must not|DO NOT|DON['’]T|NEVER|MUST NOT)(?![\w-])/;

const strip = (text: string) => text.replace(/^[\s*/#!:;.,|>=~–—-]+/, "").replace(/\s+$/, "");

/** The paragraphs of the docstrings: the runs of non-blank lines of each. */
const paragraphs = (lines: Comment[]): Comment[][] =>
  lines.reduce<Comment[][]>((all, c, i) => {
    if (!c.text.trim()) return all;
    const prev = lines[i - 1];
    if (prev && prev.doc === c.doc && prev.text.trim()) all[all.length - 1].push(c);
    else all.push([c]);
    return all;
  }, []);

/**
 * Pure: the marker comments of a file: those that start with a tag word, and those that start with a "do not" warning
 * (tag `DONT`). A docstring paragraph counts only when it starts with a tag word.
 */
export function markersOf(path: string, text: string): Marker[] {
  const s = syntaxOf(path);
  if (!s) return [];
  const comments = commentsOf(text, s);
  const marker = (line: number, body: string, tag: string | undefined): Marker[] => (tag ? [{ line, tag, text: body.slice(0, 300) }] : []);
  const plain = comments.filter((c) => c.doc === undefined).flatMap((c) => {
    const body = strip(c.text);
    return marker(c.line, body, TAG.exec(body)?.[1] ?? (DONT.test(body) ? "DONT" : undefined));
  });
  const inDocstrings = paragraphs(comments.filter((c) => c.doc !== undefined)).flatMap((p) => {
    const body = strip(p.map((c) => c.text.trim()).join(" "));
    return marker(p[0].line, body, TAG.exec(body)?.[1]);
  });
  return [...plain, ...inDocstrings].sort((a, b) => a.line - b.line);
}
