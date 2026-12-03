import { h } from "../core/dom";
import { displayValue, rawValue } from "../core/format";
import { rpc, RpcError } from "../core/rpc";
import { navigate } from "../core/router";
import { toast } from "../core/toast";
import type {
  FormButton,
  FormField,
  FormGroup,
  FormPayload,
  FormReport,
  RecordValues,
} from "../types";
import { breadcrumbs, readOnlyNote } from "./shared";

type SaveHandler = (payload: FormPayload, url: string) => void;

function meta(name: string): string {
  return document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content ?? "";
}

const ICON_PATHS: Record<string, string> = {
  check: "M5 13l4 4L19 7",
  close: "M6 6l12 12M18 6L6 18",
  eye: "M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6-10-6-10-6z",
  print: "M7 9V4h10v5M7 18H5a2 2 0 0 1-2-2v-4a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v4a2 2 0 0 1-2 2h-2M7 15h10v5H7z",
  mail: "M3 5h18v14H3zM3 7l9 6 9-6",
  note: "M4 20h4l11-11-4-4L4 16zM14 6l4 4",
  clock: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2",
  star: "M12 3l2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z",
  settings: "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1",
};

function icon(name: string, size = 15): SVGElement {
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

function lineCell(row: HTMLElement, name: string): HTMLElement | null {
  return Array.from(row.querySelectorAll<HTMLElement>("[name]")).find(
    (field) => (field.getAttribute("name") || "").endsWith(`[${name}]`),
  ) ?? null;
}

function lineAmount(row: HTMLElement): number {
  const qty = Number((lineCell(row, "qty") as HTMLInputElement | null)?.value || 0);
  const price = Number((lineCell(row, "price_unit") as HTMLInputElement | null)?.value || 0);
  const discount = Number((lineCell(row, "discount") as HTMLInputElement | null)?.value || 0);
  return qty * price * (1 - discount / 100);
}

function recalcLine(row: HTMLElement): void {
  const amount = lineAmount(row).toFixed(2);
  const subtotal = lineCell(row, "subtotal");
  if (!subtotal) return;
  if ("value" in subtotal) subtotal.value = amount;
  else subtotal.textContent = amount;
}

function recalcTotals(form: HTMLFormElement): void {
  let untaxed = 0;
  let tax = 0;
  form.querySelectorAll<HTMLElement>(".line-editor tbody tr").forEach((row) => {
    const subtotal = lineAmount(row);
    untaxed += subtotal;
    const select = row.querySelector<HTMLSelectElement>(".tax-select");
    if (select) {
      const rate = Array.from(select.options)
        .filter((option) => option.selected)
        .reduce((sum, option) => sum + Number(option.dataset.rate || 0), 0);
      tax += subtotal * rate / 100;
    }
  });
  form.querySelectorAll<HTMLElement>(".form-total-row").forEach((row) => {
    const label = row.querySelector("span")?.textContent.trim();
    const value = row.querySelector("strong");
    if (!value) return;
    if (label === "Untaxed Amount") value.textContent = untaxed.toFixed(2);
    else if (label === "Tax" || (label ?? "").startsWith("VAT")) value.textContent = tax.toFixed(2);
    else if (label === "Total") value.textContent = (untaxed + tax).toFixed(2);
  });
}

export function renderForm(payload: FormPayload, onSaved: SaveHandler): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const suffix = payload.menu_id ? `?menu=${payload.menu_id}` : "";
  fragment.appendChild(breadcrumbs(payload.breadcrumbs));

  const favourite = h("button", {
    class: "favourite-btn",
    type: "button",
    "aria-label": "Mark as favourite",
    "aria-pressed": "false",
  });
  favourite.appendChild(icon("star", 18));
  favourite.addEventListener("click", () => {
    favourite.setAttribute(
      "aria-pressed",
      favourite.getAttribute("aria-pressed") === "true" ? "false" : "true",
    );
  });
  const layout = h("div", {
    class: `form-layout${payload.record_id === null ? " is-single" : ""}`,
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
    novalidate: true,
  });
  form.appendChild(
    h("input", { type: "hidden", name: "csrf_token", value: meta("kberp-csrf") }),
  );
  if (payload.menu_id) {
    form.appendChild(
      h("input", { type: "hidden", name: "menu", value: String(payload.menu_id) }),
    );
  }

  const runButton = (button: FormButton, control: HTMLButtonElement): void => {
    control.addEventListener("click", () => {
      void (async () => {
        try {
          control.disabled = true;
          if (payload.record_id === null) {
            // Odoo saves a new document before running the header button.
            const saved = await rpc<FormPayload>("view.save", {
              app: payload.app_key,
              action_id: payload.action.id,
              id: null,
              values: collect(form),
              menu: payload.menu_id,
              object_action: button.name,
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
          const result = await rpc<FormPayload>("object.action", {
            app: payload.app_key,
            action_id: payload.action.id,
            id: payload.record_id,
            menu: payload.menu_id,
            name: button.name,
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
            "danger",
          );
          control.disabled = false;
        }
      })();
    });
  };

  const runReport = (report: FormReport, control: HTMLButtonElement): void => {
    control.addEventListener("click", () => {
      void (async () => {
        if (payload.record_id !== null) return;
        try {
          control.disabled = true;
          const saved = await rpc<FormPayload>("view.save", {
            app: payload.app_key,
            action_id: payload.action.id,
            id: null,
            values: collect(form),
            menu: payload.menu_id,
            print_report: report.name,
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
            "danger",
          );
          control.disabled = false;
        }
      })();
    });
  };

  const toolbar = h("div", {
    class: "form-toolbar",
    role: "toolbar",
    "aria-label": "Record actions",
  });
  const toolbarMain = h("div", { class: "form-toolbar-main" });
  const saveButton = h("button", {
    class: "tool-btn tool-btn-icon",
    type: "submit",
    form: "record-form",
    "aria-label": "Save",
    title: "Save",
    disabled: !canSave,
  });
  saveButton.appendChild(icon("check", 15));
  const discard = h("a", {
    class: "tool-btn tool-btn-icon",
    href: `${payload.base_url}${suffix}`,
    "aria-label": "Discard",
    title: "Discard",
  });
  discard.appendChild(icon("close"));
  const titleActions = h("div", {
    class: "record-title-actions",
    role: "group",
    "aria-label": "Record editing actions",
  }, saveButton, discard);
  const menuButtons = payload.spec.buttons.filter(
    (button) => button.visible !== false && button.group === "menu",
  );
  if (payload.record_id !== null && (payload.can_unlink || menuButtons.length)) {
    const menu = h("details", { class: "toolbar-menu" });
    const gear = h("summary", {
      class: "tool-btn",
      "aria-label": "More actions",
      title: "More actions",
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
    (button) => button.visible !== false && button.group !== "menu",
  );
  if (actionButtons.length || payload.spec.reports.length) {
    const actions = h("div", { class: "form-toolbar-group" });
    const placed = new Set(actionButtons.map((button) => button.name));
    const addReport = (report: FormReport): void => {
      if (payload.record_id !== null) {
        const link = h("a", {
          class: "tool-btn",
          href: `${payload.record_url}/report/${report.name}`,
          target: "_blank",
          rel: "noopener",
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
        type: "button",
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
      titleActions,
    ),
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
          h("strong", {}, displayValue(payload.record[total.name], total.type, [])),
        ),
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
      const saved = await rpc<FormPayload>("view.save", {
        app: payload.app_key,
        action_id: payload.action.id,
        id: payload.record_id,
        values: collect(form),
        menu: payload.menu_id,
      });
      toast(saved.message ?? "Record saved.", "success");
      const url = `${saved.record_url}${suffix}`;
      onSaved(saved, url);
    } catch (error) {
      const message =
        error instanceof RpcError ? error.message : "The record could not be saved.";
      toast(message, "danger");
      focusFirstInvalid(form);
      saveButton.disabled = false;
      saveButton.setAttribute("aria-label", "Save");
      saveButton.title = "Save";
    }
  });
  const scanButton = form.querySelector<HTMLElement>("[data-barcode-scan]");
  if (scanButton && payload.record_id !== null) {
    scanButton.addEventListener("click", () => {
      void (async () => {
        const input = form.querySelector<HTMLInputElement>("[data-barcode-input]");
        if (!input?.value.trim()) return;
        try {
          await rpc("inventory.scan", {
            picking_id: payload.record_id,
            code: input.value.trim(),
          });
          const fresh = await rpc<FormPayload>("view.form", {
            app: payload.app_key,
            action_id: payload.action.id,
            id: payload.record_id,
            menu: payload.menu_id,
          });
          toast("Line added from barcode.", "success");
          onSaved(fresh, `${fresh.record_url}${suffix}`);
        } catch (error) {
          toast(
            error instanceof RpcError ? error.message : "Barcode not recognised.",
            "danger",
          );
        }
      })();
    });
  }

  form.addEventListener("change", (event) => {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    if (target.matches(".tax-option input")) {
      recalcTotals(form);
      return;
    }
    const name = (target as HTMLInputElement).name;
    if (!name || !name.startsWith("order_line[")) return;
    const row = target.closest("tr") as HTMLElement | null;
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

function widget(field: FormField, value: unknown): HTMLElement {
  if (field.readonly) {
    return h(
      "span",
      { class: "readonly-value" },
      field.display ||
        displayValue(
          value,
          field.type,
          field.options.map((option) => [String(option.value), option.label]),
        ),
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
        "aria-label": "Scan barcode",
      }),
      h("button", { class: "btn btn-sm", type: "button", "data-barcode-scan": "" }, "Add line"),
    );
  }
  if (field.widget === "status") {
    const bar = h("div", { class: "status-bar", role: "status", "aria-label": field.label });
    for (const option of field.options) {
      bar.appendChild(
        h(
          "span",
          {
            class: `status-pill${String(option.value) === String(value) ? " status-active" : ""}`,
          },
          option.label,
        ),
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
      "aria-label": field.label,
    });
    const choice = (label: string, option: string, checked: boolean): HTMLElement =>
      h(
        "label",
        { class: "radio" },
        h("input", {
          type: "radio",
          name: field.name,
          value: option,
          checked,
        }),
        h("span", {}, label),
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
          checked: Boolean(value),
        }),
        h("span", {}, field.label),
      );
    case "selection":
    case "many2one": {
      const select = h("select", {
        class: "input",
        name: field.name,
        id: `f-${field.name}`,
        required,
      });
      select.appendChild(h("option", { value: "" }, "\u2014"));
      const selected = rawValue(value);
      for (const option of field.options) {
        select.appendChild(
          h(
            "option",
            { value: String(option.value), selected: String(option.value) === selected },
            option.label,
          ),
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
        size: 6,
      });
      const selected = new Set(
        Array.isArray(value) ? value.map((item) => rawValue(item)) : [],
      );
      for (const option of field.options) {
        select.appendChild(
          h(
            "option",
            {
              value: String(option.value),
              selected: selected.has(String(option.value)),
            },
            option.label,
          ),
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
        value: String(rawValue(value)),
      });
    case "date":
      return h("input", {
        class: "input",
        type: "date",
        name: field.name,
        id: `f-${field.name}`,
        required,
        value: String(rawValue(value)),
      });
    case "text":
      return h("textarea", {
        class: "input input-textarea terms-input",
        placeholder: field.name === "note" || field.name === "terms" ? "Define your terms and conditions..." : "",
        name: field.name,
        id: `f-${field.name}`,
        rows: Number(field.rows) || 3,
        required,
        value: rawValue(value),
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
        required,
      });
    default:
      return h("input", {
        class: "input",
        type: "text",
        name: field.name,
        id: `f-${field.name}`,
        value: rawValue(value),
        required,
      });
  }
}

function payloadAppKey(): string {
  const parts = location.pathname.split("/");
  return parts[2] ?? "sales";
}

function linesWidget(field: FormField): HTMLElement {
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
    const addLine = (kind: "product" | "section" | "note"): void => {
      nextLine += 1;
      const key = `new-${nextLine}`;
      const row = lineRow(field, {}, key);
      if (kind !== "product") {
        const nameField = row.querySelector<HTMLInputElement>("[name$='[name]']");
        if (nameField) nameField.value = kind === "section" ? "Section" : "Note";
      }
      body.appendChild(row);
      row.querySelector<HTMLElement>("input, select")?.focus();
    };
    for (const [kind, label] of [
      ["product", "Add a product"],
      ["section", "Add a section"],
      ["note", "Add a note"],
    ] as const) {
      const button = h("button", { class: "line-link", type: "button" }, label);
      button.addEventListener("click", () => addLine(kind));
      bar.appendChild(button);
    }
    bar.appendChild(h("a", { class: "line-link", href: `/apps/${payloadAppKey()}/action/1` }, "Catalog"));
    wrap.appendChild(bar);
  }
  return wrap;
}

function lineRow(
  field: FormField,
  line: RecordValues,
  key: string,
): HTMLElement {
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
          h("span", { "aria-hidden": "true" }, "\u00d7"),
          h("span", { class: "visually-hidden" }, "Remove line"),
        ),
      ),
    );
  }
  return row;
}

function lineInput(sub: FormField, value: unknown, name: string): HTMLElement {
  if (sub.readonly) {
    return h("span", { class: "readonly-value", name }, rawValue(value));
  }
  if (sub.widget === "tax") {
    const picker = h("div", { class: "tax-picker" });
    const selected = new Set(
      Array.isArray(value) ? value.map((item) => String(rawValue(item))) : [],
    );
    const valueLabel = h("span", { class: "tax-value" });
    const refreshLabel = (): void => {
      const count = selected.size;
      valueLabel.textContent = count ? `${count} tax${count === 1 ? "" : "es"}` : "Taxes";
    };
    refreshLabel();
    const trigger = h("button", {
      class: "tax-trigger",
      type: "button",
      "aria-expanded": "false",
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
          option.label,
        ),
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
      if (!picker.contains(event.target as Node)) {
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
      size: 3,
    });
    const selected = new Set(
      Array.isArray(value) ? value.map((item) => String(rawValue(item))) : [],
    );
    for (const option of sub.options) {
      select.appendChild(
        h(
          "option",
          { value: String(option.value), selected: selected.has(String(option.value)) },
          option.label,
        ),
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
            selected: String(option.value) === rawValue(value),
          },
          option.label,
        ),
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
      value: rawValue(value),
    });
  }
  return h("input", { class: "input input-sm", type: "text", name, value: rawValue(value) });
}

