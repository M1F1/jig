import type { Cents } from "./money.ts";

/** A percentage off (1..100) or a fixed amount off, in cents. */
export type Code = { code: string; kind: "percent"; percent: number } | { code: string; kind: "fixed"; amount: Cents };

/** The total after one discount code. */
export function applyCode(total: Cents, c: Code): Cents {
  if (c.kind === "percent") return total - Math.floor((total * c.percent) / 100);
  return total - c.amount;
}
