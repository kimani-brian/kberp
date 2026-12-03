"""KWL contracts: list/form payloads and RPC save/delete."""

from __future__ import annotations

import json
import uuid

import pytest
from conftest import action_id, csrf_from, login


def _rpc(client, method, params, token):
    response = client.post(
        "/web/rpc",
        data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}),
        content_type="application/json",
        headers={"X-CSRF-Token": token},
    )
    return json.loads(response.get_data(as_text=True))


@pytest.fixture()
def admin(client):
    return login(client)


def _contacts(env):
    return action_id(env, "contacts.action_partner")


def test_view_load_matches_the_server_renderer(admin, env):
    aid = _contacts(env)
    token = csrf_from(admin, "/apps")
    payload = _rpc(admin, "view.load", {"app": "contacts", "action_id": aid}, token)
    data = payload["result"]

    assert data["action"]["res_model"] == "core.partner"
    assert data["spec"]["columns"][0]["name"] == "complete_name"
    assert data["total"] >= 3
    assert any(row["name"] == "Apex Logistics Ltd" for row in data["records"])
    assert data["breadcrumbs"][0]["name"] == "Contacts"
    assert data["base_url"] == f"/apps/contacts/action/{aid}"
    assert data["can_create"] is True
    assert data["can_write"] is True
    assert data["limit"] == 40

    filtered = _rpc(
        admin,
        "view.load",
        {"app": "contacts", "action_id": aid, "filter": "companies"},
        token,
    )["result"]
    assert all(row["is_company"] for row in filtered["records"])

    combined = _rpc(
        admin,
        "view.load",
        {
            "app": "contacts",
            "action_id": aid,
            "filter": "companies,archived",
            "search_field": "email",
        },
        token,
    )["result"]
    assert combined["selected_filters"] == ["companies", "archived"]
    assert combined["selected_filter"] == "companies,archived"
    assert combined["search_field"] == "email"

    searched = _rpc(
        admin, "view.load", {"app": "contacts", "action_id": aid, "q": "Amina"}, token
    )["result"]
    assert [row["name"] for row in searched["records"]] == ["Amina Wanjiru"]


def test_sales_and_purchase_view_load_scopes_filters_to_the_action(admin, env):
    token = csrf_from(admin, "/apps")
    for app_key, xml_id, expected, excluded, link_label in (
        (
            "sales",
            "sales.action_quotation",
            {"draft", "sent"},
            {"sale", "cancelled"},
            "Orders",
        ),
        (
            "purchase",
            "purchase.action_rfq",
            {"draft", "sent"},
            {"purchase", "cancel"},
            "Purchase Orders",
        ),
    ):
        data = _rpc(
            admin,
            "view.load",
            {"app": app_key, "action_id": action_id(env, xml_id)},
            token,
        )["result"]
        filters = {flt["name"] for flt in data["search"]["filters"]}
        assert expected <= filters
        assert excluded.isdisjoint(filters)
        assert data["empty_state_link"]["label"] == link_label


def test_breadcrumbs_navigate_to_parent_menu_actions(admin, env):
    purchase_action = action_id(env, "purchase.action_purchase_order")
    rfq_action = action_id(env, "purchase.action_rfq")
    purchase_menu = env["core.ir_ui_menu"].search(
        [("xml_id", "=", "purchase.menu_purchase_order_list")], limit=1
    )[0]
    rfq_menu = env["core.ir_ui_menu"].search(
        [("xml_id", "=", "purchase.menu_purchase_rfqs")], limit=1
    )[0]
    token = csrf_from(admin, "/apps")

    data = _rpc(
        admin,
        "view.load",
        {"app": "purchase", "action_id": purchase_action, "menu": purchase_menu},
        token,
    )["result"]
    crumbs = data["breadcrumbs"]

    assert data["action"]["name"] == "Purchase Orders"
    assert next(crumb for crumb in crumbs if crumb["name"] == "Orders")["url"] == (
        f"/apps/purchase/action/{rfq_action}?menu={rfq_menu}"
    )
    assert next(
        crumb for crumb in crumbs if crumb["name"] == "Purchase Orders"
    )["url"] is None
    assert crumbs[-1] == {
        "name": "Purchase Orders",
        "url": None,
        "current": True,
    }
    assert sum(crumb["name"] == "Purchase Orders" for crumb in crumbs) == 1
    assert sum(crumb["current"] for crumb in crumbs) == 1

    rfq_data = _rpc(
        admin,
        "view.load",
        {"app": "purchase", "action_id": rfq_action, "menu": rfq_menu},
        token,
    )["result"]
    assert rfq_data["breadcrumbs"] == [
        {"name": "Requests for Quotation", "url": None, "current": True}
    ]

    form = _rpc(
        admin,
        "view.form",
        {"app": "purchase", "action_id": purchase_action, "menu": purchase_menu},
        token,
    )["result"]
    assert form["breadcrumbs"][-2] == {
        "name": "Purchase Orders",
        "url": f"/apps/purchase/action/{purchase_action}?menu={purchase_menu}",
        "current": False,
    }
    assert form["breadcrumbs"][-1]["url"] is None
    assert form["breadcrumbs"][-1]["current"] is True
    assert form["breadcrumbs"][-1]["name"].startswith("New ")

    page = admin.get(
        f"/apps/purchase/action/{purchase_action}/new?menu={purchase_menu}"
    ).get_data(as_text=True)
    assert f'href="/apps/purchase/action/{rfq_action}?menu={rfq_menu}"' in page
    assert f'href="/apps/purchase/action/{purchase_action}?menu={purchase_menu}"' in page

    purchase_list = admin.get(
        f"/apps/purchase/action/{purchase_action}?menu={purchase_menu}"
    ).get_data(as_text=True)
    assert "<h1>Purchase Orders</h1>" in purchase_list
    assert 'placeholder="Search purchase orders…"' in purchase_list


