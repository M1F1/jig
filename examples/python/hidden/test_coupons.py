# Hidden acceptance tests: the agent never sees this file or its result.
import pytest
from pricing import Line, total


def test_save10_rounds_down() -> None:
    assert total([Line("a", 999, 1)], "SAVE10") == 899


def test_bulk_only_big_lines() -> None:
    assert total([Line("a", 100, 10), Line("b", 100, 2)], "BULK") == 950 + 200


def test_case_insensitive() -> None:
    assert total([Line("a", 1000, 1)], "save10") == 900


def test_unknown_coupon() -> None:
    with pytest.raises(ValueError):
        total([Line("a", 1, 1)], "FREE")


def test_no_coupon_unchanged() -> None:
    assert total([Line("a", 250, 2)]) == 500
