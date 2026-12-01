// The interface section of a mined task (docs/specs/mine-interface.md): pure work on file contents.
import { describe, expect, test } from "bun:test";
import { type Read, arrowHead, exportOf, importsOf, interfaceNames, mask, renderInterface, resolveModule, withInterface } from "../../src/lab/mine.ts";

const repo = (files: Record<string, string>): Read => (path) => files[path];
const shown = (source: string, name: string) => exportOf(repo({ "src/a.ts": source }), "src/a.ts", name)?.shown;
const lines = (...l: string[]) => l.join("\n");
const HOLE = "$" + "{"; // the start of a template's placeholder, in the sources scanned here

describe("the scanner", () => {
  test("comments go from both copies, the contents of strings, templates and regexes from `code`", () => {
    const src = lines('const a = "{ // }"; // {', `const b = \`x { ${HOLE}f({ y: '}' })} }\`; /* { */`, "const c = s.replace(/[{/]\\//g, 1) / 2;");
    const { bare, code } = mask(src);
    expect([bare.length, code.length]).toEqual([src.length, src.length]);
    expect(bare).toContain('"{ // }";');
    expect(bare).not.toContain("/* { */");
    expect(code.split("{")).toHaveLength(3); // the template's placeholder and the object in it
    expect(code.split("}")).toHaveLength(3);
    expect(code).toContain("g, 1) / 2;");
  });
  test("a closing tag is not a regex", () => {
    expect(mask("const a = <p></p>; const b = { c: <i></i> };").code).toContain("}");
  });
});

describe("imported names", () => {
  test("named, aliased, default and type-only", () => {
    const src = lines('import def, { a, b as c, type D } from "../src/a.ts";', 'import type { E } from "../src/e.ts";', "import {", "  f,", "  g,", "} from '../src/f.ts';");
    expect(importsOf(src)).toEqual([
      { from: "../src/a.ts", names: ["default", "a", "b", "D"] },
      { from: "../src/e.ts", names: ["E"] },
      { from: "../src/f.ts", names: ["f", "g"] },
    ]);
  });
  test("a namespace gives its m.name uses, in code only", () => {
    const src = lines('import * as m from "../src/a.ts";', `m.one(); m?.two; \`${HOLE}m.three}\`; other.m.no; [...m.four];`, '// m.comment', '"m.string";');
    expect(importsOf(src)).toEqual([{ from: "../src/a.ts", names: ["one", "two", "three", "four"] }]);
  });
  test("dynamic imports and require", () => {
    const src = lines('const { a, b: c } = await import("./x.ts");', 'const y = require("./y.js");', "y.d();");
    expect(importsOf(src)).toEqual([{ from: "./x.ts", names: ["a", "b"] }, { from: "./y.js", names: ["d"] }]);
  });
  test("an import in a string is none", () => {
    expect(importsOf("const t = `import { a } from \"./a.ts\";`;")).toEqual([]);
  });
  test("only relative imports of source files in the repo resolve", () => {
    const read = repo({ "src/a.ts": "", "src/b/index.ts": "", "src/c.tsx": "", "src/d.json": "", "a.ts": "" });
    expect(["../src/a.ts", "../src/a", "../src/a.js", "../src/b", "../src/c"].map((s) => resolveModule("test/t.test.ts", s, read))).toEqual(["src/a.ts", "src/a.ts", "src/a.ts", "src/b/index.ts", "src/c.tsx"]);
    expect(["yaml", "bun:test", "../src/d.json", "../src/none.ts", "../../a.ts"].map((s) => resolveModule("test/t.test.ts", s, read))).toEqual(Array(5).fill(undefined));
  });
});

