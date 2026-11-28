from dataclasses import dataclass


@dataclass(frozen=True)
class Line:
    sku: str
    unit_cents: int
    qty: int


def subtotal(lines: list[Line]) -> int:
    return sum(line.unit_cents * line.qty for line in lines)


def total(lines: list[Line], coupon: str | None = None) -> int:
    """Cart total in cents. Coupons are not implemented yet."""
    return subtotal(lines)
