import { expect, test } from "bun:test";
import { addItem, emptyCart, subtotal } from "../src/cart.ts";
import { applyCode } from "../src/discount.ts";

const tea = { sku: "tea", name: "Tea", price: 450 };
test("cart subtotal and a code", () => {
  const c = addItem(addItem(emptyCart(), tea, 2), tea);
  expect(c.lines).toEqual([{ sku: "tea", qty: 3, price: 450 }]);
  expect(subtotal(c)).toBe(1350);
  expect(applyCode(1350, { code: "TEN", kind: "percent", percent: 10 })).toBe(1215);
});
