"""Web tests: login, launcher, app shells, generic views, ACLs and JSON-RPC."""

from __future__ import annotations

import datetime as dt
import json
import re
import uuid
from urllib.parse import parse_qs, urlsplit

import pytest
from conftest import action_id, csrf_from, login

from kberp.orm.model import ValidationError
from kberp.web import views


def _html(response) -> str:
    return response.get_data(as_text=True)


@pytest.fixture()
def admin(client):
    return login(client)


def _contacts_action(env) -> int:
    return action_id(env, "contacts.action_partner")


# -- authentication --------------------------------------------------------
def test_anonymous_is_redirected_to_login(client):
    response = client.get("/apps")
    assert response.status_code == 302
    assert "/web/login" in response.headers["Location"]


def test_login_rejects_wrong_password(client):
    page = client.get("/web/login")
    token = re.search(r'name="csrf_token" value="([^"]+)"', _html(page)).group(1)
    response = client.post(
        "/web/login",
        data={"csrf_token": token, "login": "admin", "password": "wrong"},
    )
    assert response.status_code == 200
    assert "Wrong login or password" in _html(response)


def test_login_without_csrf_is_rejected(client):
    response = client.post("/web/login", data={"login": "admin", "password": "admin"})
    assert response.status_code == 200
    assert "session expired" in _html(response).lower()


def test_login_and_logout_roundtrip(client):
    login(client)
    assert client.get("/apps").status_code == 200
    token = csrf_from(client, "/apps")
    response = client.post("/web/logout", data={"csrf_token": token})
    assert response.status_code == 302
    assert client.get("/apps").status_code == 302


def test_login_next_cannot_redirect_off_site(client):
    page = client.get("/web/login")
    token = re.search(r'name="csrf_token" value="([^"]+)"', _html(page)).group(1)
    response = client.post(
        "/web/login?next=//evil.example",
        data={"csrf_token": token, "login": "admin", "password": "admin"},
    )
    assert response.status_code == 302
    assert response.headers["Location"] == "/apps"


# -- launcher and shells ---------------------------------------------------
def test_launcher_lists_five_apps_in_sequence(admin):
    html = _html(admin.get("/apps"))
    start = html.index('<section class="launcher-grid"')
    grid = html[start : html.index("</section>", start)]
    positions = [grid.index(name) for name in ("Contacts", "Sales", "Accounting", "Purchase", "Inventory")]
    assert positions == sorted(positions)
    assert grid.count('class="app-card"') == 5
    for key in ("contacts", "sales", "accounting", "purchase", "inventory"):
        assert f'href="/apps/{key}"' in grid


def test_every_app_opens_on_its_first_menu(admin):
    """Opening an app follows its first menu, including dashboard client actions."""
    for key, first_page in (
        ("contacts", "Contacts"),
        ("sales", "Quotations"),
        ("purchase", "Requests for Quotation"),
    ):
        response = admin.get(f"/apps/{key}")
        assert response.status_code == 302, key
        target = response.headers["Location"]
        assert "/action/" in target, (key, target)
        page = admin.get(target)
        assert page.status_code == 200, (key, target)
        html = _html(page)
        assert f"<h1>{first_page}</h1>" in html
        assert 'class="menubar"' in html
        for dev_copy in ("Available screens", "Delivery phase", "No screens yet", "at a glance"):
            assert dev_copy not in html

    for key, landing, quick_action in (
        ("accounting", "Accounting Dashboard", "Invoices"),
        ("inventory", "Inventory Overview", "Receipts"),
    ):
        response = admin.get(f"/apps/{key}")
        assert response.status_code == 302, key
        target = response.headers["Location"]
        assert target.startswith(f"/apps/{key}?menu="), (key, target)
        page = admin.get(target)
        assert page.status_code == 200
        html = _html(page)
        assert f"<h1>{landing}</h1>" in html
        assert 'class="kpi-grid"' in html
        assert quick_action in html
        assert 'class="dashboard-links"' in html

    launcher = _html(admin.get("/apps"))
    assert "Build status" not in launcher
    assert "walking skeleton" not in launcher


