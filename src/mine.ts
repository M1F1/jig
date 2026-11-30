// `jig bench mine`: benchmark tasks from a repo's history (docs/specs/mine.md). Which commits make a
// task, the task's text, its id, the split and the generated files are pure functions of data parsed
// from git; bench-mine.ts runs git and the validation. The interface section of a task text
// (docs/specs/mine-interface.md) is read from file contents with a small scanner.
import { posix } from "node:path";
import { stringify } from "yaml";
import { isTestFile } from "../plugins/overlay-test/overlay.ts";
import { canonical, sha } from "./util.ts";

export const DEFAULT_SRC_GLOBS = ["src/**"];
export const DEFAULT_TEST_GLOBS = ["test/**", "tests/**", "**/*.test.*", "**/test_*.py"];
export const DEFAULT_TEST_CMD = ["bun", "test", "--reporter=junit", "--reporter-outfile={out}/junit.xml", "{files}"];
export const DEFAULT_MAX_TASKS = 30;
export const MAX_LINES = 600;
export const MAX_TEST_LINES = 300;
export const MIN_TEXT = 40;
export const MAX_ID = 48;

export const TASK_SOURCES = ["auto", "message", "spec", "run"] as const;
export type TaskSource = (typeof TASK_SOURCES)[number];

/** Whether a mined task's text ends with the interface its tests use. */
export const INTERFACE_MODES = ["auto", "none"] as const;
export type InterfaceMode = (typeof INTERFACE_MODES)[number];

// ---------- git log ----------

export type FileStat = { path: string; added: number; deleted: number };
export type Commit = { sha: string; parents: string[]; subject: string; body: string; files: FileStat[] };

/** The `git log` arguments whose output `parseLog` reads; a merge lists its diff to its first parent. */
export const LOG_ARGS = ["log", "--date-order", "--numstat", "-z", "--no-renames", "--diff-merges=first-parent", "--format=%x01%H%x02%P%x02%s%x02%b%x02"];

/** Pure: the commits of that output, in its order. A binary file counts no lines. */
export function parseLog(out: string): Commit[] {
  return out.split("\x01").flatMap((chunk) => {
    const [id, parents, subject, body, ...rest] = chunk.split("\x02");
    if (body === undefined) return [];
    const files = rest.join("\x02").split("\0").flatMap((entry) => {
      const m = /^\n*(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entry);
      return m ? [{ path: m[3], added: Number(m[1]) || 0, deleted: Number(m[2]) || 0 }] : [];
    });
    return [{ sha: id, parents: parents.split(" ").filter(Boolean), subject, body: body.trim(), files }];
  });
}

// ---------- which commits ----------

/** Pure: `**` spans directories (`**\/` also none), `*` and `?` stay inside one name. */
export const pathGlob = (glob: string) =>
  new RegExp(
    `^${glob
      .split(/(\*\*\/|\*\*|\*|\?)/)
      .map((p) => (p === "**/" ? "(?:.*/)?" : p === "**" ? ".*" : p === "*" ? "[^/]*" : p === "?" ? "[^/]" : p.replace(/[.+^${}()|[\]\\]/g, "\\$&")))
      .join("")}$`,
  );

const matcher = (globs: string[]) => {
  const res = globs.map(pathGlob);
  return (path: string) => res.some((r) => r.test(path));
};

export type Globs = { src: string[]; test: string[] };
export type Selection = { ok: true; tests: string[]; others: string[] } | { ok: false; reason: string };

const lines = (files: FileStat[]) => files.reduce((n, f) => n + f.added + f.deleted, 0);
const skip = (reason: string) => ({ ok: false as const, reason });

/**
 * Pure: whether a commit's shape makes a task (rules 1 and 2): its test files, and every other file
 * (the solution). A file matching the test globs is a test, even under the source globs.
 */
