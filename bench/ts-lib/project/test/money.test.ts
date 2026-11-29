import { expect, test } from "bun:test";
import { formatCents, parseCents } from "../src/money.ts";

test("format and parse", () => {
  expect(formatCents(1234)).toBe("12.34");
  expect(formatCents(5)).toBe("0.05");
  expect(parseCents("12.3")).toBe(1230);
  expect(parseCents(formatCents(99901))).toBe(99901);
});
