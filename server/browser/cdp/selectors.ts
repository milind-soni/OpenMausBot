import { BUTTON_TEXT, CONTROL_SELECTOR } from "./controls.ts";
import { DriverError, messageOf } from "./errors.ts";
import { callInWorld } from "./evaluate.ts";
import type { FrameTree } from "./frames.ts";
import { parseRef, type NodeHandle, type RefTable } from "./refs.ts";

/**
 * A selector names elements in the main frame, open shadow roots included:
 * CSS (optionally `css=`), `role=button[name="Save"]` (accessible role and exact
 * name; `name*=` matches part of it) or `text=Save` (`text="Save"` is exact).
 * XPath (`xpath=//button` or `//button`) searches only the main document.
 * Refs from a snapshot reach iframes and closed shadow roots.
 */
export type Selector = { engine: "css"; css: string } | { engine: "xpath"; expression: string } | { engine: "role"; role: string; name?: string; partial: boolean } | { engine: "text"; text: string; exact: boolean; pointer?: boolean };

const ROLE = /^role=([a-zA-Z]+)\s*(?:\[\s*name\s*(\*?)=\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')\s*\])?$/;

export function parseSelector(input: string): Selector {
  const selector = input.trim();
  if (!selector) throw new DriverError("invalid-selector", "The selector is empty.");
  if (selector.startsWith("xpath=") || selector.startsWith("//")) {
    return { engine: "xpath", expression: selector.replace(/^xpath=/u, "") };
  }
  if (selector.startsWith("role=")) {
    const match = ROLE.exec(selector);
    if (!match) throw new DriverError("invalid-selector", `Cannot read the role selector ${selector}. Write it as role=button[name="Save"].`);
    const raw = match[3] ?? match[4];
    return { engine: "role", role: match[1]!.toLowerCase(), ...(raw === undefined ? {} : { name: raw.replace(/\\(.)/g, "$1") }), partial: match[2] === "*" };
  }
  if (selector.startsWith("text=")) {
    const text = selector.slice(5).trim();
    const quoted = /^"((?:[^"\\]|\\.)*)"$/.exec(text) ?? /^'((?:[^'\\]|\\.)*)'$/.exec(text);
    if (quoted) return { engine: "text", text: quoted[1]!.replace(/\\(.)/g, "$1"), exact: true };
    if (!text) throw new DriverError("invalid-selector", "The text selector is empty.");
    return { engine: "text", text, exact: false };
  }
  return { engine: "css", css: selector.startsWith("css=") ? selector.slice(4) : selector };
}

const QUERY_CSS = `function (css) {
  const found = [];
  const visit = (root) => {
    for (const element of root.querySelectorAll(css)) found.push(element);
    for (const element of root.querySelectorAll("*")) if (element.shadowRoot) visit(element.shadowRoot);
  };
  visit(document);
  return found.length === 1 ? found[0] : found.length;
}`;

const QUERY_XPATH = `function (expression) {
  let result;
  try {
    result = document.evaluate(expression, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
  } catch {
    return false;
  }
  if (result.snapshotLength !== 1) return result.snapshotLength;
  const match = result.snapshotItem(0);
  return match instanceof Element ? match : false;
}`;

const QUERY_TEXT = `function (text, exact, pointer) {
  const normal = (value) => value.replace(/\\s+/g, " ").trim();
  const wanted = exact ? normal(text) : normal(text).toLowerCase();
  const matches = (element) => {
    if (element.checkVisibility && !element.checkVisibility({ visibilityProperty: true })) return false;
    const own = normal(element.matches('button,a[href],[role="button"],[role="link"]')
      ? (${BUTTON_TEXT})(element)
      : element.innerText ?? element.textContent ?? "");
    return exact ? own === wanted : own.toLowerCase().includes(wanted);
  };
  const found = [];
  const visit = (root) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let element = walker.nextNode(); element; element = walker.nextNode()) {
      if (element.shadowRoot) visit(element.shadowRoot);
      if (["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD"].includes(element.tagName)) continue;
      if (matches(element) && ![...element.children].some(matches)) found.push(element);
    }
  };
  visit(document);
  if (found.length !== 1) return found.length;
  const label = found[0];
  if (pointer) {
    const owner = label.closest('${CONTROL_SELECTOR}');
    if (owner && owner !== label && owner.matches('button, a[href], [role="button"], [role="link"]') &&
        normal((${BUTTON_TEXT})(owner)) === normal(label.innerText ?? label.textContent ?? "")) return owner;
  }
  return label;
}`;

interface AXQueryNode {
  backendDOMNodeId?: number;
  ignored?: boolean;
  name?: { value?: unknown };
}

