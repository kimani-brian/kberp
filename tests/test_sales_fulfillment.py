"""S2: delivered quantities, invoicing queues, guards and lock state."""

from __future__ import annotations

import uuid

import pytest
from conftest import action_id, login
from werkzeug.test import Client

from kberp.addons.inventory.services import api as stock
from kberp.addons.sales.services import fulfillment
from kberp.env import Env
from kberp.orm.model import ValidationError
from kberp.services.actions import invoke
from kberp.web.app import Application

TO_INVOICE = "sales.action_to_invoice"
UPSELL = "sales.action_upsell"


@pytest.fixture()
def admin(client):
    return login(client)


def _product(env: Env) -> int:
    return env["core.product_template"].search([], limit=1)[0]


def _order(
    env: Env, qty: float = 2, policy: str = "delivered", product_id: int | None = None
) -> int:
    return env["sales.order"].create(
        {
            "partner_id": 1,
            "invoice_policy": policy,
            "order_line": [
                {
                    "product_id": product_id or _product(env),
                    "name": "Pallet",
                    "qty": qty,
                    "price_unit": 1000,
                }
            ],
        }
    )


def _pickings(env: Env, order_id: int):
    order = env["sales.order"].read([order_id])[0]
    return env["inventory.picking"].search([("origin", "=", order["name"])])


def _deliver(
    env: Env, order_id: int, qty: float, product_id: int | None = None
) -> None:
    receipt = stock.create_receipt(
        env,
        origin=f"TEST/S2/RECEIPT/{uuid.uuid4().hex[:8]}",
        partner_id=1,
        company_id=1,
        lines=[{"product_id": product_id or _product(env), "name": "Pallet", "qty": qty}],
    )
    stock.validate(env, receipt)
    picking_id = _pickings(env, order_id)[0]
    move = env["inventory.move"].read(
        env["inventory.move"].search([("picking_id", "=", picking_id)])
    )[0]
    stock.set_done(env, move["id"], qty)
    stock.validate(env, picking_id)
    fulfillment.recompute(env, [order_id])


def test_partial_delivery_sets_to_invoice_and_invoice_quantities(app: Application, env):
    product_id = env["core.product_template"].create(
        {"name": f"ZZ partial sale {uuid.uuid4().hex[:8]}"}
    )
    order_id = _order(env, qty=2, product_id=product_id)
    with app.db.transaction():
        invoke(env, "sales.order", "action_confirm", order_id)
        _deliver(env, order_id, 1, product_id)
    fulfillment.recompute(env, [order_id])
    row = env["sales.order"].read([order_id])[0]
    assert row["qty_delivered"] == 1
    assert row["invoice_status"] == "to invoice"
    line = row["order_line"][0]
    assert line["qty_delivered"] == 1

    result = invoke(env, "sales.order", "action_invoice", order_id)
    invoice = env["accounting.move"].read([result["invoice_id"]])[0]
    assert invoice["state"] == "draft"
    assert invoice["origin"] == row["name"]
    product_line = next(line for line in invoice["line_ids"] if line["kind"] == "product")
    assert product_line["qty"] == 1
    fulfillment.recompute(env, [order_id])
    assert env["sales.order"].read([order_id])[0]["qty_invoiced"] == 1

    picking_id = _pickings(env, order_id)[0]
    with app.db.transaction():
        receipt_id = stock.create_receipt(
            env,
            origin=f"TEST/S2/RECEIPT/{uuid.uuid4().hex[:8]}",
            partner_id=1,
            company_id=1,
            lines=[{"product_id": product_id, "name": "Pallet", "qty": 1}],
        )
        stock.validate(env, receipt_id)
        backorder_id = env["inventory.picking"].search([("backorder_id", "=", picking_id)])[0]
        backorder_move = env["inventory.move"].search([("picking_id", "=", backorder_id)])[0]
        stock.set_done(env, backorder_move, 1)
        stock.validate(env, backorder_id)
    fulfillment.recompute(env, [order_id])

    completed = env["sales.order"].read([order_id])[0]
    assert completed["qty_delivered"] == 2
    assert completed["order_line"][0]["qty_delivered"] == 2
    second_invoice_id = invoke(env, "sales.order", "action_invoice", order_id)["invoice_id"]
    second_product_line = next(
        line
        for line in env["accounting.move"].read([second_invoice_id])[0]["line_ids"]
        if line["kind"] == "product"
    )
    assert second_product_line["qty"] == 1


