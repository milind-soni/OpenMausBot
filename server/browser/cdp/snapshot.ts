import type { CdpSession } from "./connection.ts";
import { actionCaption, ACTION_ROLES, ACTION_SELECTOR, FIELD_ROLES, FIELD_SELECTOR, INTERACTIVE, SNAPSHOT_BINDINGS, type AXName } from "./controls.ts";
import { messageOf } from "./errors.ts";
import { valueInWorld } from "./evaluate.ts";
import type { FrameRecord, FrameTree } from "./frames.ts";
import type { RefTable } from "./refs.ts";
import { isSensitiveInput } from "./sensitive.ts";

export const MAX_VISIBLE_TEXT_LENGTH = 20_000;
const MAX_LINES = 5_000;
const MAX_STYLE_CHECKS_PER_FRAME = 300;
const NAME_CHARS = 200;
const TEXT_CHARS = 300;
const VALUE_CHARS = 100;
export const MASKED_VALUE = "••••";

interface AXValue {
  value?: unknown;
}

export interface AXNode {
  nodeId: string;
  ignored?: boolean;
  role?: AXValue;
  name?: AXName;
  value?: AXValue;
  properties?: Array<{ name: string; value: AXValue }>;
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
}

/** A node as it will print, before refs and styles are known. */
interface Item {
  role: string;
  name: string;
  value: string;
  properties: Map<string, unknown>;
  backendNodeId: number | null;
  frameId: string;
  session: CdpSession;
  children: Item[];
  pointer: boolean;
  customControl: boolean;
  actionBinding?: string | null;
  caption?: string;
  sensitive: boolean;
  unreadableFrame?: string;
}

export interface SnapshotOptions {
  /** True for a value that must never be shown, such as a password the bot was given. */
  maskValue?: (value: string) => boolean;
}

export interface Snapshot {
  tree: string;
  refs: number;
  frames: number;
  truncated: boolean;
}

const VALUED = new Set(["textbox", "searchbox", "combobox", "spinbutton", "slider"]);
const FLATTENED = new Set(["generic", "none", "presentation", "GenericContainer", "Section", "LabelText", "Div", "group-unnamed"]);
const SKIPPED = new Set(["InlineTextBox", "LineBreak", "ListMarker"]);
const STYLE_CANDIDATES = new Set(["generic", "none", "presentation", "GenericContainer", "Section", "LabelText", "img", "image", "listitem", "cell", "gridcell", "row", "paragraph", "heading", "figure", "article", "group"]);

const text = (value: AXValue | undefined) => (value?.value === undefined || value.value === null ? "" : String(value.value));
const clean = (value: string, max: number) => {
  const collapsed = value.replace(/\s+/g, " ").trim();
  return collapsed.length > max ? `${collapsed.slice(0, max - 1)}…` : collapsed;
};

function outputRole(role: string): string {
  if (role === "StaticText") return "text";
  if (role === "Iframe" || role === "IframePresentational") return "iframe";
  return role.length > 1 && /^[A-Z][a-z]/.test(role) ? role[0]!.toLowerCase() + role.slice(1) : role;
}

const ownerKey = (session: CdpSession, backendNodeId: number) => `${session.id ?? ""}|${backendNodeId}`;

async function frameOwners(frames: FrameTree, records: FrameRecord[]): Promise<Map<string, FrameRecord>> {
  const owners = new Map<string, FrameRecord>();
  await Promise.all(records.filter((frame) => frame.id !== frames.mainFrameId).map(async (frame) => {
    // An out-of-process iframe's <iframe> element lives in the renderer that attached it; a same-process frame's in its own.
    const owning = frames.rootOf(frame.session) === frame.id ? frame.session.parent : frame.session;
    if (!owning) return;
    try {
      const { backendNodeId } = await owning.send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId: frame.id });
      owners.set(ownerKey(owning, backendNodeId), frame);
    } catch {}
  }));
  return owners;
}