def test_contacts_list_search_and_filter(admin, env):
    aid = _contacts_action(env)
    url = f"/apps/contacts/action/{aid}"

    listing = _html(admin.get(url))
    assert "Apex Logistics Ltd" in listing
    assert "Amina Wanjiru" in listing

    search = _html(admin.get(url + "?q=Amina"))
    assert "Amina Wanjiru" in search
    assert "Acme Trading" not in search

    companies = _html(admin.get(url + "?filter=companies"))
    assert "Apex Logistics Ltd" in companies
    assert "Amina Wanjiru" not in companies

    persons = _html(admin.get(url + "?filter=persons"))
    assert "Amina Wanjiru" in persons
    assert "Acme Trading" not in persons


def test_search_can_target_a_field_and_combine_filters(admin, env):
    aid = _contacts_action(env)
    target_name = f"Specific Search {uuid.uuid4().hex[:8]}"
    partner_id = env["core.partner"].create(
        {
            "name": target_name,
            "email": f"{uuid.uuid4().hex[:8]}@example.test",
            "is_company": True,
            "active": False,
        }
    )
    url = f"/apps/contacts/action/{aid}"

    by_name = _html(
        admin.get(f"{url}?q={target_name}&search_field=name&filter=archived")
    )
    assert f'href="{url}/{partner_id}' in by_name
    by_email = _html(
        admin.get(f"{url}?q={target_name}&search_field=email&filter=archived")
    )
    assert f'href="{url}/{partner_id}' not in by_email

    combined = _html(admin.get(f"{url}?filter=companies,archived"))
    assert f'href="{url}/{partner_id}' in combined
    assert "Apex Logistics Ltd" not in combined
    assert 'option value="name" selected' in by_name
    assert "Companies" in combined and "Archived" in combined


def test_every_app_search_filter_matches_its_configured_domain(app, env):
    """Every configured app filter is accepted and contributes its XML domain."""
    for app_key in ("contacts", "sales", "accounting", "purchase", "inventory"):
        action_model = env["core.ir_act_window"]
        action_ids = action_model.search(
            [("xml_id", "like", f"{app_key}.%")], order="xml_id"
        )
        for action_row in action_model.read(action_ids):
            search_row = app._resolve_view(env, action_row["res_model"], "search")
            if search_row is None:
                continue
            search = views.search_spec(
                env[action_row["res_model"]],
                views.parse_arch(search_row["arch"]),
            )
            filters = search["filters"]
            if not filters:
                continue

            action_domain = views.parse_domain(action_row.get("domain"))
            payload = app._list_payload(env, app_key, action_row["id"])
            for flt in payload["search"]["filters"]:
                filtered_payload = app._list_payload(
                    env, app_key, action_row["id"], filter_name=flt["name"]
                )
                model = env[action_row["res_model"]]
                expected_total = model.search_count(
                    [*action_domain, *flt["domain"]]
                )
                assert filtered_payload["total"] == expected_total, (
                    app_key,
                    action_row["xml_id"],
                    flt["name"],
                )
                assert filtered_payload["selected_filters"] == [flt["name"]]


def test_sales_and_purchase_filters_match_the_selected_order_stage(app, env, admin):
    """Keep order-stage filters consistent with the action and clarify empty lists."""
    cases = (
        ("sales.action_quotation", {"draft", "sent"}, {"sale", "cancelled"}, "Orders"),
        ("sales.action_sale_order", {"sale"}, {"draft", "sent", "cancelled"}, None),
        ("purchase.action_rfq", {"draft", "sent"}, {"purchase", "cancel"}, "Purchase Orders"),
        ("purchase.action_purchase_order", {"purchase"}, {"draft", "sent", "cancel"}, None),
    )
    for xml_id, expected, excluded, expected_link in cases:
        aid = action_id(env, xml_id)
        payload = app._list_payload(env, xml_id.split(".", 1)[0], aid)
        filter_names = {flt["name"] for flt in payload["search"]["filters"]}
        assert expected <= filter_names, xml_id
        assert excluded.isdisjoint(filter_names), xml_id
        assert (
            payload["empty_state_link"]["label"]
            if payload["empty_state_link"]
            else None
        ) == expected_link

    quotation_id = action_id(env, "sales.action_quotation")
    quotation_payload = app._list_payload(env, "sales", quotation_id)
    assert quotation_payload["empty_state_link"] == {
        "label": "Orders",
        "url": f"/apps/sales/action/{action_id(env, 'sales.action_sale_order')}",
    }
    rfq_id = action_id(env, "purchase.action_rfq")
    assert app._list_payload(env, "purchase", rfq_id)["empty_state_link"] == {
        "label": "Purchase Orders",
        "url": f"/apps/purchase/action/{action_id(env, 'purchase.action_purchase_order')}",
    }
    with pytest.raises(ValidationError, match="filter"):
        app._list_payload(env, "sales", quotation_id, filter_name="sale")
    html = _html(
        admin.get(
            f"/apps/sales/action/{quotation_id}?filter=draft&q=NoMatchingQuotationSearch"
        )
    )
    assert "View confirmed documents under" in html
    assert "No records are in this stage yet." in html
    assert 'class="search-query"' in html
    assert re.search(r'class="search-query".*?class="filter-chips"', html, re.DOTALL)
    assert 'class="chip chip-active"' in html


