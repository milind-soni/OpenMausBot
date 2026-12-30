export const INTERACTIVE = new Set([
  "button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox", "option", "menuitem",
  "menuitemcheckbox", "menuitemradio", "tab", "switch", "slider", "spinbutton", "treeitem", "iframe",
  "disclosureTriangle", "date", "dateTime", "inputTime", "colorWell",
]);

export const CONTROL_SELECTOR = [
  "a[href]", "button", "input", "select", "textarea", "summary", "iframe", "[onclick]", '[tabindex]:not([tabindex^="-"])', '[contenteditable]:not([contenteditable="false" i])', "audio[controls]", "video[controls]",
  ...Array.from(INTERACTIVE, (role) => `[role~="${role}" i]`),
].join(",");

export const BUTTON_TEXT = `element => {
  if (!element.firstElementChild || !element.querySelector('[role="tooltip"], [aria-hidden="true" i]')) return element.innerText || element.textContent || "";
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let caption = "";
  for (let node = walker.nextNode(); node && caption.length < 512; node = walker.nextNode()) {
    if (!node.parentElement?.closest('[role="tooltip"], [aria-hidden="true" i], [hidden], script, style')) caption += node.data;
  }
  return caption.trim() ? caption : element.innerText || element.textContent || "";
}`;

export const ROW_LABEL = `element => {
  const row = element.closest('tr, [role="row"]');
  const header = row?.querySelector(':scope > th:not([scope="col"]), :scope > [role="rowheader"]')
    ?? row?.querySelector(':scope > :is(td,[role="cell"],[role="gridcell"]):first-child');
  return (header?.getAttribute("aria-label") || header?.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 200);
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

export const ACTION_BINDING = `element => {
  const panel = element.hasAttribute('aria-controls') && element.matches('[role~="tab" i]') ? element.getAttribute("aria-controls")?.replace(/\\s+/g, " ").trim() : undefined;
  if (element.localName === "input" && element.matches("${CHOICE_SELECTOR}")) return JSON.stringify([element.name, element.value, panel]);
  const form = element.form;
  if (!form || !["submit", "image"].includes(element.type)) return panel && JSON.stringify([panel]);
  const read = (key, fallback) => element.getAttribute("form" + key) ?? Element.prototype.getAttribute.call(form, key) ?? fallback;
  const path = read("action", "");
  let url = path || location.href;
  try { url = new URL(url, document.baseURI).href; } catch {}
  const value = element.name && element.type === "submit" ? element.value : null;
  return JSON.stringify([url, read("method", "get").toLowerCase(), read("target", ""), element.name, value, panel]);
}`;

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
  const labelledBy = action.getAttribute("aria-labelledby");
  const references = labelledBy?.trim().split(/\\s+/).map(id => {
    const node = action.getRootNode().getElementById(id);
    return (node?.getAttribute("aria-label") || node?.textContent || "").trim().slice(0, 512);
  }).join(" ");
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

export const ACTION_DETAILS = `action => {
  const details = (${ACTION_LABEL})(action);
  details.row = (${ROW_LABEL})(action);
  if (action.localName === "a" && action.hasAttribute("href")) details.url = action.href;
  details.actionBinding = (${ACTION_BINDING})(action);
  details.role = (${ACTION_ROLE})(action);
  details.identity = JSON.stringify([details.name, details.caption, details.role, action.type, details.row, details.url, details.actionBinding, action.getAttribute("formaction")]);
  return details;
}`;
