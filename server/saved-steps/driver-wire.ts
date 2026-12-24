export interface WireElement {
  element_index: number;
  element_token?: string;
  role: string;
  label?: string;
  parent_index?: number;
  depth: number;
  /** The driver reported what the element holds; what it holds never leaves the bridge. */
  value_read?: true;
}
export interface WireApp { pid: number; name: string; bundle_id?: string; running?: boolean }
/** `bounds`: where the driver put the window, when it said so in full. */
export interface WireWindow { window_id: number; pid?: number; title: string; app_name?: string; bounds?: { x: number; y: number; width: number; height: number } }
export interface SlimStructured {
  elements?: WireElement[];
  apps?: WireApp[];
  windows?: WireWindow[];
  pid?: number;
  window_id?: number;
  bundle_id?: string;
  name?: string;
  app_name?: string;
  window_title?: string;
  /** The driver read the whole tree and every element survived slimming. */
  elements_complete?: true;
  refusal?: { code?: string; message?: string };
}
export interface SlimResult { isError: boolean; rpcError?: true; structured?: SlimStructured }
export interface JournalEntry { tool: string; arguments: Record<string, unknown>; result: SlimResult }

export const MAX_ELEMENTS = 1500;

const ROOT_ROLES = new Set(["AXWindow", "AXApplication"]);

type Rec = Record<string, unknown>;
const isRec = (value: unknown): value is Rec => typeof value === "object" && value !== null && !Array.isArray(value);

function pick(source: Rec, keys: readonly string[], types: Record<string, "string" | "number" | "boolean">): Rec {
  const out: Rec = {};
  for (const key of keys) if (typeof source[key] === types[key]) out[key] = source[key];
  return out;
}

const ELEMENT_TYPES = { element_index: "number", element_token: "string", role: "string", label: "string", parent_index: "number", depth: "number" } as const;
const APP_TYPES = { pid: "number", name: "string", bundle_id: "string", running: "boolean" } as const;
const WINDOW_TYPES = { window_id: "number", pid: "number", title: "string", app_name: "string" } as const;
const TOP_TYPES = { pid: "number", window_id: "number", bundle_id: "string", name: "string", app_name: "string", window_title: "string" } as const;

function slimList<T>(value: unknown, types: Record<string, "string" | "number" | "boolean">, required: readonly string[], max = Infinity, mark?: (raw: Rec, slim: Rec) => void): T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items: Rec[] = [];
  for (const item of value) {
    if (items.length >= max) break;
    if (!isRec(item)) continue;
    const slim = pick(item, Object.keys(types), types);
    mark?.(item, slim);
    if (required.every((key) => key in slim)) items.push(slim);
  }
  return items as T[];
}

const markValueRead = (raw: Rec, slim: Rec) => {
  if (typeof raw.value === "string") slim.value_read = true;
};

const markBounds = (raw: Rec, slim: Rec) => {
  const bounds = raw.bounds;
  if (!isRec(bounds)) return;
  const box = pick(bounds, ["x", "y", "width", "height"], { x: "number", y: "number", width: "number", height: "number" });
  if (Object.keys(box).length === 4 && Object.values(box).every((value) => Number.isFinite(value))) slim.bounds = box;
};

const COUNTS = ["element_count", "total_element_count", "returned_element_count", "filtered_element_count"] as const;
const hasText = (value: unknown) => typeof value === "string" && value.trim() !== "";
const countFits = (count: unknown, returned: number) => count === undefined || count === null || (typeof count === "number" && count <= returned);

const MARKDOWN_ROW = /^\s*- \[(\d+)\] (.+)$/;
const LABELLED_ROW = /^(.+?) ("(?:[^"\\]|\\.)*")(?: |$)/;

