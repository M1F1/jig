// Factories from modules (docs/specs/compose.md): imports, merging with priorities, origins.
// Pure: files are read through a function the caller passes in.
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { LineCounter, type Node, isAlias, isMap, isScalar, isSeq, parse, parseDocument } from "yaml";
import { canonical } from "@jig/contracts/util.ts";

/** Priorities, as in NixOS: a lower number wins. */
export const PRIORITY = { force: 50, plain: 100, default: 1000 } as const;
const TAGS: Record<string, number> = { "!force": PRIORITY.force, "!default": PRIORITY.default };

/** One definition of a path: where it is written, at which priority, and its value. */
export type Def = {
  path: string[];
  file: string; // as shown to people: relative to the root factory's directory
  line: number;
  priority: number;
  /** scalar | list | whole (a tagged map, taken as one value) | empty (`{}`: only makes the map exist) */
  kind: "scalar" | "list" | "whole" | "empty";
  value: unknown;
};

export type Module = { file: string; abs: string; text: string; imports: string[]; defs: Def[] };

const show = (path: string[]) => path.join(".") || "(root)";
const key = (path: string[]) => path.join("\0");

/** Pure: where a path-valued setting sits: these values are relative to the file that wrote them. */
export function isFilePath(path: string[]): boolean {
  const at = (...pattern: string[]) => path.length === pattern.length && pattern.every((p, i) => p === "*" || p === path[i]);
  return (
    at("workflow", "*", "prose") ||
    at("workflow", "*", "swarm", "roles", "*", "prose") ||
    at("plugin_dirs") ||
    at("slots", "*", "*", "params", "rubric") ||
    at("slots", "*", "*", "params", "files")
  );
}

/** Pure: a path as a module wrote it → the same file as seen from the root's directory. */
export function rebase(p: string, moduleDir: string, rootDir: string): string {
  if (moduleDir === rootDir || isAbsolute(p) || p.startsWith("~") || p.startsWith("{")) return p;
  return relative(rootDir, resolve(moduleDir, p)) || ".";
}

/** Pure: the value with every file path in it (by `at`, where the value sits) made relative to the root. */
function rebased(at: string[], v: unknown, moduleDir: string, rootDir: string): unknown {
  if (typeof v === "string") return isFilePath(at) ? rebase(v, moduleDir, rootDir) : v;
  if (Array.isArray(v)) return v.map((x) => rebased(at, x, moduleDir, rootDir));
  if (v && typeof v === "object")
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, rebased([...at, k], x, moduleDir, rootDir)]));
  return v;
}

/** The value a variant override sets, by its dotted key (`workflow.implement.prose`). */
const rebasedOverride = (at: string[], v: unknown, moduleDir: string, rootDir: string) => {
  const k = at[at.length - 1];
  return typeof v === "string" && isFilePath(k.split(".")) ? rebase(v, moduleDir, rootDir) : rebased(at, v, moduleDir, rootDir);
};

const nodeValue = (n: Node): unknown => {
  // an explicit tag we define leaves the scalar a string: read it as YAML would have without the tag
  if (isScalar(n) && n.tag !== undefined && n.tag in TAGS && n.type === "PLAIN") return parse(String(n.source));
  return n.toJSON();
};

const priorityOf = (n: Node | null | undefined): number | undefined => (n && typeof n.tag === "string" ? TAGS[n.tag] : undefined);

/** Pure: a module's text → its imports (as written) and its definitions. Throws on YAML that cannot be read. */
export function parseModule(text: string, file: string, abs: string, rootDir: string): { imports: string[]; defs: Def[] } {
  const lines = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lines });
  if (doc.errors.length) throw new Error(`${file}: ${doc.errors[0].message}`);
  const moduleDir = dirname(abs);
  const line = (n: Node | null | undefined, fallback: number) => (n?.range ? lines.linePos(n.range[0]).line : fallback);
  const top = doc.contents;
  if (top === null || top === undefined) return { imports: [], defs: [] };
  if (!isMap(top)) throw new Error(`${file}: a module is a map of a factory's keys`);
  const defs: Def[] = [];
  const walk = (written: Node | null, path: string[], ln: number): void => {
    // an alias (`*name`) stands for the node its anchor names
    const n = isAlias(written) ? (written.resolve(doc) as Node | null | undefined) ?? null : written;
    const tagged = priorityOf(n);
    const priority = tagged ?? PRIORITY.plain;
    if (n && isMap(n) && tagged === undefined) {
      if (n.items.length === 0) defs.push({ path, file, line: ln, priority, kind: "empty", value: {} });
      n.items.forEach((pair) => {
        const k = String(isScalar(pair.key) ? pair.key.value : pair.key);
        walk(pair.value as Node | null, [...path, k], line(pair.key as Node, ln));
      });
      return;
    }
    const value = n === null ? null : rebasedValue(path, nodeValue(n));
    const kind = n && isSeq(n) ? "list" : n && isMap(n) ? "whole" : "scalar";
    defs.push({ path, file, line: ln, priority, kind, value });
  };
  const rebasedValue = (path: string[], v: unknown) =>
    path[0] === "experiments" && path[2] === "variants" && path.length === 5 ? rebasedOverride(path, v, moduleDir, rootDir) : rebased(path, v, moduleDir, rootDir);
  const imports: string[] = [];
  top.items.forEach((pair) => {
    const k = String(isScalar(pair.key) ? pair.key.value : pair.key);
    if (k === "imports") {
      const v = (pair.value as Node | null)?.toJSON?.();
      if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) throw new Error(`${file}:${line(pair.key as Node, 1)}: imports must be a list of file paths`);
      imports.push(...v);
      return;
    }
    walk(pair.value as Node | null, [k], line(pair.key as Node, 1));
  });
  return { imports, defs };
}