def test_form_shows_chatter_in_a_right_hand_rail(admin, env):
    """Record forms put the document on the left and chatter on the right."""
    aid = _contacts_action(env)
    partner_id = env["core.partner"].create({"name": f"Chatter Rail {uuid.uuid4().hex[:6]}"})
    html = _html(admin.get(f"/apps/contacts/action/{aid}/{partner_id}"))
    assert 'class="form-layout"' in html
    assert 'class="form-main"' in html
    assert '<aside class="chatter-side"' in html
    assert 'class="panel chatter"' in html
    assert "Add note" in html
    assert "chatter-toolbar" in html
    for label in ("Send message", "Log note", "Activity"):
        assert label in html
    assert 'class="form-toolbar"' in html
    assert 'class="favourite-btn"' in html


def test_invoice_search_handles_many2one_fields(admin, env):
    """A search view may list a many2one; text search must not ILIKE its id."""
    aid = action_id(env, "accounting.action_invoice")
    origin = f"WEB-SEARCH-{uuid.uuid4().hex[:8]}"
    partner_name = f"Search Partner {uuid.uuid4().hex[:6]}"
    partner_id = env["core.partner"].create({"name": partner_name})
    product_id = env["core.product_template"].search([], limit=1)[0]
    journal_id = env["accounting.journal"].search([("code", "=", "SAL")], limit=1)[0]
    move_id = env["accounting.move"].create(
        {
            "move_type": "out_invoice",
            "journal_id": journal_id,
            "date": dt.date.today(),
            "partner_id": partner_id,
            "company_id": 1,
            "origin": origin,
            "line_ids": [
                {"product_id": product_id, "name": "Search line", "qty": 1, "price_unit": 100}
            ],
        }
    )
    move_name = env["accounting.move"].read([move_id])[0]["name"]

    url = f"/apps/accounting/action/{aid}"
    by_origin = admin.get(f"{url}?q={origin}")
    assert by_origin.status_code == 200
    # The origin is echoed in the search box; the partner name proves the row
    # carrying that origin was actually returned.
    assert partner_name in _html(by_origin)

    by_partner = admin.get(f"{url}?q={partner_name}")
    assert by_partner.status_code == 200
    # Once in the search input and once in the matching row.
    assert _html(by_partner).count(partner_name) >= 2

    by_wrong_field = _html(
        admin.get(f"{url}?q={move_name}&search_field=partner_id")
    )
    assert f'href="{url}/{move_id}' not in by_wrong_field


def test_product_kanban_cards_show_currency_price_and_on_hand(admin, app, env):
    from kberp.addons.inventory.services import api as stock

    product_name = f"Card product {uuid.uuid4().hex[:8]}"
    uom_id = env["core.uom"].search([], limit=1)[0]
    product_id = env["core.product_template"].create(
        {
            "name": product_name,
            "list_price": 1234.5,
            "type": "goods",
            "uom_id": uom_id,
        }
    )
    with app.db.transaction():
        receipt_id = stock.create_receipt(
            env,
            origin=f"TEST/PRODUCT/CARD/{uuid.uuid4().hex[:8]}",
            partner_id=1,
            company_id=1,
            lines=[{"product_id": product_id, "name": product_name, "qty": 7.5}],
        )
        stock.validate(env, receipt_id)

    company = env["core.company"].read(env["core.company"].search([], limit=1))[0]
    currency = env["core.currency"].read([company["currency_id"]["id"]])[0]
    uom = env["core.uom"].read([uom_id])[0]
    aid = action_id(env, "base.action_product_template")
    response = admin.get(
        f"/apps/inventory/action/{aid}?view=kanban&q={product_name.replace(' ', '+')}"
    )
    html = _html(response)

    assert response.status_code == 200
    assert product_name in html
    assert f"Price: 1,234.50 {currency['symbol']}" in html
    assert f"On hand: 7.50 {uom['name']}" in html
    assert "Standard Price" not in html

    service_name = f"Card service {uuid.uuid4().hex[:8]}"
    env["core.product_template"].create(
        {"name": service_name, "list_price": 89.99, "type": "service"}
    )
    service_page = admin.get(
        f"/apps/inventory/action/{aid}?view=kanban&q={service_name.replace(' ', '+')}"
    )
    service_html = _html(service_page)
    assert service_page.status_code == 200
    assert "Price: 89.99" in service_html
    assert "On hand:" not in service_html


