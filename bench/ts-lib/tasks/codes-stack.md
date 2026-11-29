Feature: several discount codes on one order.

Add `applyCodes(total: Cents, codes: Code[]): Cents` to `src/discount.ts`, exported from `src/index.ts`:
- a code string that appears more than once counts once (its first occurrence);
- at most one percentage code applies: the one with the largest `percent` (on a tie, the first one);
- the percentage code applies first, rounded down to whole cents as `applyCode` does; then every fixed code applies, in order;
- the result is never below 0.

Also fix `applyCode`: its result is never below 0 either.

For example, with `A` = 10%, `B` = 25%, `F` = 5.00 off: `applyCodes(2000, [A, F, B, F])` is 1000 (25% of 2000 is 500, then 500 off once).

Add tests.