export function selectCommit(c: Pick<Commit, "parents" | "files">, globs: Globs): Selection {
  if (c.parents.length > 1) return skip("a merge commit");
  if (!c.parents.length) return skip("no parent commit");
  const isTest = matcher(globs.test);
  const isSrc = matcher(globs.src);
  const tests = c.files.filter((f) => isTest(f.path));
  const others = c.files.filter((f) => !isTest(f.path));
  if (!others.some((f) => isSrc(f.path))) return skip("no source change");
  if (!tests.length) return skip("no test change");
  const all = lines(c.files);
  if (all > MAX_LINES) return skip(`too large (${all} changed lines, at most ${MAX_LINES})`);
  const tested = lines(tests);
  if (tested > MAX_TEST_LINES) return skip(`tests too large (${tested} changed lines, at most ${MAX_TEST_LINES})`);
  return { ok: true, tests: tests.map((f) => f.path), others: others.map((f) => f.path) };
}

/** Pure: why the test command cannot take these test files, if it cannot. */
export const noRunnableTest = (cmd: string[], tests: string[]) =>
  cmd.some((a) => a.includes("{files}")) && !tests.some(isTestFile) ? "no runnable test file among the changed tests" : undefined;

/**
 * Pure: for every commit that a merge brought in, that merge: the oldest one that reaches it through
 * a parent other than its first. `commits` are newest first.
 */
export function mergesOf(commits: Pick<Commit, "sha" | "parents">[]): Map<string, string> {
  const parents = new Map(commits.map((c) => [c.sha, c.parents]));
  const reach = (from: string[], stop: (id: string) => boolean) => {
    const seen = new Set<string>();
    const todo = [...from];
    for (let id = todo.pop(); id !== undefined; id = todo.pop()) {
      const up = parents.get(id);
      if (!up || seen.has(id) || stop(id)) continue;
      seen.add(id);
      todo.push(...up);
    }
    return seen;
  };
  return [...commits].reverse().filter((c) => c.parents.length > 1).reduce((found, merge) => {
    const mainline = reach(merge.parents.slice(0, 1), () => false);
    reach(merge.parents.slice(1), (id) => mainline.has(id) || found.has(id)).forEach((id) => found.set(id, merge.sha));
    return found;
  }, new Map<string, string>());
}

// ---------- the task text ----------

/** Pure: the spec files a commit adds or changes, the one with the most added lines first. */
export const specPaths = (files: FileStat[]) =>
  files
    .filter((f) => f.path.startsWith("docs/specs/"))
    .sort((a, b) => b.added - a.added || a.path.localeCompare(b.path))
    .map((f) => f.path);

/** Pure: the run named by the subject of a commit jig made. */
export const runOf = (subject: string) => /^jig: implement \((r[a-z0-9]+)\)$/.exec(subject)?.[1];

