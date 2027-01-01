/** Playwright's `:has-text()`, which models reach for out of habit: neither engine's selectors read it as such. */
const HAS_TEXT = /^([a-zA-Z][\w-]*|\*)?((?:[#.][\w-]+)*):has-text\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^"')]*))\s*\)$/u;
const unescape = (text: string) => text.replace(/\\(.)/gu, "$1");

const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
/** An XPath string literal for any text, quotes of both kinds included. */
function xpathString(value: string): string {
  if (!value.includes("\"")) return `"${value}"`;
  if (!value.includes("'")) return `'${value}'`;
  return `concat(${value.split("\"").map((part) => `"${part}"`).join(", '\"', ")})`;
}
/** Text that matches as Chrome's text= does: whitespace folded, exact when quoted, else any part in any (ASCII) case. */
function textMatch(text: string, exact: boolean): string {
  const normal = text.replace(/\s+/gu, " ").trim();
  return exact ? `normalize-space(.)=${xpathString(normal)}` : `contains(translate(normalize-space(.), "${UPPER}", "${UPPER.toLowerCase()}"), ${xpathString(normal.replace(/[A-Z]/gu, (char) => char.toLowerCase()))})`;
}
const SHOWN = "not(ancestor-or-self::*[@hidden or @aria-hidden=\"true\" or contains(translate(@style, \" \", \"\"), \"display:none\")])";
const NOT_CODE = "not(self::script or self::style or self::noscript or self::template)";

/** What a text selector names on agent-browser, which reads CSS and xpath= but neither text= nor :has-text(): text=
 * the innermost shown element whose text matches (as on the Chrome engine), tag:has-text() each such tag holding it. */
export function agentBrowserText(target: string): { xpath: string; text: string; exact: boolean; scope?: string } | null {
  const trimmed = target.trim();
  if (trimmed.startsWith("text=") || /^("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')$/u.test(trimmed)) {
    const raw = trimmed.startsWith("text=") ? trimmed.slice(5).trim() : trimmed;
    const quoted = /^"((?:[^"\\]|\\.)*)"$/u.exec(raw) ?? /^'((?:[^'\\]|\\.)*)'$/u.exec(raw);
    const text = quoted ? unescape(quoted[1]!) : raw;
    if (!text) return null;
    const match = textMatch(text, quoted !== null);
    return { xpath: `xpath=//body//*[${NOT_CODE}][${match}][not(*[${match}])][${SHOWN}]`, text, exact: quoted !== null };
  }
  const has = HAS_TEXT.exec(trimmed);
  if (!has) return null;
  const text = unescape(has[3] ?? has[4] ?? has[5] ?? "").trim();
  if (!text) return null;
  const match = textMatch(text, false);
  const [tag, rest] = [has[1], has[2] ?? ""];
  if ((!tag || tag === "*") && !rest) return { xpath: `xpath=//body//*[${NOT_CODE}][${match}][not(*[${match}])][${SHOWN}]`, text, exact: false };
  const narrowed = (rest.match(/[#.][\w-]+/gu) ?? []).map((part) => (part.startsWith("#")
    ? `[@id=${xpathString(part.slice(1))}]`
    : `[contains(concat(" ", normalize-space(@class), " "), ${xpathString(` ${part.slice(1)} `)})]`)).join("");
  return { xpath: `xpath=//body//${tag || "*"}${narrowed}[${match}][${SHOWN}]`, text, exact: false, scope: (tag ?? "") + rest };
}

export function agentBrowserRef(target: unknown): string | undefined {
  return typeof target === "string" ? /^(?:aria-ref\s*=\s*)?@?(e\d+)$/u.exec(target.trim())?.[1] : undefined;
}

export function agentBrowserSelector(target: string): string {
  const trimmed = target.trim();
  const ref = agentBrowserRef(trimmed);
  if (ref) return `@${ref}`;
  if (trimmed.startsWith("css=")) return trimmed.slice(4);
  if (trimmed.startsWith("//")) return "xpath=" + trimmed;
  return agentBrowserText(target)?.xpath ?? target;
}

export function selectorProbe(selector: string, includeHidden: boolean, mode: "count" | "field" | "node" = "count", contains?: string): string {
  const wantNode = mode === "node";
  const xpath = selector.startsWith("xpath=");
  const visibleOnly = wantNode && !xpath && selector.endsWith(":visible") && !selector.endsWith("\\:visible");
  const css = visibleOnly ? selector.slice(0, -8) || "*" : selector;
  const text = JSON.stringify(xpath ? selector.slice(6) : css);
  const find = xpath ? `document.evaluate(${text}, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null)`
    : mode === "count" ? `document.querySelectorAll(${text})` : `(() => {
      const matches = [];
      const visit = root => {
        for (const node of root.querySelectorAll(${text})) {
          ${visibleOnly || contains ? 'if (!node.getClientRects().length || getComputedStyle(node).visibility !== "visible") continue;' : ""}
          ${contains ? `if (!(node.innerText ?? node.textContent ?? "").replace(/\\s+/g, " ").toLowerCase().includes(${JSON.stringify(contains.replace(/\s+/gu, " ").toLowerCase())})) continue;` : ""}
          matches.push(node);
        }
        for (const node of root.querySelectorAll("*")) if (node.shadowRoot) visit(node.shadowRoot);
      };
      visit(document);
      return matches;
    })()`;
  return `(() => {
    const found = ${find};
    const count = found.${xpath ? "snapshotLength" : "length"};
    const at = i => ${xpath ? "found.snapshotItem(i)" : "found[i]"};
    ${mode === "field" && !xpath ? 'if (count && at(0).getRootNode() !== document) return count === 1 ? "shadow" : count;' : ""}
    if (count < 2) return ${wantNode ? "count ? at(0) : 0" : "count"};
    if (${includeHidden}) return count;
    const visible = node => node.getClientRects().length && getComputedStyle(node).visibility === "visible";
    if (!visible(at(0))) return count;
    for (let i = 1; i < count; i++) if (visible(at(i))) return count;
    return ${wantNode ? "at(0)" : "1"};
  })()`;
}

export function targetCheck(tool: string, args: unknown, field = false): { action: "evaluate"; script: string } | { action: "hover"; selector: string } | null {
  const { selector, newTab } = (args ?? {}) as { selector?: unknown; newTab?: unknown };
  if (typeof selector !== "string" || !selector) return null;
  if (!/^@?e\d+$/u.test(selector)) return { action: "evaluate", script: selectorProbe(selector, tool === "agent_browser_upload", field ? "field" : "count") };
  // agent-browser 0.45 resolves the click before mouseMoved. Hover first so it resolves again after pointer entry.
  return tool === "agent_browser_click" && !newTab ? { action: "hover", selector } : null;
}

export function targetRefusal(count: unknown, reason?: string, selector?: unknown) {
  const text = typeof count === "number" && count > 1
    ? "Multiple elements match. Use the @eN ref in the intended row or section of the current snapshot, or a more specific selector. No action was taken."
    : reason || (count === 0 ? `Element not found: ${String(selector).slice(0, 180)}. Take a fresh snapshot and use its @eN ref.` : "Could not verify a unique target. Take a fresh snapshot and use its @eN ref.");
  return { isError: true, content: [{ type: "text", text }] };
}
