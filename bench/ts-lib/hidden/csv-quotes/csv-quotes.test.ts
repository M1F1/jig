// Hidden acceptance test (visibility: hidden): the agent never sees it. It runs with the stage worktree as cwd.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const lib = await import(join(process.cwd(), "src/index.ts"));

test("the example from the task", () => {
  expect(lib.parseCsv('a,"b, c","say ""hi"""\r\n"x\ny",z\r\n')).toEqual([["a", "b, c", 'say "hi"'], ["x\ny", "z"]]);
});
test("plain CSV is unchanged", () => {
  expect(lib.parseCsv("a,b\nc,d\n")).toEqual([["a", "b"], ["c", "d"]]);
  expect(lib.parseCsv("a,b\nc,d")).toEqual([["a", "b"], ["c", "d"]]);
});
test("CRLF, empty lines and empty fields", () => {
  expect(lib.parseCsv("a,b\r\n\r\nc,\r\n")).toEqual([["a", "b"], ["c", ""]]);
  expect(lib.parseCsv('"",x\n')).toEqual([["", "x"]]);
});
test("fields are not trimmed", () => {
  expect(lib.parseCsv(" a , b \n")).toEqual([[" a ", " b "]]);
});
test("an unclosed quote throws", () => {
  expect(() => lib.parseCsv('a,"b\n')).toThrow();
});
test("importProducts on a Windows file with a quoted name", () => {
  expect(lib.importProducts('sku,name,price\r\ntea,"Tea, green",4.50\r\nmug,"The ""Big"" mug",12\r\n')).toEqual([
    { sku: "tea", name: "Tea, green", price: 450 },
    { sku: "mug", name: 'The "Big" mug', price: 1200 },
  ]);
});
