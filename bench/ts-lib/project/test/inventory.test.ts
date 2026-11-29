import { expect, test } from "bun:test";
import { onHand, take } from "../src/inventory.ts";

test("take from stock", () => {
  expect(onHand(take({ tea: 5 }, "tea", 2), "tea")).toBe(3);
  expect(() => take({ tea: 1 }, "tea", 2)).toThrow();
});
