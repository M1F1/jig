import type { Product } from "./cart.ts";
import { parseCents } from "./money.ts";

/** Splits CSV text into rows of fields. */
export function parseCsv(text: string): string[][] {
  return text
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => l.split(","));
}

/** Products from CSV with the header `sku,name,price` (price like "12.34"). */
export function importProducts(text: string): Product[] {
  const [header, ...rows] = parseCsv(text);
  if (header?.join(",") !== "sku,name,price") throw new Error("expected the header sku,name,price");
  return rows.map(([sku, name, price]) => ({ sku, name, price: parseCents(price) }));
}