const KNOWN_TRAILER = /^(co-authored-by|co-developed-by|signed-off-by|reviewed-by|acked-by|tested-by|reported-by|suggested-by|helped-by|change-id|claude-session|reviewed-on|pr-url):\s/i;
const TRAILER = /^[A-Za-z][A-Za-z0-9-]*:\s+\S/;
const GENERATED = /^(🤖\s*)?Generated with \[/;

/** Pure: without trailers: the known ones anywhere, and a last paragraph that is a trailer block. */
function withoutTrailers(text: string): string {
  const paragraphs = text.split(/\n\s*\n/);
  const last = paragraphs.at(-1)!.split("\n").filter((l) => l.trim());
  // a block has a hyphenated key ("Reviewed-by"): "Note: ..." alone is ordinary text
  const block = paragraphs.length > 1 && last.every((l) => TRAILER.test(l)) && last.some((l) => /^[A-Za-z0-9]+-[A-Za-z0-9-]*:/.test(l));
  return (block ? paragraphs.slice(0, -1) : paragraphs)
    .join("\n\n")
    .split("\n")
    .filter((l) => !KNOWN_TRAILER.test(l) && !GENERATED.test(l))
    .join("\n");
}

/** Pure: without diffs: fenced diff blocks, file and hunk headers, and the lines of a hunk. */
function withoutDiffs(text: string): string {
  type State = { kept: string[]; hunk: boolean; fence: boolean };
  return text.split("\n").reduce<State>(
    (s, line) => {
      if (s.fence) return { ...s, fence: !/^\s*```\s*$/.test(line) };
      if (/^\s*```(diff|patch)\b/.test(line)) return { ...s, fence: true, hunk: false };
      if (line.startsWith("@@")) return { ...s, hunk: true };
      if (/^(\+\+\+|---|diff --git |index [0-9a-f]+\.\.[0-9a-f]+)/.test(line)) return s;
      if (s.hunk && /^[+\- ]/.test(line)) return s;
      s.kept.push(line);
      return { ...s, hunk: false };
    },
    { kept: [], hunk: false, fence: false },
  ).kept.join("\n");
}

/** Pure: a spec without what its implementer wrote into it: the status, and where the build differs. */
function withoutOutcome(spec: string): string {
  type State = { kept: string[]; dropping: boolean };
  return spec.split("\n").reduce<State>(
    (s, line) => {
      if (/^(Where the build differs|#+\s*Deviations\b)/i.test(line)) return { ...s, dropping: true };
      if (s.dropping && !line.startsWith("#")) return s;
      if (!/^Status:/.test(line)) s.kept.push(line);
      return { ...s, dropping: false };
    },
    { kept: [], dropping: false },
  ).kept.join("\n");
}

export type Source = Exclude<TaskSource, "auto">;

/** Pure: a task text that does not give away more of the solution than its author had. */
export function cleanText(text: string, source: Source): string {
  const unix = text.replaceAll("\r\n", "\n");
  const own = source === "spec" ? withoutOutcome(unix) : unix;
  return withoutTrailers(withoutDiffs(own).trim()).replace(/\n{3,}/g, "\n\n").trim();
}

/** Pure: the commit message as a task text. */
export const messageText = (c: Pick<Commit, "subject" | "body">) => (c.body ? `${c.subject}\n\n${c.body}` : c.subject);

export type TaskTextChoice = { ok: true; source: Source; text: string } | { ok: false; reason: string };

/**
 * Pure: the task text from the raw texts a commit has. `auto` takes the first of run, spec and
 * message that is long enough once cleaned.
 */
export function chooseText(from: TaskSource, raw: Partial<Record<Source, string>>): TaskTextChoice {
  const order: Source[] = from === "auto" ? ["run", "spec", "message"] : [from];
  const found = order.flatMap((source) => {
    const text = raw[source];
    return text === undefined ? [] : [{ source, text: cleanText(text, source) }];
  });
  const long = found.find((f) => f.text.length >= MIN_TEXT);
  if (long) return { ok: true, ...long };
  return skip(found.length ? `task text shorter than ${MIN_TEXT} characters` : `no task text from ${from}`);
}

// ---------- the interface: a scanner ----------

// comments, strings, a template's start, regex literals, and braces (which end a template's `${`)
const TOKEN = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`|\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/|[{}]/g;
const TEMPLATE_PART = /(?:\\[\s\S]|\$(?!\{)|[^`\\$])*(?:`|\$\{)?/y;
// after one of these a "/" starts a regex literal, not a division (nor a closing JSX tag)
const BEFORE_REGEX = /(?:^|=>|[(,=:[!&|?{};+\-*%~^}]|\b(?:return|typeof|case|in|of|delete|void|throw|new|else|yield|await))\s*$/;

const blank = (s: string) => s.replace(/[^\n]/g, " ");

export type Masked = { bare: string; code: string };

/**
 * Pure: two copies of a source, position for position: `bare` without comments, `code` also without
 * what strings, templates and regex literals hold, so brackets and keywords in it are real ones.
 */
export function mask(src: string): Masked {
  let bare = "";
  let code = "";
  let at = 0;
  const templates: boolean[] = []; // per open brace: whether it is a template's `${`
  const keep = (to: number, inCode = src.slice(at, to), inBare = src.slice(at, to)) => {
    code += inCode;
    bare += inBare;
    at = to;
  };
  const template = () => {
    TEMPLATE_PART.lastIndex = at;
    const part = TEMPLATE_PART.exec(src)![0];
    const end = part.endsWith("${") ? "${" : part.endsWith("`") ? "`" : "";
    if (end === "${") templates.push(true);
    keep(at + part.length, blank(part.slice(0, part.length - end.length)) + end);
  };
  const token = new RegExp(TOKEN);
  for (let m = token.exec(src); m; m = token.exec(src)) {
    const t = m[0];
    keep(m.index);
    const end = m.index + t.length;
    if (t.startsWith("//") || t.startsWith("/*")) keep(end, blank(t), blank(t));
    else if (t === "`") {
      keep(end);
      template();
    } else if (t === "{") {
      templates.push(false);
      keep(end);
    } else if (t === "}") {
      keep(end);
      if (templates.pop()) template();
    } else if (t.startsWith("/") && !BEFORE_REGEX.test(code.slice(-40))) keep(m.index + 1);
    else keep(end, t[0] + blank(t.slice(1, -1)) + t.slice(-1));
    token.lastIndex = at;
  }
  keep(src.length);
  return { bare, code };
}

