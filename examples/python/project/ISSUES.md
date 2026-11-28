# PRC-7: coupon codes

`total(lines, coupon)` must support coupon codes:
- `SAVE10`: the total is 90% of the subtotal, rounded down to whole cents (a 999 subtotal becomes 899).
- `BULK`: every line with qty >= 10 costs 95% of its line subtotal, rounded down per line; other lines are unchanged.
- An unknown coupon raises `ValueError`.
- Coupon codes are case-insensitive.
