# shoplib

A small shop library: money in integer cents, carts, discount codes, stock, and a CSV product import.

- `src/money.ts`: format and parse amounts in cents.
- `src/cart.ts`: carts and their totals.
- `src/discount.ts`: discount codes.
- `src/inventory.ts`: stock levels.
- `src/csv.ts`: product import from CSV.

All functions are pure: they return new values and never change their arguments.
Tests: `bun test`. Types: `tsc --noEmit -p .`.