async function queryRole(frames: FrameTree, selector: Extract<Selector, { engine: "role" }>): Promise<number[]> {
  const session = frames.mainSession;
  const { root } = await session.send<{ root: { backendNodeId: number } }>("DOM.getDocument", { depth: 0 });
  const exactName = selector.name !== undefined && !selector.partial ? { accessibleName: selector.name } : {};
  const { nodes } = await session.send<{ nodes: AXQueryNode[] }>("Accessibility.queryAXTree", { backendNodeId: root.backendNodeId, role: selector.role, ...exactName });
  const wanted = selector.partial && selector.name !== undefined ? selector.name.toLowerCase() : null;
  return nodes
    .filter((node) => !node.ignored && typeof node.backendDOMNodeId === "number")
    .filter((node) => wanted === null || String(node.name?.value ?? "").toLowerCase().includes(wanted))
    .map((node) => node.backendDOMNodeId!);
}

async function query(frames: FrameTree, selector: Selector, frameId = frames.mainFrameId): Promise<{ count: number; backendNodeId?: number }> {
  if (selector.engine === "role") {
    const ids = [...new Set(await queryRole(frames, selector))];
    return { count: ids.length, ...(ids.length === 1 ? { backendNodeId: ids[0] } : {}) };
  }
  let answer: Awaited<ReturnType<typeof callInWorld>>;
  try {
    if (selector.engine === "css") answer = await callInWorld(frames, frameId, QUERY_CSS, [selector.css]);
    else if (selector.engine === "xpath") answer = await callInWorld(frames, frameId, QUERY_XPATH, [selector.expression]);
    else answer = await callInWorld(frames, frameId, QUERY_TEXT, [selector.text, selector.exact, selector.pointer === true]);
  } catch (error) {
    if (selector.engine === "css" && /SyntaxError|not a valid selector/i.test(messageOf(error))) {
      throw new DriverError("invalid-selector", `${selector.css} is not a valid CSS selector.`);
    }
    throw error;
  }
  const { session, result } = answer;
  if (result.type === "boolean" && selector.engine === "xpath") throw new DriverError("invalid-selector", "Use an XPath expression that selects an element.");
  if (result.type === "number") return { count: Number(result.value) };
  if (!result.objectId) return { count: 0 };
  try {
    const { node } = await session.send<{ node: { backendNodeId: number } }>("DOM.describeNode", { objectId: result.objectId });
    return { count: 1, backendNodeId: node.backendNodeId };
  } finally {
    void session.send("Runtime.releaseObject", { objectId: result.objectId }).catch(() => {});
  }
}

export async function countSelector(frames: FrameTree, input: string): Promise<number> {
  return (await query(frames, parseSelector(input))).count;
}

/** Exactly one element, or an error: an ambiguous selector never acts on the first match. */
export async function resolveSelector(frames: FrameTree, input: string, { pointer = false } = {}): Promise<NodeHandle> {
  const selector = parseSelector(input);
  if (selector.engine === "text") selector.pointer = pointer;
  return resolveInFrame(frames, frames.mainFrameId, selector, input);
}

export async function resolveFrameCss(frames: FrameTree, frameId: string, css: string): Promise<NodeHandle> {
  return resolveInFrame(frames, frameId, { engine: "css", css }, css);
}

async function resolveInFrame(frames: FrameTree, frameId: string, selector: Selector, input: string): Promise<NodeHandle> {
  const frame = frames.get(frameId);
  if (!frame) throw new DriverError("not-found", "That frame is gone.");
  const { count, backendNodeId } = await query(frames, selector, frameId);
  if (count === 0) throw new DriverError("not-found", `No element matches ${input}.`);
  if (count > 1 || backendNodeId === undefined) {
    throw new DriverError("ambiguous", `strict mode violation: ${input} matches ${count} elements. Use a ref from a snapshot, or a selector that names one element.`, { count });
  }
  return { frameId, session: frame.session, backendNodeId };
}

/** A ref, or a selector that reads as one ("aria-ref=e5"), resolves through the tab's refs. */
export async function resolveElement(frames: FrameTree, refs: RefTable, target: { ref?: string; selector?: string }, options?: { pointer?: boolean }): Promise<NodeHandle & { ref?: string }> {
  if (target.ref !== undefined) return refs.resolve(target.ref);
  if (target.selector === undefined) throw new DriverError("invalid-selector", "Name the element with a ref or a selector.");
  if (parseRef(target.selector)) return refs.resolve(target.selector);
  return resolveSelector(frames, target.selector, options);
}
