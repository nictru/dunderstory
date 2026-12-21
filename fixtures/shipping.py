"""Shipping costs for a customer's basket."""


def quote_shipping(order, region, offers, expedited=False):
    total = 0
    for item in order.items:
        if item.shippable:
            if region in item.rates:
                cost = item.rates[region]
                if expedited:
                    if item.fragile or item.hazardous:
                        cost += 12
                    elif item.weight > 10:
                        cost += 8
                    else:
                        cost += 4
                for offer in offers:
                    if offer.applies_to(item):
                        cost = min(cost, offer.price)
                total += cost
            elif order.allow_backorder:
                continue
            else:
                raise ValueError("No shipping rate")

    if order.member and total > 50:
        return total - 10
    return total


def _legacy_rate(weight):
    return 3 + 2 * weight