def test_cancelling_order_also_cancels_open_delivery_backorders(app: Application, env):
    product_id = env["core.product_template"].create(
        {"name": f"ZZ cancel backorder {uuid.uuid4().hex[:8]}"}
    )
    with app.db.transaction():
        receipt_id = stock.create_receipt(
            env,
            origin=f"TEST/S2/RECEIPT/{uuid.uuid4().hex[:8]}",
            partner_id=1,
            company_id=1,
            lines=[{"product_id": product_id, "name": "Pallet", "qty": 2}],
        )
        stock.validate(env, receipt_id)

    order_id = env["sales.order"].create(
        {
            "partner_id": 1,
            "order_line": [
                {"product_id": product_id, "name": "Pallet", "qty": 2, "price_unit": 100}
            ],
        }
    )
    with app.db.transaction():
        invoke(env, "sales.order", "action_confirm", order_id)
        picking_id = _pickings(env, order_id)[0]
        move_id = env["inventory.move"].search([("picking_id", "=", picking_id)])[0]
        stock.set_done(env, move_id, 1)
        stock.validate(env, picking_id)

    backorder_id = env["inventory.picking"].search([("backorder_id", "=", picking_id)])[0]
    order = env["sales.order"].read([order_id])[0]
    delivery_button = next(
        button
        for button in app._smart_buttons(env, "sales.order", order_id)
        if button["key"] == "deliveries"
    )
    assert delivery_button["count"] == 2
    delivery_list = app._list_payload(
        env,
        "inventory",
        action_id(env, "inventory.action_delivery"),
        origin=order["name"],
    )
    assert delivery_list["total"] == 2

    invoke(env, "sales.order", "action_cancel", order_id)
    assert env["inventory.picking"].read([backorder_id])[0]["state"] == "cancel"


def test_same_product_lines_keep_delivery_and_invoice_quantities_separate(app: Application, env):
    product_id = env["core.product_template"].create(
        {"name": f"ZZ repeated product {uuid.uuid4().hex[:8]}", "list_price": 100}
    )
    location_id = env["inventory.location"].search(
        [("xml_id", "=", "inventory.location_stock")], limit=1
    )[0]
    with app.db.transaction():
        receipt_id = stock.create_receipt(
            env,
            origin=f"TEST/SALES/RECEIPT/{uuid.uuid4().hex[:8]}",
            partner_id=1,
            company_id=1,
            lines=[{"product_id": product_id, "name": "Repeated product", "qty": 10}],
        )
        stock.validate(env, receipt_id)

    order_id = env["sales.order"].create(
        {
            "partner_id": 1,
            "invoice_policy": "delivered",
            "order_line": [
                {"product_id": product_id, "name": "First line", "qty": 2, "price_unit": 100},
                {"product_id": product_id, "name": "Second line", "qty": 3, "price_unit": 200},
            ],
        }
    )
    with app.db.transaction():
        invoke(env, "sales.order", "action_confirm", order_id)

    assert stock.available_qty(env, product_id, location_id) == 10
    picking_id = _pickings(env, order_id)[0]
    moves = env["inventory.move"].read(
        env["inventory.move"].search([("picking_id", "=", picking_id)])
    )
    with app.db.transaction():
        invoke(env, "inventory.picking", "action_check", picking_id)

    quant_id = env["inventory.quant"].search(
        [("product_id", "=", product_id), ("location_id", "=", location_id)]
    )[0]
    assert env["inventory.quant"].read([quant_id])[0]["qty"] == 10
    assert stock.available_qty(env, product_id, location_id) == 5

    with app.db.transaction():
        for move in moves:
            stock.set_done(env, move["id"], move["qty"])
        stock.validate(env, picking_id)
    fulfillment.recompute(env, [order_id])

    order = env["sales.order"].read([order_id])[0]
    assert [line["qty_delivered"] for line in order["order_line"]] == [2, 3]
    assert stock.available_qty(env, product_id, location_id) == 5

    invoice_id = invoke(env, "sales.order", "action_invoice", order_id)["invoice_id"]
    invoice_lines = env["accounting.move_line"].read(
        env["accounting.move_line"].search([("move_id", "=", invoice_id), ("kind", "=", "product")])
    )
    assert sorted(line["qty"] for line in invoice_lines) == [2, 3]

    with app.db.transaction():
        invoke(env, "accounting.move", "action_post", invoice_id)
    fulfillment.recompute(env, [order_id])
    order = env["sales.order"].read([order_id])[0]
    assert [line["qty_invoiced"] for line in order["order_line"]] == [2, 3]
    assert order["invoice_status"] == "fully invoiced"