export type Resolved = { modules: Module[]; problems: string[] };

/**
 * Pure: the root factory and everything it imports, depth first in the order listed, each file once.
 * An import comes before the file that lists it. A cycle is an error that lists the cycle.
 */
export function resolveModules(rootPath: string, read: (abs: string) => string): Resolved {
  const root = resolve(rootPath);
  const rootDir = dirname(root);
  const label = (abs: string) => relative(rootDir, abs) || abs;
  const done = new Map<string, Module>();
  const order: Module[] = [];
  const problems: string[] = [];
  const visit = (abs: string, stack: string[]): void => {
    if (stack.includes(abs)) {
      problems.push(`imports form a cycle: ${[...stack.slice(stack.indexOf(abs)), abs].map(label).join(" -> ")}`);
      return;
    }
    if (done.has(abs)) return;
    let text: string;
    try {
      text = read(abs);
    } catch (e) {
      problems.push(`${label(abs)}: cannot read (${(e as Error).message})${stack.length ? `, imported by ${label(stack[stack.length - 1])}` : ""}`);
      return;
    }
    try {
      const m = parseModule(text, label(abs), abs, rootDir);
      const imports = m.imports.map((i) => resolve(dirname(abs), i));
      done.set(abs, { file: label(abs), abs, text, imports, defs: m.defs });
      imports.forEach((i) => visit(i, [...stack, abs]));
      order.push(done.get(abs)!);
    } catch (e) {
      problems.push((e as Error).message);
    }
  };
  visit(root, []);
  return { modules: order, problems };
}

type Merged = { value: unknown; won: Def[] };

const where = (d: Def) => `${d.file}:${d.line}`;
const asText = (v: unknown) => canonical(v);

/** Pure: a path's leaves → what they say (a conflict is an error), and which of them count. */
function mergeLeaves(path: string[], leaves: Def[], problems: string[]): Merged | undefined {
  const best = Math.min(...leaves.map((d) => d.priority));
  const group = leaves.filter((d) => d.priority === best);
  if (group.some((d) => d.kind === "list") && group.some((d) => d.kind !== "list")) {
    problems.push(`${show(path)}: defined as a list in ${where(group.find((d) => d.kind === "list")!)} and as another kind of value in ${where(group.find((d) => d.kind !== "list")!)}, both at priority ${best}`);
    return undefined;
  }
  if (group[0].kind === "list") {
    const seen = new Set<string>();
    const items = group.flatMap((d) => d.value as unknown[]).filter((x) => !seen.has(asText(x)) && !!seen.add(asText(x)));
    return { value: items, won: group };
  }
  const first = group[0];
  const other = group.find((d) => asText(d.value) !== asText(first.value));
  if (other) {
    problems.push(`${show(path)} is defined twice at priority ${best}: ${asText(first.value)} in ${where(first)} and ${asText(other.value)} in ${where(other)} (the root may use !force, a module !default)`);
    return undefined;
  }
  return { value: first.value, won: group };
}

type Tree = { leaves: Def[]; empties: Def[]; below: Map<string, Tree> };
const tree = (): Tree => ({ leaves: [], empties: [], below: new Map() });

const insert = (t: Tree, d: Def) => {
  const child = (n: Tree, k: string): Tree => {
    const have = n.below.get(k);
    if (have) return have;
    const made = tree();
    n.below.set(k, made);
    return made;
  };
  const at = d.path.reduce(child, t);
  (d.kind === "empty" ? at.empties : at.leaves).push(d);
};

const allBelow = (t: Tree): Def[] => [...t.leaves, ...t.empties, ...[...t.below.values()].flatMap(allBelow)];

/**
 * Pure: the definitions of all modules (in import order) → one object. Maps merge by key; the best priority
 * wins for a value (two different values at the same priority are an error); lists concatenate,
 * without repeats, among those at the best priority, so `!force` replaces and `!default` is a fallback.
 * `won` holds, per path, the definitions that count.
 */
