/** Amounts are integer cents. */
export type Cents = number;

/** 1234 → "12.34" */
export function formatCents(c: Cents): string {
  const whole = Math.floor(c / 100);
  const rest = c % 100;
  return `${whole}.${String(rest).padStart(2, "0")}`;
}

/** "12.34" → 1234, "12" → 1200, "12.3" → 1230. Throws on anything else. */
export function parseCents(s: string): Cents {
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(s.trim());
  if (!m) throw new Error(`not an amount: ${s}`);
  return Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
}