describe("signatures", () => {
  test("a function: the header on one line, generics and multi-line parameters folded", () => {
    const src = lines(
      "export async function pick<T extends { id: string }, K = keyof T>(", "  items: T[], // the items", "  opts: { by?: K; n: number } = { n: 1 },", "): Promise<{ left: T[] }> {", "  return { left: items };", "}",
    );
    expect(shown(src, "pick")).toBe("export async function pick<T extends { id: string }, K = keyof T>(items: T[], opts: { by?: K; n: number } = { n: 1 }): Promise<{ left: T[] }>");
  });
  test("overloads: the ones without a body", () => {
    const src = lines("export function f(a: string): string;", "export function f(a: number): number", "export function f(a: any) {", "  return a;", "}");
    expect(shown(src, "f")).toBe("export function f(a: string): string\nexport function f(a: number): number");
  });
  test("a const with an annotation: the annotation", () => {
    expect(shown("export const K: readonly string[] = [\n  'a',\n];", "K")).toBe("export const K: readonly string[]");
    expect(shown("export const f: (a: number) => Record<string, number> = (a) => ({ a });", "f")).toBe("export const f: (a: number) => Record<string, number>");
    expect(shown("export let n: number;\nexport const other = 1;", "n")).toBe("export let n: number");
  });
  test("a const without one: the first line of its initializer, cut at 80 characters", () => {
    expect(shown("export const n = 2; // two", "n")).toBe("export const n = 2");
  });

  test("an arrow function: its head up to the top-level =>, never its body", () => {
    expect(shown("export const two = () => 2; // two", "two")).toBe("export const two = () => …");
    expect(shown("export const f = (g: (x: number) => string, o: { a: 1 }): string => g(1);", "f")).toBe("export const f = (g: (x: number) => string, o: { a: 1 }): string => …");
    expect(arrowHead("[1, 2].map((x) => x)")).toBe("[1, 2].map((x) => x)");
    expect(shown("export const keys = [\n  1,\n];", "keys")).toBe("export const keys = [");
    expect(shown("export const next =\n  other + 1;", "next")).toBe("export const next = other + 1");
    expect(shown(`export const long = "${"x".repeat(100)}";`, "long")).toBe(`export const long = "${"x".repeat(79)}`);
  });
  test("a type and an interface: the whole declaration", () => {
    const src = lines("export type U =", "  | { a: 1 }", "  | { b: 2 }", "export interface I<T> extends Base<{ x: T }> {", "  /** doc */", "  a: T;", "}", "export const after = 1;");
    expect(shown(src, "U")).toBe("export type U =\n  | { a: 1 }\n  | { b: 2 }");
    expect(shown(src, "I")).toBe("export interface I<T> extends Base<{ x: T }> {\n  a: T;\n}");
    expect(shown("export type A = { a: string }; export const b = 2;", "A")).toBe("export type A = { a: string };");
  });
  test("at most 15 lines of a type", () => {
    const type = (n: number) => lines("export type T = {", ...Array.from({ length: n }, (_, i) => `  f${i}: number;`), "};");
    expect(shown(type(13), "T")!.split("\n")).toHaveLength(15);
    expect(shown(type(13), "T")).not.toContain("…");
    expect(shown(type(14), "T")!.split("\n").slice(14)).toEqual(["  f13: number;", "…"]);
  });
  test("a class or an enum: the first line", () => {
    expect(shown("export class C extends B {\n  m() {}\n}", "C")).toBe("export class C extends B {");
    expect(shown("export const enum E {\n  A,\n}", "E")).toBe("export const enum E {");
  });
  test("a value and a type of one name: both", () => {
    expect(shown('export const B = z.enum(["a"]);\nexport type B = z.infer<typeof B>;', "B")).toBe('export const B = z.enum(["a"])\nexport type B = z.infer<typeof B>;');
  });
  test("a default export", () => {
    expect(shown("export default function main(a: string) {}", "default")).toBe("export default function main(a: string)");
    expect(shown("function main() {}\nexport default main;", "default")).toBe("function main()");
    expect(shown("export default { a: 1 };", "default")).toBe("export default { a: 1 }");
    expect(shown("export default function main() {}", "main")).toBeUndefined();
  });
  test("only what the module exports, at its top level", () => {
    expect(shown("function f() {}", "f")).toBeUndefined();
    expect(shown("namespace N {\n  export const x = 1;\n}", "x")).toBeUndefined();
    expect(shown("const a = 1;\nexport { a as b };", "b")).toBe("// exported as b\nconst a = 1");
  });
});

describe("re-exports", () => {
  const chain = repo({
    "src/a.ts": 'export { x } from "./b.ts";\nexport * from "./s.ts";\nimport { y } from "./b.ts";\nexport { y };\nexport * as all from "./s.ts";',
    "src/b.ts": 'export { x, y } from "./c.ts";',
    "src/c.ts": 'export { x, y } from "./d.ts";',
    "src/d.ts": 'export function x(): number { return 1; }\nexport { y } from "./e.ts";',
    "src/e.ts": "export const y = 1;",
    "src/s.ts": "export const star = 2;",
  });
  test("followed to the declaring module", () => {
    expect(exportOf(chain, "src/a.ts", "x")?.shown).toBe("export function x(): number");
    expect(exportOf(chain, "src/a.ts", "star")?.shown).toBe("export const star = 2");
    expect(exportOf(chain, "src/a.ts", "all")?.shown).toBe('export * as all from "./s.ts"');
    expect(exportOf(chain, "src/a.ts", "none")).toBeUndefined();
  });
  test("at most 3 hops", () => {
    expect(exportOf(chain, "src/b.ts", "y")?.shown).toBe("export const y = 1");
    expect(exportOf(chain, "src/a.ts", "y")).toEqual({}); // exported, but its declaration is 4 hops away
  });
  test("a default type import is not a declaration", () => {
    const read = repo({ "a.ts": 'import type T from "./b.ts";\nexport { T };', "b.ts": "export default interface T {}" });
    expect(exportOf(read, "a.ts", "T")?.shown).toBe("export default interface T {}");
  });
  test("from a package: exported, declaration not found", () => {
    expect(exportOf(repo({ "a.ts": 'export { z } from "zod";' }), "a.ts", "z")).toEqual({});
  });
});

