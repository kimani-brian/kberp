"""P1: RFQs, vendor prices, confirmation and receipt requests."""

from __future__ import annotations

import datetime as dt
import json
import re

import pytest
from conftest import action_id, csrf_from, login
from werkzeug.test import Client

from kberp.addons.purchase.services.reports import purchase_html
from kberp.addons.purchase.services.vendor_pricing import vendor_price
from kberp.env import Env
from kberp.orm.model import ValidationError
from kberp.services.actions import invoke
from kberp.web.app import Application

RFQ = "purchase.action_rfq"


@pytest.fixture()
def admin(client):
    return login(client)


def _vendor(env: Env) -> int:
    return env["core.partner"].search([("name", "=", "Demo Supplier")], limit=1)[0]


def _product(env: Env) -> int:
    product_ids = env["purchase.vendor_price"].read(
        env["purchase.vendor_price"].search([], limit=1)
    )
    return product_ids[0]["product_id"]["id"] if product_ids else env["core.product_template"].search([], limit=1)[0]


def _order(env: Env, qty: float = 5, **overrides):
    lines = overrides.pop(
        "order_line",
        [{"product_id": _product(env), "name": "Pallet", "qty": qty}],
    )
    return env["purchase.order"].create(
        {"partner_id": _vendor(env), "order_line": lines, **overrides}
    )


def test_vendor_price_precedence_and_dates(env):
    vendor = _vendor(env)
    product = _product(env)
    assert vendor_price(env, partner_id=vendor, product_id=product, qty=1)["price"] == 900
    assert vendor_price(env, partner_id=vendor, product_id=product, qty=20)["price"] == 850
    assert vendor_price(env, partner_id=vendor, product_id=product, qty=1, date=dt.date(2000, 1, 1)) is None


def test_rfq_defaults_price_from_vendor_and_numbers_sequentially(env):
    first = _order(env, qty=1)
    second = _order(env, qty=20)
    rows = env["purchase.order"].read([first, second])
    assert rows[0]["name"] != rows[1]["name"]
    assert rows[0]["order_line"][0]["price_unit"] == 900
    assert rows[1]["order_line"][0]["price_unit"] == 850
    assert rows[0]["buyer_id"] or rows[0]["buyer_id"] is None
    assert rows[0]["currency_id"]


def test_totals_include_taxes(env):
    vat = env["accounting.tax"].search([("amount", "=", 16)], limit=1)[0]
    order_id = _order(env, qty=2, order_line=[
        {"product_id": _product(env), "name": "Pallet", "qty": 2, "price_unit": 1000, "tax_ids": [vat]}
    ])
    row = env["purchase.order"].read([order_id])[0]
    assert row["amount_untaxed"] == 2000
    assert row["amount_tax"] == 320
    assert row["amount_total"] == 2320


def test_confirm_creates_one_receipt_and_state_changes(app: Application, env):
    order_id = _order(env, qty=2)
    assert invoke(env, "purchase.order", "action_send", order_id)["state"] == "sent"
    result = invoke(env, "purchase.order", "action_confirm", order_id)
    assert result["state"] == "purchase"
    order = env["purchase.order"].read([order_id])[0]
    picking_ids = env["inventory.picking"].search([("origin", "=", order["name"])])
    assert len(picking_ids) == 1
    picking = env["inventory.picking"].read(picking_ids)[0]
    assert picking["picking_type"] == "in"
    assert picking["partner_id"]["id"] == order["partner_id"]["id"]
    with pytest.raises(ValidationError, match="cannot confirm"):
        invoke(env, "purchase.order", "action_confirm", order_id)


def test_confirm_stamps_the_confirmation_date_and_reset_clears_it(env):
    order_id = _order(env, qty=1)
    invoke(env, "purchase.order", "action_confirm", order_id)
    confirmed = env["purchase.order"].read([order_id])[0]
    assert confirmed["date_approve"] is not None
    assert confirmed["date_approve"] == confirmed["date_order"]
    invoke(env, "purchase.order", "action_cancel", order_id)
    invoke(env, "purchase.order", "action_reset", order_id)
    reset = env["purchase.order"].read([order_id])[0]
    assert reset["state"] == "draft"
    assert reset["date_approve"] is None


def test_receive_opens_the_receipt_created_for_the_order(env):
    order_id = _order(env, qty=2)
    invoke(env, "purchase.order", "action_confirm", order_id)
    order = env["purchase.order"].read([order_id])[0]
    picking_id = env["inventory.picking"].search([("origin", "=", order["name"])])[0]
    result = invoke(env, "purchase.order", "action_receive", order_id)
    receipts = action_id(env, "inventory.action_receipt")
    assert result["url"] == f"/apps/inventory/action/{receipts}/{picking_id}"


