export const INTERACTIVE = new Set([
  "button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox", "option", "menuitem",
  "menuitemcheckbox", "menuitemradio", "tab", "switch", "slider", "spinbutton", "treeitem", "iframe",
  "disclosureTriangle", "date", "dateTime", "inputTime", "colorWell",
]);

export const CONTROL_SELECTOR = [
  "a[href]", "button", "input", "select", "textarea", "summary", "iframe", "[onclick]", '[tabindex]:not([tabindex^="-"])', '[contenteditable]:not([contenteditable="false" i])', "audio[controls]", "video[controls]",
  ...Array.from(INTERACTIVE, (role) => `[role~="${role}" i]`),
].join(",");

export const CHECK_STATE = `function () {
  const role = (this.getAttribute && this.getAttribute("role")) || "";
  if (this instanceof HTMLInputElement && (this.type === "checkbox" || this.type === "radio")) return { kind: this.type, checked: this.indeterminate ? "mixed" : this.checked };
  if (["checkbox", "radio", "switch", "menuitemcheckbox", "menuitemradio"].includes(role)) {
    const value = this.getAttribute("aria-checked");
    return { kind: role.includes("radio") ? "radio" : "checkbox", checked: value === "mixed" ? "mixed" : value === "true" };
  }
  return null;
}`;

export type CheckState = { kind: "checkbox" | "radio"; checked: boolean | "mixed" } | null;

export const CONTENT_RECTS = `element => {
  if (!element.firstChild) return [];
  const style = getComputedStyle(element);
  if (style.display !== "contents" || style.visibility !== "visible") return [];
  const range = element.ownerDocument.createRange();
  range.selectNodeContents(element);
  return Array.from(range.getClientRects()).filter(rect => rect.width * rect.height > .99);
}`;

export const VISIBLE_CONTROL = `element => element.checkVisibility({ visibilityProperty: true }) ||
  (!element.closest("[hidden]") && (${CONTENT_RECTS})(element).length > 0)`;

export const BUTTON_TEXT = `element => {
  if (!element.firstElementChild || !element.querySelector('[role="tooltip"], [aria-hidden="true" i]')) return element.innerText || element.textContent || "";
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let caption = "";
  for (let node = walker.nextNode(); node && caption.length < 512; node = walker.nextNode()) {
    if (!node.parentElement?.closest('[role="tooltip"], [aria-hidden="true" i], [hidden], script, style')) caption += node.data;
  }
  return caption.trim() ? caption : element.innerText || element.textContent || "";
}`;

const LABELLED_BY = `element => element.getAttribute("aria-labelledby")?.trim().split(/\\s+/).map(id => {
  const node = element.getRootNode().getElementById(id);
  return (node?.getAttribute("aria-label") || node?.textContent || "").trim().slice(0, 512);
}).join(" ")`;

const ROW = 'tr,[role="row" i]';
const GROUP = 'fieldset,:is(form,section,article,li,[role="form" i],[role="region" i],[role="group" i],[role="radiogroup" i],[role="article" i],[role="listitem" i]):is([aria-label],[aria-labelledby])';
const ITEM = 'article,li,[role="listitem" i],[role="article" i]';

const RECORD_LABEL = `element => {
  const parent = element.closest('tr,fieldset,article,li,section,form,[role]');
  if (!parent) return "";
  const row = parent.closest('${ROW}');
  const header = row?.querySelector(':scope > th:not([scope="col"]), :scope > [role="rowheader"]')
    ?? row?.querySelector(':scope > :is(td,[role="cell"],[role="gridcell"]):first-child');
  if (header) return ((${LABELLED_BY})(header) || header.getAttribute("aria-label") || header.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 200);
  const group = parent.closest('${GROUP}');
  if (group) {
    const name = (${LABELLED_BY})(group) || group.getAttribute("aria-label") || group.querySelector(":scope > legend")?.innerText;
    return (name || "").replace(/\\s+/g, " ").trim().slice(0, 200);
  }
  const item = parent.closest('${ITEM}');
  if (!item) return "";
  const heading = 'h1,h2,h3,h4,h5,h6,[role="heading" i]';
  const first = item.firstElementChild;
  const title = first?.matches(heading) ? first : item.querySelector(':is(:scope,:scope > header) > :is(' + heading + ')');
  if (!title || title.contains(element) || !title.checkVisibility({ visibilityProperty: true }) ||
      title.closest('[aria-hidden="true" i],[aria-live]')) return "";
  return ((${LABELLED_BY})(title) || title.getAttribute("aria-label") || (${BUTTON_TEXT})(title)).replace(/\\s+/g, " ").trim().slice(0, 200);
}`;

export const ACTION_ROLES = new Set([
  "button", "link", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "tab", "treeitem", "switch", "radio", "checkbox",
]);

export const BUTTON_SELECTOR = "button,input[type=submit],input[type=button],input[type=image],input[type=reset]";
export const CHOICE_SELECTOR = "input[type=checkbox],input[type=radio]";

export const ACTION_SELECTOR = [
  BUTTON_SELECTOR, CHOICE_SELECTOR, "a[href]", "summary",
  ...Array.from(ACTION_ROLES, role => `[role~="${role}" i]`),
].join(",");

const FORM_TARGET = `(element, form, page = location.href) => {
  const attribute = key => Element.prototype.getAttribute.call(form, key);
  const read = (key, fallback) => element.getAttribute("form" + key) ?? attribute(key) ?? fallback;
  let url = read("action", "") || page;
  try { url = new URL(url, document.baseURI).href; } catch {}
  return [attribute("id"), url, read("method", "get").toLowerCase(), read("target", "")];
}`;

