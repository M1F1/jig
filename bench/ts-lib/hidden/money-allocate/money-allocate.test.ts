// Hidden acceptance test (visibility: hidden): the agent never sees it. It runs with the stage worktree as cwd.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const lib = await import(join(process.cwd(), "src/index.ts"));

test("the examples from the task", () => {
  expect(lib.allocate(100, [1, 1, 1])).toEqual([34, 33, 33]);
  expect(lib.allocate(5, [3, 7])).toEqual([2, 3]);
  expect(lib.allocate(10, [0, 1])).toEqual([0, 10]);
});
test("largest remainder, ties to the lower index", () => {
  expect(lib.allocate(10, [1, 1, 1, 1])).toEqual([3, 3, 2, 2]);
  expect(lib.allocate(7, [1, 2])).toEqual([2, 5]); // 2.33 and 4.67: the cent goes to the larger remainder
  expect(lib.allocate(1, [1, 1, 1])).toEqual([1, 0, 0]);
  expect(lib.allocate(0, [2, 3])).toEqual([0, 0]);
});
test("the parts always add up to the total", () => {
  for (const total of [1, 99, 1001, 123457])
    for (const ratios of [[1], [1, 2, 3], [5, 5, 5, 5, 5, 5, 5], [13, 0, 7, 1]]) {
      const parts = lib.allocate(total, ratios);
      expect(parts.reduce((a: number, b: number) => a + b, 0)).toBe(total);
      expect(parts.every((x: number) => Number.isInteger(x) && x >= 0)).toBe(true);
    }
});
test("bad input throws", () => {
  expect(typeof lib.allocate).toBe("function");
  expect(() => lib.allocate(-1, [1])).toThrow();
  expect(() => lib.allocate(1.5, [1])).toThrow();
  expect(() => lib.allocate(10, [1, -1])).toThrow();
  expect(() => lib.allocate(10, [0, 0])).toThrow();
  expect(() => lib.allocate(10, [])).toThrow();
  expect(() => lib.allocate(10, [1, Number.POSITIVE_INFINITY])).toThrow();
});