def test_contacts_list_has_no_n_plus_one(admin, env, app, monkeypatch):
    aid = _contacts_action(env)
    url = f"/apps/contacts/action/{aid}"
    calls: list[str] = []
    original = app.db.fetch_all

    def counting(query, params=None):
        calls.append(str(query))
        return original(query, params)

    monkeypatch.setattr(app.db, "fetch_all", counting)
    assert admin.get(url).status_code == 200
    first = len(calls)

    extra = [
        env["core.partner"].create({"name": f"ZZ Extra {i:02d}"}) for i in range(10)
    ]
    calls.clear()
    try:
        assert admin.get(url).status_code == 200
        second = len(calls)
    finally:
        env["core.partner"].unlink(extra)

    assert second <= first + 1, f"row count changed the query count: {first} -> {second}"
    assert second <= 75, f"list path issued {second} queries"


def test_view_path_comes_from_the_database(admin, env):
    """The renderer never hard-codes labels: it renders the stored arch."""
    aid = _contacts_action(env)
    view = env["core.ir_ui_view"]
    view_id = view.search([("model", "=", "core.partner"), ("type", "=", "list")], limit=1)[0]
    original = view.read([view_id])[0]["arch"]
    renamed = original.replace('string="Email"', 'string="Primary Email"')
    view.write([view_id], {"arch": renamed})
    try:
        html = _html(admin.get(f"/apps/contacts/action/{aid}"))
        assert "Primary Email" in html
        assert '"Email"' not in html
    finally:
        view.write([view_id], {"arch": original})


# -- generic forms ---------------------------------------------------------
def test_create_and_edit_partner_writes_audit_and_chatter(admin, env):
    aid = _contacts_action(env)
    base = f"/apps/contacts/action/{aid}"
    tag = f"Form {uuid.uuid4().hex[:8]}"

    token = csrf_from(admin, base + "/new")
    response = admin.post(
        base + "/new",
        data={
            "csrf_token": token,
            "name": tag,
            "is_company": "on",
            "active": "on",
            "type": "contact",
            "email": "form@example.test",
            "city": "Eldoret",
        },
    )
    assert response.status_code == 302
    location = response.headers["Location"]
    assert re.fullmatch(re.escape(base) + r"/\d+", location)
    record_id = int(location.rsplit("/", 1)[1])

    row = env["core.partner"].read([record_id])[0]
    assert row["name"] == tag
    assert row["is_company"] is True
    assert row["city"] == "Eldoret"
    admin_id = env["core.user"].search([("login", "=", "admin")], limit=1)[0]
    assert row["create_uid"]["id"] == admin_id
    assert row["write_uid"]["id"] == admin_id

    messages = env["chatter.message"].search(
        [("model", "=", "core.partner"), ("res_id", "=", record_id)]
    )
    assert len(messages) == 1
    note = env["chatter.message"].read(messages)[0]
    assert note["body"] == "Contact created."
    assert note["author_id"]["id"] == admin_id

    page = _html(admin.get(location))
    assert tag in page
    assert "Contact created." in page

    edit_token = csrf_from(admin, location)
    response = admin.post(
        location,
        data={
            "csrf_token": edit_token,
            "name": tag + " (edited)",
            "active": "on",
            "type": "contact",
            "email": "edited@example.test",
        },
    )
    assert response.status_code == 302
    row = env["core.partner"].read([record_id])[0]
    assert row["name"].endswith("(edited)")
    assert row["email"] == "edited@example.test"
    assert row["city"] is None  # an empty input clears the field on edit
    notes = env["chatter.message"].search(
        [("model", "=", "core.partner"), ("res_id", "=", record_id)]
    )
    assert len(notes) == 2