/** Pure: whether a position of masked code is outside every brace. */
function topLevel(code: string): (index: number) => boolean {
  let depth = 0;
  const depths = Array.from({ length: code.length }, (_, i) => {
    if (code[i] === "}") depth--;
    return code[i] === "{" ? depth++ : depth;
  });
  return (i) => depths[i] === 0;
}

/**
 * Pure: the first position from `from` where `stop` holds outside every bracket, `<>` included (this
 * reads declarations and types, not comparisons); else where an enclosing bracket closes, or the end.
 */
function scan(code: string, from: number, stop: (i: number) => boolean): number {
  let depth = 0;
  for (let i = from; i < code.length; i++) {
    if (depth === 0 && stop(i)) return i;
    if ("([{<".includes(code[i])) depth++;
    else if (")]}>".includes(code[i]) && !(code[i] === ">" && code[i - 1] === "=")) {
      if (depth === 0) return i;
      depth--;
    }
  }
  return code.length;
}

const OPEN_END = /(?:=>|[=|&(,:?<+\-.]|\b(?:extends|keyof|typeof|is))$/;
const OPEN_START = /^(?:=>|[|&?:.=)>\]{]|extends\b)/;

/** Pure: whether the line break at `i` ends the statement that started at `from`. */
const endsLine = (code: string, from: number, i: number) => {
  if (code[i] !== "\n") return false;
  const before = code.slice(from, i).trimEnd();
  return before !== "" && !OPEN_END.test(before) && !OPEN_START.test(code.slice(i).trimStart());
};

// ---------- the interface: imports ----------

