// Hidden acceptance test (visibility: hidden): the agent never sees it. It runs with the stage worktree as cwd.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const lib = await import(join(process.cwd(), "src/index.ts"));

describe("formatCents", () => {
  test("negative amounts", () => {
    expect(lib.formatCents(-1234)).toBe("-12.34");
    expect(lib.formatCents(-5)).toBe("-0.05");
    expect(lib.formatCents(-100)).toBe("-1.00");
    expect(lib.formatCents(-99)).toBe("-0.99");
  });
  test("zero and positive amounts are unchanged", () => {
    expect(lib.formatCents(0)).toBe("0.00");
    expect(lib.formatCents(1234)).toBe("12.34");
    expect(lib.formatCents(7)).toBe("0.07");
  });
});
describe("parseCents", () => {
  test("a leading minus", () => {
    expect(lib.parseCents("-12.34")).toBe(-1234);
    expect(lib.parseCents("-0.05")).toBe(-5);
    expect(lib.parseCents("-7")).toBe(-700);
  });
  test("minus zero is zero", () => {
    expect(Object.is(lib.parseCents("-0"), 0)).toBe(true);
    expect(Object.is(lib.parseCents("-0.00"), 0)).toBe(true);
  });
  test("still rejects what is not an amount", () => {
    for (const s of ["12.345", "--1", "-", "1-", "", "abc", "-.5"]) expect(() => lib.parseCents(s)).toThrow();
  });
  test("round trip", () => {
    for (const c of [-100001, -1234, -5, 0, 5, 1234, 100001]) expect(lib.parseCents(lib.formatCents(c))).toBe(c);
  });
});