function markdownRow(index: number, rest: string, snapshot: string): Rec | null {
  const labelled = LABELLED_ROW.exec(rest);
  let label: unknown;
  try {
    label = labelled ? JSON.parse(labelled[2]!) : undefined;
  } catch {
    return null;
  }
  const role = (labelled ? labelled[1]! : rest.split(/ [[(]/, 1)[0]!).trim();
  return role ? { element_index: index, element_token: `${snapshot}:${index}`, role, ...(typeof label === "string" ? { label } : {}), depth: 0 } : null;
}

/** A window read's elements. Cua Driver 0.37–0.41 send only `tree_markdown` unless asked for a `tree_format`; its `[N]`
 * rows are the elements, each addressed as `<snapshot_id>:N`. A delta read (`since`) or an unreadable row gives none. */
export function treeElements(state: Record<string, unknown>): unknown[] | undefined {
  if (Array.isArray(state.elements)) return state.elements;
  const snapshot = state.snapshot_id;
  if (typeof state.tree_markdown !== "string" || typeof snapshot !== "string" || state.since_status !== undefined) return undefined;
  const rows: Rec[] = [];
  for (const line of state.tree_markdown.split("\n")) {
    const found = MARKDOWN_ROW.exec(line);
    if (!found) continue;
    const row = markdownRow(Number(found[1]), found[2]!, snapshot);
    if (!row) return undefined;
    rows.push(row);
  }
  return rows;
}

export function wholeTree(state: Record<string, unknown>): boolean {
  const returned = treeElements(state)?.length ?? 0;
  return state.elements_complete === true && state.truncated !== true && !hasText(state.truncation_reason)
    && COUNTS.every((key) => countFits(state[key], returned));
}

export const treeDegraded = (state: Record<string, unknown>) => state.degraded === true || hasText(state.degraded_reason);

function slimStructured(raw: Rec): SlimStructured {
  const out: SlimStructured = pick(raw, Object.keys(TOP_TYPES), TOP_TYPES);
  const tree = treeElements(raw);
  const elements = slimList<WireElement>(tree, ELEMENT_TYPES, ["element_index", "role", "depth"], MAX_ELEMENTS, markValueRead);
  const apps = slimList<WireApp>(raw.apps, APP_TYPES, ["pid", "name"]);
  const windows = slimList<WireWindow>(raw.windows, WINDOW_TYPES, ["window_id", "title"], Infinity, markBounds);
  if (elements) out.elements = elements;
  if (elements && elements.length === tree!.length && wholeTree(raw) && !treeDegraded(raw)) out.elements_complete = true;
  if (apps) out.apps = apps;
  if (windows) out.windows = windows;
  if (isRec(raw.refusal)) {
    const refusal = pick(raw.refusal, ["code", "message"], { code: "string", message: "string" });
    out.refusal = refusal;
  }
  return out;
}

export function slimResponse(frame: unknown): SlimResult {
  if (!isRec(frame)) return { isError: true, rpcError: true };
  if (frame.error !== undefined) return { isError: true, rpcError: true };
  const result = isRec(frame.result) ? frame.result : {};
  const slim: SlimResult = { isError: result.isError === true };
  if (isRec(result.structuredContent)) slim.structured = slimStructured(result.structuredContent);
  return slim;
}

/** An element's ancestors from the root, window left out. Cua Driver 0.37–0.41 on Linux list only actionable elements, none
 * with a parent: such a flat tree gives every element the empty path, so its role and label must be unique in the window. */
export function elementPath(elements: readonly WireElement[], element: WireElement): string[] | null {
  if (elements.every((candidate) => candidate.parent_index === undefined)) return [];
  const byIndex = new Map(elements.map((candidate) => [candidate.element_index, candidate]));
  const chain: string[] = [];
  const seen = new Set<number>([element.element_index]);
  let node = element;
  while (node.parent_index !== undefined) {
    const parent = byIndex.get(node.parent_index);
    if (!parent || seen.has(parent.element_index)) return null;
    seen.add(parent.element_index);
    if (!ROOT_ROLES.has(parent.role)) chain.push(`${parent.role}:${parent.label ?? ""}`);
    node = parent;
  }
  return node.depth > 0 ? null : chain.reverse();
}
