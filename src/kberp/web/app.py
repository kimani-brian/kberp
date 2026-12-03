"""Werkzeug application: launcher, app shell, views and JSON-RPC."""

from __future__ import annotations

import contextlib
import json
import logging
import mimetypes
import socket
import time
import uuid
from pathlib import Path
from typing import Any

import psycopg
from jinja2 import Environment, FileSystemLoader, select_autoescape
from werkzeug.exceptions import HTTPException, NotFound
from werkzeug.routing import Map, Rule
from werkzeug.utils import redirect
from werkzeug.wrappers import Request, Response

from ..config import Settings
from ..db import Database
from ..env import Env
from ..metrics import Metrics
from ..orm.domains import DomainError
from ..orm.model import AccessError, ConflictError, ValidationError
from ..registry import Registry
from ..security import constant_time_equals, new_csrf_token
from ..services import actions as object_actions
from . import bus as web_bus
from . import views
from .auth import Auth

TEMPLATES = Path(__file__).parent / "templates"
STATIC = Path(__file__).parent / "static"

PAGE_SIZE = 40
GROUP_LIMIT = 12
GROUP_PAGE_SIZE = 12

# An app whose data is not readable by every internal user is gated at the app
# URL as well as by model ACLs, so a copied deep link cannot bypass the menus.
APP_GROUPS = {
    "accounting": {
        "accounting.group_accounting_user",
        "accounting.group_accounting_manager",
        "accounting.group_accounting_auditor",
    },
}

log = logging.getLogger("kberp.web")


def _simple_domain_constraints(domain: list[Any]) -> dict[str, set[Any]]:
    """Return equality constraints only for conjunction-only domains."""
    constraints: dict[str, set[Any]] = {}
    for token in domain:
        if not isinstance(token, tuple) or len(token) != 3:
            return {}
        field, operator, value = token
        if operator == "=":
            allowed = {value}
        elif operator == "in" and isinstance(value, (list, tuple, set)):
            allowed = set(value)
        else:
            continue
        current = constraints.get(field)
        constraints[field] = allowed if current is None else current & allowed
    return constraints


# Smart buttons shown on a contact. Each entry names a real list action and a
# field used to scope that list to the contact.
SMART_BUTTONS: tuple[
    tuple[str, str, str | None, list[Any], str, str, str], ...
] = (
    ("addresses", "Addresses", None, [], "contacts.action_partner", "contacts", "parent_id"),
    ("bank_accounts", "Bank Accounts", "core.bank_account", [], "contacts.action_bank_account", "contacts", "partner_id"),
    ("sales", "Sales", "sales.order", [], "sales.action_sale_order", "sales", "partner_id"),
    ("purchases", "Purchases", "purchase.order", [], "purchase.action_purchase_order", "purchase", "partner_id"),
    (
        "invoiced",
        "Invoiced",
        "accounting.move",
        [("move_type", "in", ["out_invoice", "out_refund"])],
        "accounting.action_invoice",
        "accounting",
        "partner_id",
    ),
    (
        "vendor_bills",
        "Vendor Bills",
        "accounting.move",
        [("move_type", "in", ["in_invoice", "in_refund"])],
        "accounting.action_bill",
        "accounting",
        "partner_id",
    ),
)

