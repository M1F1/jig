// Hidden acceptance test (visibility: hidden): the agent never sees it. It runs with the stage worktree as cwd.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const lib = await import(join(process.cwd(), "src/index.ts"));

const p = (sku: string, price: number) => ({ sku, name: sku, price });
const cart = () => lib.addItem(lib.addItem(lib.addItem(lib.emptyCart(), p("a", 100), 3), p("b", 200), 1), p("c", 300), 2);

describe("removeItem", () => {
  test("without qty removes the line, keeping the order", () => {
    expect(lib.removeItem(cart(), "b").lines.map((l: { sku: string }) => l.sku)).toEqual(["a", "c"]);
  });
  test("with qty lowers it, and removes the line at 0 or less", () => {
    expect(lib.removeItem(cart(), "a", 2).lines[0]).toEqual({ sku: "a", qty: 1, price: 100 });
    expect(lib.removeItem(cart(), "a", 3).lines.map((l: { sku: string }) => l.sku)).toEqual(["b", "c"]);
    expect(lib.removeItem(cart(), "a", 5).lines.map((l: { sku: string }) => l.sku)).toEqual(["b", "c"]);
  });
  test("an unknown sku leaves the lines", () => {
    expect(lib.removeItem(cart(), "zzz").lines).toEqual(cart().lines);
  });
  test("a bad qty throws", () => {
    expect(typeof lib.removeItem).toBe("function");
    for (const q of [0, -1, 1.5, Number.NaN]) expect(() => lib.removeItem(cart(), "a", q)).toThrow();
  });
  test("never changes its argument", () => {
    const c = cart();
    const before = structuredClone(c);
    lib.removeItem(c, "a", 1);
    lib.removeItem(c, "b");
    expect(c).toEqual(before);
  });
});

describe("setQty", () => {
  test("sets, and 0 removes", () => {
    expect(lib.setQty(cart(), "c", 7).lines[2]).toEqual({ sku: "c", qty: 7, price: 300 });
    expect(lib.setQty(cart(), "a", 0).lines.map((l: { sku: string }) => l.sku)).toEqual(["b", "c"]);
    expect(lib.subtotal(lib.setQty(cart(), "b", 4))).toBe(300 + 800 + 600);
  });
  test("an unknown sku or a bad qty throws", () => {
    expect(typeof lib.setQty).toBe("function");
    expect(() => lib.setQty(cart(), "zzz", 1)).toThrow();
    for (const q of [-1, 2.5, Number.NaN]) expect(() => lib.setQty(cart(), "a", q)).toThrow();
  });
  test("never changes its argument", () => {
    const c = cart();
    const before = structuredClone(c);
    lib.setQty(c, "a", 9);
    expect(c).toEqual(before);
  });
});
