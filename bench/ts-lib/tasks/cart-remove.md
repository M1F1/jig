Feature: take things out of a cart.

Add to `src/cart.ts`, exported from `src/index.ts`:
- `removeItem(cart: Cart, sku: string, qty?: number): Cart`
  - without `qty`, removes the line for `sku`;
  - with `qty`, lowers its quantity by `qty`; when that reaches 0 or less, the line is removed;
  - an unknown `sku` returns a cart with the same lines;
  - `qty` that is not a positive integer throws.
- `setQty(cart: Cart, sku: string, qty: number): Cart`
  - sets the quantity of the line for `sku`; `qty` 0 removes the line;
  - an unknown `sku` throws; `qty` that is not a non-negative integer throws.

Both keep the order of the other lines and never change their arguments. Add tests.