class Application:
    def __init__(self, settings: Settings):
        self.settings = settings
        self.db = Database(settings)
        self.registry = Registry(settings)
        self.registry.load()
        self.auth = Auth(self.db, self.registry, settings.session_ttl)
        self.metrics = Metrics()
        self.templates = Environment(
            loader=FileSystemLoader(str(TEMPLATES)),
            autoescape=select_autoescape(["html"]),
        )
        self.templates.filters["fmt"] = self._template_format
        self.templates.globals["app_color"] = self.app_color
        self.url_map = Map(
            [
                Rule("/", endpoint="root"),
                Rule("/health", endpoint="health"),
                Rule("/healthz", endpoint="healthz"),
                Rule("/readyz", endpoint="readyz"),
                Rule("/metrics", endpoint="metrics"),
                Rule("/web/login", endpoint="login", methods=["GET", "POST"]),
                Rule("/web/logout", endpoint="logout", methods=["POST"]),
                Rule("/apps", endpoint="launcher"),
                Rule("/settings", endpoint="settings"),
                Rule("/apps/<app_key>", endpoint="app_home"),
                Rule(
                    "/apps/<app_key>/action/<int:action_id>",
                    endpoint="list_view",
                    methods=["GET"],
                ),
                Rule(
                    "/apps/<app_key>/action/<int:action_id>/new",
                    endpoint="form_new",
                    methods=["GET", "POST"],
                ),
                Rule(
                    "/apps/<app_key>/action/<int:action_id>/<int:record_id>",
                    endpoint="form_edit",
                    methods=["GET", "POST"],
                ),
                Rule(
                    "/apps/<app_key>/action/<int:action_id>/<int:record_id>/delete",
                    endpoint="delete_record",
                    methods=["POST"],
                ),
                Rule(
                    "/apps/<app_key>/action/<int:action_id>/<int:record_id>/button/<name>",
                    endpoint="object_button",
                    methods=["POST"],
                ),
                Rule(
                    "/apps/<app_key>/action/<int:action_id>/<int:record_id>/report/<name>",
                    endpoint="object_report",
                    methods=["GET"],
                ),
                Rule(
                    "/apps/<app_key>/action/<int:action_id>/<int:record_id>/note",
                    endpoint="chatter_note",
                    methods=["POST"],
                ),
                Rule(
                    "/apps/<app_key>/action/<int:action_id>/<int:record_id>/follow",
                    endpoint="chatter_follow",
                    methods=["POST"],
                ),
                Rule(
                    "/apps/<app_key>/action/<int:action_id>/<int:record_id>/activity",
                    endpoint="chatter_activity",
                    methods=["POST"],
                ),
                Rule(
                    "/apps/<app_key>/action/<int:action_id>/<int:record_id>/activity"
                    "/<int:activity_id>/done",
                    endpoint="chatter_activity_done",
                    methods=["POST"],
                ),
                Rule("/web/rpc", endpoint="rpc", methods=["POST"]),
                Rule("/web/bus", endpoint="bus", methods=["GET", "POST"]),
                Rule("/web/bus", endpoint="bus_ws", websocket=True),
                Rule("/favicon.ico", endpoint="favicon"),
                Rule("/static/<path:filename>", endpoint="static"),
            ]
        )

    # -- WSGI --------------------------------------------------------------
    def __call__(self, environ, start_response):
        request = Request(environ)
        request_id = (request.headers.get("X-Request-ID") or uuid.uuid4().hex)[:64]
        environ["kberp.request_id"] = request_id
        started = time.perf_counter()
        endpoint = "unknown"
        self.metrics.start()
        try:
            try:
                self._attach_session(request)
                adapter = self.url_map.bind_to_environ(environ)
                endpoint, values = adapter.match()
                handler = getattr(self, f"on_{endpoint}")
                if endpoint not in {
                    "root",
                    "login",
                    "static",
                    "health",
                    "healthz",
                    "readyz",
                    "metrics",
                    "logout",
                    "rpc",
                    "favicon",
                }:
                    redirect_response = self._require_login(request)
                    if redirect_response is not None:
                        response = redirect_response
                    elif endpoint != "app_home" and not self._app_allowed(
                        values.get("app_key"), self._require_state(request)["user"]
                    ):
                        raise AccessError("your user has no access to this app")
                    else:
                        response = handler(request, **values)
                else:
                    response = handler(request, **values)
            except HTTPException as exc:
                response = self._http_error(request, exc)
            except Exception as exc:  # noqa: BLE001 - last-resort guard
                response = self._error_response(request, exc)
            elapsed = time.perf_counter() - started
            if response is None:
                # A WebSocket handler owns the raw socket. Hang up before the WSGI
                # envelope finishes, otherwise Werkzeug writes HTTP headers after
                # the WebSocket frames. The write then fails as a dropped
                # connection, which the server handles without a response.
                self.metrics.finish(request.method, endpoint, 101, elapsed)
                start_response(
                    "200 OK",
                    [("Content-Type", "text/plain"), ("Content-Length", "0")],
                )
                raw = environ.get("werkzeug.socket")
                if raw is not None:
                    with contextlib.suppress(OSError):
                        raw.shutdown(socket.SHUT_RDWR)
                return []
            response.headers["X-Request-ID"] = request_id
            self.metrics.finish(request.method, endpoint, response.status_code, elapsed)
            log.info(
                "%s %s %s %.1fms request_id=%s",
                request.method,
                request.path,
                response.status_code,
                elapsed * 1000,
                request_id,
            )
            return response(environ, start_response)
        except BaseException:
            self.metrics.finish(request.method, endpoint, 500, time.perf_counter() - started)
            raise

    def _attach_session(self, request: Request) -> None:
        token = request.cookies.get(self.settings.session_cookie)
        request.environ["kberp.session"] = self.auth.load_session(token) if token else None

    # -- helpers -----------------------------------------------------------
    def _state(self, request: Request) -> dict[str, Any] | None:
        return request.environ.get("kberp.session")

    def _require_state(self, request: Request) -> dict[str, Any]:
        state = self._state(request)
        if state is None:
            raise AccessError("authentication required")
        return state

    def _env(self, request: Request, *, su: bool = False) -> Env:
        state = self._state(request)
        user = state["user"] if state else None
        return Env(
            self.db,
            registry=self.registry,
            uid=user["id"] if user else None,
            user=user,
            su=su,
        )

    def _require_login(self, request: Request) -> Response | None:
        if self._state(request) is None:
            return redirect(f"/web/login?next={request.path}")
        return None

    def _check_csrf(self, request: Request) -> None:
        state = self._state(request)
        if state is None:
            raise AccessError("no session")
        token = request.form.get("csrf_token") or request.headers.get("X-CSRF-Token")
        if not constant_time_equals(token or "", state["csrf"]):
            raise AccessError("invalid CSRF token")

    def _context(self, request: Request, **extra: Any) -> dict[str, Any]:
        state = self._state(request)
        user = state["user"] if state else None
        flash = self.auth.take_flash(state["token"]) if state else []
        context: dict[str, Any] = {
            "user": user,
            "is_admin": bool(user and user.get("is_admin")),
            "apps": self._apps(user),
            "csrf_token": state["csrf"] if state else "",
            "flash": flash,
            "menus": [],
            "current_app": None,
            "settings_url": "/settings" if user and user.get("is_admin") else None,
            "title": "KB ERP",
            "build_id": self.settings.build_id,
            "debug": self.settings.debug,
        }
        context.update(extra)
        return context

    def _render(self, template: str, context: dict[str, Any], status: int = 200) -> Response:
        html = self.templates.get_template(template).render(**context)
        return Response(html, status=status, mimetype="text/html")

    def _env_csrf(self) -> str:
        return new_csrf_token()

    # -- metadata ----------------------------------------------------------
    def app_color(self, key: str) -> str:
        return {
            "contacts": "#0E7C86",
            "sales": "#4F46E5",
            "accounting": "#1E8E5A",
            "purchase": "#B45309",
            "inventory": "#1D4ED8",
            "settings": "#5C6672",
        }.get(key, "#3D5AFE")

    def _app_name(self, app_key: str) -> str:
        manifest = self._app_manifest(app_key)
        return manifest.label if manifest else app_key

    def _apps(self, user: dict[str, Any] | None) -> list[dict[str, Any]]:
        apps = []
        for manifest in self.registry.apps():
            apps.append(
                {
                    "key": manifest.icon,
                    "name": manifest.label,
                    "sequence": manifest.sequence,
                    "summary": manifest.summary,
                }
            )
        return apps

    def _app_manifest(self, app_key: str):
        for manifest in self.registry.apps():
            if manifest.icon == app_key:
                return manifest
        return None

    def _visible(self, groups: str | None, user: dict[str, Any] | None) -> bool:
        if not groups:
            return True
        if user is None:
            return False
        if user.get("is_admin"):
            return True
        allowed = {g.strip() for g in groups.split(",") if g.strip()}
        return bool(allowed & set(user.get("group_xmlids") or []))

    def _app_allowed(self, app_key: str | None, user: dict[str, Any] | None) -> bool:
        required = APP_GROUPS.get(app_key or "")
        if not required:
            return True
        if user is None:
            return False
        if user.get("is_admin"):
            return True
        return bool(required & set(user.get("group_xmlids") or []))

    def _menu_rows(self, env: Env, user: dict[str, Any] | None) -> list[dict[str, Any]]:
        menus = env["core.ir_ui_menu"]
        ids = menus.search([], order="sequence, id")
        return menus.read(ids)

    def _app_root_menu(self, env: Env, app_key: str) -> dict[str, Any] | None:
        for row in self._menu_rows(env, None):
            if row.get("is_app") and row.get("web_icon") == app_key:
                return row
        return None

    def _menu_tree(
        self,
        env: Env,
        parent_id: int | None,
        user: dict[str, Any] | None,
        app_key: str,
    ) -> list[dict[str, Any]]:
        domain = [] if parent_id is None else [("parent_id", "=", parent_id)]
        menus = env["core.ir_ui_menu"]
        ids = menus.search(domain, order="sequence, id")
        tree = []
        for row in menus.read(ids):
            if not self._visible(row.get("groups"), user):
                continue
            node = {
                "id": row["id"],
                "name": row["name"],
                "action_type": row.get("action_type"),
                "action_id": row.get("action_id"),
                "children": self._menu_tree(env, row["id"], user, app_key),
                "url": None,
            }
            node["url"] = self._menu_url(app_key, node)
            tree.append(node)
        return tree

    def _menu_url(self, app_key: str, node: dict[str, Any]) -> str | None:
        if node["action_type"] == "window" and node["action_id"]:
            return f"/apps/{app_key}/action/{node['action_id']}?menu={node['id']}"
        if node["action_type"] == "client" and node["action_id"]:
            return f"/apps/{app_key}?menu={node['id']}"
        return None

    def _first_menu_url(self, nodes: list[dict[str, Any]]) -> str | None:
        """Return the first actionable menu, including client-action dashboards."""
        for node in nodes:
            url = node.get("url")
            if url:
                return url
            child = self._first_menu_url(node.get("children") or [])
            if child:
                return child
        return None

    def _find_menu(self, nodes: list[dict[str, Any]], menu_id: int) -> dict[str, Any] | None:
        for node in nodes:
            if node["id"] == menu_id:
                return node
            found = self._find_menu(node.get("children") or [], menu_id)
            if found:
                return found
        return None

    def _dashboard_menu_links(
        self, nodes: list[dict[str, Any]], labels: tuple[str, ...]
    ) -> list[dict[str, str]]:
        links: dict[str, dict[str, str]] = {}

        def visit(items: list[dict[str, Any]]) -> None:
            for node in items:
                if (
                    node["name"] in labels
                    and node.get("action_type") == "window"
                    and node.get("url")
                ):
                    links.setdefault(
                        node["name"], {"label": node["name"], "url": node["url"]}
                    )
                visit(node.get("children") or [])

        visit(nodes)
        return [links[label] for label in labels if label in links]

    def menu_url(self, app_key: str, node: dict[str, Any]) -> str | None:
        return self._menu_url(app_key, node)

    def _breadcrumbs(
        self,
        env: Env,
        app_key: str,
        menu_id: int | None,
        action: dict[str, Any],
        current_label: str,
        *,
        is_record: bool = False,
    ) -> list[dict[str, Any]]:
        crumbs: list[dict[str, Any]] = [
            {
                "name": self._app_name(app_key),
                "url": f"/apps/{app_key}",
                "current": False,
            }
        ]
        menu_rows = self._menu_rows(env, None) if menu_id else []
        rows: dict[int, dict[str, Any]] = {}
        children: dict[int, list[dict[str, Any]]] = {}
        chain: list[dict[str, Any]] = []
        rows = {row["id"]: row for row in menu_rows}
        for row in menu_rows:
            parent = row.get("parent_id")
            parent_id = parent.get("id") if isinstance(parent, dict) else parent
            if parent_id:
                children.setdefault(parent_id, []).append(row)

        def first_menu_url(row: dict[str, Any]) -> str | None:
            if not self._visible(row.get("groups"), env.user):
                return None
            url = self._menu_url(app_key, row)
            if url:
                return url
            for child in children.get(row["id"], []):
                url = first_menu_url(child)
                if url:
                    return url
            return None

        if menu_id:
            cursor: int | None = menu_id
            while cursor in rows:
                row = rows[cursor]
                chain.append(row)
                parent = row.get("parent_id")
                cursor = parent.get("id") if isinstance(parent, dict) else (parent or 0)

        def first_action_url(row: dict[str, Any]) -> str | None:
            if not self._visible(row.get("groups"), env.user):
                return None
            url = self._menu_url(app_key, row)
            if url and "/action/" in url:
                return url
            for child in children.get(row["id"], []):
                url = first_action_url(child)
                if url:
                    return url
            return None

        def targets_action(url: str | None, action_id: int) -> bool:
            if url is None or "/action/" not in url:
                return False
            target_id = url.split("/action/", 1)[1].split("/", 1)[0].split("?", 1)[0]
            return target_id == str(action_id)

        if not is_record and menu_id:
            root = self._app_root_menu(env, app_key)
            if root and targets_action(first_action_url(root), action["id"]):
                crumbs.clear()

        row_targets_current_action = False
        for row in reversed(chain):
            direct_url = (
                self._menu_url(app_key, row)
                if self._visible(row.get("groups"), env.user)
                else None
            )
            url = direct_url or first_menu_url(row)
            action_url = direct_url if direct_url and "/action/" in direct_url else first_action_url(row)
            is_current_action = targets_action(action_url, action["id"])
            row_targets_current_action = is_current_action
            if is_current_action and not is_record:
                continue
            crumbs.append({"name": row["name"], "url": url, "current": False})

        if is_record:
            if not row_targets_current_action:
                crumbs.append(
                    {
                        "name": action["name"],
                        "url": f"/apps/{app_key}/action/{action['id']}"
                        + (f"?menu={menu_id}" if menu_id else ""),
                        "current": False,
                    }
                )
            crumbs.append({"name": current_label, "url": None, "current": True})
        else:
            crumbs.append({"name": current_label, "url": None, "current": True})
        return crumbs

    def _resolve_action(self, env: Env, action_id: int) -> dict[str, Any]:
        actions = env["core.ir_act_window"]
        rows = actions.read([action_id])
        if not rows:
            raise NotFound("action not found")
        return rows[0]

    def _resolve_view(self, env: Env, model: str, view_type: str) -> dict[str, Any] | None:
        ids = env["core.ir_ui_view"].search(
            [("model", "=", model), ("type", "=", view_type)], order="priority, id", limit=1
        )
        if not ids:
            return None
        return env["core.ir_ui_view"].read(ids)[0]

    # -- routes: auth ------------------------------------------------------
    def on_root(self, request: Request) -> Response:
        if self._state(request) is None:
            return redirect("/web/login")
        return redirect("/apps")

    def on_health(self, request: Request) -> Response:
        try:
            self.db.fetch_one("SELECT 1")
        except Exception as exc:  # noqa: BLE001 - report any health failure
            return Response(f"unhealthy: {exc}", status=503, mimetype="text/plain")
        return Response("ok", mimetype="text/plain")

    def on_healthz(self, request: Request) -> Response:
        return self.on_health(request)

    def on_readyz(self, request: Request) -> Response:
        checks: dict[str, str] = {}
        ready = True
        try:
            self.db.fetch_one("SELECT 1")
            checks["database"] = "ok"
        except Exception as exc:  # noqa: BLE001
            checks["database"] = f"unavailable: {exc}"
            ready = False
        checks["registry"] = "ok" if self.registry.models else "empty"
        ready = ready and bool(self.registry.models)
        redis_ok, redis_detail = web_bus.Bus(self.db, self.registry, self.settings).ready()
        checks["redis"] = redis_detail
        ready = ready and redis_ok
        return Response(
            json.dumps({"ready": ready, "checks": checks, "build_id": self.settings.build_id}),
            status=200 if ready else 503,
            mimetype="application/json",
        )

    def on_metrics(self, request: Request) -> Response:
        token = self.settings.metrics_token
        if token:
            supplied = request.headers.get("Authorization", "")
            if not constant_time_equals(supplied, f"Bearer {token}"):
                return Response("forbidden", status=403, mimetype="text/plain")
        elif not self.settings.debug:
            return Response("metrics disabled", status=403, mimetype="text/plain")

        gauges: dict[str, float] = {"kberp_models": float(len(self.registry.models))}
        try:
            counts = self.db.fetch_one(
                "SELECT count(*) FILTER (WHERE state = 'pending'), "
                "count(*) FILTER (WHERE state = 'failed') FROM platform.outbox_event"
            )
            pending, failed = counts if counts else (0, 0)
            gauges["kberp_outbox_pending_events"] = float(pending or 0)
            gauges["kberp_outbox_failed_events"] = float(failed or 0)
            gauges["kberp_database_up"] = 1.0
        except Exception:  # noqa: BLE001 - a scrape must never fail on a gauge
            gauges["kberp_database_up"] = 0.0
        return Response(
            self.metrics.render(gauges),
            mimetype="text/plain; version=0.0.4; charset=utf-8",
        )

    def on_bus(self, request: Request) -> Response:
        return web_bus.poll(self, request)

    def on_bus_ws(self, request: Request) -> Response | None:
        return web_bus.websocket(self, request)

    def on_login(self, request: Request) -> Response:
        if self._state(request) is not None:
            return redirect("/apps")
        error = None
        if request.method == "POST":
            cookie_token = request.cookies.get("kberp_csrf") or ""
            form_token = request.form.get("csrf_token") or ""
            if not (cookie_token and form_token) or not constant_time_equals(
                cookie_token, form_token
            ):
                error = "Your session expired. Please try again."
            else:
                user = self.auth.authenticate(
                    request.form.get("login", ""), request.form.get("password", "")
                )
                if user is None:
                    error = "Wrong login or password."
                else:
                    session = self.auth.start_session(user["id"])
                    target = request.args.get("next") or "/apps"
                    if not target.startswith("/") or target.startswith("//"):
                        target = "/apps"
                    response = redirect(target)
                    response.set_cookie(
                        self.settings.session_cookie,
                        session["token"],
                        httponly=True,
                        samesite="Lax",
                        secure=not self.settings.debug,
                        max_age=self.settings.session_ttl,
                    )
                    return response
        csrf = new_csrf_token()
        response = self._render(
            "login.html",
            {
                "csrf_token": csrf,
                "error": error,
                "title": "Sign in - KB ERP",
                "apps": [],
                "build_id": self.settings.build_id,
            },
        )
        response.set_cookie("kberp_csrf", csrf, httponly=True, samesite="Lax")
        return response

    def on_logout(self, request: Request) -> Response:
        state = self._state(request)
        if state:
            self._check_csrf(request)
            self.auth.end_session(state["token"])
        response = redirect("/web/login")
        response.delete_cookie(self.settings.session_cookie)
        return response

    # -- routes: shell -----------------------------------------------------
    def on_launcher(self, request: Request) -> Response:
        return self._render(
            "launcher.html",
            self._context(request, title="Apps - KB ERP"),
        )

    def on_app_home(self, request: Request, app_key: str) -> Response:
        manifest = self._app_manifest(app_key)
        if manifest is None:
            raise NotFound("app not found")
        env = self._env(request)
        root = self._app_root_menu(env, app_key)
        menu_id = request.args.get("menu", type=int)
        user = self._require_state(request)["user"]
        visible = root is not None and self._visible(root.get("groups"), user)
        menus = (
            self._menu_tree(env, root["id"], user, app_key)
            if root and visible
            else []
        )
        app_access = visible and self._app_allowed(app_key, user)
        first = self._first_menu_url(menus) if app_access else None
        selected_menu = self._find_menu(menus, menu_id) if menu_id and app_access else None
        if selected_menu and selected_menu.get("action_type") == "window":
            return redirect(selected_menu["url"])
        if selected_menu is None and first:
            return redirect(first)
        if selected_menu is None:
            menu_id = None

        dashboard = None
        dashboard_title = None
        if selected_menu and selected_menu.get("action_type") == "client":
            dashboard_title = selected_menu["name"]
            if app_key == "inventory":
                dashboard = self._inventory_dashboard(env, menus)
            elif app_key == "accounting":
                dashboard = self._accounting_dashboard(env, menus)

        page_title = (
            f"{manifest.label} {dashboard_title}"
            if dashboard_title and app_key in {"inventory", "accounting"}
            else manifest.label
        )
        breadcrumbs = (
            [
                {"name": manifest.label, "url": "/apps", "current": False},
                {"name": selected_menu["name"], "url": None, "current": True},
            ]
            if selected_menu
            else [{"name": manifest.label, "url": None, "current": True}]
        )
        return self._render(
            "app_home.html",
            self._context(
                request,
                title=f"{page_title} - KB ERP",
                current_app={"key": app_key, "name": manifest.label},
                menus=menus,
                dashboard=dashboard,
                dashboard_title=dashboard_title,
                page_title=page_title,
                menu_id=menu_id,
                breadcrumbs=breadcrumbs,
            ),
        )

    def _dashboard_title(self, app_key: str) -> str:
        return "Administration at a glance" if app_key == "settings" else "At a glance"

    def _settings_dashboard(self, env: Env) -> dict[str, Any]:
        return {
            "kpis": [
                {"label": "Users", "value": str(env["core.user"].search_count([]))},
                {"label": "Groups", "value": str(env["core.res_groups"].search_count([]))},
                {"label": "Companies", "value": str(env["core.company"].search_count([]))},
                {"label": "Apps", "value": str(len(self.registry.apps()))},
            ]
        }

    def _inventory_dashboard(
        self, env: Env, menus: list[dict[str, Any]]
    ) -> dict[str, Any]:
        pending_states = [("state", "in", ["draft", "assigned"])]
        return {
            "kpis": [
                {
                    "label": "Products",
                    "value": str(env["core.product_template"].search_count([])),
                },
                {
                    "label": "Receipts to Process",
                    "value": str(
                        env["inventory.picking"].search_count(
                            [("picking_type", "=", "in"), *pending_states]
                        )
                    ),
                },
                {
                    "label": "Deliveries to Process",
                    "value": str(
                        env["inventory.picking"].search_count(
                            [("picking_type", "=", "out"), *pending_states]
                        )
                    ),
                },
            ],
            "links": self._dashboard_menu_links(
                menus, ("Receipts", "Deliveries", "Products", "Stock")
            ),
        }

    def _accounting_dashboard(
        self, env: Env, menus: list[dict[str, Any]]
    ) -> dict[str, Any]:
        moves = env["accounting.move"]
        return {
            "kpis": [
                {
                    "label": "Customer Invoices",
                    "value": str(
                        moves.search_count([("move_type", "=", "out_invoice")])
                    ),
                },
                {
                    "label": "Vendor Bills",
                    "value": str(
                        moves.search_count([("move_type", "=", "in_invoice")])
                    ),
                },
                {
                    "label": "Journal Entries",
                    "value": str(
                        moves.search_count([("move_type", "=", "entry")])
                    ),
                },
            ],
            "links": self._dashboard_menu_links(
                menus, ("Invoices", "Bills", "Journal Entries", "Journals")
            ),
        }

    def on_settings(self, request: Request) -> Response:
        state = self._require_state(request)
        if not state["user"].get("is_admin"):
            raise AccessError("settings are restricted")
        env = self._env(request)
        root = None
        for row in self._menu_rows(env, None):
            if row["xml_id"] == "base.menu_settings_root":
                root = row
        if root is None:
            raise NotFound("settings menu missing")
        menus = self._menu_tree(env, root["id"], state["user"], "settings")
        return self._render(
            "app_home.html",
            self._context(
                request,
                title="Settings - KB ERP",
                current_app={"key": "settings", "name": "Settings"},
                menus=menus,
                app=None,
                dashboard=self._settings_dashboard(env),
                dashboard_title=self._dashboard_title("settings"),
                menu_id=None,
                breadcrumbs=[{"name": "Settings", "url": None, "current": True}],
                is_settings=True,
            ),
        )

    # -- routes: list ------------------------------------------------------
    def on_list_view(self, request: Request, app_key: str, action_id: int) -> Response:
        env = self._env(request)
        state = self._require_state(request)
        data = self._list_payload(
            env,
            app_key,
            action_id,
            q=request.args.get("q") or "",
            filter_name=request.args.get("filter") or "",
            search_field=request.args.get("search_field") or "",
            offset=request.args.get("offset", type=int, default=0) or 0,
            menu_id=request.args.get("menu", type=int),
            view=request.args.get("view") or "",
            group_by=request.args.get("group_by") or "",
            origin=request.args.get("origin") or "",
            smart_scope=request.args.get("smart_scope") == "1",
            related_filters=self._related_filter_args(request.args),
        )
        context = self._context(
            request,
            title=f"{data['action']['name']} - KB ERP",
            current_app={"key": app_key, "name": self._app_name(app_key)},
            menus=self._app_menus(env, app_key, state["user"]),
            **data,
        )
        return self._render("list.html", context)

    def _list_payload(
        self,
        env: Env,
        app_key: str,
        action_id: int,
        *,
        q: str = "",
        filter_name: str = "",
        search_field: str = "",
        offset: int = 0,
        menu_id: int | None = None,
        view: str = "",
        group_by: str = "",
        origin: str = "",
        smart_scope: bool = False,
        related_filters: dict[str, int | str] | None = None,
    ) -> dict[str, Any]:
        action = self._resolve_action(env, action_id)
        model_name = action["res_model"]
        model = env[model_name]
        view_row = self._resolve_view(env, model_name, "list")
        if view_row is None:
            raise NotFound(f"no list view for {model_name}")
        spec = views.list_spec(model, views.parse_arch(view_row["arch"]))
        kanban_row = self._resolve_view(env, model_name, "kanban")
        kanban = (
            views.kanban_spec(model, views.parse_arch(kanban_row["arch"]))
            if kanban_row
            else None
        )
        modes = [item.strip() for item in (action.get("view_mode") or "").split(",") if item.strip()]
        if view == "kanban" and kanban:
            selected_view = "kanban"
        elif view == "list":
            selected_view = "list"
        else:
            preferred = modes[0] if modes else "list"
            selected_view = "kanban" if preferred == "kanban" and kanban else "list"
        product_cards = (
            selected_view == "kanban" and model_name == "core.product_template"
        )

        search_row = self._resolve_view(env, model_name, "search")
        search = (
            views.search_spec(model, views.parse_arch(search_row["arch"]))
            if search_row
            else {"search_fields": [], "filters": [], "group_bys": []}
        )

        q = (q or "").strip()
        action_domain = [] if smart_scope else views.parse_domain(action.get("domain"))
        action_constraints = _simple_domain_constraints(action_domain)
        if action_constraints:
            filter_constraints = {
                flt["name"]: _simple_domain_constraints(flt["domain"])
                for flt in search["filters"]
            }
            search["filters"] = [
                flt
                for flt in search["filters"]
                if not any(
                    field in filter_constraints[flt["name"]]
                    and not (values & filter_constraints[flt["name"]][field])
                    for field, values in action_constraints.items()
                )
            ]
        requested_filters = [name for name in (filter_name or "").split(",") if name]
        available_filters = {flt["name"] for flt in search["filters"]}
        invalid_filters = set(requested_filters) - available_filters
        if invalid_filters:
            raise ValidationError(
                f"unknown search filter: {', '.join(sorted(invalid_filters))}"
            )
        selected_filters = [
            flt["name"]
            for flt in search["filters"]
            if flt["name"] in requested_filters
        ]
        selected = ",".join(selected_filters)
        search_field_names = {field["name"] for field in search["search_fields"]}
        if search_field and search_field not in search_field_names:
            raise ValidationError(f"unknown search field: {search_field}")
        group_names = {group["name"] for group in search["group_bys"]}
        selected_group = group_by if group_by in group_names else ""
        domain = list(action_domain)
        related_filters = related_filters or {}
        for field_name in ("partner_id", "parent_id", "product_id"):
            record_id = related_filters.get(field_name)
            if record_id is None:
                continue
            if field_name not in model._fields:
                raise ValidationError(f"{field_name} cannot filter {model_name}")
            domain.append((field_name, "=", record_id))
        move_types = related_filters.get("move_type")
        if move_types:
            if model_name != "accounting.move" or not isinstance(move_types, str):
                raise ValidationError("move_type is only valid for accounting moves")
            selected_types = move_types.split(",")
            allowed_types = {"out_invoice", "out_refund", "in_invoice", "in_refund"}
            if not selected_types or any(value not in allowed_types for value in selected_types):
                raise ValidationError("invalid move_type filter")
            domain.append(("move_type", "in", selected_types))
        origin = (origin or "").strip()
        if origin and "origin" in model._fields:
            # Smart buttons open the linked documents only, exactly like Odoo's
            # stat buttons, instead of dumping every receipt in the warehouse.
            if model_name == "inventory.picking":
                domain = domain + [
                    "|",
                    ("origin", "=", origin),
                    ("origin", "like", f"{origin}-BO%"),
                ]
            else:
                domain = domain + [("origin", "=", origin)]
        else:
            origin = ""
        if q:
            fields = [
                field for field in search["search_fields"]
                if not search_field or field["name"] == search_field
            ]
            domain = domain + self._text_domain(
                env, model, fields, q, strict=bool(search_field)
            )
        for flt in search["filters"]:
            if flt["name"] in selected_filters:
                domain = domain + flt["domain"]

        offset = max(int(offset or 0), 0)
        total = model.search_count(domain)
        groups: list[dict[str, Any]] = []
        if selected_group:
            groups = model.read_group(domain, selected_group, limit=GROUP_LIMIT)
            for group in groups:
                group_domain = [*domain, (selected_group, "=", group["value"])]
                group_ids = model.search(
                    group_domain, order=model._order, limit=GROUP_PAGE_SIZE
                )
                group["records"] = self._decorate_records(
                    env,
                    model_name,
                    model.read(group_ids),
                    product_cards=product_cards,
                )
            records: list[dict[str, Any]] = []
        else:
            ids = model.search(domain, order=model._order, limit=PAGE_SIZE, offset=offset)
            records = self._decorate_records(
                env, model_name, model.read(ids), product_cards=product_cards
            )
        can_create = self._can(env, model_name, "create") and spec["can_create"]
        can_delete = self._can(env, model_name, "unlink") and spec["can_delete"]
        base_url = f"/apps/{app_key}/action/{action_id}"
        return {
            "action": action,
            "app_key": app_key,
            "spec": spec,
            "kanban": kanban,
            "view": selected_view,
            "search": search,
            "records": records,
            "groups": groups,
            "fields_meta": model.fields_get(),
            "q": q,
            "selected_filter": selected,
            "selected_filters": selected_filters,
            "search_field": search_field,
            "selected_group": selected_group,
            "origin": origin,
            "smart_scope": smart_scope,
            "related_filters": related_filters,
            "total": total,
            "offset": offset,
            "limit": PAGE_SIZE,
            "prev_offset": max(offset - PAGE_SIZE, 0),
            "next_offset": (
                offset + PAGE_SIZE
                if not selected_group and offset + PAGE_SIZE < total
                else None
            ),
            "menu_id": menu_id,
            "empty_state_link": self._empty_state_link(env, app_key, action),
            "breadcrumbs": self._breadcrumbs(
                env, app_key, menu_id, action, action["name"]
            ),
            "can_create": can_create,
            "can_write": self._can(env, model_name, "write"),
            "can_unlink": can_delete,
            "base_url": base_url,
        }

    def _empty_state_link(
        self, env: Env, app_key: str, action: dict[str, Any]
    ) -> dict[str, str] | None:
        related_actions = {
            "sales.action_quotation": ("sales.action_sale_order", "Orders"),
            "purchase.action_rfq": ("purchase.action_purchase_order", "Purchase Orders"),
        }
        related = related_actions.get(action.get("xml_id"))
        if related is None:
            return None
        url = self._action_url(env, related[0], app_key)
        return {"label": related[1], "url": url} if url else None

    def _decorate_records(
        self,
        env: Env,
        model_name: str,
        records: list[dict[str, Any]],
        *,
        product_cards: bool = False,
    ) -> list[dict[str, Any]]:
        """Add batched virtual statistics used by contact and product cards."""
        if not records:
            return records
        if model_name == "core.partner":
            partner_model: Any = env["core.partner"]
            stats = partner_model.statistics([record["id"] for record in records])
            for record in records:
                record["statistics"] = stats.get(
                    record["id"], {"addresses": 0, "bank_accounts": 0}
                )
            return records
        if model_name != "core.product_template" or not product_cards:
            return records

        storable_ids = [
            record["id"] for record in records if record.get("type") == "goods"
        ]
        raw_company_id = (env.user or {}).get("company_id")
        if isinstance(raw_company_id, dict):
            raw_company_id = raw_company_id.get("id")
        company_id = int(raw_company_id) if raw_company_id else None
        company_ids = [company_id] if company_id else env["core.company"].search([], limit=1)
        currency = {}
        if company_ids:
            company = env["core.company"].read(company_ids)[0]
            currency_id = (company.get("currency_id") or {}).get("id")
            currency = (
                env["core.currency"].read([currency_id])[0] if currency_id else {}
            )
        location_model = env["inventory.location"]
        location_ids = (
            location_model.search([("usage", "=", "internal")])
            if storable_ids
            else []
        )
        if company_id and location_ids:
            locations = [
                location["id"]
                for location in location_model.read(location_ids)
                if not (location.get("company_id") or {}).get("id")
                or location["company_id"]["id"] == company_id
            ]
        else:
            locations = location_ids
        quantities: dict[int, float] = {}
        if storable_ids and locations:
            quant_model = env["inventory.quant"]
            quant_ids = quant_model.search(
                [
                    ("product_id", "in", storable_ids),
                    ("location_id", "in", locations),
                ]
            )
            for quant in quant_model.read(quant_ids):
                product_id = quant["product_id"]["id"]
                quantities[product_id] = quantities.get(product_id, 0.0) + float(
                    quant["qty"]
                )

        symbol = currency.get("symbol") or currency.get("code") or ""
        decimal_places = max(0, min(int(currency.get("decimal_places") or 2), 6))
        for record in records:
            price = f"{float(record.get('list_price') or 0):,.{decimal_places}f}"
            uom = record.get("uom_id") or {}
            uom_name = uom.get("name") if isinstance(uom, dict) else ""
            on_hand = (
                f"{quantities.get(record['id'], 0.0):,.2f} {uom_name or 'Units'}"
                if record.get("type") == "goods"
                else None
            )
            record["statistics"] = {
                "price_label": f"Price: {price} {symbol}".rstrip(),
                "on_hand_label": f"On hand: {on_hand}" if on_hand else None,
            }
        return records

    def _text_domain(
        self,
        env: Env,
        model: Any,
        search_fields: list[dict[str, Any]],
        q: str,
        *,
        strict: bool = False,
    ) -> list[Any]:
        """Turn a free-text search into a domain that fits each field type.

        Text-like columns can take ILIKE. A many2one is an integer column, so
        ILIKE would raise a PostgreSQL type error; resolve the term against the
        related model's display name and search its ids instead.
        """
        leaves: list[Any] = []
        for field in search_fields:
            name = field["name"]
            definition = model._fields.get(name)
            kind = getattr(definition, "type", "")
            if kind == "many2one":
                comodel_name = getattr(definition, "comodel", None)
                if not comodel_name or comodel_name not in env.registry.models:
                    continue
                comodel = env[comodel_name]
                rec_name = getattr(comodel, "_rec_name", "name") or "name"
                if rec_name not in comodel._fields:
                    rec_name = "name"
                if rec_name not in comodel._fields:
                    continue
                ids = comodel.search([(rec_name, "ilike", q)], limit=views.M2O_LIMIT)
                if ids:
                    leaves.append((name, "in", ids))
            elif kind in {"char", "text", "selection"}:
                leaves.append((name, "ilike", q))
        if not leaves:
            if strict:
                return [("id", "=", -1)]
            if "name" in model._fields:
                leaves = [("name", "ilike", q)]
            else:
                return [("id", "=", -1)]
        if len(leaves) == 1:
            return leaves
        return ["|"] * (len(leaves) - 1) + leaves

    def _app_menus(self, env: Env, app_key: str, user: dict[str, Any]) -> list[dict[str, Any]]:
        root = self._app_root_menu(env, app_key)
        return self._menu_tree(env, root["id"], user, app_key) if root else []

    # -- routes: forms -----------------------------------------------------
    def on_form_new(self, request: Request, app_key: str, action_id: int) -> Response:
        return self._form(request, app_key, action_id, None)

    def on_form_edit(self, request: Request, app_key: str, action_id: int, record_id: int) -> Response:
        return self._form(request, app_key, action_id, record_id)

    def _form(
        self, request: Request, app_key: str, action_id: int, record_id: int | None
    ) -> Response:
        env = self._env(request)
        state = self._require_state(request)
        action = self._resolve_action(env, action_id)
        model_name = action["res_model"]
        model = env[model_name]
        view_row = self._resolve_view(env, model_name, "form")
        if view_row is None:
            raise NotFound(f"no form view for {model_name}")
        arch = views.parse_arch(view_row["arch"])

        if request.method == "POST":
            self._check_csrf(request)
            raw_specs = self._form_specs(env, model, arch, {})
            payload = views.coerce_form_values(
                model, raw_specs, request.form, creating=record_id is None
            )
            try:
                if record_id is None:
                    new_id = model.create(payload)
                    self._note(env.uid, model_name, new_id, f"{model._description} created.")
                    record_url = f"/apps/{app_key}/action/{action_id}/{new_id}"
                    requested = (request.form.get("object_action") or "").strip()
                    report_name = (request.form.get("print_report") or "").strip()
                    if requested:
                        # Odoo saves a new document and runs the clicked header
                        # button in one go. Keep that flow instead of making the
                        # user save first and hunt for the button again.
                        try:
                            result = object_actions.invoke(
                                env, model_name, requested, new_id
                            )
                        except (ValidationError, AccessError, ConflictError) as exc:
                            self.auth.add_flash(state["token"], str(exc), "danger")
                            return redirect(record_url)
                        self.auth.add_flash(
                            state["token"], result.get("message", "Action completed.")
                        )
                        self._drain_outbox()
                        return redirect(str(result.get("url") or record_url))
                    if report_name:
                        return redirect(f"{record_url}/report/{report_name}")
                    self.auth.add_flash(state["token"], "Record created.")
                    return redirect(record_url)
                model.write([record_id], payload)
                self._note(env.uid, model_name, record_id, f"{model._description} updated.")
                self.auth.add_flash(state["token"], "Record saved.")
                return redirect(f"/apps/{app_key}/action/{action_id}/{record_id}")
            except (ValidationError, AccessError) as exc:
                self.auth.add_flash(state["token"], str(exc), "danger")
                target = (
                    f"/apps/{app_key}/action/{action_id}/new"
                    if record_id is None
                    else f"/apps/{app_key}/action/{action_id}/{record_id}"
                )
                return redirect(target)

        data = self._form_payload(
            env,
            app_key,
            action_id,
            record_id,
            menu_id=request.args.get("menu", type=int),
        )
        return self._render(
            "form.html",
            self._context(
                request,
                title=f"{action['name']} - KB ERP",
                current_app={"key": app_key, "name": self._app_name(app_key)},
                menus=self._app_menus(env, app_key, state["user"]),
                **data,
            ),
        )

    def _form_payload(
        self,
        env: Env,
        app_key: str,
        action_id: int,
        record_id: int | None,
        *,
        menu_id: int | None = None,
    ) -> dict[str, Any]:
        action = self._resolve_action(env, action_id)
        model_name = action["res_model"]
        model = env[model_name]
        view_row = self._resolve_view(env, model_name, "form")
        if view_row is None:
            raise NotFound(f"no form view for {model_name}")
        arch = views.parse_arch(view_row["arch"])

        values: dict[str, Any] = {}
        messages: list[dict[str, Any]] = []
        followers: list[dict[str, Any]] = []
        activities: list[dict[str, Any]] = []
        smart_buttons: list[dict[str, Any]] = []
        if record_id is not None:
            rows = model.read([record_id])
            if not rows:
                raise NotFound("record not found")
            values = rows[0]
            message_model = env["chatter.message"]
            message_ids = message_model.search(
                [("model", "=", model_name), ("res_id", "=", record_id)],
                order="-id",
                limit=20,
            )
            messages = message_model.read(message_ids)
            follower_model = env["chatter.follower"]
            follower_ids = follower_model.search(
                [("model", "=", model_name), ("res_id", "=", record_id)],
                order="-id",
            )
            followers = follower_model.read(follower_ids)
            activity_model = env["chatter.activity"]
            activity_ids = activity_model.search(
                [
                    ("model", "=", model_name),
                    ("res_id", "=", record_id),
                    ("state", "=", "planned"),
                ],
                order="date_deadline, id",
            )
            activities = activity_model.read(activity_ids)
            smart_buttons = self._smart_buttons(env, model_name, record_id)
        else:
            values = views.form_defaults(model, arch)
            self._apply_action_defaults(action, values)
        activity_types = env["chatter.activity_type"].read(
            env["chatter.activity_type"].search([], order="name")
        )
        spec = views.form_spec(env, model, arch, values)
        related = {
            button["key"]: button["count"]
            for button in smart_buttons
            if button.get("count")
        }
        self._decorate_buttons(
            model_name,
            spec["buttons"],
            values.get("state"),
            values.get("locked"),
            values,
            related,
        )
        title = (
            values.get("name") or f"Record {record_id}"
            if record_id is not None
            else f"New {spec['string'].lower()}"
        )
        base_url = f"/apps/{app_key}/action/{action_id}"
        return {
            "action": action,
            "app_key": app_key,
            "spec": spec,
            "record_id": record_id,
            "record": values,
            "messages": messages,
            "followers": followers,
            "activities": activities,
            "activity_types": activity_types,
            "smart_buttons": smart_buttons,
            "fields_meta": model.fields_get(),
            "menu_id": menu_id,
            "breadcrumbs": self._breadcrumbs(
                env, app_key, menu_id, action, title, is_record=True
            ),
            "base_url": base_url,
            "record_url": f"{base_url}/{record_id}" if record_id is not None else f"{base_url}/new",
            "title_text": title,
            "can_create": self._can(env, model_name, "create"),
            "can_write": self._can(env, model_name, "write")
            and not (model_name == "accounting.move" and values.get("state") == "posted")
            and not (model_name == "inventory.picking" and values.get("state") in ("done", "cancel")),
            "can_unlink": self._can(env, model_name, "unlink"),
        }

    @staticmethod
    def _apply_action_defaults(action: dict[str, Any], values: dict[str, Any]) -> None:
        """Materialise simple equality leaves from an action domain as defaults."""
        for leaf in views.parse_domain(action.get("domain")):
            if (
                isinstance(leaf, (list, tuple))
                and len(leaf) == 3
                and leaf[1] == "="
                and isinstance(leaf[0], str)
            ):
                values[leaf[0]] = leaf[2]

    @staticmethod
    def _decorate_buttons(
        model_name: str,
        buttons: list[dict[str, Any]],
        state: Any,
        locked: Any = False,
        record: dict[str, Any] | None = None,
        related: dict[str, int] | None = None,
    ) -> None:
        record = record or {}
        related = related or {}
        for button in buttons:
            name = button["name"]
            if model_name == "sales.order":
                visible = (
                    (name == "action_send" and state in ("draft", "sent"))
                    or (name == "action_confirm" and state in ("draft", "sent"))
                    or (name == "action_cancel" and state in ("draft", "sent", "sale") and not locked)
                    or (name == "action_reset" and state == "cancel")
                    or (
                        name == "action_invoice"
                        and state == "sale"
                        and record.get("invoice_status") != "full"
                    )
                    or (name == "action_lock" and state == "sale" and not locked)
                    or (name == "action_unlock" and state == "sale" and locked)
                )
            elif model_name == "purchase.order":
                waiting = record.get("approval_state") == "waiting"
                receipt_done = record.get("receipt_status") == "full"
                billed = record.get("invoice_status") == "full"
                billable = (
                    record.get("bill_control") == "ordered"
                    or float(record.get("qty_received") or 0) > 0
                )
                visible = (
                    (name == "action_send" and state in ("draft", "sent") and not waiting)
                    or (
                        name == "action_confirm"
                        and state in ("draft", "sent")
                        and not waiting
                    )
                    or (name == "action_approve" and waiting)
                    or (name == "action_reject" and waiting)
                    or (name == "action_reset" and state == "cancel")
                    or (
                        name == "action_cancel"
                        and state in ("draft", "sent", "purchase")
                        and not locked
                    )
                    or (
                        name == "action_receive"
                        and state == "purchase"
                        and not receipt_done
                        and related.get("receipts", 0) > 0
                    )
                    or (
                        name == "action_create_bill"
                        and state == "purchase"
                        and not billed
                        and billable
                    )
                    or (name == "action_lock" and state == "purchase" and not locked)
                    or (name == "action_unlock" and state == "purchase" and locked)
                )
            elif model_name == "purchase.agreement":
                visible = (
                    (name == "action_start" and state == "draft")
                    or (name == "action_call_off" and state == "running")
                    or (name == "action_close" and state in ("draft", "running"))
                    or (name == "action_cancel" and state not in ("cancel", "closed"))
                )
            elif model_name == "purchase.landed_cost":
                visible = name == "action_post" and state == "draft"
            elif model_name == "purchase.analysis":
                visible = name == "action_run"
            elif model_name == "accounting.asset":
                visible = name in ("action_compute", "action_post_depreciation") and state in (
                    "draft",
                    "running",
                )
            elif model_name == "accounting.loan":
                visible = name in ("action_compute", "action_post_payments") and state in (
                    "draft",
                    "running",
                )
            elif model_name == "accounting.deferral":
                visible = name in ("action_compute", "action_post") and state in (
                    "draft",
                    "running",
                )
            elif model_name == "accounting.tax_return":
                visible = name == "action_compute" and state == "draft"
            elif model_name == "accounting.bank_statement":
                visible = (
                    name == "action_import" and state in ("draft", "imported")
                ) or (name == "action_match" and state == "imported")
            elif model_name == "accounting.report":
                visible = name == "action_run"
            elif model_name == "accounting.move":
                move_type = record.get("move_type")
                residual = float(record.get("amount_residual") or 0)
                visible = (
                    (name == "action_post" and state == "draft")
                    or (name == "action_cancel" and state in ("draft", "posted"))
                    or (name == "action_reverse" and state == "posted")
                    or (
                        name in ("action_register_payment", "action_credit_note")
                        and state == "posted"
                    )
                    or (
                        name == "action_secure"
                        and state == "posted"
                        and not record.get("secured")
                    )
                    or (
                        name == "action_send_followup"
                        and move_type == "out_invoice"
                        and state == "posted"
                        and residual > 0
                    )
                    or (
                        name == "action_generate_etims"
                        and move_type in ("out_invoice", "out_refund")
                        and state == "posted"
                    )
                    or (
                        name == "action_write_off"
                        and move_type == "out_invoice"
                        and state == "posted"
                        and residual > 0
                    )
                )
            elif model_name == "inventory.orderpoint":
                visible = name == "action_replenish"
            else:
                visible = (
                    (name in ("action_check", "action_validate") and state in ("draft", "assigned"))
                    or (name == "action_cancel" and state not in ("done", "cancel"))
                )
            button["visible"] = visible

    def _save_payload(
        self,
        env: Env,
        action_id: int,
        record_id: int | None,
        values: dict[str, Any],
    ) -> int:
        action = self._resolve_action(env, action_id)
        model_name = action["res_model"]
        model = env[model_name]
        view_row = self._resolve_view(env, model_name, "form")
        if view_row is None:
            raise NotFound(f"no form view for {model_name}")
        arch = views.parse_arch(view_row["arch"])
        raw_specs = self._form_specs(env, model, arch, {})
        payload = views.coerce_values(
            model, raw_specs, values, creating=record_id is None
        )
        if record_id is None:
            new_id = model.create(payload)
            self._note(env.uid, model_name, new_id, f"{model._description} created.")
            return new_id
        model.write([record_id], payload)
        self._note(env.uid, model_name, record_id, f"{model._description} updated.")
        return record_id

    def _note(self, uid: int | None, model_name: str, res_id: int, body: str) -> None:
        """Append a chatter note and make the author follow the record."""
        env = Env(self.db, registry=self.registry, uid=uid, su=True)
        env["chatter.message"].create(
            {
                "model": model_name,
                "res_id": res_id,
                "body": body,
                "author_id": uid,
                "message_type": "note",
            }
        )
        if uid:
            users = env["core.user"].read([uid])
            partner = users[0].get("partner_id") if users else None
            partner_id = partner.get("id") if isinstance(partner, dict) else partner
            if partner_id:
                self._follow(env, model_name, res_id, int(partner_id))

    @staticmethod
    def _follow(env: Env, model_name: str, res_id: int, partner_id: int) -> None:
        followers = env["chatter.follower"]
        existing = followers.search(
            [
                ("model", "=", model_name),
                ("res_id", "=", res_id),
                ("partner_id", "=", partner_id),
            ],
            limit=1,
        )
        if existing:
            followers.write(existing, {"active": True})
        else:
            followers.create(
                {
                    "model": model_name,
                    "res_id": res_id,
                    "partner_id": partner_id,
                    "active": True,
                }
            )

    def _back_to_record(
        self, app_key: str, action_id: int, record_id: int, menu_id: int | None
    ) -> str:
        url = f"/apps/{app_key}/action/{action_id}/{record_id}"
        return f"{url}?menu={menu_id}" if menu_id else url

    # -- routes: chatter ---------------------------------------------------
    def on_chatter_note(
        self, request: Request, app_key: str, action_id: int, record_id: int
    ) -> Response:
        self._check_csrf(request)
        env = self._env(request)
        action = self._resolve_action(env, action_id)
        body = (request.form.get("body") or "").strip()
        message_type = request.form.get("message_type") or "note"
        if message_type not in ("note", "comment"):
            message_type = "note"
        token = self._require_state(request)["token"]
        if body:
            author = Env(self.db, registry=self.registry, uid=env.uid, su=True)
            author["chatter.message"].create(
                {
                    "model": action["res_model"],
                    "res_id": record_id,
                    "body": body,
                    "author_id": env.uid,
                    "message_type": message_type,
                }
            )
            self.auth.add_flash(token, "Note added.")
        else:
            self.auth.add_flash(token, "Write something before posting.", "danger")
        return redirect(
            self._back_to_record(
                app_key, action_id, record_id, request.form.get("menu", type=int)
            )
        )

    def on_chatter_follow(
        self, request: Request, app_key: str, action_id: int, record_id: int
    ) -> Response:
        self._check_csrf(request)
        env = self._env(request)
        action = self._resolve_action(env, action_id)
        token = self._require_state(request)["token"]
        su = Env(self.db, registry=self.registry, uid=env.uid, su=True)
        users = su["core.user"].read([env.uid]) if env.uid else []
        partner = users[0].get("partner_id") if users else None
        partner_id = partner.get("id") if isinstance(partner, dict) else partner
        if partner_id:
            self._follow(su, action["res_model"], record_id, int(partner_id))
            self.auth.add_flash(token, "You are following this record.")
        else:
            self.auth.add_flash(
                token, "Your user has no linked contact to follow with.", "danger"
            )
        return redirect(
            self._back_to_record(
                app_key, action_id, record_id, request.form.get("menu", type=int)
            )
        )

    def on_chatter_activity(
        self, request: Request, app_key: str, action_id: int, record_id: int
    ) -> Response:
        self._check_csrf(request)
        env = self._env(request)
        action = self._resolve_action(env, action_id)
        token = self._require_state(request)["token"]
        activity_type = request.form.get("activity_type_id", type=int)
        if not activity_type:
            self.auth.add_flash(token, "Choose an activity type.", "danger")
        else:
            su = Env(self.db, registry=self.registry, uid=env.uid, su=True)
            su["chatter.activity"].create(
                {
                    "model": action["res_model"],
                    "res_id": record_id,
                    "activity_type_id": activity_type,
                    "summary": (request.form.get("summary") or "").strip(),
                    "date_deadline": request.form.get("date_deadline") or None,
                    "note": (request.form.get("note") or "").strip(),
                    "user_id": env.uid,
                    "state": "planned",
                }
            )
            self.auth.add_flash(token, "Activity scheduled.")
        return redirect(
            self._back_to_record(
                app_key, action_id, record_id, request.form.get("menu", type=int)
            )
        )

    def on_chatter_activity_done(
        self,
        request: Request,
        app_key: str,
        action_id: int,
        record_id: int,
        activity_id: int,
    ) -> Response:
        self._check_csrf(request)
        env = self._env(request)
        action = self._resolve_action(env, action_id)
        token = self._require_state(request)["token"]
        su = Env(self.db, registry=self.registry, uid=env.uid, su=True)
        activity_model: Any = su["chatter.activity"]
        rows = activity_model.read([activity_id])
        if (
            not rows
            or rows[0].get("model") != action["res_model"]
            or rows[0].get("res_id") != record_id
        ):
            raise NotFound("activity not found")
        activity_model.complete(activity_id, user_id=env.uid)
        self.auth.add_flash(token, "Activity done.")
        return redirect(
            self._back_to_record(
                app_key, action_id, record_id, request.form.get("menu", type=int)
            )
        )

    def _action_url(self, env: Env, xml_id: str, app_key: str) -> str | None:
        ids = env["core.ir_act_window"].search([("xml_id", "=", xml_id)], limit=1)
        return f"/apps/{app_key}/action/{ids[0]}" if ids else None

    @staticmethod
    def _tone(rows: list[dict[str, Any]], done_states: tuple[str, ...]) -> str:
        if not rows:
            return "muted"
        return "success" if all(row.get("state") in done_states for row in rows) else "warning"

    def _smart_buttons(
        self, env: Env, model_name: str, record_id: int
    ) -> list[dict[str, Any]]:
        from urllib.parse import quote, urlencode

        if model_name == "purchase.order":
            order = env["purchase.order"].read([record_id])
            if not order:
                return []
            name = order[0]["name"]
            pickings = env["inventory.picking"].read(
                env["inventory.picking"].search(
                    [("origin", "=", name), ("picking_type", "=", "in")], order="id"
                )
            )
            bills = env["accounting.move"].read(
                env["accounting.move"].search(
                    [
                        ("origin", "=", name),
                        ("move_type", "=", "in_invoice"),
                        ("state", "!=", "cancel"),
                    ],
                    order="id",
                )
            )
            buttons: list[dict[str, Any]] = []
            if pickings:
                action_url = self._action_url(env, "inventory.action_receipt", "inventory")
                if action_url is None:
                    return []
                buttons.append(
                    {
                        "key": "receipts",
                        "label": "Receipt",
                        "count": len(pickings),
                        "tone": self._tone(pickings, ("done",)),
                        "url": f"{action_url}"
                        f"?origin={quote(name)}",
                    }
                )
            if bills:
                action_url = self._action_url(env, "accounting.action_bill", "accounting")
                if action_url is None:
                    return []
                buttons.append(
                    {
                        "key": "bills",
                        "label": "Vendor Bills",
                        "count": len(bills),
                        "tone": self._tone(bills, ("posted",)),
                        "url": f"{action_url}"
                        f"?origin={quote(name)}",
                    }
                )
            return buttons
        if model_name == "sales.order":
            order = env["sales.order"].read([record_id])
            if not order:
                return []
            name = order[0]["name"]
            from ..addons.inventory.services.api import related_pickings

            pickings = env["inventory.picking"].read(
                related_pickings(
                    env, origin=name, picking_type="out"
                )
            )
            invoices = env["accounting.move"].read(
                env["accounting.move"].search(
                    [
                        ("origin", "=", name),
                        ("move_type", "=", "out_invoice"),
                        ("state", "!=", "cancel"),
                    ],
                    order="id",
                )
            )
            buttons = []
            if pickings:
                action_url = self._action_url(env, "inventory.action_delivery", "inventory")
                if action_url is None:
                    return []
                buttons.append(
                    {
                        "key": "deliveries",
                        "label": "Delivery",
                        "count": len(pickings),
                        "tone": self._tone(pickings, ("done",)),
                        "url": f"{action_url}"
                        f"?origin={quote(name)}",
                    }
                )
            if invoices:
                action_url = self._action_url(env, "accounting.action_invoice", "accounting")
                if action_url is None:
                    return []
                buttons.append(
                    {
                        "key": "invoices",
                        "label": "Invoices",
                        "count": len(invoices),
                        "tone": self._tone(invoices, ("posted",)),
                        "url": f"{action_url}"
                        f"?origin={quote(name)}",
                    }
                )
            return buttons
        if model_name == "core.product_template":
            product = env["core.product_template"].read([record_id])
            if not product:
                return []
            quants = env["inventory.quant"].read(
                env["inventory.quant"].search([("product_id", "=", record_id)])
            )
            on_hand = sum(float(row.get("qty") or 0) for row in quants)
            action_url = self._action_url(env, "inventory.action_stock_report", "inventory")
            if action_url is None:
                return []
            return [{
                "key": "on_hand",
                "label": "On Hand",
                "count": int(on_hand) if on_hand == int(on_hand) else round(on_hand, 2),
                "tone": "success" if on_hand > 0 else "muted",
                "url": f"{action_url}?smart_scope=1&product_id={record_id}",
            }]
        if model_name != "core.partner":
            return []
        buttons = []
        for key, label, target, extra, action_xml_id, app_key, relation_field in SMART_BUTTONS:
            if target is None:
                count = env["core.partner"].search_count(
                    [("parent_id", "=", record_id)]
                )
            else:
                if target not in env or "partner_id" not in env[target]._fields:
                    continue
                count = env[target].search_count([("partner_id", "=", record_id), *extra])
            action_url = self._action_url(env, action_xml_id, app_key)
            if action_url is None:
                continue
            query: dict[str, str] = {
                "smart_scope": "1",
                relation_field: str(record_id),
            }
            if key == "invoiced":
                query["move_type"] = "out_invoice,out_refund"
            elif key == "vendor_bills":
                query["move_type"] = "in_invoice,in_refund"
            buttons.append(
                {
                    "key": key,
                    "label": label,
                    "count": count,
                    "url": f"{action_url}?{urlencode(query)}",
                }
            )
        return buttons

    def _form_specs(self, env: Env, model, arch, values) -> list[dict[str, Any]]:
        spec = views.form_spec(env, model, arch, values)
        groups = list(spec["groups"])
        for page in spec["pages"]:
            groups.extend(page["groups"])
        return [field for group in groups for field in group["fields"]]

    def on_delete_record(
        self, request: Request, app_key: str, action_id: int, record_id: int
    ) -> Response:
        self._check_csrf(request)
        env = self._env(request)
        action = self._resolve_action(env, action_id)
        model = env[action["res_model"]]
        try:
            model.unlink([record_id])
            self.auth.add_flash(self._require_state(request)["token"], "Record deleted.")
        except (ValidationError, AccessError, psycopg.errors.ForeignKeyViolation) as exc:
            self.auth.add_flash(self._require_state(request)["token"], str(exc), "danger")
        return redirect(f"/apps/{app_key}/action/{action_id}")

    def on_object_button(
        self, request: Request, app_key: str, action_id: int, record_id: int, name: str
    ) -> Response:
        self._check_csrf(request)
        env = self._env(request)
        action = self._resolve_action(env, action_id)
        state = self._require_state(request)
        target = self._back_to_record(
            app_key,
            action_id,
            record_id,
            request.form.get("menu", type=int),
        )
        try:
            result = object_actions.invoke(env, action["res_model"], name, record_id)
            self.auth.add_flash(state["token"], result.get("message", "Action completed."))
            # A receipt or bill changes the order's derived quantities. Deliver
            # the outbox now so the redirect already shows the new smart buttons
            # and received quantities, instead of waiting for the worker tick.
            self._drain_outbox()
            if result.get("url"):
                target = str(result["url"])
        except (ValidationError, AccessError, ConflictError) as exc:
            self.auth.add_flash(state["token"], str(exc), "danger")
        return redirect(target)

    def _drain_outbox(self) -> None:
        from ..services.events import Worker

        Worker(self.db, self.registry).process_outbox()

    def on_object_report(
        self, request: Request, app_key: str, action_id: int, record_id: int, name: str
    ) -> Response:
        env = self._env(request)
        action = self._resolve_action(env, action_id)
        if action["res_model"] == "sales.order" and name == "quotation":
            from ..addons.sales.services.reports import quotation_html

            return Response(
                quotation_html(env, record_id),
                mimetype="text/html",
                headers={"Content-Disposition": f'inline; filename="quotation-{record_id}.html"'},
            )
        if action["res_model"] == "purchase.order" and name == "quotation":
            from ..addons.purchase.services.reports import purchase_html

            return Response(
                purchase_html(env, record_id),
                mimetype="text/html",
                headers={"Content-Disposition": f'inline; filename="purchase-{record_id}.html"'},
            )
        raise NotFound("report not found")

    # -- routes: JSON-RPC --------------------------------------------------
    def on_rpc(self, request: Request) -> Response:
        try:
            payload = json.loads(request.get_data(as_text=True) or "{}")
        except json.JSONDecodeError:
            return self._rpc_error(None, -32700, "Parse error")
        request_id = payload.get("id")
        method = payload.get("method")
        params = payload.get("params") or {}
        state = self._state(request)
        if state is None:
            return self._rpc_error(request_id, -32000, "Authentication required")
        if not constant_time_equals(
            request.headers.get("X-CSRF-Token") or "", state["csrf"]
        ):
            return self._rpc_error(request_id, -32000, "Invalid CSRF token")
        try:
            result = self._rpc_dispatch(request, method, params)
        except (
            AccessError,
            ValidationError,
            ConflictError,
            DomainError,
            KeyError,
            NotFound,
            psycopg.errors.ForeignKeyViolation,
        ) as exc:
            return self._rpc_error(request_id, -32000, str(exc))
        return Response(
            json.dumps({"jsonrpc": "2.0", "id": request_id, "result": result}, default=str),
            mimetype="application/json",
        )

    def _rpc_dispatch(self, request: Request, method: str | None, params: dict[str, Any]):
        env = self._env(request)
        if method == "menu.load":
            app_key = params.get("app") or "contacts"
            state = self._require_state(request)
            return self._app_menus(env, app_key, state["user"])
        if method == "apps.list":
            return self._apps(self._require_state(request)["user"])
        if method == "view.load":
            app_key = str(params.get("app") or "")
            action_id = self._int_param(params, "action_id")
            return self._list_payload(
                env,
                app_key,
                action_id,
                q=str(params.get("q") or ""),
                filter_name=str(params.get("filter") or ""),
                search_field=str(params.get("search_field") or ""),
                offset=self._int_param(params, "offset", default=0),
                menu_id=self._optional_int(params.get("menu")),
                view=str(params.get("view") or ""),
                group_by=str(params.get("group_by") or ""),
                origin=str(params.get("origin") or ""),
                smart_scope=str(params.get("smart_scope") or "") == "1",
                related_filters=self._related_filter_args(params),
            )
        if method == "view.form":
            app_key = str(params.get("app") or "")
            action_id = self._int_param(params, "action_id")
            return self._form_payload(
                env,
                app_key,
                action_id,
                self._optional_int(params.get("id")),
                menu_id=self._optional_int(params.get("menu")),
            )
        if method == "view.save":
            app_key = str(params.get("app") or "")
            action_id = self._int_param(params, "action_id")
            record_id = self._optional_int(params.get("id"))
            values = params.get("values")
            if not isinstance(values, dict):
                raise ValidationError("values must be an object")
            saved_id = self._save_payload(env, action_id, record_id, values)
            created = record_id is None
            requested = str(params.get("object_action") or "").strip()
            report_name = str(params.get("print_report") or "").strip()
            if requested:
                # A new document saves first, then the clicked header button
                # runs, mirroring Odoo's save-and-act behaviour.
                try:
                    result = object_actions.invoke(
                        env,
                        self._resolve_action(env, action_id)["res_model"],
                        requested,
                        saved_id,
                    )
                except (ValidationError, AccessError, ConflictError) as exc:
                    # The record is already committed, exactly as the server
                    # form does; show the error on the saved record instead of
                    # leaving the user on a blank form that would duplicate it.
                    data = self._form_payload(
                        env,
                        app_key,
                        action_id,
                        saved_id,
                        menu_id=self._optional_int(params.get("menu")),
                    )
                    data["ok"] = False
                    data["message"] = str(exc)
                    return data
                self._drain_outbox()
                data = self._form_payload(
                    env,
                    app_key,
                    action_id,
                    saved_id,
                    menu_id=self._optional_int(params.get("menu")),
                )
                data.update(result)
                data.setdefault("ok", True)
                data.setdefault("message", "Action completed.")
                return data
            data = self._form_payload(
                env,
                app_key,
                action_id,
                saved_id,
                menu_id=self._optional_int(params.get("menu")),
            )
            data["ok"] = True
            data["id"] = saved_id
            data["message"] = "Record created." if created else "Record saved."
            if report_name:
                data["url"] = f"{data['record_url']}/report/{report_name}"
                data["message"] = "Record created." if created else "Record saved."
            return data
        if method == "inventory.scan":
            from ..addons.inventory.services.procurement import scan

            return scan(
                env,
                self._int_param(params, "picking_id"),
                str(params.get("code") or ""),
            )
        if method == "inventory.scheduler":
            from ..addons.inventory.services.procurement import scheduler

            return {"ok": True, "rfq_ids": scheduler(env)}
        if method == "object.action":
            action = self._resolve_action(env, self._int_param(params, "action_id"))
            record_id = self._int_param(params, "id")
            name = str(params.get("name") or "")
            result = object_actions.invoke(env, action["res_model"], name, record_id)
            self._drain_outbox()
            app_key = str(params.get("app") or "")
            data = self._form_payload(
                env,
                app_key,
                action["id"],
                record_id,
                menu_id=self._optional_int(params.get("menu")),
            )
            return {**result, **data}
        if method == "view.unlink":
            app_key = str(params.get("app") or "")
            action_id = self._int_param(params, "action_id")
            record_id = self._optional_int(params.get("id"))
            if record_id is None:
                raise ValidationError("id is required")
            action = self._resolve_action(env, action_id)
            env[action["res_model"]].unlink([record_id])
            return {
                "ok": True,
                "deleted": 1,
                "message": "Record deleted.",
                "redirect": f"/apps/{app_key}/action/{action_id}",
            }
        if not method:
            raise ValidationError("missing method")
        try:
            prefix, operation = method.split(".", 1)
        except ValueError:
            raise ValidationError(f"unknown method {method!r}") from None
        model = env[params.get("model", "")]
        if prefix != "model" or operation not in {"search_read", "read", "create", "write", "unlink"}:
            raise ValidationError(f"unknown method {method!r}")
        if operation == "search_read":
            domain = params.get("domain") or []
            ids = model.search(domain, order=params.get("order"), limit=params.get("limit", 80))
            return model.read(ids, params.get("fields"))
        if operation == "read":
            return model.read(params.get("ids") or [])
        if operation == "create":
            return {"id": model.create(params.get("values") or {})}
        if operation == "write":
            return {"updated": model.write(params.get("ids") or [], params.get("values") or {})}
        return {"deleted": model.unlink(params.get("ids") or [])}

    @staticmethod
    def _optional_int(value: Any) -> int | None:
        if value is None or value == "":
            return None
        try:
            return int(value)
        except (TypeError, ValueError) as exc:
            raise ValidationError(f"expected an integer, got {value!r}") from exc

    def _related_filter_args(self, params: Any) -> dict[str, int | str]:
        filters: dict[str, int | str] = {}
        for field_name in ("partner_id", "parent_id", "product_id"):
            record_id = self._optional_int(params.get(field_name))
            if record_id is not None:
                if record_id <= 0:
                    raise ValidationError(f"{field_name} must be a positive integer")
                filters[field_name] = record_id
        move_type = params.get("move_type")
        if move_type:
            filters["move_type"] = str(move_type)
        return filters

    def _int_param(self, params: dict[str, Any], name: str, *, default: int | None = None) -> int:
        value = self._optional_int(params.get(name))
        if value is None:
            if default is not None:
                return default
            raise ValidationError(f"{name} is required")
        return value

    def _rpc_error(self, request_id, code: int, message: str) -> Response:
        return Response(
            json.dumps(
                {"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": message}}
            ),
            mimetype="application/json",
            status=200,
        )

    # -- routes: static ----------------------------------------------------
    def on_favicon(self, request: Request) -> Response:
        return redirect("/static/favicon.svg", code=308)

    def on_static(self, request: Request, filename: str) -> Response:
        root = STATIC.resolve()
        candidate = (root / filename).resolve()
        if root not in candidate.parents and candidate != root:
            raise NotFound("static file not found")
        if not candidate.is_file():
            raise NotFound("static file not found")
        mime = mimetypes.guess_type(candidate.name)[0] or "application/octet-stream"
        return Response(
            candidate.read_bytes(), mimetype=mime, headers={"Cache-Control": "max-age=300"}
        )

    # -- errors ------------------------------------------------------------
    def _can(self, env: Env, model: str, mode: str) -> bool:
        try:
            env.check_access(model, mode)
            return True
        except AccessError:
            return False

    def _template_format(self, value: Any, field_type: str, selection: Any = None) -> str:
        meta = {"selection": selection or []}
        return views.format_value(value, field_type, meta)

    def _http_error(self, request: Request, exc: HTTPException) -> Response:
        code = exc.code or 500
        headings = {
            400: "Bad request",
            403: "Access denied",
            404: "Page not found",
            405: "Method not allowed",
        }
        return self._render(
            "error.html",
            self._context(
                request,
                title=f"{code} - KB ERP",
                code=code,
                heading=headings.get(code, exc.name or "Error"),
                message=exc.description or "",
                breadcrumbs=[],
            ),
            status=code,
        )

    def _error_response(self, request: Request, exc: Exception) -> Response:
        if isinstance(exc, AccessError) and request.method in {"GET", "HEAD"}:
            return self._render(
                "error.html",
                self._context(
                    request,
                    title="Access denied - KB ERP",
                    code=403,
                    heading="Access denied",
                    message=str(exc),
                    breadcrumbs=[],
                ),
                status=403,
            )
        if isinstance(exc, (ValidationError, AccessError, DomainError)):
            state = self._state(request)
            if state:
                self.auth.add_flash(state["token"], str(exc), "danger")
                return redirect(self._fallback_url(request))
            return Response(str(exc), status=400, mimetype="text/plain")
        if self.settings.debug:
            import traceback

            return Response(
                f"<h1>500</h1><pre>{traceback.format_exc()}</pre>",
                status=500,
                mimetype="text/html",
            )
        return Response("Internal error", status=500, mimetype="text/plain")

    def _fallback_url(self, request: Request) -> str:
        return request.headers.get("Referer") or "/apps"


def create_app(settings: Settings | None = None) -> Application:
    settings = settings or Settings.from_env()
    return Application(settings)
