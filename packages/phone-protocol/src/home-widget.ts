// A home-screen widget: a chat-widget tree a bot pins for the phone's home
// screen and keeps fresh by pinning again with the same id. The home screen
// draws without the network and takes no typing, so only a glanceable subset
// of the chat widget's nodes is allowed, and every press opens something.
import { parseWidgetInput, type WidgetNode, type WidgetRoot } from "./widget.ts";

export type HomeWidgetSize = "small" | "medium" | "large";
export const HOME_WIDGET_SIZES: readonly HomeWidgetSize[] = ["small", "medium", "large"];

/** One pinned widget, as the companion route lists it and phones draw it. */
export interface HomeWidget {
  /** "hw" plus letters and digits only: phones use it as a home-screen picker value. */
  id: string;
  botId: string;
  /** The chat it was made in; a tap on the widget opens it. */
  threadId: string;
  title: string;
  size: HomeWidgetSize;
  root: WidgetRoot;
  createdAt: number;
  updatedAt: number;
}

/** GET /api/home-widgets */
export interface HomeWidgetList {
  widgets: HomeWidget[];
}

export const HOME_WIDGET_LIMITS = {
  /** Every pinned tree is kept in the phone widget's own storage at once. */
  bytes: 8_000,
  nodes: 60,
  perBot: 12,
  total: 40,
  title: 60,
} as const;

export const HOME_WIDGET_ID = /^hw[A-Za-z0-9]{6,32}$/;

const ALLOWED = new Set([
  "Card", "ListView", "ListViewItem", "Box", "Row", "Col", "Spacer", "Divider",
  "Text", "Title", "Caption", "Label", "Badge", "Progress", "Icon", "Button",
]);
const OPENS = new Set(["open_url", "open_thread"]);

export type ParsedHomeWidget = { ok: true; value: WidgetRoot } | { ok: false; error: string };

/** Normalise a bot's tree with the chat-widget parser, then hold it to what a home screen can draw. */
export function parseHomeWidgetInput(value: unknown): ParsedHomeWidget {
  const parsed = parseWidgetInput(value);
  if (!parsed.ok) return parsed;
  const root = parsed.value;
  const bytes = JSON.stringify(root).length;
  if (bytes > HOME_WIDGET_LIMITS.bytes) return { ok: false, error: `widget: is ${bytes} characters of JSON; a home-screen widget must stay under ${HOME_WIDGET_LIMITS.bytes}.` };
  let nodes = 0;
  const problem = (node: WidgetNode): string | undefined => {
    nodes += 1;
    if (!ALLOWED.has(node.type)) return `widget: ${node.type} at ${node.id} cannot be drawn on a home screen; use only ${[...ALLOWED].join(", ")}.`;
    if (node.type === "ListView" && typeof node.name === "string") return `widget: the ListView at ${node.id} is a choice; a home screen cannot take answers, so remove name.`;
    const action = node.onClickAction as { type?: unknown } | undefined;
    if (action !== undefined && !OPENS.has(String(action.type))) return `widget: the ${node.type} at ${node.id} must open something (open_url or open_thread); a home screen cannot send a press back.`;
    if (node.type === "Button" && action === undefined) return `widget: the Button at ${node.id} needs an open_url or open_thread onClickAction.`;
    for (const child of node.children ?? []) {
      const found = problem(child);
      if (found) return found;
    }
    return undefined;
  };
  const found = problem(root);
  if (found) return { ok: false, error: found };
  if (nodes > HOME_WIDGET_LIMITS.nodes) return { ok: false, error: `widget: has ${nodes} nodes; a home-screen widget holds at most ${HOME_WIDGET_LIMITS.nodes}.` };
  if (root.confirm !== undefined || root.cancel !== undefined) return { ok: false, error: "widget: a home-screen widget has no confirm or cancel buttons." };
  return { ok: true, value: root };
}
