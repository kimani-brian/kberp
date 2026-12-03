// KB ERP shell behaviour: app switcher, menus, keyboard, flash dismissal.
(function () {
  "use strict";

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  // -- Dropdown menus -----------------------------------------------------
  function closeMenus(except) {
    $$(".menu.open").forEach((menu) => {
      if (menu !== except) {
        menu.classList.remove("open");
        const button = $(".menu-btn", menu);
        if (button) button.setAttribute("aria-expanded", "false");
      }
    });
  }

  $$(".menu > .menu-btn").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      const menu = button.parentElement;
      const willOpen = !menu.classList.contains("open");
      closeMenus(menu);
      menu.classList.toggle("open", willOpen);
      button.setAttribute("aria-expanded", String(willOpen));
    });
  });

  document.addEventListener("click", () => closeMenus(null));
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      closeMenus(null);
      closeSwitcher();
    }
  });

  // -- App switcher -------------------------------------------------------
  const switcher = $("#app-switcher");
  const switcherButton = $("#app-switcher-btn");

  function openSwitcher() {
    if (!switcher) return;
    switcher.hidden = false;
    if (switcherButton) switcherButton.setAttribute("aria-expanded", "true");
    const first = $(".app-card", switcher);
    if (first) first.focus();
  }

  function closeSwitcher() {
    if (!switcher || switcher.hidden) return;
    switcher.hidden = true;
    if (switcherButton) {
      switcherButton.setAttribute("aria-expanded", "false");
      switcherButton.focus();
    }
  }

  if (switcherButton) {
    switcherButton.addEventListener("click", (event) => {
      event.stopPropagation();
      if (switcher && switcher.hidden) openSwitcher();
      else closeSwitcher();
    });
  }
  if (switcher) {
    switcher.addEventListener("click", (event) => {
      if (event.target === switcher) closeSwitcher();
    });
    const closer = $("[data-close-switcher]", switcher);
    if (closer) closer.addEventListener("click", closeSwitcher);
  }

  // -- Keyboard shortcuts (design.md R-UI-08) -----------------------------
  document.addEventListener("keydown", (event) => {
    if (event.altKey && !event.ctrlKey && !event.metaKey) {
      const key = event.key.toLowerCase();
      if (key === "w") {
        event.preventDefault();
        if (switcher && switcher.hidden) openSwitcher();
        else closeSwitcher();
      }
      if (key === "q") {
        event.preventDefault();
        const search = $('input[type="search"]');
        if (search) search.focus();
      }
    }
  });

  // -- Live document line maths ------------------------------------------
  function lineCell(row, name) {
    return $$("[name]", row).find((field) => (field.getAttribute("name") || "").endsWith(`[${name}]`)) || null;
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
    $$(".line-editor tbody tr", form).forEach((row) => {
      const subtotal = lineAmount(row);
      untaxed += subtotal;
      const select = $(".tax-select", row);
      if (select) {
        const rate = [...select.options]
          .filter((option) => option.selected)
          .reduce((sum, option) => sum + Number(option.dataset.rate || 0), 0);
        tax += subtotal * rate / 100;
      }
    });
    $$(".form-total-row", form).forEach((row) => {
      const label = $("span", row)?.textContent.trim();
      const value = $("strong", row);
      if (!value) return;
      if (label === "Untaxed Amount") value.textContent = untaxed.toFixed(2);
      else if (label === "Tax" || label.startsWith("VAT")) value.textContent = tax.toFixed(2);
      else if (label === "Total") value.textContent = (untaxed + tax).toFixed(2);
    });
  }
  document.addEventListener("change", (event) => {
    const field = event.target;
    if (!field) return;
    const row = field.closest("tr");
    if (!row || !row.closest(".line-editor")) return;
    if (field.matches(".tax-option input")) {
      recalcTotals(row.closest("form"));
      return;
    }
    const name = field.getAttribute("name") || "";
    if (!name.startsWith("order_line[")) return;
    if (/\[(qty|price_unit|discount)\]$/.test(name)) {
      recalcLine(row);
      recalcTotals(row.closest("form"));
    }
  });

  // -- Date fields -------------------------------------------------------
  // Native date inputs only open their calendar from the small icon in some
  // browsers. Clicking anywhere in the field should open it.
  document.addEventListener("click", (event) => {
    const date = event.target.closest('input[type="date"], input[type="datetime-local"]');
    if (!date || typeof date.showPicker !== "function") return;
    try { date.showPicker(); } catch (_) { /* browser declined; native UI still works */ }
  });

  // -- Record form extras -------------------------------------------------
  document.addEventListener("click", (event) => {
    const taxTrigger = event.target.closest(".tax-trigger");
    if (taxTrigger) {
      event.stopPropagation();
      const picker = taxTrigger.closest(".tax-picker");
      const menu = $(".tax-menu", picker);
      const willOpen = menu.hidden;
      $$(".tax-picker").forEach((other) => {
        $(".tax-menu", other).hidden = true;
        $(".tax-trigger", other).setAttribute("aria-expanded", "false");
      });
      if (willOpen) {
        const rect = taxTrigger.getBoundingClientRect();
        menu.style.left = `${rect.left}px`;
        menu.style.top = `${rect.bottom + 4}px`;
        menu.style.width = `${Math.max(rect.width, 170)}px`;
      }
      menu.hidden = !willOpen;
      taxTrigger.setAttribute("aria-expanded", String(willOpen));
      return;
    }
    const taxOption = event.target.closest(".tax-option input");
    if (taxOption) {
      event.stopPropagation();
      const picker = taxOption.closest(".tax-picker");
      const value = taxOption.dataset.taxValue;
      const select = $(".tax-select", picker);
      const option = [...select.options].find((item) => item.value === value);
      if (option) option.selected = taxOption.checked;
      const count = $$(".tax-option input:checked", picker).length;
      $(".tax-value", picker).textContent = count ? `${count} tax${count === 1 ? "" : "es"}` : "Taxes";
      return;
    }
    if (!event.target.closest(".tax-picker")) {
      $$(".tax-picker").forEach((picker) => {
        $(".tax-menu", picker).hidden = true;
        $(".tax-trigger", picker).setAttribute("aria-expanded", "false");
      });
    }
    if (!event.target.closest(".toolbar-menu")) {
      $$(".toolbar-menu[open]").forEach((menu) => { menu.open = false; });
    }
    const favorite = event.target.closest(".favourite-btn");
    if (favorite) {
      const pressed = favorite.getAttribute("aria-pressed") === "true";
      favorite.setAttribute("aria-pressed", String(!pressed));
      return;
    }
    const action = event.target.closest("[data-chatter-focus]");
    if (!action) return;
    const focus = action.dataset.chatterFocus;
    if (focus === "activity") {
      const details = $(".activity-form");
      if (details) {
        details.open = true;
        const control = $("select, input", details);
        if (control) control.focus();
      }
      return;
    }
    const type = $(".note-form input[name='message_type']");
    if (type && action.dataset.messageType) type.value = action.dataset.messageType;
    const body = $("#chatter-body");
    if (body) {
      body.placeholder = type?.value === "note" ? "Log an internal note\u2026" : "Write a message\u2026";
      body.focus();
    }
  });

  // -- Flash messages -----------------------------------------------------
  $$(".flash").forEach((flash) => {
    const close = $(".flash-close", flash);
    if (close) close.addEventListener("click", () => flash.remove());
    window.setTimeout(() => {
      flash.style.opacity = "0";
      flash.style.transition = "opacity 200ms";
      window.setTimeout(() => flash.remove(), 220);
    }, 6000);
  });

  // -- Editable line tables ----------------------------------------------
  // Add a blank row by cloning the existing one, keeping the indexed names
  // unique. The form still works without this script: two blank rows ship in
  // the server-rendered markup.
  document.addEventListener("click", (event) => {
    const button = event.target.closest(".add-line-btn");
    if (!button) return;
    const editor = button.closest(".line-editor");
    const body = editor && $("tbody", editor);
    if (!body) return;
    const template = $(".line-new", body);
    if (!template) return;
    const clone = template.cloneNode(true);
    const indices = $$(".line-new", body)
      .map((row) => {
        const name = $("input, select", row)?.name || "";
        const match = /\[new-(\d+)\]/.exec(name);
        return match ? Number(match[1]) : -1;
      })
      .filter((index) => index >= 0);
    const next = indices.length ? Math.max(...indices) + 1 : 0;
    $$("[name]", clone).forEach((field) => {
      field.name = field.name.replace(/\[new-\d+\]/, `[new-${next}]`);
      if ("value" in field && field.type !== "checkbox") field.value = "";
    });
    const kind = button.dataset.lineKind || "product";
    if (kind !== "product") {
      const nameField = $$("[name]", clone).find((field) => field.name.endsWith("[name]"));
      if (nameField) nameField.value = kind === "section" ? "Section" : "Note";
    }
    body.appendChild(clone);
    const first = $("input, select", clone);
    if (first) first.focus();
  });

  // -- Barcode scan on stock transfers ------------------------------------
  document.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-barcode-scan]");
    if (!button) return;
    const input = button.closest(".field")?.querySelector("[data-barcode-input]");
    const form = button.closest("form");
    const match = (form?.getAttribute("action") || location.pathname).match(
      /\/action\/(\d+)\/(\d+)/,
    );
    if (!input || !input.value.trim() || !match) return;
    const csrf = document.querySelector('meta[name="kberp-csrf"]')?.content || "";
    button.disabled = true;
    try {
      const response = await fetch("/web/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: Date.now(),
          method: "inventory.scan",
          params: { picking_id: Number(match[2]), code: input.value.trim() },
        }),
      });
      const payload = await response.json();
      if (payload.result?.ok) {
        location.reload();
        return;
      }
      input.setCustomValidity(payload.error?.message || "Barcode not recognised");
      input.reportValidity();
      input.setCustomValidity("");
    } catch (error) {
      input.setCustomValidity("Scan failed");
      input.reportValidity();
      input.setCustomValidity("");
    } finally {
      button.disabled = false;
    }
  });

  // -- Table row affordance ----------------------------------------------
  // Rows stay plain links: no JS navigation, so middle-click and copy work.
})();
