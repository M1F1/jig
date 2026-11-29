import type { Cents } from "./money.ts";

export type Product = { sku: string; name: string; price: Cents };
export type Line = { sku: string; qty: number; price: Cents };
export type Cart = { lines: Line[] };

export const emptyCart = (): Cart => ({ lines: [] });

/** Adds qty of a product. A product already in the cart gets its quantity increased. */
export function addItem(cart: Cart, p: Product, qty = 1): Cart {
  if (!Number.isInteger(qty) || qty <= 0) throw new Error(`bad quantity: ${qty}`);
  const found = cart.lines.find((l) => l.sku === p.sku);
  const lines = found ? cart.lines.map((l) => (l.sku === p.sku ? { ...l, qty: l.qty + qty } : l)) : [...cart.lines, { sku: p.sku, qty, price: p.price }];
  return { lines };
}

export const subtotal = (cart: Cart): Cents => cart.lines.reduce((a, l) => a + l.qty * l.price, 0);