def test_required_field_validation(admin, env):
    aid = _contacts_action(env)
    base = f"/apps/contacts/action/{aid}/new"
    token = csrf_from(admin, base)
    response = admin.post(base, data={"csrf_token": token, "name": "", "active": "on"})
    assert response.status_code == 302
    page = _html(admin.get(response.headers["Location"]))
    assert "required" in page.lower()


def test_create_product_through_settings(admin, env):
    aid = action_id(env, "base.action_product_template")
    base = f"/apps/settings/action/{aid}"
    token = csrf_from(admin, base + "/new")
    tag = f"Product {uuid.uuid4().hex[:8]}"
    response = admin.post(
        base + "/new",
        data={
            "csrf_token": token,
            "name": tag,
            "default_code": "TST-001",
            "type": "goods",
            "active": "on",
            "list_price": "1250.50",
            "standard_price": "900",
        },
    )
    assert response.status_code == 302
    ids = env["core.product_template"].search([("name", "=", tag)])
    assert len(ids) == 1
    row = env["core.product_template"].read(ids)[0]
    assert str(row["list_price"]) == "1250.5000"
    assert row["type"] == "goods"


# -- access control --------------------------------------------------------
@pytest.fixture()
def viewer(app):
    login_name = f"viewer-{uuid.uuid4().hex[:8]}"
    app.auth.create_user(login_name, "viewer-pass", "Viewer", ["base.group_user"])
    from werkzeug.test import Client

    client = Client(app)
    login(client, login_name, "viewer-pass")
    return client


def test_restricted_user_cannot_open_settings(viewer):
    response = viewer.get("/settings")
    assert response.status_code == 403
    assert "Access denied" in _html(response)


def test_restricted_user_is_read_only(viewer, env):
    aid = _contacts_action(env)
    listing = viewer.get(f"/apps/contacts/action/{aid}")
    assert listing.status_code == 200
    assert "Apex Logistics Ltd" in _html(listing)

    before = env["core.partner"].search_count([])
    token = csrf_from(viewer, f"/apps/contacts/action/{aid}/new")
    response = viewer.post(
        f"/apps/contacts/action/{aid}/new",
        data={"csrf_token": token, "name": "Forbidden Contact", "active": "on"},
    )
    assert response.status_code == 302
    assert env["core.partner"].search_count([]) == before
    page = _html(viewer.get(response.headers["Location"]))
    assert "cannot create" in page


def test_missing_app_returns_404_page(admin):
    response = admin.get("/apps/does-not-exist")
    assert response.status_code == 404
    assert "Page not found" in _html(response)


def test_static_assets_are_served(admin):
    response = admin.get("/static/css/kberp.css")
    assert response.status_code == 200
    assert ":root" in _html(response)
    assert admin.get("/static/../app.py").status_code == 404


# -- JSON-RPC --------------------------------------------------------------
def _rpc(client, method, params, token):
    return client.post(
        "/web/rpc",
        data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}),
        content_type="application/json",
        headers={"X-CSRF-Token": token},
    )


def test_rpc_search_read(admin):
    token = csrf_from(admin, "/apps")
    response = _rpc(
        admin,
        "model.search_read",
        {
            "model": "core.partner",
            "domain": [("name", "ilike", "Amina")],
            "fields": ["name", "email"],
            "order": "name",
        },
        token,
    )
    payload = json.loads(_html(response))
    assert payload["result"][0]["name"] == "Amina Wanjiru"
    assert "id" in payload["result"][0]


def test_rpc_requires_authentication(client):
    response = _rpc(
        client,
        "model.search_read",
        {"model": "core.partner"},
        "not-a-token",
    )
    payload = json.loads(_html(response))
    assert payload["error"]["code"] == -32000
    assert "Authentication required" in payload["error"]["message"]


def test_rpc_rejects_bad_csrf(admin):
    response = _rpc(
        admin,
        "model.search_read",
        {"model": "core.partner"},
        "wrong",
    )
    payload = json.loads(_html(response))
    assert "Invalid CSRF token" in payload["error"]["message"]


def test_rpc_create_and_unlink(admin, env):
    token = csrf_from(admin, "/apps")
    tag = f"RPC {uuid.uuid4().hex[:8]}"
    created = json.loads(
        _html(
            _rpc(
                admin,
                "model.create",
                {"model": "core.partner", "values": {"name": tag}},
                token,
            )
        )
    )
    record_id = created["result"]["id"]
    assert env["core.partner"].read([record_id])[0]["name"] == tag
    deleted = json.loads(
        _html(_rpc(admin, "model.unlink", {"model": "core.partner", "ids": [record_id]}, token))
    )
    assert deleted["result"]["deleted"] == 1