async function axTrees(records: FrameRecord[]): Promise<Map<string, AXNode[] | string>> {
  const trees = new Map<string, AXNode[] | string>();
  await Promise.all(records.map(async (frame) => {
    try {
      const { nodes } = await frame.session.send<{ nodes: AXNode[] }>("Accessibility.getFullAXTree", { frameId: frame.id });
      trees.set(frame.id, nodes);
    } catch (error) {
      trees.set(frame.id, messageOf(error));
    }
  }));
  return trees;
}

function buildItems(frame: FrameRecord, nodes: AXNode[], owners: Map<string, FrameRecord>, trees: Map<string, AXNode[] | string>, budget: { left: number }): Item[] {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const root = nodes.find((node) => !node.parentId) ?? nodes[0];
  const walk = (node: AXNode | undefined): Item[] => {
    if (!node || budget.left <= 0) return [];
    const role = text(node.role);
    if (SKIPPED.has(role)) return [];
    const children = (node.childIds ?? []).flatMap((id) => walk(byId.get(id)));
    if (node.ignored || role === "RootWebArea" || role === "WebArea") return children;
    budget.left--;
    const item: Item = {
      role,
      name: clean(text(node.name), NAME_CHARS),
      caption: ACTION_ROLES.has(role) ? actionCaption(node.name) : undefined,
      value: text(node.value),
      properties: new Map((node.properties ?? []).map((property) => [property.name, property.value?.value])),
      backendNodeId: node.backendDOMNodeId ?? null,
      frameId: frame.id,
      session: frame.session,
      children,
      pointer: false,
      customControl: false,
      sensitive: VALUED.has(role),
    };
    const child = node.backendDOMNodeId === undefined ? undefined : owners.get(ownerKey(frame.session, node.backendDOMNodeId));
    if (child) {
      const tree = trees.get(child.id);
      if (Array.isArray(tree)) item.children = buildItems(child, tree, owners, trees, budget);
      else item.unreadableFrame = tree ?? "not loaded";
    }
    return [item];
  };
  return walk(root);
}

const INPUT_HINTS = `element => [element.type || "text", element.autocomplete, element.name, element.id, element.placeholder, element.getAttribute("aria-label")]`;

const STYLE_READ = `function (...nodes) {
  return nodes.map((node) => {
    const element = node.nodeType === 1 ? node : node.parentElement;
    if (!element) return [false, null];
    const cursor = getComputedStyle(element).cursor;
    const parent = element.parentElement || (element.getRootNode() && element.getRootNode().host) || null;
    const pointer = cursor === "pointer" && !(parent && getComputedStyle(parent).cursor === "pointer");
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      return [pointer, (${INPUT_HINTS})(element)];
    }
    return [pointer, null, element.tabIndex >= 0 || element.hasAttribute("onclick")];
  });
}`;

