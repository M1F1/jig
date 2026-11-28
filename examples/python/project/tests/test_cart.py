from pricing import Line, total


def test_total_without_coupon() -> None:
    assert total([Line("a", 250, 2), Line("b", 100, 1)]) == 600


def test_empty_cart() -> None:
    assert total([]) == 0