# -- C1 form surfaces ------------------------------------------------------
def _create_partner(env, values=None):
    return env["core.partner"].create(
        {"name": f"Test {uuid.uuid4().hex[:8]}", "is_company": True, **(values or {})}
    )


def _clear_chatter(env, model_name: str, res_id: int) -> None:
    every_row = env.with_context(active_test=False)
    for chatter_model in ("chatter.activity", "chatter.follower", "chatter.message"):
        model = every_row[chatter_model]
        ids = model.search([("model", "=", model_name), ("res_id", "=", res_id)])
        if ids:
            model.unlink(ids)


def test_partner_form_renders_tabs_and_smart_buttons(admin, env):
    company = _create_partner(env)
    person = _create_partner(env, {"parent_id": company, "type": "contact"})
    aid = _contacts_action(env)
    url = f"/apps/contacts/action/{aid}/{company}"
    try:
        page = _html(admin.get(url))
        assert 'class="form-tabs"' in page
        for tab in ("Contacts", "Sales &amp; Purchase", "Invoicing", "Notes"):
            assert tab in page
        assert 'class="smart-buttons"' in page
        addresses = re.search(
            r'<a class="smart-button[^"]*"[^>]*>\s*<strong>(\d+)</strong>\s*<span>Addresses</span>',
            page,
        )
        assert addresses and addresses.group(1) == "1"

        token = csrf_from(admin, url)
        payload = json.loads(
            _html(
                _rpc(
                    admin,
                    "view.form",
                    {"app": "contacts", "action_id": aid, "id": company},
                    token,
                )
            )
        )
        result = payload["result"]
        assert [page["title"] for page in result["spec"]["pages"]] == [
            "Contacts",
            "Sales & Purchase",
            "Invoicing",
            "Notes",
        ]
        assert [button["label"] for button in result["smart_buttons"]] == [
            "Addresses",
            "Bank Accounts",
            "Sales",
            "Purchases",
            "Invoiced",
            "Vendor Bills",
        ]
        assert all(button.get("url") for button in result["smart_buttons"])
        button_urls = {
            button["key"]: urlsplit(button["url"])
            for button in result["smart_buttons"]
        }
        expected_actions = {
            "addresses": ("contacts", aid, "parent_id"),
            "bank_accounts": (
                "contacts",
                action_id(env, "contacts.action_bank_account"),
                "partner_id",
            ),
            "sales": ("sales", action_id(env, "sales.action_sale_order"), "partner_id"),
            "purchases": (
                "purchase",
                action_id(env, "purchase.action_purchase_order"),
                "partner_id",
            ),
            "invoiced": (
                "accounting",
                action_id(env, "accounting.action_invoice"),
                "partner_id",
            ),
            "vendor_bills": (
                "accounting",
                action_id(env, "accounting.action_bill"),
                "partner_id",
            ),
        }
        for key, (app, action, relation) in expected_actions.items():
            parts = button_urls[key]
            assert parts.path == f"/apps/{app}/action/{action}"
            params = parse_qs(parts.query)
            assert params["smart_scope"] == ["1"]
            assert params[relation] == [str(company)]

        assert parse_qs(button_urls["invoiced"].query)["move_type"] == [
            "out_invoice,out_refund"
        ]
        assert parse_qs(button_urls["vendor_bills"].query)["move_type"] == [
            "in_invoice,in_refund"
        ]

        linked_addresses = json.loads(
            _html(
                _rpc(
                    admin,
                    "view.load",
                    {
                        "app": "contacts",
                        "action_id": aid,
                        "smart_scope": "1",
                        "parent_id": company,
                    },
                    token,
                )
            )
        )["result"]
        assert linked_addresses["total"] == 1
        assert linked_addresses["related_filters"] == {"parent_id": company}
    finally:
        env["core.partner"].unlink([person, company])