const SNAPSHOT_CONTROLS = `(() => {
  const { binding, field } = ${SNAPSHOT_BINDINGS};
  const hints = ${INPUT_HINTS};
  const targets = [];
  const ordinary = [];
  let remaining = ${MAX_LINES * 2};
  let actions = ${MAX_LINES};
  let styles = ${2 * MAX_STYLE_CHECKS_PER_FRAME + 20};
  let plain = ${MAX_STYLE_CHECKS_PER_FRAME + 20};
  let wrappers = 8;
  const visit = root => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, el =>
      el.hasAttribute("inert") || el.getAttribute("aria-hidden") === "true" || (el.hidden && getComputedStyle(el).display === "none")
        ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT);
    for (let el = walker.nextNode(); el && remaining-- > 0; el = walker.nextNode()) {
      if (el.shadowRoot) visit(el.shadowRoot);
      if (el.localName === "option" && !el.hasAttribute("role")) continue;
      if (actions > 0 && el.localName === "select") {
        actions--;
        targets.push([el]);
        continue;
      }
      const candidate = el.localName === "button" || el.localName === "a" || el.localName === "input" ||
        el.localName === "summary" || el.hasAttribute("role");
      if (actions > 0 && candidate && el.matches('${ACTION_SELECTOR}')) {
        actions--;
        const target = binding(el);
        targets.push(target ? [el, target] : el);
        continue;
      }
      if ((el.localName === "input" || el.localName === "textarea" || el.hasAttribute("contenteditable")) && el.matches('${FIELD_SELECTOR}')) {
        if (el.localName === "input" || el.localName === "textarea") {
          targets.push([el, field(el), JSON.stringify(hints(el))]);
          continue;
        }
        targets.push([el, field(el)]);
      }
      if (styles <= 0 || el.matches('input,textarea,select,button,a[href],script,style,template,link,meta,head,html,title')) continue;
      const parent = el.parentElement || root.host;
      const pointer = getComputedStyle(el).cursor === "pointer" && (!parent || getComputedStyle(parent).cursor !== "pointer");
      const custom = el.tabIndex >= 0 || el.hasAttribute("onclick");
      if (!pointer && !custom) {
        if (plain <= 0 || el.localName === "form") continue;
        if ((el.localName === "span" || el.localName === "div" || el.ownerSVGElement) &&
            !el.hasAttribute("role") && !el.hasAttribute("tabindex") && wrappers-- <= 0) continue;
        plain--;
      }
      if (!el.checkVisibility({ visibilityProperty: true })) continue;
      styles--;
      if (pointer || custom) targets.push([el, pointer, custom]);
      else ordinary.push(el);
    }
  };
  visit(document);
  if (targets.length || ordinary.length) return [ordinary, ...targets];
})()`;

async function readNodes<T>(session: CdpSession, contextId: number, group: string, items: Item[], fn: string, accept: (item: Item, value: T) => void): Promise<void> {
  const resolved = await Promise.all(items.map((item) =>
    session.send<{ object: { objectId?: string } }>("DOM.resolveNode", { backendNodeId: item.backendNodeId, executionContextId: contextId, objectGroup: group })
      .then(({ object }) => object.objectId ?? null, () => null)));
  const present = items.map((item, i) => ({ item, objectId: resolved[i] })).filter((entry): entry is { item: Item; objectId: string } => entry.objectId !== null);
  if (!present.length) return;
  const { result } = await session.send<{ result: { value?: T[] } }>("Runtime.callFunctionOn", {
    objectId: present[0]!.objectId,
    functionDeclaration: fn,
    arguments: present.map((entry) => ({ objectId: entry.objectId })),
    returnByValue: true,
  }, { readOnly: true });
  result.value?.forEach((value, i) => accept(present[i]!.item, value));
}

interface FrameControls {
  selects: Set<number>;
  bindings: Map<number, string | null>;
  inputs: Map<number, string>;
  styles: Map<number, { pointer: boolean; customControl: boolean }>;
}

// Chrome 151 includes the backend node id in shallow DOM serialization, including nodes inside open shadow roots.
async function readFrameControls(frames: FrameTree, frameId: string): Promise<FrameControls> {
  type Node = { value?: { backendNodeId?: number } };
  type Entry = { value?: Node["value"] | [Node] | [Node, { value: string }] | [Node, { value: boolean }, { value: boolean }] | [Node, { value: string }, { value: string }] };
  return frames.inWorld(frameId, async (session, contextId) => {
    const { result } = await session.send<{ result: { objectId?: string; deepSerializedValue?: { value?: [{ value: Node[] }, ...Entry[]] } } }>("Runtime.evaluate", {
      expression: SNAPSHOT_CONTROLS, contextId,
      serializationOptions: { serialization: "deep", maxDepth: 3, additionalParameters: { maxNodeDepth: 0 } },
    }, { readOnly: true });
    if (result.objectId) void session.send("Runtime.releaseObject", { objectId: result.objectId }).catch(() => {});
    const controls: FrameControls = { selects: new Set(), bindings: new Map(), inputs: new Map(), styles: new Map() };
    const data = result.deepSerializedValue?.value;
    if (!data) return controls;
    const [ordinary, ...entries] = data;
    for (const { value } of ordinary.value) {
      if (value?.backendNodeId !== undefined) controls.styles.set(value.backendNodeId, { pointer: false, customControl: false });
    }
    for (const { value } of entries) {
      if (!Array.isArray(value)) {
        if (value?.backendNodeId !== undefined) controls.bindings.set(value.backendNodeId, null);
        continue;
      }
      const id = value[0].value?.backendNodeId;
      if (id === undefined) continue;
      if (value.length === 1) controls.selects.add(id);
      else if (value.length === 2) controls.bindings.set(id, value[1].value);
      else if (typeof value[1].value === "string" && typeof value[2].value === "string") {
        controls.bindings.set(id, value[1].value);
        controls.inputs.set(id, value[2].value);
      } else controls.styles.set(id, { pointer: value[1].value === true, customControl: value[2].value === true });
    }
    return controls;
  });
}