def test_po_form_receipt_smart_button_filters_the_receipt_list(admin, env):
    from urllib.parse import quote

    first = _order(env, qty=2)
    second = _order(env, qty=3)
    invoke(env, "purchase.order", "action_confirm", first)
    invoke(env, "purchase.order", "action_confirm", second)
    first_name = env["purchase.order"].read([first])[0]["name"]
    second_name = env["purchase.order"].read([second])[0]["name"]
    first_receipt = env["inventory.picking"].read(
        env["inventory.picking"].search([("origin", "=", first_name)])
    )[0]["name"]
    second_receipt = env["inventory.picking"].read(
        env["inventory.picking"].search([("origin", "=", second_name)])
    )[0]["name"]

    aid = action_id(env, RFQ)
    page = admin.get(f"/apps/purchase/action/{aid}/{first}").get_data(as_text=True)
    assert "<span>Receipt</span>" in page
    assert f"origin={quote(first_name)}" in page
    assert "Confirm Order" not in page  # confirmed orders show business actions only

    receipts = action_id(env, "inventory.action_receipt")
    filtered = admin.get(
        f"/apps/inventory/action/{receipts}?origin={quote(first_name)}"
    ).get_data(as_text=True)
    assert first_receipt in filtered
    assert second_receipt not in filtered
    assert f"Source: {first_name}" in filtered


def test_confirm_rolls_back_when_receipt_fails(app: Application, env, monkeypatch):
    from kberp.addons.purchase.services import orders

    order_id = _order(env, qty=1)

    def broken(*args, **kwargs):
        raise RuntimeError("warehouse offline")

    monkeypatch.setattr(orders, "create_receipt", broken)
    with pytest.raises(RuntimeError, match="warehouse offline"):
        invoke(env, "purchase.order", "action_confirm", order_id)
    order = env["purchase.order"].read([order_id])[0]
    assert order["state"] == "draft"
    assert not env["inventory.picking"].search([("origin", "=", order["name"])])


def test_cancel_cancels_the_linked_receipt(env):
    order_id = _order(env, qty=1)
    invoke(env, "purchase.order", "action_confirm", order_id)
    order = env["purchase.order"].read([order_id])[0]
    picking_id = env["inventory.picking"].search([("origin", "=", order["name"])])[0]
    result = invoke(env, "purchase.order", "action_cancel", order_id)
    assert result["pickings_cancelled"] == 1
    assert env["inventory.picking"].read([picking_id])[0]["state"] == "cancel"
    assert env["purchase.order"].read([order_id])[0]["state"] == "cancel"


def test_confirm_requires_a_vendor_and_lines(env):
    order_id = env["purchase.order"].create(
        {
            "partner_id": _vendor(env),
            "order_line": [],
        }
    )
    with pytest.raises(ValidationError, match="at least one order line"):
        invoke(env, "purchase.order", "action_confirm", order_id)


def test_printable_order_includes_vendor_and_lines(admin: Client, env):
    order_id = _order(env, qty=3)
    html = purchase_html(env, order_id)
    assert "Demo Supplier" in html
    assert "Pallet" in html
    aid = action_id(env, RFQ)
    page = admin.get(f"/apps/purchase/action/{aid}/{order_id}").get_data(as_text=True)
    assert "Print" in page
    assert "Confirm Order" in page
    assert "/report/quotation" in page


def test_new_rfq_toolbar_shows_odoo_action_buttons(admin: Client, env):
    aid = action_id(env, RFQ)
    page = admin.get(f"/apps/purchase/action/{aid}/new").get_data(as_text=True)
    for label in ("Send RFQ", "Confirm Order", "Print", "Cancel"):
        assert label in page
    # Print follows Confirm Order and precedes Cancel, as the report's `after`
    # attribute declares.
    assert page.index("Send RFQ") < page.index("Confirm Order")
    assert page.index("Confirm Order") < page.index("Print") < page.index("Cancel")


def test_new_rfq_button_saves_then_acts(admin: Client, env):
    aid = action_id(env, RFQ)
    base = f"/apps/purchase/action/{aid}"
    token = csrf_from(admin, base + "/new")
    response = admin.post(
        base + "/new",
        data={
            "csrf_token": token,
            "partner_id": str(_vendor(env)),
            "object_action": "action_send",
        },
    )
    assert response.status_code == 302
    location = response.headers["Location"]
    assert re.fullmatch(re.escape(base) + r"/\d+", location)
    order_id = int(location.rsplit("/", 1)[1])
    assert env["purchase.order"].read([order_id])[0]["state"] == "sent"


def test_new_rfq_confirm_failure_keeps_the_saved_draft(admin: Client, env):
    aid = action_id(env, RFQ)
    token = csrf_from(admin, "/apps")
    response = admin.post(
        "/web/rpc",
        data=json.dumps(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "view.save",
                "params": {
                    "app": "purchase",
                    "action_id": aid,
                    "id": None,
                    "values": {"partner_id": _vendor(env)},
                    "object_action": "action_confirm",
                },
            }
        ),
        content_type="application/json",
        headers={"X-CSRF-Token": token},
    )
    result = response.get_json()["result"]
    assert result["ok"] is False
    assert "at least one order line" in result["message"]
    order = env["purchase.order"].read([result["record_id"]])[0]
    assert order["state"] == "draft"


def test_purchase_screens_are_available(admin: Client, env):
    page = admin.get("/apps/purchase", follow_redirects=True).get_data(as_text=True)
    assert "Requests for Quotation" in page
    assert "Vendor Pricelists" in page
    aid = action_id(env, RFQ)
    listing = admin.get(f"/apps/purchase/action/{aid}").get_data(as_text=True)
    assert "Requests for Quotation" in listing
