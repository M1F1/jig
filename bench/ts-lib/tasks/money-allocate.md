Feature: split an amount, for example a shipping fee across order lines, without losing or inventing a cent.

Add `allocate(total: Cents, ratios: number[]): Cents[]` to `src/money.ts`:
- the parts are in proportion to `ratios`, are whole cents, and add up to exactly `total`;
- method: give each part the share rounded down; then give the cents left over, one each, to the parts with the largest remainder; equal remainders go to the lower index first;
- it throws when `total` is not a non-negative integer, when a ratio is negative or not finite, or when no ratio is positive.

For example, `allocate(100, [1, 1, 1])` is `[34, 33, 33]`, `allocate(5, [3, 7])` is `[2, 3]` and `allocate(10, [0, 1])` is `[0, 10]`.

Add tests.