// Chrome's accessibility tree includes controls in closed shadow roots that a document query cannot enter.
async function readMissingBindings(frames: FrameTree, frameId: string, missing: Item[]): Promise<void> {
  const read = `function (...nodes) {
    const { binding, field } = ${SNAPSHOT_BINDINGS};
    const hints = ${INPUT_HINTS};
    return nodes.map(node => node.matches('${FIELD_SELECTOR}')
      ? [field(node), node.matches("input,textarea") ? hints(node) : null]
      : binding(node));
  }`;
  await frames.inWorld(frameId, async (session, contextId) => {
    const group = `omb-bindings-${frameId}`;
    try {
      for (let start = 0; start < missing.length; start += MAX_STYLE_CHECKS_PER_FRAME) {
        type Binding = string | null | [string, Array<string | null> | null];
        await readNodes<Binding>(session, contextId, group, missing.slice(start, start + MAX_STYLE_CHECKS_PER_FRAME), read, (item, value) => {
          const input = Array.isArray(value) ? value[1] : null;
          item.actionBinding = Array.isArray(value) ? value[0] : value;
          if (FIELD_ROLES.has(item.role)) item.sensitive = input ? isSensitiveInput(input[0] ?? "text", input.slice(1)) : false;
        });
      }
    } finally {
      void session.send("Runtime.releaseObjectGroup", { objectGroup: group }).catch(() => {});
    }
  });
}

async function readStyles(frames: FrameTree, items: Item[], controls: Map<string, FrameControls>): Promise<void> {
  const byFrame = new Map<string, Item[]>();
  const missing = new Map<string, Item[]>();
  const visit = (item: Item, inSelect = false) => {
    const frame = controls.get(item.frameId);
    const field = FIELD_ROLES.has(item.role) && !(item.backendNodeId && frame?.selects.has(item.backendNodeId));
    if (item.backendNodeId !== null && (field || ACTION_ROLES.has(item.role) || item.role === "DisclosureTriangle")) {
      item.actionBinding = frame?.bindings.get(item.backendNodeId);
      if (item.actionBinding === undefined && !(inSelect && item.role === "option")) {
        const group = missing.get(item.frameId) ?? [];
        group.push(item);
        missing.set(item.frameId, group);
      }
    }
    const candidate = item.backendNodeId !== null && (STYLE_CANDIDATES.has(item.role) || (VALUED.has(item.role) && item.value !== ""));
    const hints = field && item.backendNodeId !== null && frame?.inputs.get(item.backendNodeId);
    if (candidate && hints) {
      const input = JSON.parse(hints) as (string | null)[];
      item.sensitive = isSensitiveInput(input[0] ?? "text", input.slice(1));
    } else if (candidate && !(field && item.actionBinding === undefined)) {
      const list = byFrame.get(item.frameId) ?? [];
      list.push(item);
      byFrame.set(item.frameId, list);
    }
    if (VALUED.has(item.role)) return;
    const select = inSelect || (item.backendNodeId !== null && frame?.selects.has(item.backendNodeId));
    for (const child of item.children) visit(child, select);
  };
  for (const item of items) visit(item);
  const bindings = [...missing].map(([frameId, group]) => readMissingBindings(frames, frameId, group).catch(() => {}));
  await Promise.all([...byFrame].map(async ([frameId, items]) => {
    const styles = controls.get(frameId)?.styles;
    const pending = items.filter((item, index) => {
      if (VALUED.has(item.role)) return true;
      const style = item.backendNodeId !== null && styles?.get(item.backendNodeId);
      if (!style) return index < MAX_STYLE_CHECKS_PER_FRAME;
      item.pointer = style.pointer && !INTERACTIVE.has(item.role);
      item.customControl = style.customControl;
      return false;
    });
    if (!pending.length) return;
    try {
      await frames.inWorld(frameId, async (session, contextId) => {
        const group = `omb-snapshot-${frameId}`;
        try {
          type Style = [boolean, Array<string | null> | null, boolean?];
          await readNodes<Style>(session, contextId, group, pending, STYLE_READ, (item, [pointer, input, customControl]) => {
            item.pointer = pointer && !INTERACTIVE.has(item.role);
            item.customControl = customControl === true;
            item.sensitive = input ? isSensitiveInput(input[0] ?? "text", input.slice(1)) : false;
          });
        } finally {
          void session.send("Runtime.releaseObjectGroup", { objectGroup: group }).catch(() => {});
        }
      });
    } catch {}
  }));
  await Promise.all(bindings);
}

