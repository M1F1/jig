import { expect, test } from "bun:test";
import { importProducts } from "../src/csv.ts";

test("import products", () => {
  expect(importProducts("sku,name,price\ntea,Tea,4.50\n")).toEqual([{ sku: "tea", name: "Tea", price: 450 }]);
});