def test_product_on_hand_smart_button_opens_filtered_stock(admin, env):
    product = env["core.product_template"].create(
        {
            "name": f"Smart button product {uuid.uuid4().hex[:8]}",
            "list_price": 12,
            "standard_price": 8,
        }
    )
    product_action = action_id(env, "base.action_product_template")
    stock_action = action_id(env, "inventory.action_stock_report")
    token = csrf_from(admin, "/apps")
    try:
        form = json.loads(
            _html(
                _rpc(
                    admin,
                    "view.form",
                    {
                        "app": "sales",
                        "action_id": product_action,
                        "id": product,
                    },
                    token,
                )
            )
        )["result"]
        button = next(item for item in form["smart_buttons"] if item["key"] == "on_hand")
        parts = urlsplit(button["url"])
        assert parts.path == f"/apps/inventory/action/{stock_action}"
        assert parse_qs(parts.query) == {
            "smart_scope": ["1"],
            "product_id": [str(product)],
        }

        stock = json.loads(
            _html(
                _rpc(
                    admin,
                    "view.load",
                    {
                        "app": "inventory",
                        "action_id": stock_action,
                        "smart_scope": "1",
                        "product_id": product,
                    },
                    token,
                )
            )
        )["result"]
        expected = env["inventory.quant"].search_count([("product_id", "=", product)])
        assert stock["total"] == expected
        assert stock["related_filters"] == {"product_id": product}
    finally:
        env["core.product_template"].unlink([product])


def test_chatter_note_follow_activity_and_done(admin, env):
    partner = _create_partner(env)
    aid = _contacts_action(env)
    url = f"/apps/contacts/action/{aid}/{partner}"
    try:
        token = csrf_from(admin, url)

        response = admin.post(
            f"{url}/note", data={"csrf_token": token, "body": "Called the customer."}
        )
        assert response.status_code == 302
        messages = env["chatter.message"].search(
            [
                ("model", "=", "core.partner"),
                ("res_id", "=", partner),
                ("body", "=", "Called the customer."),
            ]
        )
        assert len(messages) == 1

        response = admin.post(f"{url}/follow", data={"csrf_token": token})
        assert response.status_code == 302
        followers = env["chatter.follower"].search(
            [("model", "=", "core.partner"), ("res_id", "=", partner)]
        )
        assert len(followers) == 1

        activity_type = env["chatter.activity_type"].search([("name", "=", "Call")], limit=1)[0]
        response = admin.post(
            f"{url}/activity",
            data={
                "csrf_token": token,
                "activity_type_id": str(activity_type),
                "summary": "Follow up",
                "date_deadline": "2026-12-01",
                "note": "Ask about the renewal",
            },
        )
        assert response.status_code == 302
        activities = env["chatter.activity"].search(
            [("model", "=", "core.partner"), ("res_id", "=", partner)]
        )
        assert len(activities) == 1
        activity = env["chatter.activity"].read(activities)[0]
        assert activity["summary"] == "Follow up"
        assert str(activity["date_deadline"]) == "2026-12-01"

        # The activity is visible on the form before it is completed.
        page = _html(admin.get(url))
        assert "Follow up" in page
        assert "Schedule an activity" in page

        # An activity cannot be completed through a form for another record.
        other = _create_partner(env)
        try:
            response = admin.post(
                f"/apps/contacts/action/{aid}/{other}/activity/{activities[0]}/done",
                data={"csrf_token": token},
            )
            assert response.status_code == 404
        finally:
            env["core.partner"].unlink([other])

        response = admin.post(f"{url}/activity/{activities[0]}/done", data={"csrf_token": token})
        assert response.status_code == 302
        done = env["chatter.activity"].read(activities)[0]
        assert done["state"] == "done"
        assert done["active"] is False
        notes = env["chatter.message"].search(
            [("model", "=", "core.partner"), ("res_id", "=", partner), ("message_type", "=", "note")]
        )
        assert any("Activity done" in note["body"] for note in env["chatter.message"].read(notes))
    finally:
        _clear_chatter(env, "core.partner", partner)
        env["core.partner"].unlink([partner])


def test_read_only_user_cannot_write_through_rpc(viewer, env):
    partner = env["core.partner"].search([("name", "=", "Apex Logistics Ltd")], limit=1)[0]
    before = env["core.partner"].read([partner])[0]["name"]
    token = csrf_from(viewer, "/apps")
    response = _rpc(
        viewer,
        "model.write",
        {"model": "core.partner", "ids": [partner], "values": {"name": "Hijacked"}},
        token,
    )
    payload = json.loads(_html(response))
    assert payload["error"]["code"] == -32000
    assert "cannot write" in payload["error"]["message"]
    assert env["core.partner"].read([partner])[0]["name"] == before