function states(item: Item): string {
  const parts: string[] = [];
  const checked = item.properties.get("checked");
  if (checked === "true" || checked === true) parts.push("[checked]");
  else if (checked === "mixed") parts.push("[checked=mixed]");
  if (item.properties.get("disabled") === true) parts.push("[disabled]");
  if (item.properties.get("expanded") === true) parts.push("[expanded]");
  const level = item.properties.get("level");
  if (typeof level === "number") parts.push(`[level=${level}]`);
  const pressed = item.properties.get("pressed");
  if (pressed === "true" || pressed === true) parts.push("[pressed]");
  else if (pressed === "mixed") parts.push("[pressed=mixed]");
  if (item.properties.get("selected") === true) parts.push("[selected]");
  return parts.join(" ");
}

function valuePart(item: Item, options: SnapshotOptions): string {
  if (!VALUED.has(item.role) || item.value === "") return "";
  const masked = item.sensitive || /^[•●*]+$/.test(item.value) || options.maskValue?.(item.value) === true;
  return masked ? `[value=${MASKED_VALUE}]` : `[value=${JSON.stringify(clean(item.value, VALUE_CHARS))}]`;
}

function onlyText(item: Item): string | null {
  if (!item.children.length || !item.children.every((child) => child.role === "StaticText" && !child.children.length && !child.pointer)) return null;
  return clean(item.children.map((child) => child.name).join(" "), TEXT_CHARS);
}