export function mergeDefs(defs: Def[]): { value: Record<string, unknown>; won: Map<string, Def[]>; problems: string[] } {
  const root = tree();
  defs.forEach((d) => insert(root, d));
  const won = new Map<string, Def[]>();
  const problems: string[] = [];
  const resolveAt = (t: Tree, path: string[]): { has: boolean; value: unknown } => {
    if (t.leaves.length) {
      const m = mergeLeaves(path, t.leaves, problems);
      if (!m) return { has: false, value: undefined };
      const best = m.won[0].priority;
      const deeper = [...t.below.values()].flatMap(allBelow).filter((d) => d.kind !== "empty");
      const clash = deeper.find((d) => d.priority <= best);
      if (clash) {
        problems.push(`${show(path)}: defined as a value in ${where(m.won[0])} and below it in ${where(clash)}`);
        return { has: false, value: undefined };
      }
      won.set(key(path), m.won);
      return { has: true, value: m.value };
    }
    const entries = [...t.below].map(([k, sub]) => [k, resolveAt(sub, [...path, k])] as const).filter(([, r]) => r.has);
    if (t.empties.length) won.set(key(path), t.empties);
    return { has: entries.length > 0 || t.empties.length > 0 || path.length === 0, value: Object.fromEntries(entries.map(([k, r]) => [k, r.value])) };
  };
  const r = resolveAt(root, []);
  return { value: (r.value ?? {}) as Record<string, unknown>, won, problems };
}

/** Pure: the file a value (or the closest value above it) came from. */
export function sourceOf(won: Map<string, Def[]>, path: string[]): string | undefined {
  for (let n = path.length; n > 0; n--) {
    const d = won.get(key(path.slice(0, n)));
    if (d) return [...new Set(d.map((x) => x.file))].join(", ");
  }
  return undefined;
}

export type Origin = { path: string; file: string; line: number; priority: number; value: unknown; won: boolean };

/** Pure: every definition at `path` or below it (or the whole value above it), and which of them count. */
export function origins(defs: Def[], won: Map<string, Def[]>, path: string[]): Origin[] {
  const counts = new Set([...won.values()].flat());
  const related = (d: Def) => {
    const n = Math.min(path.length, d.path.length);
    return path.slice(0, n).every((p, i) => p === d.path[i]) && (d.path.length >= path.length || d.kind !== "empty");
  };
  return defs.filter(related).map((d) => ({ path: show(d.path), file: d.file, line: d.line, priority: d.priority, value: d.value, won: counts.has(d) }));
}

/** Pure: the value at a dotted path of a merged object. */
export const valueAt = (v: unknown, path: string[]): unknown =>
  path.reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), v);

export type Composed = {
  raw: Record<string, unknown>;
  defs: Def[];
  won: Map<string, Def[]>;
  sources: { file: string; hash: string }[];
  problems: string[];
};

/** Pure: a root factory and its imports → the merged raw factory, with its definitions and sources. */
export function compose(rootPath: string, read: (abs: string) => string, hash: (text: string) => string): Composed {
  const r = resolveModules(rootPath, read);
  const sources = r.modules.map((m) => ({ file: m.file, hash: hash(m.text) })).sort((a, b) => (a.file < b.file ? -1 : 1));
  if (r.problems.length) return { raw: {}, defs: [], won: new Map(), sources, problems: r.problems };
  const defs = r.modules.flatMap((m) => m.defs);
  const m = mergeDefs(defs);
  return { raw: m.value, defs, won: m.won, sources, problems: m.problems };
}

/** Pure: what `jig flow explain` prints: the value, then every definition, the ones that count marked. */
export function renderExplain(path: string[], value: unknown, found: Origin[]): string {
  const text = value === undefined ? "(not set)" : JSON.stringify(value);
  const line = (o: Origin) => `  ${o.won ? "→" : " "} ${o.file}${o.line ? `:${o.line}` : ""}  priority ${o.priority}${o.path === show(path) ? "" : `  ${o.path}`}  ${asText(o.value)}`;
  return [`${show(path)} = ${text}`, ...(found.length ? found.map(line) : ["  (no file defines it: a default of the schema, or nothing)"])].join("\n");
}

/** Pure: whether one path is the other, above it or below it. */
const overlaps = (a: string[], b: string[]) => a.slice(0, Math.min(a.length, b.length)).every((p, i) => p === b[i]);

/** Pure: a definition outside the root file at the priority a plain edit would have, or better, that the path touches. */
export const definedElsewhere = (defs: Def[], root: string, path: string[]): Def | undefined =>
  defs.find((d) => d.file !== root && d.priority <= PRIORITY.plain && d.kind !== "empty" && overlaps(path, d.path));
