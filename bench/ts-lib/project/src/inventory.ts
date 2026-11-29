export type Stock = Record<string, number>;

/** Units on hand for a sku (0 when unknown). */
export const onHand = (s: Stock, sku: string): number => s[sku] ?? 0;

/** Takes qty units out of stock. Throws when there are not enough. */
export function take(s: Stock, sku: string, qty: number): Stock {
  if (onHand(s, sku) < qty) throw new Error(`not enough ${sku}`);
  return { ...s, [sku]: onHand(s, sku) - qty };
}
