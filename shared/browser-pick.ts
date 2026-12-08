// A part of the bot's browser page the person pointed at, marked or drew on, waiting in the composer as a chip and
// sent with their next message beside the page's own picks.

export const BROWSER_PICK_LIMITS = {
  url: 2_000,
  title: 200,
  tag: 41,
  role: 40,
  text: 200,
  selector: 300,
  html: 600,
  picture: 200,
  /** Page CSS px either way; larger is not a real view. */
  coordinate: 1_000_000,
} as const;

export interface BrowserPickRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** element: one element the page named; area: a box the person dragged; drawing: pen and box marks over the view. */
export type BrowserPickWhat = "element" | "area" | "drawing";

/** One browser pick as a send carries it (POST /api/bots/:id/messages `pointed`, an item with `kind: "browser"`). Every
 * field but `what`, `picture` and `note` is the page's own word. */
export interface BrowserPick {
  kind: "browser";
  what: BrowserPickWhat;
  pageUrl: string;
  title: string;
  /** The view the person saw, in page CSS px. */
  viewport: { width: number; height: number };
  /** How far the page was scrolled; absent when the page could not be asked. */
  scroll?: { x: number; y: number };
  /** Where in the view, in page CSS px; absent for a drawing, which covers the whole view. */
  rect?: BrowserPickRect;
  element?: { tag: string; role: string; text: string; selector: string; html: string };
  /** The file name of the picture attached to the same message: the crop, or the drawn-on view. */
  picture?: string;
  /** What the person wrote about this pick; absent when they wrote nothing. */
  note?: string;
}

/** The bot's page answering a pick (stream message `picked`): which page and view, and the element under the point
 * when one was asked for. Read from the page, so every string is the page's word. */
export interface PagePick {
  pageUrl: string;
  title: string;
  viewport: { width: number; height: number };
  scroll: { x: number; y: number };
  element: (NonNullable<BrowserPick["element"]> & { rect: BrowserPickRect }) | null;
}

/** The page's site, for a chip or a file name; "" when the address is not a URL. */
export function browserPickSite(pageUrl: string): string {
  return URL.canParse(pageUrl) ? new URL(pageUrl).hostname : "";
}
