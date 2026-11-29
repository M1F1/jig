// Hidden acceptance test (visibility: hidden): the agent never sees it. It runs with the stage worktree as cwd.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const lib = await import(join(process.cwd(), "src/index.ts"));

const pct = (code: string, percent: number) => ({ code, kind: "percent", percent });
const fixed = (code: string, amount: number) => ({ code, kind: "fixed", amount });
const A = pct("A", 10), B = pct("B", 25), F = fixed("F", 500), G = fixed("G", 150);

test("the example from the task", () => {
  expect(lib.applyCodes(2000, [A, F, B, F])).toBe(1000);
});
test("no codes, one code", () => {
  expect(lib.applyCodes(2000, [])).toBe(2000);
  expect(lib.applyCodes(2000, [A])).toBe(1800);
  expect(lib.applyCodes(2000, [G])).toBe(1850);
});
test("the percentage applies before fixed codes, whatever the order", () => {
  expect(lib.applyCodes(1000, [G, A])).toBe(750); // 1000 - 100 - 150
});
test("only the largest percentage; a tie keeps the first", () => {
  expect(lib.applyCodes(1000, [A, B])).toBe(750);
  expect(lib.applyCodes(1000, [pct("X", 20), pct("Y", 20)])).toBe(800);
});
test("percent rounds down to whole cents", () => {
  expect(lib.applyCodes(999, [pct("P", 15)])).toBe(999 - 149);
});
test("a repeated code counts once, by its first occurrence", () => {
  expect(lib.applyCodes(2000, [G, G, G])).toBe(1850);
  expect(lib.applyCodes(2000, [pct("S", 10), pct("S", 50)])).toBe(1800);
});
test("never below zero", () => {
  expect(lib.applyCodes(300, [F])).toBe(0);
  expect(lib.applyCodes(1000, [pct("ALL", 100), G])).toBe(0);
  expect(lib.applyCode(300, F)).toBe(0);
  expect(lib.applyCode(1000, A)).toBe(900);
});