def test_service_order_confirms_and_invoices_without_stock_delivery(env):
    product_id = env["core.product_template"].create(
        {
            "name": f"ZZ service {uuid.uuid4().hex[:8]}",
            "type": "service",
            "list_price": 50,
        }
    )
    order_id = env["sales.order"].create(
        {
            "partner_id": 1,
            "order_line": [
                {"product_id": product_id, "name": "Consulting", "qty": 2, "price_unit": 50}
            ],
        }
    )

    invoke(env, "sales.order", "action_confirm", order_id)

    order = env["sales.order"].read([order_id])[0]
    assert not env["inventory.picking"].search([("origin", "=", order["name"])])
    invoice_id = invoke(env, "sales.order", "action_invoice", order_id)["invoice_id"]
    invoice_line = next(
        line
        for line in env["accounting.move"].read([invoice_id])[0]["line_ids"]
        if line["kind"] == "product"
    )
    assert invoice_line["qty"] == 2


def test_posting_an_invoice_completes_the_order(app: Application, env):
    order_id = _order(env, qty=2)
    with app.db.transaction():
        invoke(env, "sales.order", "action_confirm", order_id)
        _deliver(env, order_id, 2)
    invoice_id = invoke(env, "sales.order", "action_invoice", order_id)["invoice_id"]
    with app.db.transaction():
        invoke(env, "accounting.move", "action_post", invoice_id)
    fulfillment.recompute(env, [order_id])
    row = env["sales.order"].read([order_id])[0]
    assert row["qty_invoiced"] == 2
    assert row["invoice_status"] == "fully invoiced"
    with pytest.raises(ValidationError, match="nothing left to invoice"):
        invoke(env, "sales.order", "action_invoice", order_id)


def test_ordered_policy_invoices_the_full_order_after_partial_delivery(app: Application, env):
    order_id = _order(env, qty=4, policy="ordered")
    with app.db.transaction():
        invoke(env, "sales.order", "action_confirm", order_id)
        _deliver(env, order_id, 1)
    invoice_id = invoke(env, "sales.order", "action_invoice", order_id)["invoice_id"]
    line = next(
        row
        for row in env["accounting.move"].read([invoice_id])[0]["line_ids"]
        if row["kind"] == "product"
    )
    assert line["qty"] == 4


def test_over_invoicing_marks_upselling(app: Application, env):
    from kberp.addons.accounting.services.api import create_invoice

    order_id = _order(env, qty=1)
    with app.db.transaction():
        invoke(env, "sales.order", "action_confirm", order_id)
    name = env["sales.order"].read([order_id])[0]["name"]
    invoice_id = create_invoice(
        env,
        partner_id=1,
        company_id=1,
        origin=name,
        lines=[{"product_id": _product(env), "name": "Pallet", "qty": 3, "price_unit": 1000}],
    )
    with app.db.transaction():
        invoke(env, "accounting.move", "action_post", invoice_id)
    fulfillment.recompute(env, [order_id])
    assert env["sales.order"].read([order_id])[0]["invoice_status"] == "upselling"


def test_locked_order_rejects_writes_and_unlock_restores_editing(app: Application, env):
    order_id = _order(env)
    with app.db.transaction():
        invoke(env, "sales.order", "action_confirm", order_id)
    assert invoke(env, "sales.order", "action_lock", order_id)["locked"] is True
    with pytest.raises(ValidationError, match="is locked"):
        env["sales.order"].write([order_id], {"reference": "changed"})
    assert invoke(env, "sales.order", "action_unlock", order_id)["locked"] is False
    env["sales.order"].write([order_id], {"reference": "changed"})
    assert env["sales.order"].read([order_id])[0]["reference"] == "changed"


def test_event_handlers_are_idempotent(app: Application, env):
    order_id = _order(env, qty=2)
    with app.db.transaction():
        invoke(env, "sales.order", "action_confirm", order_id)
        _deliver(env, order_id, 1)
    from kberp.addons.sales.handlers.events import on_delivered

    payload = {"origin": env["sales.order"].read([order_id])[0]["name"]}
    on_delivered(env, payload)
    first = env["sales.order"].read([order_id])[0]["qty_delivered"]
    on_delivered(env, payload)
    assert env["sales.order"].read([order_id])[0]["qty_delivered"] == first == 1
    assert env["accounting.audit_log"].search([]) is not None


def test_queues_and_form_controls_are_available(admin: Client, env):
    page = admin.get("/apps/sales", follow_redirects=True).get_data(as_text=True)
    assert "To Invoice" in page
    assert "Orders to Upsell" in page

    order_id = _order(env)
    with app_transaction(env):
        invoke(env, "sales.order", "action_confirm", order_id)
    aid = action_id(env, TO_INVOICE)
    listing = admin.get(f"/apps/sales/action/{aid}").get_data(as_text=True)
    assert "Orders to Invoice" in listing
    form = admin.get(f"/apps/sales/action/{aid}/{order_id}").get_data(as_text=True)
    assert "Create Invoice" in form
    assert "Lock" in form


def app_transaction(env: Env):
    return env.db.transaction()