const SOURCE_FILE = /\.(ts|tsx|js|mjs)$/;
const IDENT = "[A-Za-z_$][\\w$]*";
const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const staticImports = /(?<![\w$.])import\s+(?:type\s+(?!from\b))?([\w$*{][^'"();=]*?)\s*\bfrom\s*(['"])/g;
const dynamicImports = /\b(?:const|let|var)\s+(\{[^{}]*\}|[A-Za-z_$][\w$]*)\s*=\s*(?:await\s+import|require)\s*\(\s*(['"])/g;

/** The text of the string whose opening quote ends the match. */
const specifier = (m: Masked, match: RegExpExecArray) => {
  const quote = match.index + match[0].length - 1;
  return m.bare.slice(quote + 1, m.code.indexOf(m.code[quote], quote + 1));
};

type Binding = { name: string; as: string };

/** Pure: `a, b as c, type d` (or `a, b: c`): each name as its module knows it, and its local name. */
const bindings = (list: string): Binding[] =>
  list.split(",").flatMap((item) => {
    const [name, as = name] = item.trim().replace(/^type\s+(?!as\b)/, "").split(/\s+as\s+|\s*:\s*/);
    return new RegExp(`^${IDENT}$`).test(name) ? [{ name, as }] : [];
  });

const braced = (clause: string) => bindings(/\{([^}]*)\}/.exec(clause)?.[1] ?? "");
const defaultOf = (clause: string) => new RegExp(`^(${IDENT})\\s*(?:,|$)`).exec(clause)?.[1];
const namespaceOf = (clause: string) => new RegExp(`\\*\\s*as\\s+(${IDENT})`).exec(clause)?.[1];

export type Import = { from: string; names: string[] };

/**
 * Pure: what a file imports, by module specifier: named, default (as "default") and, for a namespace,
 * the `m.name` uses in the file. Also `const … = await import(…)` and `require(…)`.
 */
export function importsOf(source: string): Import[] {
  const m = mask(source);
  const uses = (ns: string | undefined) =>
    ns === undefined ? [] : [...m.code.matchAll(new RegExp(`(?<![\\w$]|(?<!\\.\\.)\\.)${escaped(ns)}\\s*\\??\\.\\s*(${IDENT})`, "g"))].map((u) => u[1]);
  const found = (match: RegExpExecArray, names: string[]) => ({ from: specifier(m, match), names: [...new Set(names)] });
  const statics = [...m.code.matchAll(staticImports)].map((x) =>
    found(x, [...(defaultOf(x[1]) ? ["default"] : []), ...uses(namespaceOf(x[1])), ...braced(x[1]).map((b) => b.name)]));
  // a dynamic import bound to one name is a namespace
  const dynamics = [...m.code.matchAll(dynamicImports)].map((x) => found(x, x[1].startsWith("{") ? braced(x[1]).map((b) => b.name) : uses(x[1])));
  return [...statics, ...dynamics];
}

/** The content of a repo file at one version; nothing when it has no such file. */
export type Read = (path: string) => string | undefined;

/** Pure (given `read`): the source file a relative specifier in `file` names, if it is one in the repo. */
export function resolveModule(file: string, spec: string, read: Read): string | undefined {
  if (!/^\.\.?(\/|$)/.test(spec)) return undefined;
  const path = posix.join(posix.dirname(file), spec).replace(/\/$/, "");
  if (path === ".." || path.startsWith("../")) return undefined;
  const extensions = [".ts", ".tsx", ".js", ".mjs"];
  const typed = /\.m?js$/.test(path) ? [".ts", ".tsx"].map((e) => path.replace(/\.m?js$/, e)) : [];
  const candidates = [path, ...typed, ...extensions.map((e) => path + e), ...extensions.map((e) => posix.join(path, `index${e}`))];
  return candidates.find((c) => SOURCE_FILE.test(c) && read(c) !== undefined);
}

// ---------- the interface: declarations ----------

const MAX_TYPE_LINES = 15;
const MAX_INITIALIZER = 80;
const MAX_HOPS = 3;

const DECLARATION = /(?<![\w$.])(?<!\bimport\s+)(export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(?<![\w$.])(function\b\s*\*?|const\s+enum\b|(?:const|let|var|type|interface|class|enum)\b)\s*([A-Za-z_$][\w$]*)?/g;
// before a "{" that opens a type in a function's header, not its body
const BEFORE_TYPE_BRACE = /(?:[:|&?]|=>|\b(?:is|extends|keyof|readonly))$/;

type Found = { kind: string; text: string; shown: string; body: boolean };

const oneLine = (s: string) => s.replace(/\s+/g, " ").replace(/([([]) /g, "$1").replace(/,? ([)\]])/g, "$1").trim();
const firstLine = (s: string) => s.split("\n")[0].trim().replace(/;$/, "");

/** Pure: a function's header, up to the `{` of its body. */
function functionSignature(m: Masked, start: number, after: number): Found {
  const end = scan(m.code, after, (i) =>
    m.code[i] === ";" || (m.code[i] === "{" && !BEFORE_TYPE_BRACE.test(m.code.slice(after, i).trimEnd())) || endsLine(m.code, after, i));
  const header = oneLine(m.bare.slice(start, end));
  return { kind: "function", text: header, shown: header, body: m.code[end] === "{" };
}

/** Pure: a whole `type` or `interface`; the section shows at most 15 lines of it. */
function typeSignature(m: Masked, kind: string, start: number, after: number): Found {
  const end = kind === "interface"
    ? scan(m.code, scan(m.code, after, (i) => m.code[i] === "{") + 1, () => false) + 1
    : scan(m.code, after, (i) => m.code[i] === ";" || endsLine(m.code, after, i));
  const lines = m.bare.slice(start, m.code[end] === ";" ? end + 1 : end).split("\n").map((l) => l.trimEnd()).filter(Boolean);
  const shown = lines.length > MAX_TYPE_LINES ? [...lines.slice(0, MAX_TYPE_LINES), "…"] : lines;
  return { kind, text: oneLine(lines.join("\n")), shown: shown.join("\n"), body: false };
}

/**
 * Pure: an arrow function's head, up to its top-level `=>`, so the body is not shown (a one-line
 * arrow function is its whole implementation); any other initializer as it is.
 */
export function arrowHead(line: string): string {
  const at = [...line].reduce<{ depth: number; at?: number }>((acc, c, i) => {
    if (acc.at !== undefined) return acc;
    if ("([{".includes(c)) return { depth: acc.depth + 1 };
    if (")]}".includes(c)) return { depth: acc.depth - 1 };
    return acc.depth === 0 && c === "=" && line[i + 1] === ">" ? { ...acc, at: i } : acc;
  }, { depth: 0 }).at;
  return at === undefined ? line : `${line.slice(0, at + 2)} …`;
}

/** Pure: a variable's annotation, or without one the first line of its initializer (an arrow function's head only). */
function variableSignature(m: Masked, head: string, after: number): Found {
  const next = scan(m.code, after, (i) => !/[\s!]/.test(m.code[i]));
  const typed = m.code[next] === ":";
  const from = typed ? next + 1 : next;
  const end = scan(m.code, from, (i) => (m.code[i] === "=" && m.code[i + 1] !== ">") || m.code[i] === ";" || endsLine(m.code, from, i));
  const initializer = () => arrowHead(firstLine(m.bare.slice(end + 1).trimStart())).slice(0, MAX_INITIALIZER);
  const text = typed ? `${head}: ${oneLine(m.bare.slice(from, end))}` : m.code[end] === "=" ? `${head} = ${initializer()}` : head;
  return { kind: "variable", text, shown: text, body: false };
}

/** Pure: one declaration without its body: `text` in full, to compare, and `shown` in the section. */
function signatureAt(m: Masked, match: RegExpExecArray): Found {
  const [whole, exported, keyword, name] = match;
  const after = match.index + whole.length;
  if (keyword.startsWith("function")) return functionSignature(m, match.index, after);
  if (keyword === "type" || keyword === "interface") return typeSignature(m, keyword, match.index, after);
  if (["const", "let", "var"].includes(keyword)) return variableSignature(m, `${exported ? "export " : ""}${keyword} ${name}`, after);
  const line = firstLine(m.bare.slice(match.index));
  return { kind: keyword, text: line, shown: line, body: false };
}

/** What a module exports under a name; no signature when its declaration cannot be found. */
export type Exported = { signature?: string; shown?: string };

/** Pure: declarations of one name as one signature; of overloads, those without a body. */
function joined(found: Found[]): Exported {
  const overloaded = found.some((f) => f.kind === "function" && !f.body);
  const kept = found.filter((f) => !(overloaded && f.kind === "function" && f.body));
  return {
    signature: kept.map((f) => f.text.replace(/^export\s+(default\s+)?/, "")).join("\n"),
    shown: kept.map((f) => f.shown).join("\n"),
  };
}

const oneStatement = (line: string): Exported => ({ signature: line, shown: line });

/**
 * Pure (given `read`): what the module at `path` exports as `name`; nothing when it does not export
 * it. Re-exports are followed to the module that declares the name, at most 3 hops.
 */
export function exportOf(read: Read, path: string, name: string, hops = 0): Exported | undefined {
  const source = read(path);
  if (source === undefined) return undefined;
  const m = mask(source);
  const top = topLevel(m.code);
  const all = (re: RegExp) => [...m.code.matchAll(re)].filter((x) => top(x.index));
  const declarations = all(DECLARATION);
  const declared = (wanted: (d: RegExpExecArray) => boolean) => declarations.filter(wanted).map((d) => signatureAt(m, d));
  const follow = (spec: string, as: string): Exported | undefined => {
    const target = hops < MAX_HOPS ? resolveModule(path, spec, read) : undefined;
    return target === undefined ? {} : exportOf(read, target, as, hops + 1);
  };
  /** A name of this module's own scope: declared here, or imported. */
  const local = (own: string): Exported => {
    const here = declared((d) => d[3] === own);
    if (here.length) return joined(here);
    const imported = all(staticImports).flatMap((x) => {
      const spec = specifier(m, x);
      const named = braced(x[1]).filter((b) => b.as === own).map((b) => ({ spec, name: b.name }));
      return defaultOf(x[1]) === own ? [{ spec, name: "default" }] : named;
    })[0];
    return (imported && follow(imported.spec, imported.name)) ?? {};
  };

  const direct = declared((d) => !!d[1] && (d[1].includes("default") ? name === "default" : d[3] === name));
  if (direct.length) return joined(direct);

  const listedExport = all(/(?<![\w$.])export\s+(?:type\s+)?\{([^}]*)\}(\s*from\s*(['"]))?/g)
    .flatMap((x) => bindings(x[1]).filter((b) => b.as === name).map((b) => ({ x, own: b.name })))[0];
  if (listedExport) {
    const { x, own } = listedExport;
    const found = (x[2] ? follow(specifier(m, x), own) : local(own)) ?? {};
    if (own === name || name === "default" || found.shown === undefined) return found;
    return { signature: `${found.signature} as ${name}`, shown: `// exported as ${name}\n${found.shown}` };
  }

  const namespace = all(new RegExp(`(?<![\\w$.])export\\s*\\*\\s*as\\s+${escaped(name)}\\s+from\\b`, "g"))[0];
  if (namespace) return oneStatement(firstLine(m.bare.slice(namespace.index)));

  if (name === "default") {
    const value = all(/(?<![\w$.])export\s+default\s+/g)[0];
    if (!value) return undefined;
    const own = /^([A-Za-z_$][\w$]*)[ \t]*(?:;|\n|$)/.exec(m.bare.slice(value.index + value[0].length))?.[1];
    return own ? local(own) : oneStatement(firstLine(m.bare.slice(value.index)).slice(0, MAX_INITIALIZER));
  }

  return all(/(?<![\w$.])export\s*(?:type\s*)?\*\s*from\s*(['"])/g)
    .reduce<Exported | undefined>((found, x) => found ?? follow(specifier(m, x), name), undefined);
}

// ---------- the interface: the section ----------

export type SourceFile = { path: string; text: string };
export type InterfaceName = { module: string; name: string; shown?: string };

/**
 * Pure (given the readers): the names the hidden test files import from the project that are new in
 * the solution, or whose signature changed since the base. Sorted by module and name.
 */
export function interfaceNames(hidden: SourceFile[], base: Read, solution: Read): InterfaceName[] {
  const tests = new Set(hidden.map((f) => f.path));
  const project: Read = (path) => (tests.has(path) ? undefined : solution(path));
  // resolved with the tests in place: an import of a hidden file is not one of the project's
  const present: Read = (path) => (tests.has(path) ? "" : solution(path));
  const wanted = hidden.filter((f) => SOURCE_FILE.test(f.path)).flatMap((f) =>
    importsOf(f.text).flatMap((i) => {
      const module = resolveModule(f.path, i.from, present);
      return module === undefined || tests.has(module) ? [] : i.names.map((name) => ({ module, name }));
    }));
  const unique = [...new Map(wanted.map((w) => [`${w.module}\0${w.name}`, w])).entries()].sort(([a], [b]) => (a < b ? -1 : 1));
  return unique.flatMap(([, { module, name }]) => {
    const before = exportOf(base, module, name);
    const after = exportOf(project, module, name);
    if (before && before.signature === after?.signature) return [];
    return [{ module, name, ...(after?.shown === undefined ? {} : { shown: after.shown }) }];
  });
}

const INTERFACE_HEAD = "## Interface\n\nThe tests use these names.";
const INTERFACE_INTRO = `${INTERFACE_HEAD} They are new, or their signature changed; the bodies are yours to write.`;
const MIN_LEAK = 20;

/**
 * Pure: the section for these names; none without a name. A line that holds a line of a hidden file
 * longer than 20 characters is left out, so the section cannot repeat test code.
 */
export function renderInterface(names: InterfaceName[], hidden: SourceFile[]): string | undefined {
  if (!names.length) return undefined;
  const secret = hidden.flatMap((f) => f.text.split("\n").map((l) => l.trim()).filter((l) => l.length > MIN_LEAK));
  const safe = (line: string) => (secret.some((s) => line.includes(s)) ? "// …" : line);
  const modules = [...new Set(names.map((n) => n.module))].map((module) => {
    const declarations = names.filter((n) => n.module === module).map((n) => n.shown ?? `// ${module}: ${n.name} (declaration not found)`);
    return [`// ${module}`, ...new Set(declarations)].join("\n").split("\n").map(safe).join("\n");
  });
  return `${INTERFACE_INTRO}\n\n\`\`\`ts\n${modules.join("\n\n")}\n\`\`\``;
}

/** Pure: a task text with this section at its end, in place of the one jig wrote there before. */
export function withInterface(text: string, section: string | undefined): string {
  const at = text.lastIndexOf(INTERFACE_HEAD);
  const ours = at >= 0 && (at === 0 || text[at - 1] === "\n") && /\n```\s*$/.test(text.slice(at));
  const body = (ours ? text.slice(0, at) : text).trimEnd();
  return `${[body, section].filter(Boolean).join("\n\n")}\n`;
}

// ---------- ids and the split ----------

/** Pure: `<short sha>-<slug of the subject>`, at most 48 characters. */
export function taskId(commit: string, subject: string): string {
  const slug = subject.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return `${commit.slice(0, 7)}-${slug.replace(/^-/, "")}`.slice(0, MAX_ID).replace(/-+$/, "");
}

/** Pure: a seeded share `p` of the ids, rounded to whole tasks; their order does not matter. */
export const holdoutIds = (ids: string[], p: number, seed: number): Set<string> =>
  new Set(
    ids
      .map((id) => ({ id, h: sha(canonical([seed, id])) }))
      .sort((a, b) => a.h.localeCompare(b.h))
      .slice(0, Math.round(p * ids.length))
      .map((x) => x.id),
  );

// ---------- the generated files ----------

/** Pure: a command line as arguments: spaces separate, single or double quotes group. No shell. */
export function splitCommand(line: string): string[] {
  if ((line.replace(/"[^"]*"|'[^']*'/g, "").match(/["']/g) ?? []).length) throw new Error(`unclosed quote in command: ${line}`);
  return (line.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((word) => word.replace(/"([^"]*)"|'([^']*)'/g, (_, d, s) => d ?? s));
}

const FACTORY_HEAD = `# A starting factory for a mined suite: edit it. The hidden check lays the task's tests over a copy
# of the stage's worktree and runs them there.
`;

/** Pure: the factory.yaml of a mined suite. */
export const factoryText = (cmd: string[]) =>
  FACTORY_HEAD +
  stringify({
    version: 1,
    skeleton: "sdlc@1",
    workspace: { link: ["node_modules", ".venv"] }, // linked when the project has them
    slots: { verification: { acceptance: { plugin: "overlay-test", visibility: "hidden", params: { files: "{factory_dir}/hidden/{task_id}", cmd } } } },
    workflow: {
      implement: {
        harness: "claude",
        options: { model: "sonnet" },
        prompt: "{task}",
        allow_kinds: ["read", "search", "edit", "execute"],
        permissions: { execute: { deny: ["rm", "git push", "bun add", "bun install", "npm", "pip"] } },
        gate: ["verification.acceptance"],
        timeout_s: 1800,
      },
    },
    experiments: { baseline: { repeats: 1, variants: { sonnet: {} } } },
  });

export type MinedTask = { id: string; base: string };

/** Pure: the suite.yaml of the mined tasks; `project` is relative to the suite's directory. */
export const suiteText = (project: string, tasks: MinedTask[], holdout: Set<string>) =>
  `# Mined from git history by jig bench mine. Read the tasks and drop the unclear ones.\n${stringify({
    version: 1,
    project,
    snapshot: true,
    tasks: tasks.map(({ id, base }) => ({
      id, base, file: `tasks/${id}.md`, solution: `solutions/${id}.patch`, ...(holdout.has(id) ? { split: "holdout" } : {}),
    })),
  })}`;

export type Row = { sha: string; subject: string } & ({ taken: { id: string; source: Source } } | { skipped: string });

/** Pure: the table of what was taken, and why each other commit was skipped. */
export function renderMined(rows: Row[], holdout: Set<string>): string {
  const cells = rows.map((r) => [
    r.sha.slice(0, 7),
    "taken" in r ? "taken" : "skipped",
    "taken" in r ? `${r.taken.id}  (text: ${r.taken.source}${holdout.has(r.taken.id) ? ", holdout" : ""})` : `${r.skipped}: ${r.subject.slice(0, 60)}`,
  ]);
  const width = Math.max(0, ...cells.map((c) => c[1].length));
  const taken = rows.filter((r) => "taken" in r).length;
  return [...cells.map(([id, what, why]) => `  ${id}  ${what.padEnd(width)}  ${why}`), `${taken} task(s) taken, ${rows.length - taken} commit(s) skipped, ${holdout.size} in holdout`].join("\n");
}