function groupSection(group: FormGroup, record: RecordValues): HTMLElement {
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
      class: `field${field.type === "text" || field.widget === "status" ? " field-wide" : ""}`,
    });
    if (field.widget === "radio") {
      wrapper.appendChild(h("span", { class: "field-label" }, field.label));
    } else if (field.type !== "boolean" && field.widget !== "status" && field.name !== "terms") {
      wrapper.appendChild(
        h(
          "label",
          { class: "field-label", for: `f-${field.name}` },
          field.label,
          field.required ? h("span", { class: "required" }, " *") : null,
        ),
      );
    }
    wrapper.appendChild(widget(field, value));
    grid.appendChild(wrapper);
  }
  section.appendChild(grid);
  return section;
}

function formTabs(payload: FormPayload): HTMLElement {
  const tabs = h("div", { class: "form-tabs" });
  payload.spec.pages.forEach((page, index) => {
    const tabId = `form-tab-${index + 1}`;
    tabs.appendChild(
      h("input", {
        class: "tab-input",
        type: "radio",
        name: "form-tab",
        id: tabId,
        checked: index === 0,
      }),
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

function smartButtons(payload: FormPayload): HTMLElement {
  const row = h("div", { class: "smart-buttons", role: "list" });
  for (const button of payload.smart_buttons) {
    const className = `smart-button tone-${button.tone ?? "muted"}`;
    row.appendChild(
      h(
        button.url ? "a" : "div",
        button.url
          ? { class: className, role: "listitem", href: button.url }
          : { class: className, role: "listitem" },
        h("strong", {}, String(button.count)),
        h("span", {}, button.label),
      ),
    );
  }
  return row;
}

type FieldElement = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

function inputValue(element: FieldElement): unknown {
  if (element instanceof HTMLInputElement && element.type === "checkbox") {
    return element.checked;
  }
  if (element instanceof HTMLInputElement && element.type === "radio") {
    return element.checked ? element.value === "1" : undefined;
  }
  if (element instanceof HTMLSelectElement && element.multiple) {
    return Array.from(element.selectedOptions)
      .map((option) => option.value)
      .filter(Boolean);
  }
  return element.value;
}

function collect(form: HTMLFormElement): RecordValues {
  const values: RecordValues = {};
  const lines: Record<string, Record<string, RecordValues>> = {};
  const deleted = new Set<string>();
  form.querySelectorAll<FieldElement>("[name]").forEach((element) => {
    if (!element.name || element.name === "csrf_token") return;
    const nested = /^(.+)\[([^[\]]+)\]\[([^[\]]+)\]$/.exec(element.name);
    if (!nested) {
      const value = inputValue(element);
      if (value !== undefined) values[element.name] = value;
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
    if (value === undefined) return;
    const rows = (lines[field] ??= {});
    const row = (rows[key] ??= {});
    row[subfield] = value;
  });

  for (const [field, rows] of Object.entries(lines)) {
    values[field] = Object.entries(rows)
      .filter(([key]) => !deleted.has(`${field}::${key}`))
      .map(([key, row]) => ({
        ...(/^\d+$/.test(key) ? { id: Number(key) } : {}),
        ...row,
      }));
  }
  return values;
}

function focusFirstInvalid(form: HTMLFormElement): void {
  const first = form.querySelector<HTMLInputElement>("[required]");
  if (first && !first.value) first.focus();
}

function chatterToolbar(payload: FormPayload): HTMLElement {
  const group = h("div", { class: "form-toolbar-group chatter-toolbar" });
  const focusComposer = (kind: "message" | "note"): void => {
    const noteForm = document.querySelector<HTMLFormElement>(".note-form");
    const type = noteForm?.querySelector<HTMLInputElement>("input[name='message_type']");
    if (type) type.value = kind;
    const body = noteForm?.querySelector<HTMLTextAreaElement>("#chatter-body");
    if (body) {
      body.placeholder = kind === "note" ? "Log an internal note\u2026" : "Write a message\u2026";
      body.focus();
    }
  };
  for (const [label, glyph, kind] of [
    ["Send message", "mail", "message"],
    ["Log note", "note", "note"],
  ] as const) {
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
    const details = document.querySelector<HTMLDetailsElement>(".activity-form, details.activity-form");
    if (details) {
      details.open = true;
      details.querySelector<HTMLElement>("select, input")?.focus();
    }
  });
  group.appendChild(activity);
  return group;
}

function chatter(payload: FormPayload): HTMLElement {
  const section = h("section", { class: "panel chatter" });
  const heading = h("div", { class: "chatter-head-row" });
  heading.appendChild(h("h2", { class: "section-title" }, "Chatter"));
  const headingActions = h("div", { class: "chatter-head-actions" });
  headingActions.appendChild(chatterToolbar(payload));
  headingActions.appendChild(
    postForm(payload, "follow", [], h("button", { class: "btn btn-sm", type: "submit" }, "Follow")),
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
        "aria-label": "Add a note",
      }),
    ],
    h("button", { class: "btn", type: "submit" }, "Add note"),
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
    const created = message.create_date
      ? String(message.create_date).replace("T", " ").slice(0, 16)
      : "";
    list.appendChild(
      h(
        "li",
        { class: "chatter-message" },
        h(
          "div",
          { class: "chatter-head" },
          h("span", { class: "avatar" }, author.slice(0, 1).toUpperCase()),
          h("strong", {}, author),
          h("span", { class: "muted" }, created),
        ),
        h("p", { class: "chatter-body" }, message.body),
      ),
    );
  }
  section.appendChild(list);
  return section;
}

function activityBlock(payload: FormPayload): HTMLElement {
  const block = h("div", { class: "activity-block" });
  block.appendChild(h("h3", { class: "subsection-title" }, "Next activities"));
  if (payload.activities.length) {
    const list = h("ul", { class: "activity-list" });
    for (const activity of payload.activities) {
      const row = h("li", { class: "activity" });
      row.appendChild(
        h(
          "div",
          {},
          h("strong", {}, activity.activity_type_id?.name ?? "Activity"),
          h("span", {}, activity.summary ?? ""),
          h(
            "span",
            { class: "muted" },
            activity.date_deadline ? `due ${String(activity.date_deadline).slice(0, 10)}` : "no date",
          ),
        ),
      );
      row.appendChild(
        postForm(
          payload,
          `activity/${activity.id}/done`,
          [],
          h("button", { class: "btn btn-sm", type: "submit" }, "Done"),
        ),
      );
      list.appendChild(row);
    }
    block.appendChild(list);
  } else {
    block.appendChild(h("p", { class: "muted" }, "Nothing scheduled."));
  }

  if (!payload.activity_types.length) return block;
  const details = h("details", { class: "activity-form" });
  details.appendChild(h("summary", {}, "Schedule an activity"));
  const typeSelect = h("select", { class: "input", name: "activity_type_id", required: true });
  for (const type of payload.activity_types) {
    typeSelect.appendChild(h("option", { value: String(type.id) }, type.name));
  }
  details.appendChild(
    postForm(
      payload,
      "activity",
      [
        labelField("Activity", typeSelect),
        labelField(
          "Summary",
          h("input", { class: "input", type: "text", name: "summary" }),
        ),
        labelField(
          "Due date",
          h("input", { class: "input", type: "date", name: "date_deadline" }),
        ),
        labelField(
          "Note",
          h("input", { class: "input", type: "text", name: "note" }),
        ),
      ],
      h("button", { class: "btn btn-sm", type: "submit" }, "Schedule"),
    ),
  );
  block.appendChild(details);
  return block;
}

function labelField(label: string, input: HTMLElement): HTMLElement {
  return h(
    "div",
    { class: "field" },
    h("label", { class: "field-label" }, label),
    input,
  );
}

function postForm(
  payload: FormPayload,
  suffix: string,
  children: HTMLElement[],
  button: HTMLElement,
  extraClass = "",
): HTMLElement {
  const form = h("form", {
    method: "post",
    action: `${payload.base_url}/${payload.record_id}/${suffix}`,
    class: extraClass,
  });
  form.appendChild(
    h("input", { type: "hidden", name: "csrf_token", value: meta("kberp-csrf") }),
  );
  if (payload.menu_id) {
    form.appendChild(
      h("input", { type: "hidden", name: "menu", value: String(payload.menu_id) }),
    );
  }
  for (const child of children) form.appendChild(child);
  form.appendChild(button);
  return form;
}

function deleteForm(payload: FormPayload): HTMLElement {
  const button = h(
    "button",
    { class: "btn btn-danger", type: "submit" },
    "Delete",
  );
  const form = h(
    "form",
    {
      method: "post",
      class: "danger-zone",
      action: `${payload.base_url}/${payload.record_id}/delete`,
    },
    h("input", { type: "hidden", name: "csrf_token", value: meta("kberp-csrf") }),
    button,
  );
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!window.confirm("Delete this record permanently?")) return;
    button.disabled = true;
    button.textContent = "Deleting\u2026";
    try {
      const result = await rpc<{ message: string; redirect: string }>("view.unlink", {
        app: payload.app_key,
        action_id: payload.action.id,
        id: payload.record_id,
      });
      toast(result.message, "success");
      navigate(result.redirect);
    } catch (error) {
      toast(
        error instanceof RpcError ? error.message : "The record could not be deleted.",
        "danger",
      );
      button.disabled = false;
      button.textContent = "Delete";
    }
  });
  return form;
}

// One global closer for the native gear menus; the summary itself toggles the
// details element, so this only needs to dismiss a menu on an outside click.
document.addEventListener("click", (event) => {
  if (event.target instanceof Element && event.target.closest(".toolbar-menu")) return;
  for (const menu of document.querySelectorAll<HTMLDetailsElement>(
    "details.toolbar-menu[open]",
  )) {
    menu.open = false;
  }
});