function render(item: Item, depth: number, refs: RefTable, options: SnapshotOptions, lines: string[], rowName?: string): void {
  if (lines.length >= MAX_LINES) return;
  const role = outputRole(item.role);
  const interactive = INTERACTIVE.has(role) || item.pointer || item.customControl;
  if (FLATTENED.has(item.role) && !item.name && !interactive) {
    for (const child of item.children) render(child, depth, refs, options, lines, child.frameId === item.frameId ? rowName : undefined);
    return;
  }
  const indent = "  ".repeat(depth);
  if (item.role === "StaticText") {
    const content = clean(item.name, TEXT_CHARS);
    if (content) lines.push(`${indent}- text: ${content}`);
    return;
  }
  const url = role === "link" ? item.properties.get("url") : undefined;
  const action = ACTION_ROLES.has(role) || role === "disclosureTriangle";
  const ref = interactive && item.backendNodeId !== null ? refs.refFor({
    frameId: item.frameId, session: item.session, backendNodeId: item.backendNodeId,
    ...(action ? { actionRole: item.role, actionCaption: item.caption } : {}),
    ...(action && rowName && rowName.length < NAME_CHARS ? { rowName } : {}),
    ...(typeof url === "string" && url ? { linkUrl: url } : {}),
    ...(action && item.actionBinding !== undefined ? { actionBinding: item.actionBinding } : {}),
    ...(!action && item.actionBinding ? { fieldBinding: item.actionBinding } : {}),
    ...(action && item.name && item.name.length < NAME_CHARS ? { actionName: item.name } : {}),
  }) : null;
  const parts = [`${indent}- ${role}`];
  if (item.name) parts.push(JSON.stringify(item.name));
  const stateText = states(item);
  if (stateText) parts.push(stateText);
  if (ref) parts.push(`[ref=${ref}]`);
  const value = valuePart(item, options);
  if (value) parts.push(value);
  if (item.pointer) parts.push("[cursor=pointer]");
  const header = parts.join(" ");
  // A field's own text is its value, shown (or masked) above.
  if (VALUED.has(item.role)) {
    lines.push(header);
    return;
  }
  if (item.unreadableFrame !== undefined) {
    lines.push(`${header}:`, `${indent}  - (frame not readable: ${clean(item.unreadableFrame, 120)})`);
    return;
  }
  const inline = url === undefined ? onlyText(item) : null;
  if (inline !== null) {
    lines.push(inline === item.name || !inline ? header : `${header}: ${inline}`);
    return;
  }
  const at = lines.length;
  lines.push(header);
  if (typeof url === "string" && url) lines.push(`${indent}  - /url: ${clean(url, NAME_CHARS)}`);
  let row = rowName;
  if (role === "row" || role === "layoutTableRow") {
    const first = item.children[0];
    const label = first && ["cell", "gridcell", "LayoutTableCell"].includes(first.role) &&
      first.children.every(child => child.role === "StaticText") ? first.name : undefined;
    row = item.children.find(child => child.role === "rowheader")?.name ?? label;
  }
  for (const child of item.children) {
    if (child.role === "StaticText" && clean(child.name, TEXT_CHARS) === item.name) continue;
    render(child, depth + 1, refs, options, lines, child.frameId === item.frameId ? row : undefined);
  }
  if (lines.length > at + 1) lines[at] = `${header}:`;
}

/** The tab's accessibility tree across every frame, out-of-process iframes and closed shadow roots included. */
export async function takeSnapshot(frames: FrameTree, refs: RefTable, options: SnapshotOptions = {}): Promise<Snapshot> {
  const records = frames.all();
  const controls = new Map<string, FrameControls>();
  const [trees, owners] = await Promise.all([
    axTrees(records),
    frameOwners(frames, records),
    ...records.map(frame => readFrameControls(frames, frame.id).then(found => controls.set(frame.id, found), () => undefined)),
  ]);
  const main = trees.get(frames.mainFrameId);
  const mainFrame = frames.main;
  if (!Array.isArray(main) || !mainFrame) throw new Error(`The page's accessibility tree could not be read: ${Array.isArray(main) ? "the tab closed" : main ?? "no main frame"}`);
  const budget = { left: MAX_LINES * 2 };
  const items = buildItems(mainFrame, main, owners, trees, budget);
  await readStyles(frames, items, controls);
  const lines: string[] = [];
  for (const item of items) render(item, 0, refs, options, lines);
  const truncated = lines.length >= MAX_LINES || budget.left <= 0;
  if (truncated) lines.push(`- … (the snapshot stops at ${MAX_LINES} lines)`);
  return { tree: lines.join("\n"), refs: refs.size, frames: records.length, truncated };
}

export async function visibleText(frames: FrameTree, maxChars = MAX_VISIBLE_TEXT_LENGTH): Promise<string> {
  const text = await valueInWorld<string>(frames, frames.mainFrameId, `(document.body ? document.body.innerText : "").slice(0, ${Math.max(0, Math.floor(maxChars))})`);
  return typeof text === "string" ? text : "";
}