export const SNAPSHOT_INDEX = "Symbol.for('omb.snapshot.nodes')";

export const SNAPSHOT_FOR = `token => {
  const index = globalThis[${SNAPSHOT_INDEX}];
  if (index?.token === token) return index;
  if (index?.first?.token === token) return index.first;
}`;

export const FIELD_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);

export const FIELD_SELECTOR = 'input:not([type=hidden],[type=radio],[type=checkbox],[type=button],[type=image],[type=submit],[type=reset],[type=file],[type=color],[type=range]),textarea,[contenteditable]:not([contenteditable=false i])';

export const FIELD_LABEL = `(element, hint) => {
  const text = (${LABELLED_BY})(element) || element.getAttribute("aria-label") ||
    Array.from(element.labels || [], label => label.innerText).join(" ") || element.title || element.placeholder || hint || "";
  return text.replace(/\\s+/g, " ").trim().slice(0, 512);
}`;

const FIELD_DETAILS = `(element, record, hint) => {
  const name = (${FIELD_LABEL})(element, hint);
  const form = element.form;
  return JSON.stringify([element.localName, element.type, element.name, element.getAttribute("role"), name,
    record, form && (${FORM_TARGET})(element, form, location.href.split("#", 1)[0])]);
}`;

const BINDING = `(element, record, opening) => {
  const panel = opening ? undefined : element.getAttribute("aria-controls")?.replace(/\\s+/g, " ").trim();
  const popover = element.getAttribute("popovertarget");
  const download = element.localName === "a" ? element.getAttribute("download") : null;
  const context = record || panel || popover || download !== null
    ? [record, panel, popover, popover && (element.getAttribute("popovertargetaction") || "toggle"), download] : null;
  const choice = element.localName === "input" && element.matches("${CHOICE_SELECTOR}");
  const destination = ${FORM_TARGET};
  if (!choice && /^(?:checkbox|radio|switch)$/i.test(element.getAttribute("role")?.trim())) {
    const field = element.closest("label")?.control;
    if (field?.matches("${CHOICE_SELECTOR}") && (field.form || field.name || field.hasAttribute("value"))) {
      return JSON.stringify([field.id, field.type, field.name, field.value, field.form && destination(field, field.form), context]);
    }
  }
  const form = element.form;
  if (!choice && (!form || !["submit", "image"].includes(element.type))) return context && JSON.stringify(context);
  const value = choice || (element.name && element.type === "submit") ? element.value : null;
  return JSON.stringify([element.name, value, form && destination(element, form), context]);
}`;

export const FIELD_BINDING = `(element, hint) => (${FIELD_DETAILS})(element, (${RECORD_LABEL})(element), hint)`;

export const SNAPSHOT_BINDINGS = `(() => {
  const record = ${RECORD_LABEL};
  const action = ${BINDING};
  const input = ${FIELD_DETAILS};
  return {
    binding: element => action(element, record(element)),
    field: element => input(element, record(element)),
  };
})()`;

export interface AXName {
  value?: unknown;
  sources?: Array<{ type?: string; value?: { value?: unknown } }>;
}

const COUNT = / \(\d+\)$/u;

// Chrome 151 and 159 keep the visible caption as a superseded name source when ARIA supplies the accessible name.
export function actionCaption(name: AXName | undefined): string | undefined {
  const contents = name?.sources?.find(s => s.type === "contents");
  if (!contents) return;
  const caption = String(contents.value?.value ?? "").replace(/\s+/gu, " ").trim().slice(0, 512);
  const label = String(name?.value ?? "").replace(/\s+/gu, " ").trim();
  return caption.replace(COUNT, "") === label ? label : caption;
}

export const ACTION_ROLE = `node => node.getAttribute("role")?.trim().toLowerCase() ||
  (node.localName === "button" ? "button" : node.localName === "a" && node.hasAttribute("href") ? "link" : node.localName === "summary" ? "DisclosureTriangle" :
    node.matches("${CHOICE_SELECTOR}") ? node.type : node.matches("${BUTTON_SELECTOR}") ? "button" : "")`;

export const ACTION_LABEL = `action => {
  const references = (${LABELLED_BY})(action);
  const label = references || action.getAttribute("aria-label");
  const input = action.localName === "input";
  const choice = input && action.matches("${CHOICE_SELECTOR}");
  const textOf = ${BUTTON_TEXT};
  const caption = choice ? Array.from(action.labels || [], textOf).join(" ") :
    input && action.matches("input[type=button], input[type=submit], input[type=reset]") ? action.value : textOf(action);
  const name = ((label || caption).trim() || action.getAttribute("alt") || action.title || "").replace(/\\s+/g, " ").trim().slice(0, 512);
  const text = caption.replace(/\\s+/g, " ").trim().slice(0, 512);
  const visible = text && text.replace(${COUNT}, "") === name ? name : text;
  return { name, caption: visible };
}`;

export const ACTION_DETAILS = `(action, pressed) => {
  const details = pressed ? {} : (${ACTION_LABEL})(action);
  details.row = (${RECORD_LABEL})(action);
  if (action.localName === "a" && action.hasAttribute("href")) details.url = action.href;
  const opening = pressed && !pressed.hasPanel && action.getAttribute("aria-expanded") === "true";
  details.actionBinding = (${BINDING})(action, details.row, opening);
  if (pressed) return details;
  details.hasPanel = action.hasAttribute("aria-controls");
  details.role = (${ACTION_ROLE})(action);
  details.identity = JSON.stringify([details.name, details.caption, details.role, action.type, details.row, details.url, details.actionBinding, action.getAttribute("formaction")]);
  return details;
}`;
