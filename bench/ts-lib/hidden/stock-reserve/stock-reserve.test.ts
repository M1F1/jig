// Hidden acceptance test (visibility: hidden): the agent never sees it. It runs with the stage worktree as cwd.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const lib = await import(join(process.cwd(), "src/index.ts"));

const store = () => lib.newStore({ tea: 5, mug: 1 });

test("a new store", () => {
  expect(store()).toEqual({ stock: { tea: 5, mug: 1 }, reservations: [], next: 1 });
});
test("reserve lowers what is available, with ids r1, r2, ...", () => {
  const a = lib.reserve(store(), "tea", 2, 1000, 500);
  expect(a.id).toBe("r1");
  expect(a.store.reservations).toEqual([{ id: "r1", sku: "tea", qty: 2, expires: 1500 }]);
  expect(a.store.next).toBe(2);
  const b = lib.reserve(a.store, "tea", 3, 1100, 500);
  expect(b.id).toBe("r2");
  expect(lib.available(b.store, "tea", 1200)).toBe(0);
  expect(lib.available(b.store, "mug", 1200)).toBe(1);
  expect(lib.available(b.store, "nope", 1200)).toBe(0);
});
test("the last unit cannot be reserved twice", () => {
  expect(typeof lib.reserve).toBe("function");
  const a = lib.reserve(store(), "mug", 1, 0, 1000);
  expect(() => lib.reserve(a.store, "mug", 1, 10, 1000)).toThrow();
  expect(() => lib.reserve(store(), "tea", 6, 0, 1000)).toThrow();
});
test("a reservation is active while now < expires", () => {
  const a = lib.reserve(store(), "mug", 1, 0, 1000);
  expect(lib.available(a.store, "mug", 999)).toBe(0);
  expect(lib.available(a.store, "mug", 1000)).toBe(1);
  expect(lib.reserve(a.store, "mug", 1, 1000, 1000).id).toBe("r2");
});
test("commit takes from stock and removes the reservation", () => {
  const a = lib.reserve(store(), "tea", 2, 0, 1000);
  const s = lib.commit(a.store, a.id, 10);
  expect(s.stock.tea).toBe(3);
  expect(s.reservations).toEqual([]);
  expect(lib.available(s, "tea", 10)).toBe(3);
});
test("commit throws on an unknown or expired reservation", () => {
  const a = lib.reserve(store(), "tea", 2, 0, 1000);
  expect(() => lib.commit(a.store, "r9", 10)).toThrow();
  expect(() => lib.commit(a.store, a.id, 1000)).toThrow();
});
test("release removes; an unknown id changes nothing", () => {
  const a = lib.reserve(store(), "mug", 1, 0, 1000);
  expect(lib.available(lib.release(a.store, a.id), "mug", 10)).toBe(1);
  expect(lib.release(a.store, "r9")).toEqual(a.store);
});
test("a bad qty throws", () => {
  expect(typeof lib.reserve).toBe("function");
  for (const q of [0, -1, 1.5]) expect(() => lib.reserve(store(), "tea", q, 0, 10)).toThrow();
});
test("no function changes its arguments", () => {
  const s0 = store();
  const before = structuredClone(s0);
  const a = lib.reserve(s0, "tea", 2, 0, 1000);
  const mid = structuredClone(a.store);
  lib.commit(a.store, a.id, 1);
  lib.release(a.store, a.id);
  expect(s0).toEqual(before);
  expect(a.store).toEqual(mid);
});
