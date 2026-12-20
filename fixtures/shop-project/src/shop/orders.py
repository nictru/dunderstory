"""Order management."""

import decimal as dec
from .pricing import discount


class Order:
    """A customer's shopping basket."""

    currency: str = "EUR"

    def total(self, amount: int) -> int:
        """Calculate the discounted total in cents."""
        return amount - discount(amount)


def _tiny() -> int:
    return 1
