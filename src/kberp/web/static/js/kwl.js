"use strict";
(() => {
  var __defProp = Object.defineProperty;
  var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
  var __publicField = (obj, key, value) => __defNormalProp(obj, typeof key !== "symbol" ? key + "" : key, value);

  // src/core/signals.ts
  var activeEffect = null;
  var pending = /* @__PURE__ */ new Set();
  var scheduled = false;
  function schedule(subscriber) {
    pending.add(subscriber);
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      const work = Array.from(pending);
      pending.clear();
      for (const item of work) item();
    });
  }
  var Signal = class {
    constructor(current) {
      this.current = current;
      __publicField(this, "subscribers", /* @__PURE__ */ new Set());
    }
    get value() {
      if (activeEffect) this.subscribers.add(activeEffect);
      return this.current;
    }
    set value(next) {
      if (Object.is(next, this.current)) return;
      this.current = next;
      for (const subscriber of this.subscribers) schedule(subscriber);
    }
    update(fn) {
      this.value = fn(this.value);
    }
  };
  function signal(initial) {
    return new Signal(initial);
  }
  function effect(fn) {
    const run = () => {
      const previous = activeEffect;
      activeEffect = run;
      try {
        fn();
      } finally {
        activeEffect = previous;
      }
    };
    run();
    return () => {
    };
  }

  // src/core/bus.ts
  var BusClient = class {
    constructor(channels, handler) {
      this.channels = channels;
      this.handler = handler;
      __publicField(this, "status", signal("connecting"));
      __publicField(this, "socket", null);
      __publicField(this, "last", 0);
      __publicField(this, "stopped", false);
      __publicField(this, "reconnectTimer");
      __publicField(this, "pollTimer");
      __publicField(this, "polling", false);
    }
    start() {
      this.connect();
    }
    close() {
      this.stopped = true;
      this.stopPolling();
      if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer);
      this.socket?.close();
      this.socket = null;
    }
    setStatus(status) {
      this.status.value = status;
    }
    endpoint() {
      const params = new URLSearchParams({ channels: this.channels });
      if (this.last) params.set("after", String(this.last));
      return `/web/bus?${params.toString()}`;
    }
    connect() {
      if (this.stopped) return;
      this.setStatus("connecting");
      if (!("WebSocket" in window)) {
        this.startPolling();
        return;
      }
      let socket;
      try {
        const scheme = location.protocol === "https:" ? "wss" : "ws";
        socket = new WebSocket(`${scheme}://${location.host}${this.endpoint()}`);
      } catch {
        this.startPolling();
        return;
      }
      this.socket = socket;
      const helloTimer = window.setTimeout(() => {
        if (this.status.value === "connecting") socket.close();
      }, 6e3);
      socket.addEventListener("open", () => {
        this.stopPolling();
      });
      socket.addEventListener("message", (event) => {
        try {
          const data = JSON.parse(event.data);
          if (data.type === "hello") {
            window.clearTimeout(helloTimer);
            this.last = Math.max(this.last, Number(data.latest ?? 0));
            this.setStatus("live");
            return;
          }
          if (data.type === "bus" && typeof data.id === "number") {
            this.accept(data);
          }
        } catch {
        }
      });
      socket.addEventListener("close", () => {
        window.clearTimeout(helloTimer);
        this.socket = null;
        if (this.stopped) return;
        this.setStatus("offline");
        this.startPolling();
        this.scheduleReconnect();
      });
      socket.addEventListener("error", () => {
        socket.close();
      });
    }
    scheduleReconnect() {
      if (this.reconnectTimer || this.stopped) return;
      this.reconnectTimer = window.setTimeout(() => {
        this.reconnectTimer = void 0;
        this.connect();
      }, 2e3);
    }
    accept(message) {
      if (message.id <= this.last) return;
      this.last = message.id;
      this.handler(message);
    }
    startPolling() {
      if (this.polling || this.stopped) return;
      this.polling = true;
      this.setStatus("polling");
      const tick = async () => {
        if (this.stopped || !this.polling) return;
        try {
          const response = await fetch(this.endpoint(), { credentials: "same-origin" });
          if (response.ok) {
            const data = await response.json();
            for (const message of data.messages ?? []) this.accept(message);
            this.last = Math.max(this.last, Number(data.latest ?? 0));
            if (!this.socket) this.setStatus("polling");
          } else {
            this.setStatus("offline");
          }
        } catch {
          this.setStatus("offline");
        }
        this.pollTimer = window.setTimeout(() => void tick(), 4e3);
      };
      void tick();
    }
    stopPolling() {
      this.polling = false;
      if (this.pollTimer) window.clearTimeout(this.pollTimer);
      this.pollTimer = void 0;
    }
  };
  function busStatusLabel(status) {
    switch (status) {
      case "live":
        return "Realtime connected";
      case "polling":
        return "Realtime polling";
      case "offline":
        return "Realtime offline";
      default:
        return "Realtime connecting";
    }
  }

  // src/core/dom.ts
  function h(tag, attrs = {}, ...children) {
    const element = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === void 0 || value === false) continue;
      if (typeof value === "function") {
        element.addEventListener(key.replace(/^on/, "").toLowerCase(), value);
        continue;
      }
      if (key === "class") {
        element.className = String(value);
      } else if (key === "text") {
        element.textContent = String(value);
      } else if (key === "checked") {
        element.checked = Boolean(value);
      } else if (key === "value") {
        element.value = String(value);
      } else {
        element.setAttribute(key, value === true ? "" : String(value));
      }
    }
    append(element, children);
    return element;
  }
  function append(parent, children) {
    for (const child of children) {
      if (child === null || child === void 0 || child === false) continue;
      if (Array.isArray(child)) {
        append(parent, child);
      } else if (child instanceof Node) {
        parent.appendChild(child);
      } else {
        parent.appendChild(document.createTextNode(String(child)));
      }
    }
  }
  function clear(element) {
    while (element.firstChild) element.removeChild(element.firstChild);
  }
  var loader = null;
  function setLoading(active) {
    if (!loader) {
      loader = h("div", {
        id: "kwl-loading",
        class: "kwl-loading",
        role: "progressbar",
        "aria-label": "Loading",
        "aria-hidden": "true"
      });
      document.body.appendChild(loader);
    }
    loader.setAttribute("aria-hidden", String(!active));
    if (active) {
      loader.classList.remove("is-settling");
      loader.classList.add("is-active");
      return;
    }
    if (loader.classList.contains("is-active")) {
      loader.classList.add("is-settling");
      window.setTimeout(() => {
        loader?.classList.remove("is-active", "is-settling");
      }, 220);
    }
  }

  // src/core/registry.ts
  var Registry = class {
    constructor() {
      __publicField(this, "categories", /* @__PURE__ */ new Map());
    }
    category(name) {
      let bucket = this.categories.get(name);
      if (!bucket) {
        bucket = /* @__PURE__ */ new Map();
        this.categories.set(name, bucket);
      }
      return bucket;
    }
    add(category, name, value) {
      this.category(category).set(name, value);
    }
    get(category, name) {
      return this.category(category).get(name);
    }
  };
  var registry = new Registry();

  // src/core/router.ts
  var route = signal(null);
  function parseRoute(input = location.pathname + location.search) {
    const url = new URL(input, location.origin);
    const match = /^\/apps\/([^/]+)\/action\/(\d+)(?:\/(new|\d+))?\/?$/.exec(url.pathname);
    if (!match) return null;
    const [, app, action, tail] = match;
    if (!app || !action) return null;
    const menu = Number(url.searchParams.get("menu") ?? 0) || null;
    return {
      app,
      actionId: Number(action),
      record: tail === void 0 ? null : tail === "new" ? "new" : Number(tail),
      menu,
      search: url.searchParams
    };
  }
  function navigate(url) {
    const parsed = parseRoute(url);
    if (!parsed) {
      location.assign(url);
      return;
    }
    history.pushState({}, "", url);
    route.value = parsed;
  }
  function syncUrl(url, replace = false) {
    if (replace) history.replaceState({}, "", url);
    else history.pushState({}, "", url);
  }
  function startRouter() {
    document.addEventListener("click", (event) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      const anchor = event.target?.closest("a[href]");
      if (!anchor) return;
      if (anchor.target && anchor.target !== "_self") return;
      if (anchor.hasAttribute("download")) return;
      const url = new URL(anchor.href, location.href);
      if (url.origin !== location.origin) return;
      const parsed = parseRoute(url.pathname + url.search);
      if (!parsed) return;
      event.preventDefault();
      navigate(url.pathname + url.search);
    });
    window.addEventListener("popstate", () => {
      route.value = parseRoute();
    });
    route.value = parseRoute();
  }
  function routeQuery(params) {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value === null || value === void 0 || value === "") continue;
      search.set(key, String(value));
    }
    const text = search.toString();
    return text ? `?${text}` : "";
  }

  // src/core/rpc.ts
  var RpcError = class extends Error {
    constructor(message, code = -32e3) {
      super(message);
      this.code = code;
      this.name = "RpcError";
    }
  };
  var nextId = 1;
  function meta(name) {
    return document.querySelector(`meta[name="${name}"]`)?.content ?? "";
  }
  function csrfToken() {
    return meta("kberp-csrf");
  }
  async function rpc(method, params = {}) {
    const id = nextId++;
    let response;
    try {
      response = await fetch("/web/rpc", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken()
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
      });
    } catch {
      throw new RpcError("The server is unreachable. Check your connection and try again.");
    }
    const text = await response.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new RpcError("Your session expired. Reload the page and sign in again.");
    }
    if (payload.error) {
      throw new RpcError(payload.error.message ?? "The request failed.", payload.error.code);
    }
    if (payload.result === void 0) {
      throw new RpcError("The server returned an empty response.");
    }
    return payload.result;
  }

  // src/core/toast.ts
  var region = null;
  function ensureRegion() {
    if (region && document.body.contains(region)) return region;
    region = h("div", {
      class: "toast-region",
      role: "status",
      "aria-live": "polite",
      "aria-atomic": "false"
    });
    document.body.appendChild(region);
    return region;
  }
  function toast(message, level = "info", timeout = 5200) {
    const host = ensureRegion();
    const item = h(
      "div",
      { class: `toast toast-${level}`, role: "status" },
      h("p", { class: "toast-message", text: message }),
      h(
        "button",
        {
          class: "toast-close",
          type: "button",
          "aria-label": "Dismiss notification",
          onclick: () => dismiss(item)
        },
        "\xD7"
      )
    );
    host.appendChild(item);
    requestAnimationFrame(() => item.classList.add("is-in"));
    window.setTimeout(() => dismiss(item), timeout);
  }
  function dismiss(item) {
    if (!item.isConnected) return;
    item.classList.add("is-out");
    window.setTimeout(() => item.remove(), 220);
  }
  function takeServerFlash() {
    document.querySelectorAll(".flash").forEach((flash) => {
      const text = flash.textContent?.trim() ?? "";
      if (text) {
        const level = flash.classList.contains("flash-danger") ? "danger" : flash.classList.contains("flash-warning") ? "warning" : "success";
        toast(text.replace("\xD7", "").trim(), level);
      }
      flash.remove();
    });
  }

  // src/core/format.ts
  function displayValue(value, type, selection) {
    if (value === null || value === void 0 || value === "") return "";
    if (typeof value === "object") {
      if (Array.isArray(value)) {
        return value.map(
          (item) => typeof item === "object" && item !== null ? String(item.name ?? item.id ?? "") : String(item)
        ).filter(Boolean).join(", ");
      }
      const named = value;
      return String(named.name ?? named.id ?? "");
    }
    if (type === "boolean") return value ? "Yes" : "No";
    if (type === "monetary" || type === "float") {
      const number = Number(value);
      return Number.isFinite(number) ? number.toLocaleString(void 0, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
      }) : String(value);
    }
    if (type === "integer") {
      const number = Number(value);
      return Number.isFinite(number) ? number.toLocaleString() : String(value);
    }
    if (type === "selection" && selection) {
      const match = selection.find(([key]) => key === String(value));
      if (match) return match[1];
    }
    if (type === "datetime") return String(value).replace("T", " ").slice(0, 16);
    if (type === "date") return String(value).slice(0, 10);
    return String(value);
  }
  function rawValue(value) {
    if (value === null || value === void 0) return "";
    if (typeof value === "object") {
      const named = value;
      return named.id === void 0 ? "" : String(named.id);
    }
    return String(value);
  }

  // src/views/shared.ts
  function breadcrumbs(items) {
    const nav = h("nav", { class: "breadcrumbs", "aria-label": "Breadcrumb" });
    items.forEach((crumb, index) => {
      if (crumb.url) {
        nav.appendChild(h("a", { href: crumb.url }, crumb.name));
      } else {
        nav.appendChild(
          h("span", crumb.current ? { "aria-current": "page" } : {}, crumb.name)
        );
      }
      if (index < items.length - 1) {
        nav.appendChild(h("span", { class: "crumb-sep" }, "/"));
      }
    });
    return nav;
  }
  function listHref(baseUrl, params) {
    return `${baseUrl}${routeQuery(params)}`;
  }
  function readOnlyNote(canCreate, canWrite) {
    if (canWrite) return null;
    const message = canCreate ? "You can create records here but not edit existing ones." : "Read-only access. You can view these records but not change them.";
    return h("p", { class: "permission-note", role: "status" }, message);
  }

  // src/views/form.ts
  function meta2(name) {
    return document.querySelector(`meta[name="${name}"]`)?.content ?? "";
  }
  var ICON_PATHS = {
    check: "M5 13l4 4L19 7",
    close: "M6 6l12 12M18 6L6 18",
    eye: "M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6-10-6-10-6z",
    print: "M7 9V4h10v5M7 18H5a2 2 0 0 1-2-2v-4a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v4a2 2 0 0 1-2 2h-2M7 15h10v5H7z",
    mail: "M3 5h18v14H3zM3 7l9 6 9-6",
    note: "M4 20h4l11-11-4-4L4 16zM14 6l4 4",
    clock: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2",
    star: "M12 3l2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z",
    settings: "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1"
  };
  function icon(name, size = 15) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.75");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", ICON_PATHS[name] ?? "");
    svg.appendChild(path);
    return svg;
  }
  function lineCell(row, name) {
    return Array.from(row.querySelectorAll("[name]")).find(
      (field) => (field.getAttribute("name") || "").endsWith(`[${name}]`)
    ) ?? null;
  }
  function lineAmount(row) {
    const qty = Number(lineCell(row, "qty")?.value || 0);
    const price = Number(lineCell(row, "price_unit")?.value || 0);
    const discount = Number(lineCell(row, "discount")?.value || 0);
    return qty * price * (1 - discount / 100);
  }
  function recalcLine(row) {
    const amount = lineAmount(row).toFixed(2);
    const subtotal = lineCell(row, "subtotal");
    if (!subtotal) return;
    if ("value" in subtotal) subtotal.value = amount;
    else subtotal.textContent = amount;
  }
  function recalcTotals(form) {
    let untaxed = 0;
    let tax = 0;
    form.querySelectorAll(".line-editor tbody tr").forEach((row) => {
      const subtotal = lineAmount(row);
      untaxed += subtotal;
      const select = row.querySelector(".tax-select");
      if (select) {
        const rate = Array.from(select.options).filter((option) => option.selected).reduce((sum, option) => sum + Number(option.dataset.rate || 0), 0);
        tax += subtotal * rate / 100;
      }
    });
    form.querySelectorAll(".form-total-row").forEach((row) => {
      const label = row.querySelector("span")?.textContent.trim();
      const value = row.querySelector("strong");
      if (!value) return;
      if (label === "Untaxed Amount") value.textContent = untaxed.toFixed(2);
      else if (label === "Tax" || (label ?? "").startsWith("VAT")) value.textContent = tax.toFixed(2);
      else if (label === "Total") value.textContent = (untaxed + tax).toFixed(2);
    });
  }
  function renderForm(payload, onSaved) {
    const fragment = document.createDocumentFragment();
    const suffix = payload.menu_id ? `?menu=${payload.menu_id}` : "";
    fragment.appendChild(breadcrumbs(payload.breadcrumbs));
    const favourite = h("button", {
      class: "favourite-btn",
      type: "button",
      "aria-label": "Mark as favourite",
      "aria-pressed": "false"
    });
    favourite.appendChild(icon("star", 18));
    favourite.addEventListener("click", () => {
      favourite.setAttribute(
        "aria-pressed",
        favourite.getAttribute("aria-pressed") === "true" ? "false" : "true"
      );
    });
    const layout = h("div", {
      class: `form-layout${payload.record_id === null ? " is-single" : ""}`
    });
    const mainColumn = h("div", { class: "form-main" });
    const note = readOnlyNote(payload.can_create, payload.can_write);
    if (note) mainColumn.appendChild(note);
    const canSave = payload.record_id === null ? payload.can_create : payload.can_write;
    const form = h("form", {
      id: "record-form",
      method: "post",
      class: "record-form",
      action: payload.record_url,
      novalidate: true
    });
    form.appendChild(
      h("input", { type: "hidden", name: "csrf_token", value: meta2("kberp-csrf") })
    );
    if (payload.menu_id) {
      form.appendChild(
        h("input", { type: "hidden", name: "menu", value: String(payload.menu_id) })
      );
    }
    const runButton = (button, control) => {
      control.addEventListener("click", () => {
        void (async () => {
          try {
            control.disabled = true;
            if (payload.record_id === null) {
              const saved = await rpc("view.save", {
                app: payload.app_key,
                action_id: payload.action.id,
                id: null,
                values: collect(form),
                menu: payload.menu_id,
                object_action: button.name
              });
              if (saved.ok === false) {
                toast(saved.message ?? "The action could not be completed.", "danger");
                onSaved(saved, `${saved.record_url}${suffix}`);
                return;
              }
              toast(saved.message ?? "Action completed.", "success");
              if (saved.url) {
                navigate(saved.url);
                return;
              }
              onSaved(saved, `${saved.record_url}${suffix}`);
              return;
            }
            const result = await rpc("object.action", {
              app: payload.app_key,
              action_id: payload.action.id,
              id: payload.record_id,
              menu: payload.menu_id,
              name: button.name
            });
            toast(result.message ?? "Action completed.", "success");
            if (result.url) {
              navigate(result.url);
              return;
            }
            onSaved(result, `${result.record_url}${suffix}`);
          } catch (error) {
            toast(
              error instanceof RpcError ? error.message : "The action could not be completed.",
              "danger"
            );
            control.disabled = false;
          }
        })();
      });
    };
    const runReport = (report, control) => {
      control.addEventListener("click", () => {
        void (async () => {
          if (payload.record_id !== null) return;
          try {
            control.disabled = true;
            const saved = await rpc("view.save", {
              app: payload.app_key,
              action_id: payload.action.id,
              id: null,
              values: collect(form),
              menu: payload.menu_id,
              print_report: report.name
            });
            toast(saved.message ?? "Record created.", "success");
            if (saved.url) {
              navigate(saved.url);
              return;
            }
            onSaved(saved, `${saved.record_url}${suffix}`);
          } catch (error) {
            toast(
              error instanceof RpcError ? error.message : "The report could not be printed.",
              "danger"
            );
            control.disabled = false;
          }
        })();
      });
    };
    const toolbar = h("div", {
      class: "form-toolbar",
      role: "toolbar",
      "aria-label": "Record actions"
    });
    const toolbarMain = h("div", { class: "form-toolbar-main" });
    const saveButton = h("button", {
      class: "tool-btn tool-btn-icon",
      type: "submit",
      form: "record-form",
      "aria-label": "Save",
      title: "Save",
      disabled: !canSave
    });
    saveButton.appendChild(icon("check", 15));
    const discard = h("a", {
      class: "tool-btn tool-btn-icon",
      href: `${payload.base_url}${suffix}`,
      "aria-label": "Discard",
      title: "Discard"
    });
    discard.appendChild(icon("close"));
    const titleActions = h("div", {
      class: "record-title-actions",
      role: "group",
      "aria-label": "Record editing actions"
    }, saveButton, discard);
    const menuButtons = payload.spec.buttons.filter(
      (button) => button.visible !== false && button.group === "menu"
    );
    if (payload.record_id !== null && (payload.can_unlink || menuButtons.length)) {
      const menu = h("details", { class: "toolbar-menu" });
      const gear = h("summary", {
        class: "tool-btn",
        "aria-label": "More actions",
        title: "More actions"
      });
      gear.appendChild(icon("settings", 15));
      const panel = h("div", { class: "menu-panel menu-right toolbar-menu-panel" });
      for (const button of menuButtons) {
        const control = h("button", { class: "menu-item", type: "button" }, button.label);
        runButton(button, control);
        panel.appendChild(control);
      }
      if (payload.can_unlink) panel.appendChild(deleteForm(payload));
      menu.appendChild(gear);
      menu.appendChild(panel);
      titleActions.appendChild(menu);
    }
    const actionButtons = payload.spec.buttons.filter(
      (button) => button.visible !== false && button.group !== "menu"
    );
    if (actionButtons.length || payload.spec.reports.length) {
      const actions = h("div", { class: "form-toolbar-group" });
      const placed = new Set(actionButtons.map((button) => button.name));
      const addReport = (report) => {
        if (payload.record_id !== null) {
          const link = h("a", {
            class: "tool-btn",
            href: `${payload.record_url}/report/${report.name}`,
            target: "_blank",
            rel: "noopener"
          });
          link.appendChild(icon(report.name === "quotation" ? "eye" : "print"));
          link.appendChild(document.createTextNode(` ${report.label}`));
          actions.appendChild(link);
          return;
        }
        const control = h("button", { class: "tool-btn", type: "button" });
        control.appendChild(icon(report.name === "quotation" ? "eye" : "print"));
        control.appendChild(document.createTextNode(` ${report.label}`));
        runReport(report, control);
        actions.appendChild(control);
      };
      for (const button of actionButtons) {
        const control = h("button", {
          class: `tool-btn${button.class?.includes("btn-primary") ? " tool-btn-primary" : ""}`,
          type: "button"
        });
        control.appendChild(document.createTextNode(button.label));
        runButton(button, control);
        actions.appendChild(control);
        for (const report of payload.spec.reports) {
          if (report.after === button.name) addReport(report);
        }
      }
      for (const report of payload.spec.reports) {
        if (!report.after || !placed.has(report.after)) addReport(report);
      }
      toolbarMain.appendChild(actions);
    }
    toolbar.appendChild(toolbarMain);
    if (payload.spec.status) {
      const status = payload.spec.status;
      const flow = h("div", { class: "status-flow", role: "status", "aria-label": "Status" });
      for (const stage of status.stages) {
        flow.appendChild(h("span", { class: `status-step is-${stage.state}` }, stage.label));
      }
      if (status.terminal) {
        flow.appendChild(h("span", { class: "status-step is-current" }, status.terminal));
      }
      toolbar.appendChild(h("div", { class: "form-toolbar-side" }, flow));
    }
    fragment.appendChild(
      h(
        "header",
        { class: "page-head record-title" },
        h("h1", { text: payload.title_text }),
        favourite,
        titleActions
      )
    );
    fragment.appendChild(toolbar);
    if (payload.record_id !== null && payload.smart_buttons.length) {
      fragment.appendChild(smartButtons(payload));
    }
    for (const group of payload.spec.groups) {
      form.appendChild(groupSection(group, payload.record));
    }
    if (payload.spec.pages.length) {
      form.appendChild(formTabs(payload));
    }
    if (payload.spec.totals.length) {
      const totals = h("div", { class: "form-totals" });
      for (const total of payload.spec.totals) {
        const label = total.label.replace("Untaxed", "Untaxed Amount").replace("Taxes", "Tax");
        totals.appendChild(
          h(
            "div",
            { class: "form-total-row" },
            h("span", {}, label),
            h("strong", {}, displayValue(payload.record[total.name], total.type, []))
          )
        );
      }
      form.appendChild(totals);
    }
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!canSave || saveButton.disabled) return;
      saveButton.disabled = true;
      saveButton.setAttribute("aria-label", "Saving");
      saveButton.title = "Saving";
      try {
        const saved = await rpc("view.save", {
          app: payload.app_key,
          action_id: payload.action.id,
          id: payload.record_id,
          values: collect(form),
          menu: payload.menu_id
        });
        toast(saved.message ?? "Record saved.", "success");
        const url = `${saved.record_url}${suffix}`;
        onSaved(saved, url);
      } catch (error) {
        const message = error instanceof RpcError ? error.message : "The record could not be saved.";
        toast(message, "danger");
        focusFirstInvalid(form);
        saveButton.disabled = false;
        saveButton.setAttribute("aria-label", "Save");
        saveButton.title = "Save";
      }
    });
    const scanButton = form.querySelector("[data-barcode-scan]");
    if (scanButton && payload.record_id !== null) {
      scanButton.addEventListener("click", () => {
        void (async () => {
          const input = form.querySelector("[data-barcode-input]");
          if (!input?.value.trim()) return;
          try {
            await rpc("inventory.scan", {
              picking_id: payload.record_id,
              code: input.value.trim()
            });
            const fresh = await rpc("view.form", {
              app: payload.app_key,
              action_id: payload.action.id,
              id: payload.record_id,
              menu: payload.menu_id
            });
            toast("Line added from barcode.", "success");
            onSaved(fresh, `${fresh.record_url}${suffix}`);
          } catch (error) {
            toast(
              error instanceof RpcError ? error.message : "Barcode not recognised.",
              "danger"
            );
          }
        })();
      });
    }
    form.addEventListener("change", (event) => {
      const target = event.target;
      if (!target) return;
      if (target.matches(".tax-option input")) {
        recalcTotals(form);
        return;
      }
      const name = target.name;
      if (!name || !name.startsWith("order_line[")) return;
      const row = target.closest("tr");
      if (!row || !row.closest(".line-editor")) return;
      if (/\[(qty|price_unit|discount)\]$/.test(name)) {
        recalcLine(row);
        recalcTotals(form);
      }
    });
    mainColumn.appendChild(form);
    layout.appendChild(mainColumn);
    if (payload.record_id !== null) {
      const side = h("aside", { class: "chatter-side", "aria-label": "Chatter" });
      side.appendChild(chatter(payload));
      layout.appendChild(side);
    }
    fragment.appendChild(layout);
    return fragment;
  }
  function widget(field, value) {
    if (field.readonly) {
      return h(
        "span",
        { class: "readonly-value" },
        field.display || displayValue(
          value,
          field.type,
          field.options.map((option) => [String(option.value), option.label])
        )
      );
    }
    if (field.widget === "barcode") {
      return h(
        "div",
        { class: "barcode-scan" },
        h("input", {
          class: "input",
          type: "text",
          "data-barcode-input": "",
          placeholder: "Scan or type a barcode",
          "aria-label": "Scan barcode"
        }),
        h("button", { class: "btn btn-sm", type: "button", "data-barcode-scan": "" }, "Add line")
      );
    }
    if (field.widget === "status") {
      const bar = h("div", { class: "status-bar", role: "status", "aria-label": field.label });
      for (const option of field.options) {
        bar.appendChild(
          h(
            "span",
            {
              class: `status-pill${String(option.value) === String(value) ? " status-active" : ""}`
            },
            option.label
          )
        );
      }
      return bar;
    }
    if (field.type === "one2many") return linesWidget(field);
    const required = field.required;
    if (field.widget === "radio") {
      const group = h("div", {
        class: "radio-group",
        role: "radiogroup",
        "aria-label": field.label
      });
      const choice = (label, option, checked) => h(
        "label",
        { class: "radio" },
        h("input", {
          type: "radio",
          name: field.name,
          value: option,
          checked
        }),
        h("span", {}, label)
      );
      group.appendChild(choice("Company", "1", Boolean(value)));
      group.appendChild(choice("Person", "0", !value));
      return group;
    }
    switch (field.type) {
      case "boolean":
        return h(
          "label",
          { class: "checkbox" },
          h("input", {
            type: "checkbox",
            name: field.name,
            id: `f-${field.name}`,
            checked: Boolean(value)
          }),
          h("span", {}, field.label)
        );
      case "selection":
      case "many2one": {
        const select = h("select", {
          class: "input",
          name: field.name,
          id: `f-${field.name}`,
          required
        });
        select.appendChild(h("option", { value: "" }, "\u2014"));
        const selected = rawValue(value);
        for (const option of field.options) {
          select.appendChild(
            h(
              "option",
              { value: String(option.value), selected: String(option.value) === selected },
              option.label
            )
          );
        }
        return select;
      }
      case "many2many": {
        const select = h("select", {
          class: "input",
          name: field.name,
          id: `f-${field.name}`,
          multiple: true,
          size: 6
        });
        const selected = new Set(
          Array.isArray(value) ? value.map((item) => rawValue(item)) : []
        );
        for (const option of field.options) {
          select.appendChild(
            h(
              "option",
              {
                value: String(option.value),
                selected: selected.has(String(option.value))
              },
              option.label
            )
          );
        }
        return select;
      }
      case "datetime":
        return h("input", {
          class: "input",
          type: "datetime-local",
          name: field.name,
          id: `f-${field.name}`,
          required,
          value: String(rawValue(value))
        });
      case "date":
        return h("input", {
          class: "input",
          type: "date",
          name: field.name,
          id: `f-${field.name}`,
          required,
          value: String(rawValue(value))
        });
      case "text":
        return h("textarea", {
          class: "input input-textarea terms-input",
          placeholder: field.name === "note" || field.name === "terms" ? "Define your terms and conditions..." : "",
          name: field.name,
          id: `f-${field.name}`,
          rows: Number(field.rows) || 3,
          required,
          value: rawValue(value)
        });
      case "monetary":
      case "float":
      case "integer":
        return h("input", {
          class: "input input-number",
          type: "number",
          step: field.type === "integer" ? "1" : "0.01",
          name: field.name,
          id: `f-${field.name}`,
          value: rawValue(value),
          required
        });
      default:
        return h("input", {
          class: "input",
          type: "text",
          name: field.name,
          id: `f-${field.name}`,
          value: rawValue(value),
          required
        });
    }
  }
  function payloadAppKey() {
    const parts = location.pathname.split("/");
    return parts[2] ?? "sales";
  }
  function linesWidget(field) {
    const wrap = h("div", { class: "line-editor", "data-field": field.name });
    const table = h("table", { class: "data-table line-table" });
    const head = h("thead");
    const headRow = h("tr");
    for (const sub of field.subfields ?? []) {
      headRow.appendChild(h("th", { scope: "col" }, sub.label));
    }
    headRow.appendChild(h("th", { scope: "col", class: "line-remove-col" }));
    head.appendChild(headRow);
    table.appendChild(head);
    const body = h("tbody");
    for (const line of field.lines ?? []) {
      body.appendChild(lineRow(field, line, String(line.id)));
    }
    let nextLine = 0;
    for (let index = 0; index < 3; index += 1) {
      body.appendChild(lineRow(field, {}, `new-${index}`));
    }
    nextLine = 2;
    table.appendChild(body);
    wrap.appendChild(h("div", { class: "table-wrap" }, table));
    if (field.editable) {
      const bar = h("div", { class: "line-toolbar", role: "group", "aria-label": "Add a line" });
      const addLine = (kind) => {
        nextLine += 1;
        const key = `new-${nextLine}`;
        const row = lineRow(field, {}, key);
        if (kind !== "product") {
          const nameField = row.querySelector("[name$='[name]']");
          if (nameField) nameField.value = kind === "section" ? "Section" : "Note";
        }
        body.appendChild(row);
        row.querySelector("input, select")?.focus();
      };
      for (const [kind, label] of [
        ["product", "Add a product"],
        ["section", "Add a section"],
        ["note", "Add a note"]
      ]) {
        const button = h("button", { class: "line-link", type: "button" }, label);
        button.addEventListener("click", () => addLine(kind));
        bar.appendChild(button);
      }
      bar.appendChild(h("a", { class: "line-link", href: `/apps/${payloadAppKey()}/action/1` }, "Catalog"));
      wrap.appendChild(bar);
    }
    return wrap;
  }
  function lineRow(field, line, key) {
    const isNew = key.startsWith("new-");
    const row = h("tr", isNew ? { class: "line-new" } : {});
    for (const sub of field.subfields ?? []) {
      const name = `${field.name}[${key}][${sub.name}]`;
      row.appendChild(h("td", {}, lineInput(sub, line[sub.name], name)));
    }
    if (isNew) {
      row.appendChild(h("td", { class: "line-remove-col" }));
    } else {
      row.appendChild(
        h(
          "td",
          { class: "line-remove-col" },
          h(
            "label",
            { class: "line-remove", title: "Remove this line" },
            h("input", { type: "checkbox", name: `${field.name}[${key}][_delete]` }),
            h("span", { "aria-hidden": "true" }, "\xD7"),
            h("span", { class: "visually-hidden" }, "Remove line")
          )
        )
      );
    }
    return row;
  }
  function lineInput(sub, value, name) {
    if (sub.readonly) {
      return h("span", { class: "readonly-value", name }, rawValue(value));
    }
    if (sub.widget === "tax") {
      const picker = h("div", { class: "tax-picker" });
      const selected = new Set(
        Array.isArray(value) ? value.map((item) => String(rawValue(item))) : []
      );
      const valueLabel = h("span", { class: "tax-value" });
      const refreshLabel = () => {
        const count = selected.size;
        valueLabel.textContent = count ? `${count} tax${count === 1 ? "" : "es"}` : "Taxes";
      };
      refreshLabel();
      const trigger = h("button", {
        class: "tax-trigger",
        type: "button",
        "aria-expanded": "false"
      });
      trigger.appendChild(valueLabel);
      trigger.appendChild(icon("chevron-right", 14));
      const menu = h("div", { class: "tax-menu" });
      menu.hidden = true;
      const hidden = h("select", { class: "visually-hidden tax-select", name, multiple: true });
      for (const option of sub.options) {
        const key = String(option.value);
        hidden.appendChild(
          h(
            "option",
            { value: key, selected: selected.has(key), "data-rate": String(option.rate ?? 0) },
            option.label
          )
        );
        const row = h("label", { class: "tax-option" });
        const box = h("input", { type: "checkbox", checked: selected.has(key) });
        box.addEventListener("change", () => {
          if (box.checked) selected.add(key);
          else selected.delete(key);
          const target = [...hidden.options].find((item) => item.value === key);
          if (target) target.selected = box.checked;
          refreshLabel();
        });
        row.appendChild(box);
        row.appendChild(h("span", {}, option.label));
        menu.appendChild(row);
      }
      trigger.addEventListener("click", (event) => {
        event.stopPropagation();
        if (menu.hidden) {
          const rect = trigger.getBoundingClientRect();
          menu.style.left = `${rect.left}px`;
          menu.style.top = `${rect.bottom + 4}px`;
          menu.style.width = `${Math.max(rect.width, 170)}px`;
        }
        menu.hidden = !menu.hidden;
        trigger.setAttribute("aria-expanded", String(!menu.hidden));
      });
      document.addEventListener("click", (event) => {
        if (!picker.contains(event.target)) {
          menu.hidden = true;
          trigger.setAttribute("aria-expanded", "false");
        }
      });
      picker.appendChild(trigger);
      picker.appendChild(menu);
      picker.appendChild(hidden);
      return picker;
    }
    if (sub.type === "many2many") {
      const select = h("select", {
        class: "input input-sm",
        name,
        multiple: true,
        size: 3
      });
      const selected = new Set(
        Array.isArray(value) ? value.map((item) => String(rawValue(item))) : []
      );
      for (const option of sub.options) {
        select.appendChild(
          h(
            "option",
            { value: String(option.value), selected: selected.has(String(option.value)) },
            option.label
          )
        );
      }
      return select;
    }
    if (sub.type === "many2one" || sub.type === "selection") {
      const select = h("select", { class: "input input-sm", name });
      select.appendChild(h("option", { value: "" }, "\u2014"));
      for (const option of sub.options) {
        select.appendChild(
          h(
            "option",
            {
              value: String(option.value),
              selected: String(option.value) === rawValue(value)
            },
            option.label
          )
        );
      }
      return select;
    }
    if (["monetary", "float", "integer"].includes(sub.type)) {
      return h("input", {
        class: "input input-sm input-number",
        type: "number",
        step: sub.type === "integer" ? "1" : "0.01",
        name,
        value: rawValue(value)
      });
    }
    return h("input", { class: "input input-sm", type: "text", name, value: rawValue(value) });
  }
  function groupSection(group, record) {
    const section = h("section", { class: "panel form-group" });
    if (group.title) section.appendChild(h("h2", { class: "section-title" }, group.title));
    const grid = h("div", { class: "form-grid" });
    for (const field of group.fields) {
      const value = record[field.name] ?? field.value;
      if (field.type === "one2many") {
        grid.appendChild(h("div", { class: "field line-field field-wide" }, widget(field, value)));
        continue;
      }
      const wrapper = h("div", {
        class: `field${field.type === "text" || field.widget === "status" ? " field-wide" : ""}`
      });
      if (field.widget === "radio") {
        wrapper.appendChild(h("span", { class: "field-label" }, field.label));
      } else if (field.type !== "boolean" && field.widget !== "status" && field.name !== "terms") {
        wrapper.appendChild(
          h(
            "label",
            { class: "field-label", for: `f-${field.name}` },
            field.label,
            field.required ? h("span", { class: "required" }, " *") : null
          )
        );
      }
      wrapper.appendChild(widget(field, value));
      grid.appendChild(wrapper);
    }
    section.appendChild(grid);
    return section;
  }
  function formTabs(payload) {
    const tabs = h("div", { class: "form-tabs" });
    payload.spec.pages.forEach((page, index) => {
      const tabId = `form-tab-${index + 1}`;
      tabs.appendChild(
        h("input", {
          class: "tab-input",
          type: "radio",
          name: "form-tab",
          id: tabId,
          checked: index === 0
        })
      );
      tabs.appendChild(h("label", { class: "tab-label", for: tabId }, page.title));
    });
    const panels = h("div", { class: "tab-panels" });
    payload.spec.pages.forEach((page, index) => {
      const panel = h("div", { class: "tab-panel", "data-tab": String(index + 1) });
      for (const group of page.groups) {
        panel.appendChild(groupSection(group, payload.record));
      }
      panels.appendChild(panel);
    });
    tabs.appendChild(panels);
    return tabs;
  }
  function smartButtons(payload) {
    const row = h("div", { class: "smart-buttons", role: "list" });
    for (const button of payload.smart_buttons) {
      const className = `smart-button tone-${button.tone ?? "muted"}`;
      row.appendChild(
        h(
          button.url ? "a" : "div",
          button.url ? { class: className, role: "listitem", href: button.url } : { class: className, role: "listitem" },
          h("strong", {}, String(button.count)),
          h("span", {}, button.label)
        )
      );
    }
    return row;
  }
  function inputValue(element) {
    if (element instanceof HTMLInputElement && element.type === "checkbox") {
      return element.checked;
    }
    if (element instanceof HTMLInputElement && element.type === "radio") {
      return element.checked ? element.value === "1" : void 0;
    }
    if (element instanceof HTMLSelectElement && element.multiple) {
      return Array.from(element.selectedOptions).map((option) => option.value).filter(Boolean);
    }
    return element.value;
  }
  function collect(form) {
    const values = {};
    const lines = {};
    const deleted = /* @__PURE__ */ new Set();
    form.querySelectorAll("[name]").forEach((element) => {
      if (!element.name || element.name === "csrf_token") return;
      const nested = /^(.+)\[([^[\]]+)\]\[([^[\]]+)\]$/.exec(element.name);
      if (!nested) {
        const value2 = inputValue(element);
        if (value2 !== void 0) values[element.name] = value2;
        return;
      }
      const [, field, key, subfield] = nested;
      if (!field || !key || !subfield) return;
      if (subfield === "_delete") {
        if (element instanceof HTMLInputElement && element.checked) {
          deleted.add(`${field}::${key}`);
        }
        return;
      }
      const value = inputValue(element);
      if (value === void 0) return;
      const rows = lines[field] ?? (lines[field] = {});
      const row = rows[key] ?? (rows[key] = {});
      row[subfield] = value;
    });
    for (const [field, rows] of Object.entries(lines)) {
      values[field] = Object.entries(rows).filter(([key]) => !deleted.has(`${field}::${key}`)).map(([key, row]) => ({
        .../^\d+$/.test(key) ? { id: Number(key) } : {},
        ...row
      }));
    }
    return values;
  }
  function focusFirstInvalid(form) {
    const first = form.querySelector("[required]");
    if (first && !first.value) first.focus();
  }
  function chatterToolbar(payload) {
    const group = h("div", { class: "form-toolbar-group chatter-toolbar" });
    const focusComposer = (kind) => {
      const noteForm = document.querySelector(".note-form");
      const type = noteForm?.querySelector("input[name='message_type']");
      if (type) type.value = kind;
      const body = noteForm?.querySelector("#chatter-body");
      if (body) {
        body.placeholder = kind === "note" ? "Log an internal note\u2026" : "Write a message\u2026";
        body.focus();
      }
    };
    for (const [label, glyph, kind] of [
      ["Send message", "mail", "message"],
      ["Log note", "note", "note"]
    ]) {
      const button = h("button", { class: "tool-btn", type: "button" });
      button.appendChild(icon(glyph, 14));
      button.appendChild(document.createTextNode(` ${label}`));
      button.addEventListener("click", () => focusComposer(kind));
      group.appendChild(button);
    }
    const activity = h("button", { class: "tool-btn", type: "button" });
    activity.appendChild(icon("clock", 14));
    activity.appendChild(document.createTextNode(" Activity"));
    activity.addEventListener("click", () => {
      const details = document.querySelector(".activity-form, details.activity-form");
      if (details) {
        details.open = true;
        details.querySelector("select, input")?.focus();
      }
    });
    group.appendChild(activity);
    return group;
  }
  function chatter(payload) {
    const section = h("section", { class: "panel chatter" });
    const heading = h("div", { class: "chatter-head-row" });
    heading.appendChild(h("h2", { class: "section-title" }, "Chatter"));
    const headingActions = h("div", { class: "chatter-head-actions" });
    headingActions.appendChild(chatterToolbar(payload));
    headingActions.appendChild(
      postForm(payload, "follow", [], h("button", { class: "btn btn-sm", type: "submit" }, "Follow"))
    );
    heading.appendChild(headingActions);
    section.appendChild(heading);
    const noteForm = postForm(
      payload,
      "note",
      [
        h("input", { type: "hidden", name: "message_type", value: "comment" }),
        h("textarea", {
          class: "input input-textarea",
          id: "chatter-body",
          name: "body",
          rows: 3,
          placeholder: "Log a note\u2026",
          "aria-label": "Add a note"
        })
      ],
      h("button", { class: "btn", type: "submit" }, "Add note")
    );
    noteForm.classList.add("note-form");
    section.appendChild(noteForm);
    if (!payload.messages.length) {
      section.appendChild(h("p", { class: "muted" }, "No messages yet."));
      return section;
    }
    const list = h("ul", { class: "chatter-list" });
    for (const message of payload.messages) {
      const author = message.author_id?.name ?? "System";
      const created = message.create_date ? String(message.create_date).replace("T", " ").slice(0, 16) : "";
      list.appendChild(
        h(
          "li",
          { class: "chatter-message" },
          h(
            "div",
            { class: "chatter-head" },
            h("span", { class: "avatar" }, author.slice(0, 1).toUpperCase()),
            h("strong", {}, author),
            h("span", { class: "muted" }, created)
          ),
          h("p", { class: "chatter-body" }, message.body)
        )
      );
    }
    section.appendChild(list);
    return section;
  }
  function postForm(payload, suffix, children, button, extraClass = "") {
    const form = h("form", {
      method: "post",
      action: `${payload.base_url}/${payload.record_id}/${suffix}`,
      class: extraClass
    });
    form.appendChild(
      h("input", { type: "hidden", name: "csrf_token", value: meta2("kberp-csrf") })
    );
    if (payload.menu_id) {
      form.appendChild(
        h("input", { type: "hidden", name: "menu", value: String(payload.menu_id) })
      );
    }
    for (const child of children) form.appendChild(child);
    form.appendChild(button);
    return form;
  }
  function deleteForm(payload) {
    const button = h(
      "button",
      { class: "btn btn-danger", type: "submit" },
      "Delete"
    );
    const form = h(
      "form",
      {
        method: "post",
        class: "danger-zone",
        action: `${payload.base_url}/${payload.record_id}/delete`
      },
      h("input", { type: "hidden", name: "csrf_token", value: meta2("kberp-csrf") }),
      button
    );
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!window.confirm("Delete this record permanently?")) return;
      button.disabled = true;
      button.textContent = "Deleting\u2026";
      try {
        const result = await rpc("view.unlink", {
          app: payload.app_key,
          action_id: payload.action.id,
          id: payload.record_id
        });
        toast(result.message, "success");
        navigate(result.redirect);
      } catch (error) {
        toast(
          error instanceof RpcError ? error.message : "The record could not be deleted.",
          "danger"
        );
        button.disabled = false;
        button.textContent = "Delete";
      }
    });
    return form;
  }
  document.addEventListener("click", (event) => {
    if (event.target instanceof Element && event.target.closest(".toolbar-menu")) return;
    for (const menu of document.querySelectorAll(
      "details.toolbar-menu[open]"
    )) {
      menu.open = false;
    }
  });

  // src/views/list.ts
  function smartScopeParams(payload) {
    return {
      ...payload.related_filters,
      smart_scope: payload.smart_scope ? "1" : null
    };
  }
  function renderList(payload) {
    const fragment = document.createDocumentFragment();
    fragment.appendChild(breadcrumbs(payload.breadcrumbs));
    const actions = h("div", { class: "page-actions" });
    const note = readOnlyNote(payload.can_create, payload.can_write);
    if (payload.kanban) actions.appendChild(viewToggle(payload));
    if (payload.can_create) {
      const suffix = payload.menu_id ? `?menu=${payload.menu_id}` : "";
      actions.appendChild(
        h(
          "a",
          { class: "btn btn-primary", href: `${payload.base_url}/new${suffix}` },
          h("span", { "aria-hidden": "true", class: "btn-plus" }, "+"),
          " New"
        )
      );
    }
    fragment.appendChild(
      h(
        "header",
        { class: "page-head" },
        h(
          "div",
          {},
          h("h1", { text: payload.action.name }),
          h(
            "p",
            { class: "muted" },
            `${payload.total} record${payload.total === 1 ? "" : "s"}`
          )
        ),
        actions
      )
    );
    if (note) fragment.appendChild(note);
    fragment.appendChild(searchBar(payload));
    if (payload.groups.length === 0 && payload.records.length === 0) {
      const emptyMessage = h(
        "p",
        { class: "muted" },
        payload.empty_state_link ? "No records are in this stage yet." : payload.q || payload.selected_filter ? "No records match this search." : "Create the first record to get started."
      );
      if (payload.empty_state_link) {
        emptyMessage.append(
          " View confirmed documents under ",
          h("a", { href: payload.empty_state_link.url }, payload.empty_state_link.label),
          "."
        );
      }
      fragment.appendChild(
        h(
          "div",
          { class: "empty-state panel" },
          h("h2", { text: "Nothing here yet" }),
          emptyMessage
        )
      );
      return fragment;
    }
    if (payload.groups.length) {
      for (const group of payload.groups) {
        fragment.appendChild(
          h(
            "section",
            { class: "record-group" },
            h(
              "h2",
              { class: "group-head" },
              h("span", {}, group.label),
              h("span", { class: "group-count" }, String(group.count))
            ),
            payload.view === "kanban" && payload.kanban ? kanbanCards(payload, group.records) : recordsTable(payload, group.records)
          )
        );
      }
    } else {
      fragment.appendChild(
        payload.view === "kanban" && payload.kanban ? kanbanCards(payload, payload.records) : recordsTable(payload, payload.records)
      );
    }
    const pager = pagerFor(payload);
    if (pager) fragment.appendChild(pager);
    return fragment;
  }
  function searchBar(payload) {
    const input = h("input", {
      class: "input",
      type: "search",
      name: "q",
      value: payload.q,
      placeholder: `Search ${payload.action.name.toLowerCase()}\u2026`,
      "aria-label": "Search"
    });
    const searchField = h(
      "select",
      { class: "input search-field", name: "search_field", "aria-label": "Search field" },
      h("option", { value: "", selected: !payload.search_field }, "All searchable fields"),
      ...payload.search.search_fields.map(
        (field) => h(
          "option",
          { value: field.name, selected: field.name === payload.search_field },
          field.label
        )
      )
    );
    const searchQuery = h(
      "div",
      { class: "search-query" },
      searchField,
      h("label", { class: "search-input" }, h("span", { class: "search-mark" }, "\u2315"), input)
    );
    const form = h(
      "form",
      { class: "searchbar", method: "get", action: payload.base_url, role: "search" },
      searchQuery,
      h(
        "button",
        { class: "btn search-submit", type: "submit", "aria-label": "Search", title: "Search" },
        h("span", { class: "search-mark", "aria-hidden": "true" }, "\u2315")
      )
    );
    if (payload.menu_id) {
      form.appendChild(
        h("input", { type: "hidden", name: "menu", value: String(payload.menu_id) })
      );
    }
    if (payload.selected_filter) {
      form.appendChild(
        h("input", {
          type: "hidden",
          name: "filter",
          value: payload.selected_filter
        })
      );
    }
    if (payload.view === "kanban") {
      form.appendChild(h("input", { type: "hidden", name: "view", value: "kanban" }));
    }
    if (payload.selected_group) {
      form.appendChild(
        h("input", { type: "hidden", name: "group_by", value: payload.selected_group })
      );
    }
    if (payload.origin) {
      form.appendChild(h("input", { type: "hidden", name: "origin", value: payload.origin }));
    }
    if (payload.smart_scope) {
      form.appendChild(h("input", { type: "hidden", name: "smart_scope", value: "1" }));
    }
    for (const [name, value] of Object.entries(payload.related_filters)) {
      form.appendChild(h("input", { type: "hidden", name, value: String(value) }));
    }
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      navigate(
        listHref(payload.base_url, {
          ...smartScopeParams(payload),
          q: input.value.trim(),
          filter: payload.selected_filter,
          search_field: searchField.value,
          menu: payload.menu_id,
          view: payload.view === "kanban" ? "kanban" : null,
          group_by: payload.selected_group,
          origin: payload.origin
        })
      );
    });
    if (payload.search.filters.length) {
      const panel = h("div", { class: "search-menu-panel" });
      for (const filter of payload.search.filters) {
        const active = payload.selected_filters.includes(filter.name);
        const filters = active ? payload.selected_filters.filter((name) => name !== filter.name) : [...payload.selected_filters, filter.name];
        panel.appendChild(
          h(
            "a",
            {
              class: `search-menu-option${active ? " search-menu-option-active" : ""}`,
              href: listHref(payload.base_url, {
                ...smartScopeParams(payload),
                q: payload.q,
                filter: filters.join(","),
                search_field: payload.search_field,
                menu: payload.menu_id,
                view: payload.view === "kanban" ? "kanban" : null,
                group_by: payload.selected_group,
                origin: payload.origin
              }),
              "aria-current": active ? "true" : null
            },
            h("span", { class: "search-menu-check", "aria-hidden": "true" }, active ? "\u2713" : ""),
            filter.label
          )
        );
      }
      const menu = h(
        "details",
        { class: "search-menu" },
        h(
          "summary",
          {},
          "Filters",
          payload.selected_filters.length ? h("span", { class: "search-menu-count" }, String(payload.selected_filters.length)) : null
        ),
        panel
      );
      form.appendChild(menu);
    }
    if (payload.search.group_bys.length) {
      const panel = h(
        "div",
        { class: "search-menu-panel" },
        h(
          "a",
          {
            class: `search-menu-option${payload.selected_group ? "" : " search-menu-option-active"}`,
            href: listHref(payload.base_url, {
              ...smartScopeParams(payload),
              q: payload.q,
              filter: payload.selected_filter,
              search_field: payload.search_field,
              menu: payload.menu_id,
              view: payload.view === "kanban" ? "kanban" : null,
              group_by: null,
              origin: payload.origin
            })
          },
          h(
            "span",
            { class: "search-menu-check", "aria-hidden": "true" },
            payload.selected_group ? "" : "\u2713"
          ),
          "No grouping"
        )
      );
      for (const group of payload.search.group_bys) {
        const active = group.name === payload.selected_group;
        panel.appendChild(
          h(
            "a",
            {
              class: `search-menu-option${active ? " search-menu-option-active" : ""}`,
              href: listHref(payload.base_url, {
                ...smartScopeParams(payload),
                q: payload.q,
                filter: payload.selected_filter,
                search_field: payload.search_field,
                menu: payload.menu_id,
                view: payload.view === "kanban" ? "kanban" : null,
                group_by: active ? null : group.name,
                origin: payload.origin
              }),
              "aria-current": active ? "true" : null
            },
            h("span", { class: "search-menu-check", "aria-hidden": "true" }, active ? "\u2713" : ""),
            group.label
          )
        );
      }
      form.appendChild(
        h(
          "details",
          { class: "search-menu" },
          h(
            "summary",
            {},
            "Group By",
            payload.selected_group ? h("span", { class: "search-menu-count" }, "1") : null
          ),
          panel
        )
      );
    }
    if (payload.selected_filters.length || payload.selected_group || payload.origin || payload.q || payload.search_field) {
      const chips = h("div", { class: "filter-chips" });
      for (const filter of payload.search.filters) {
        if (!payload.selected_filters.includes(filter.name)) continue;
        const filters = payload.selected_filters.filter((name) => name !== filter.name);
        chips.appendChild(
          h(
            "a",
            {
              class: "chip chip-active",
              href: listHref(payload.base_url, {
                ...smartScopeParams(payload),
                q: payload.q,
                filter: filters.join(","),
                search_field: payload.search_field,
                menu: payload.menu_id,
                view: payload.view === "kanban" ? "kanban" : null,
                group_by: payload.selected_group,
                origin: payload.origin
              })
            },
            `${filter.label} \xD7`
          )
        );
      }
      if (payload.selected_group) {
        const selectedGroup = payload.search.group_bys.find(
          (group) => group.name === payload.selected_group
        );
        if (selectedGroup) {
          chips.appendChild(
            h(
              "a",
              {
                class: "chip chip-active",
                href: listHref(payload.base_url, {
                  ...smartScopeParams(payload),
                  q: payload.q,
                  filter: payload.selected_filter,
                  search_field: payload.search_field,
                  menu: payload.menu_id,
                  view: payload.view === "kanban" ? "kanban" : null,
                  group_by: null,
                  origin: payload.origin
                })
              },
              `Group: ${selectedGroup.label} \xD7`
            )
          );
        }
      }
      if (payload.origin) {
        chips.appendChild(
          h("span", { class: "chip chip-active", title: "Linked documents" }, `Source: ${payload.origin}`)
        );
      }
      chips.appendChild(
        h(
          "a",
          {
            class: "chip chip-clear",
            href: listHref(payload.base_url, {
              ...smartScopeParams(payload),
              menu: payload.menu_id,
              view: payload.view === "kanban" ? "kanban" : null,
              group_by: payload.selected_group,
              origin: payload.origin
            })
          },
          "Clear search"
        )
      );
      searchQuery.appendChild(chips);
    }
    return form;
  }
  function viewToggle(payload) {
    const group = h("div", {
      class: "view-toggle",
      role: "group",
      "aria-label": "View"
    });
    const link = (view, label) => h(
      "a",
      {
        class: `btn btn-sm ${payload.view === view ? "btn-primary" : ""}`,
        href: listHref(payload.base_url, {
          ...smartScopeParams(payload),
          q: payload.q,
          filter: payload.selected_filter,
          search_field: payload.search_field,
          menu: payload.menu_id,
          view: view === "kanban" ? "kanban" : null,
          group_by: payload.selected_group,
          origin: payload.origin
        })
      },
      label
    );
    group.appendChild(link("list", "List"));
    group.appendChild(link("kanban", "Kanban"));
    return group;
  }
  function kanbanCards(payload, records) {
    const productCards = payload.action.res_model === "core.product_template";
    const grid = h("div", {
      class: `kanban-grid${productCards ? " kanban-grid-products" : ""}`
    });
    const spec = payload.kanban;
    if (!spec) return grid;
    for (const record of records) {
      const suffix = payload.menu_id ? `?menu=${payload.menu_id}` : "";
      const card = h("a", {
        class: `kanban-card${productCards ? " kanban-card-product" : ""}`,
        href: `${payload.base_url}/${record.id}${suffix}`
      });
      const name = String(record["name"] ?? "?");
      if (productCards) {
        card.appendChild(
          h("span", { class: "kanban-product-favorite", "aria-hidden": "true" }, "\u2606")
        );
        card.appendChild(h("h3", { class: "kanban-name" }, name || "(no name)"));
        const stats = record["statistics"];
        if (stats?.price_label) {
          card.appendChild(
            h("span", { class: "kanban-product-line" }, stats.price_label)
          );
        }
        if (stats?.on_hand_label) {
          card.appendChild(
            h("span", { class: "kanban-product-line" }, stats.on_hand_label)
          );
        }
      } else {
        card.appendChild(
          h(
            "span",
            { class: "kanban-avatar", "aria-hidden": "true" },
            (name.slice(0, 1) || "?").toUpperCase()
          )
        );
        for (const field of spec.fields) {
          const value = record[field.name];
          if (field.name === "name") {
            card.appendChild(h("h3", { class: "kanban-name" }, name || "(no name)"));
          } else if (field.name === "parent_id" && value) {
            const parent = value;
            if (parent.name) {
              card.appendChild(h("span", { class: "kanban-parent" }, parent.name));
            }
          } else if (field.name === "tag_ids" && Array.isArray(value)) {
            const tags = h("span", { class: "kanban-tags" });
            for (const item of value) {
              const tag = item;
              if (tag.name) tags.appendChild(h("span", { class: "kanban-tag" }, tag.name));
            }
            if (tags.childElementCount) card.appendChild(tags);
          } else {
            const text = displayValue(value, field.type);
            if (text) card.appendChild(h("span", { class: "kanban-line" }, text));
          }
        }
        const stats = record["statistics"];
        const addresses = Number(stats?.addresses ?? 0);
        const banks = Number(stats?.bank_accounts ?? 0);
        if (addresses || banks) {
          const footer = h("span", { class: "kanban-stats" });
          if (addresses) {
            footer.appendChild(
              h("span", {}, `${addresses} address${addresses === 1 ? "" : "es"}`)
            );
          }
          if (addresses && banks) {
            footer.appendChild(h("span", { "aria-hidden": "true" }, "\xB7"));
          }
          if (banks) footer.appendChild(h("span", {}, `${banks} bank`));
          card.appendChild(footer);
        }
      }
      grid.appendChild(card);
    }
    return grid;
  }
  function recordsTable(payload, records) {
    const head = h("tr");
    for (const column of payload.spec.columns) {
      head.appendChild(h("th", { scope: "col" }, column.label));
    }
    const body = h("tbody");
    for (const record of records) {
      const row = h("tr");
      payload.spec.columns.forEach((column, index) => {
        const cell = h("td", {
          class: `col-${column.type}${index === 0 ? " col-primary" : ""}`
        });
        if (column.type === "statistics") {
          cell.appendChild(statistics(record[column.name]));
        } else {
          const text = displayValue(record[column.name], column.type, column.selection) || (index === 0 ? "(no name)" : "");
          if (index === 0) {
            const suffix = payload.menu_id ? `?menu=${payload.menu_id}` : "";
            cell.appendChild(
              h("a", { href: `${payload.base_url}/${record.id}${suffix}` }, text)
            );
          } else {
            cell.textContent = text;
          }
        }
        row.appendChild(cell);
      });
      body.appendChild(row);
    }
    return h(
      "div",
      { class: "table-wrap" },
      h("table", { class: "data-table" }, h("thead", {}, head), body)
    );
  }
  function statistics(value) {
    const stats = value ?? {};
    const addresses = Number(stats.addresses ?? 0);
    const banks = Number(stats.bank_accounts ?? 0);
    if (!addresses && !banks) {
      return h("span", { class: "muted" }, "\u2014");
    }
    const wrap = h("span", { class: "stat-badges" });
    if (addresses) {
      wrap.appendChild(
        h("span", { class: "stat-badge" }, `${addresses} address${addresses === 1 ? "" : "es"}`)
      );
    }
    if (banks) {
      wrap.appendChild(h("span", { class: "stat-badge" }, `${banks} bank`));
    }
    return wrap;
  }
  function pagerFor(payload) {
    if (payload.groups.length || payload.total <= payload.limit) return null;
    const pager = h("nav", { class: "pager", "aria-label": "Pagination" });
    const params = (offset) => listHref(payload.base_url, {
      ...smartScopeParams(payload),
      offset,
      q: payload.q,
      filter: payload.selected_filter,
      search_field: payload.search_field,
      menu: payload.menu_id,
      view: payload.view === "kanban" ? "kanban" : null,
      group_by: payload.selected_group,
      origin: payload.origin
    });
    pager.appendChild(
      payload.offset > 0 ? h("a", { class: "btn btn-sm", href: params(payload.prev_offset) }, "Previous") : h("span", { class: "btn btn-sm btn-disabled" }, "Previous")
    );
    pager.appendChild(
      h(
        "span",
        { class: "pager-info" },
        `${payload.offset + 1}\u2013${Math.min(payload.offset + payload.limit, payload.total)} of ${payload.total}`
      )
    );
    pager.appendChild(
      payload.next_offset !== null ? h("a", { class: "btn btn-sm", href: params(payload.next_offset) }, "Next") : h("span", { class: "btn btn-sm btn-disabled" }, "Next")
    );
    return pager;
  }

  // src/index.ts
  function meta3(name) {
    return document.querySelector(`meta[name="${name}"]`)?.content ?? "";
  }
  function boot() {
    const main = document.querySelector("main");
    const userId = Number(meta3("kberp-user") || 0);
    if (!main || !userId) return;
    const host = main;
    registry.add("views", "list", renderList);
    registry.add("views", "form", renderForm);
    takeServerFlash();
    const bus = startBus(userId);
    let renderToken = 0;
    const mount = (fragment, animate = true) => {
      clear(host);
      host.appendChild(fragment);
      if (animate) {
        host.classList.add("kwl-enter");
        requestAnimationFrame(() => host.classList.remove("kwl-enter"));
      }
    };
    const mountForm = (payload, url) => {
      syncUrl(url, true);
      const view = registry.get("views", "form");
      if (view) mount(view(payload, mountForm));
    };
    effect(() => {
      const current = route.value;
      if (!current) return;
      void showRoute(current);
    });
    async function showRoute(current) {
      const token = ++renderToken;
      setLoading(true);
      host.classList.add("is-loading");
      try {
        if (current.record === null) {
          const payload = await rpc("view.load", {
            app: current.app,
            action_id: current.actionId,
            q: current.search.get("q") ?? "",
            filter: current.search.get("filter") ?? "",
            offset: Number(current.search.get("offset") ?? 0),
            menu: current.menu,
            view: current.search.get("view") ?? "",
            group_by: current.search.get("group_by") ?? "",
            origin: current.search.get("origin") ?? "",
            smart_scope: current.search.get("smart_scope") ?? "",
            partner_id: current.search.get("partner_id") ?? "",
            parent_id: current.search.get("parent_id") ?? "",
            product_id: current.search.get("product_id") ?? "",
            move_type: current.search.get("move_type") ?? ""
          });
          if (token !== renderToken) return;
          const view = registry.get("views", "list");
          if (view) mount(view(payload));
        } else {
          const payload = await rpc("view.form", {
            app: current.app,
            action_id: current.actionId,
            id: current.record === "new" ? null : current.record,
            menu: current.menu
          });
          if (token !== renderToken) return;
          const view = registry.get("views", "form");
          if (view) mount(view(payload, mountForm));
        }
      } catch (error) {
        if (token !== renderToken) return;
        toast(
          error instanceof RpcError ? error.message : "This screen could not be loaded.",
          "danger"
        );
      } finally {
        if (token === renderToken) {
          host.classList.remove("is-loading");
          setLoading(false);
        }
      }
    }
    startRouter();
    window.addEventListener("beforeunload", () => bus.close());
  }
  function startBus(userId) {
    const channels = `platform,user.${userId}`;
    const bus = new BusClient(channels, (message) => {
      if (message.event === "platform.ping") {
        toast("Platform heartbeat delivered.", "info");
        return;
      }
      toast(`Document update: ${message.event}`, "info");
    });
    const dot = h("span", {
      class: "bus-status is-connecting",
      role: "status",
      "aria-label": busStatusLabel("connecting"),
      title: busStatusLabel("connecting")
    });
    const right = document.querySelector(".topbar-right");
    if (right) right.insertBefore(dot, right.firstChild);
    effect(() => {
      const status = bus.status.value;
      dot.className = `bus-status is-${status}`;
      dot.setAttribute("aria-label", busStatusLabel(status));
      dot.setAttribute("title", busStatusLabel(status));
    });
    bus.start();
    return bus;
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