def test_view_form_and_save_roundtrip(admin, env):
    aid = _contacts(env)
    token = csrf_from(admin, "/apps")
    tag = f"KWL {uuid.uuid4().hex[:8]}"

    empty = _rpc(admin, "view.form", {"app": "contacts", "action_id": aid}, token)["result"]
    assert empty["record_id"] is None
    assert empty["spec"]["groups"]
    assert empty["can_write"] is True

    saved = _rpc(
        admin,
        "view.save",
        {
            "app": "contacts",
            "action_id": aid,
            "values": {
                "name": tag,
                "is_company": True,
                "active": True,
                "type": "contact",
                "email": "kwl@example.test",
            },
        },
        token,
    )
    result = saved["result"]
    record_id = result["id"]
    assert result["ok"] is True
    assert result["message"] == "Record created."
    assert result["record_id"] == record_id
    assert result["record"]["name"] == tag
    assert result["record_url"].endswith(f"/{record_id}")

    row = env["core.partner"].read([record_id])[0]
    assert row["name"] == tag
    notes = env["chatter.message"].search(
        [("model", "=", "core.partner"), ("res_id", "=", record_id)]
    )
    assert len(notes) == 1
    assert env["chatter.message"].read(notes)[0]["body"] == "Contact created."

    edited = _rpc(
        admin,
        "view.save",
        {
            "app": "contacts",
            "action_id": aid,
            "id": record_id,
            "values": {
                "name": tag + " edited",
                "is_company": True,
                "active": True,
                "type": "contact",
                "email": "edited@example.test",
            },
        },
        token,
    )["result"]
    assert edited["message"] == "Record saved."
    assert edited["record"]["name"].endswith("edited")
    assert env["core.partner"].read([record_id])[0]["email"] == "edited@example.test"

    deleted = _rpc(
        admin, "view.unlink", {"app": "contacts", "action_id": aid, "id": record_id}, token
    )["result"]
    assert deleted["deleted"] == 1
    assert deleted["redirect"] == f"/apps/contacts/action/{aid}"
    assert not env["core.partner"].read([record_id])


def test_view_form_applies_model_defaults(admin, env):
    aid = _contacts(env)
    token = csrf_from(admin, "/apps")
    data = _rpc(admin, "view.form", {"app": "contacts", "action_id": aid}, token)["result"]

    assert data["record_id"] is None
    assert data["record"]["active"] is True
    assert data["record"]["type"] == "contact"


def test_view_save_reports_validation_errors(admin, env):
    aid = _contacts(env)
    token = csrf_from(admin, "/apps")
    response = _rpc(
        admin,
        "view.save",
        {"app": "contacts", "action_id": aid, "values": {"name": ""}},
        token,
    )
    assert response["error"]["code"] == -32000
    assert "required" in response["error"]["message"].lower()


def test_view_load_exposes_read_only_permissions(app):
    login_name = f"kwl-viewer-{uuid.uuid4().hex[:8]}"
    app.auth.create_user(login_name, "viewer-pass", "KWL Viewer", ["base.group_user"])
    from werkzeug.test import Client

    viewer = Client(app)
    login(viewer, login_name, "viewer-pass")
    aid = action_id_for(app, "contacts.action_partner")
    token = csrf_from(viewer, "/apps")
    data = _rpc(viewer, "view.load", {"app": "contacts", "action_id": aid}, token)["result"]
    assert data["can_create"] is False
    assert data["can_write"] is False
    assert data["can_unlink"] is False


def action_id_for(app, xml_id):
    from kberp.env import Env

    env = Env(app.db, registry=app.registry, su=True)
    return action_id(env, xml_id)
