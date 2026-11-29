Bug: negative amounts are formatted wrongly. `formatCents(-1234)` returns "-13.-34".

Fix `src/money.ts`:
- `formatCents` writes a negative amount with one leading minus: `formatCents(-1234)` is "-12.34", `formatCents(-5)` is "-0.05". Zero is "0.00".
- `parseCents` accepts one leading minus: `parseCents("-12.34")` is -1234, `parseCents("-0.05")` is -5. `parseCents("-0")` and `parseCents("-0.00")` return 0, never -0.
- Everything else stays as it is: `parseCents` still throws on anything that is not an amount (for example "12.345", "--1", "-" or "1-").

Add tests for the fix.