def test_contacts_list_group_by_country_and_tags(admin, env):
    aid = _contacts_action(env)
    url = f"/apps/contacts/action/{aid}"

    page = _html(admin.get(url + "?group_by=country_id"))
    assert 'class="record-group"' in page
    assert 'class="group-head"' in page
    assert "Kenya" in page
    assert "Group By" in page

    kanban = _html(admin.get(url + "?view=kanban&group_by=country_id"))
    assert 'class="record-group"' in kanban
    assert 'class="kanban-card"' in kanban

    token = csrf_from(admin, "/apps")
    payload = json.loads(
        _html(
            _rpc(
                admin,
                "view.load",
                {
                    "app": "contacts",
                    "action_id": aid,
                    "group_by": "tag_ids",
                },
                token,
            )
        )
    )
    result = payload["result"]
    assert result["selected_group"] == "tag_ids"
    assert result["groups"]
    assert result["records"] == []
    assert all("count" in group and group["records"] for group in result["groups"])
    assert any(group["label"] == "Customer" for group in result["groups"])

    ignored = json.loads(
        _html(
            _rpc(
                admin,
                "view.load",
                {"app": "contacts", "action_id": aid, "group_by": "not_a_field"},
                token,
            )
        )
    )
    assert ignored["result"]["selected_group"] == ""
    assert ignored["result"]["groups"] == []


def test_contacts_list_statistics_column(admin, env):
    company = _create_partner(env)
    address = _create_partner(env, {"parent_id": company, "type": "invoice"})
    bank = env["core.bank"].search([], limit=1)[0]
    account = env["core.bank_account"].create(
        {"partner_id": company, "bank_id": bank, "acc_number": "0123456789"}
    )
    aid = _contacts_action(env)
    try:
        token = csrf_from(admin, "/apps")
        payload = json.loads(
            _html(
                _rpc(
                    admin,
                    "view.load",
                    {"app": "contacts", "action_id": aid},
                    token,
                )
            )
        )
        row = next(r for r in payload["result"]["records"] if r["id"] == company)
        assert row["statistics"] == {"addresses": 1, "bank_accounts": 1}

        page = _html(admin.get(f"/apps/contacts/action/{aid}"))
        assert "1 address" in page
        assert "1 bank" in page

        kanban = _html(admin.get(f"/apps/contacts/action/{aid}?view=kanban"))
        assert "1 address" in kanban
        assert 'class="kanban-stats"' in kanban
    finally:
        env["core.bank_account"].unlink([account])
        env["core.partner"].unlink([address, company])


def test_person_company_radio_renders_and_saves(admin, env):
    aid = _contacts_action(env)
    base = f"/apps/contacts/action/{aid}"

    page = _html(admin.get(base + "/new"))
    assert 'role="radiogroup"' in page
    assert 'value="1"' in page and 'value="0"' in page
    assert "Company" in page and "Person" in page

    token = csrf_from(admin, base + "/new")
    person_name = f"Person {uuid.uuid4().hex[:8]}"
    response = admin.post(
        base + "/new",
        data={"csrf_token": token, "name": person_name, "is_company": "0"},
    )
    assert response.status_code == 302
    person_id = int(response.headers["Location"].rsplit("/", 1)[1])
    person = env["core.partner"].read([person_id])[0]
    assert person["is_company"] is False

    company_name = f"Company {uuid.uuid4().hex[:8]}"
    token = csrf_from(admin, base + "/new")
    response = admin.post(
        base + "/new",
        data={"csrf_token": token, "name": company_name, "is_company": "1"},
    )
    assert response.status_code == 302
    company_id = int(response.headers["Location"].rsplit("/", 1)[1])
    company = env["core.partner"].read([company_id])[0]
    assert company["is_company"] is True

    # The JSON client sends the same strings through view.save.
    token = csrf_from(admin, "/apps")
    payload = json.loads(
        _html(
            _rpc(
                admin,
                "view.save",
                {
                    "app": "contacts",
                    "action_id": aid,
                    "values": {"name": f"RPC Person {uuid.uuid4().hex[:8]}", "is_company": "0"},
                },
                token,
            )
        )
    )
    rpc_id = payload["result"]["id"]
    assert env["core.partner"].read([rpc_id])[0]["is_company"] is False

    env["core.partner"].unlink([rpc_id, company_id, person_id])