describe("the names a task needs", () => {
  const base = repo({ "src/a.ts": "export function same(a: number) {\n  return a;\n}\nexport function changed(a: number) {}\nfunction hidden() {}" });
  const solution = repo({
    "src/a.ts": "export function same(a: number) {\n  return a + 1;\n}\nexport function changed(a: number, b?: string) {}\nexport function hidden() {}\nexport const added = 1;",
    "src/new.ts": "export const fresh = 2;",
    "test/helper.ts": "export const help = 1;",
    "test/other.ts": "export const other = 1;",
  });
  const hidden = [
    { path: "test/a.test.ts", text: lines('import { same, changed, hidden, added, gone } from "../src/a.ts";', 'import { fresh } from "../src/new.ts";', 'import { help } from "./helper.ts";', 'import { expect } from "bun:test";') },
    { path: "test/helper.ts", text: 'import { fresh } from "../src/new.ts";\nimport { other } from "./other.ts";' },
    { path: "test/data.json", text: 'import { no } from "../src/a.ts";' },
  ];
  test("new and changed names in, the same signature out; hidden files are not the project", () => {
    expect(interfaceNames(hidden, base, solution).map((n) => `${n.module} ${n.name} ${n.shown}`)).toEqual([
      "src/a.ts added export const added = 1",
      "src/a.ts changed export function changed(a: number, b?: string)",
      "src/a.ts gone undefined",
      "src/a.ts hidden export function hidden()",
      "src/new.ts fresh export const fresh = 2",
      "test/other.ts other export const other = 1",
    ]);
  });
  test("a change of layout or of `export` placement is not a change", () => {
    const before = repo({ "a.ts": "export function f(a: number, b: number) {}" });
    const after = repo({ "a.ts": "function f(\n  a: number,\n  b: number,\n) {}\nexport { f };" });
    expect(interfaceNames([{ path: "t.test.ts", text: 'import { f } from "./a.ts";' }], before, after)).toEqual([]);
  });
});

describe("the section", () => {
  const names = [
    { module: "src/a.ts", name: "one", shown: "export const one = 1" },
    { module: "src/a.ts", name: "two" },
    { module: "src/b.ts", name: "three", shown: "export const three = 3" },
  ];
  const section = renderInterface(names, [])!;
  test("grouped by module", () => {
    expect(section).toBe(
      "## Interface\n\nThe tests use these names. They are new, or their signature changed; the bodies are yours to write.\n\n```ts\n// src/a.ts\nexport const one = 1\n// src/a.ts: two (declaration not found)\n\n// src/b.ts\nexport const three = 3\n```",
    );
    expect(renderInterface([], [])).toBeUndefined();
  });
  test("a line that holds a line of a hidden file is left out", () => {
    const secret = { path: "t.test.ts", text: "  export const three = 3\nconst one = 1" };
    const out = renderInterface(names, [secret])!;
    expect(out).toContain("// src/b.ts\n// …\n```");
    expect(out).toContain("export const one = 1");
  });
  test("added at the end, replaced there, removed when empty; an author's own section stays", () => {
    const once = withInterface("Do it.\n", section);
    expect(once).toBe(`Do it.\n\n${section}\n`);
    expect(withInterface(once, section)).toBe(once);
    const other = renderInterface(names.slice(0, 1), [])!;
    expect(withInterface(once, other)).toBe(`Do it.\n\n${other}\n`);
    expect(withInterface(once, undefined)).toBe("Do it.\n");
    const own = "Do it.\n\n## Interface\n\nA button.\n";
    expect(withInterface(own, undefined)).toBe(own);
    expect(withInterface(own, section)).toBe(`${own}\n${section}\n`);
    const quoted = `${once}\nMore text.\n`;
    expect(withInterface(quoted, undefined)).toBe(quoted);
  });
});
