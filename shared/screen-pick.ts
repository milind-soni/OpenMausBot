// What the person pointed at on their own screen with Point and ask (Mac): a spot, or a trail drawn while holding
// Control-Option, with the app and the element accessibility found there. Sent with their message as one `pointed`
// item of kind "screen". Every string but `what`, `picture` and `note` is the other app's own word.

export const SCREEN_PICK_LIMITS = {
  app: 80,
  bundleId: 200,
  window: 200,
  role: 40,
  text: 200,
  picture: 200,
  /** Points of a trail after simplifying. */
  path: 64,
  /** Display points either way; larger is not a real screen. */
  coordinate: 100_000,
  /** A trail's own time, in milliseconds. */
  duration: 600_000,
} as const;

/** Accessibility roles whose value is what the person typed: a value under one of these is never sent. */
export const TYPED_ROLES: ReadonlySet<string> = new Set(["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField", "AXSecureTextField"]);

export interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** An element accessibility found, in display points from the top left of the display the gesture was on. */
export interface ScreenElement {
  role?: string;
  subrole?: string;
  title?: string;
  description?: string;
  /** Never for a typed field or a password field. */
  value?: string;
  rect: ScreenRect;
}

/** spot: a hold without moving; trail: the pointer moved while held, and `path` is the line it drew. */
export type ScreenPickWhat = "spot" | "trail";

export interface ScreenPick {
  kind: "screen";
  what: ScreenPickWhat;
  app?: { name: string; bundleId?: string };
  windowTitle?: string;
  /** The display the gesture was on, in points. */
  display: { width: number; height: number };
  /** Where the pointer was let go, in display points. */
  point: { x: number; y: number };
  /** A trail: its simplified points `[x, y, ms since it started]`, in display points. */
  path?: Array<[number, number, number]>;
  /** The element under the pointer where the gesture ended, and where a trail began when that is another one. */
  element?: ScreenElement;
  startElement?: ScreenElement;
  /** The file name of the picture attached to the same message: the display with the gesture drawn on it. */
  picture?: string;
  /** What the person wrote about this pick; absent when they wrote nothing. */
  note?: string;
}

/** What a chip names the pick by: the element's own words, else nothing. */
export function screenPickWords(element: ScreenElement | undefined): string {
  if (!element) return "";
  const typed = (element.role && TYPED_ROLES.has(element.role)) || (element.subrole && TYPED_ROLES.has(element.subrole));
  const found = element.title ?? element.description ?? (typed ? undefined : element.value) ?? "";
  return found.replace(/[\p{Cc}\s]+/gu, " ").trim();
}

/** A new conversation's title for a pick: "App: element", "App", or "". At most `limit` characters. */
export function screenPickTitle(pick: Pick<ScreenPick, "app" | "element">, limit = 60): string {
  const app = (pick.app?.name ?? "").replace(/[\p{Cc}\s]+/gu, " ").trim();
  const words = screenPickWords(pick.element);
  const title = app && words ? `${app}: ${words}` : app || words;
  const chars = Array.from(title);
  return chars.length > limit ? `${chars.slice(0, limit - 1).join("")}…` : title;
}
