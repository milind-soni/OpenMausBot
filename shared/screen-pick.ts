// What the person pointed at on their own screen with Point and ask (Mac): a spot, or a trail drawn while holding
// Control-Option, or an area dragged while holding Control-Option-Command, with the app and the element accessibility
// found there. Sent with their message as one `pointed`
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
  /** What was said while the gesture was made. */
  said: 4_000,
  saidWords: 600,
  word: 64,
  marks: 8,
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

/** Why a pointing word is tied to part of a trail: a move from a source to a destination, else a target and references. */
export type ScreenSaidMark = "source" | "destination" | "target" | "reference";

/** What the person said while drawing, heard on their Mac by a local model. Each word is `[word, start ms, end ms,
 * path point]` on the trail's clock (`path`'s own milliseconds), the point being the index into `path` drawn when the
 * word was said (null for a spot, or a word said after the gesture). Each mark is a pointing word ("this", "here") and
 * the stretch of `path`, by index, it names. */
export interface ScreenSaid {
  text: string;
  words?: Array<[string, number, number, number | null]>;
  marks?: Array<[string, ScreenSaidMark, number, number]>;
}

/** What was said, cut to what a send may carry (the server refuses more), so a long transcript never fails a send. */
export function clipSaid(said: ScreenSaid): ScreenSaid {
  const word = (text: string) => Array.from(text).slice(0, SCREEN_PICK_LIMITS.word).join("");
  return {
    text: Array.from(said.text).slice(0, SCREEN_PICK_LIMITS.said).join(""),
    ...(said.words ? { words: said.words.slice(0, SCREEN_PICK_LIMITS.saidWords).map(([text, start, end, at]) => [word(text), start, end, at] as [string, number, number, number | null]) } : {}),
    ...(said.marks ? { marks: said.marks.slice(0, SCREEN_PICK_LIMITS.marks).map(([text, kind, from, to]) => [word(text), kind, from, to] as [string, ScreenSaidMark, number, number]) } : {}),
  };
}

/** spot: a hold without moving; trail: the pointer moved while held, and `path` is the line it drew; area: a box
 * dragged with the crosshair, and `area` is that box. */
export type ScreenPickWhat = "spot" | "trail" | "area";

export interface ScreenPick {
  kind: "screen";
  what: ScreenPickWhat;
  app?: { name: string; bundleId?: string };
  windowTitle?: string;
  /** The display the gesture was on, in points. */
  display: { width: number; height: number };
  /** Where the pointer was let go, in display points; an area's middle. */
  point: { x: number; y: number };
  /** An area: the box dragged, in display points. */
  area?: ScreenRect;
  /** A trail: its simplified points `[x, y, ms since it started]`, in display points. */
  path?: Array<[number, number, number]>;
  /** The element under the pointer where the gesture ended (an area's middle), and where a trail began when that is
   * another one. */
  element?: ScreenElement;
  startElement?: ScreenElement;
  /** The file name of the picture attached to the same message: the display with the gesture drawn on it. */
  picture?: string;
  /** The attached image covers this rectangle in display points; absent means the whole display. */
  pictureRect?: ScreenRect;
  /** What the person wrote about this pick; absent when they wrote nothing. */
  note?: string;
  said?: ScreenSaid;
}

/** What a chip names the pick by: the element's own words, else nothing. */
export function screenPickWords(element: ScreenElement | undefined): string {
  if (!element) return "";
  const typed = (element.role && TYPED_ROLES.has(element.role)) || (element.subrole && TYPED_ROLES.has(element.subrole));
  const found = element.title ?? element.description ?? (typed ? undefined : element.value) ?? "";
  return found.replace(/[\p{Cc}\s]+/gu, " ").trim();
}

const SAME_SPOT = 8;

const sameRect = (a: ScreenRect | undefined, b: ScreenRect | undefined) =>
  a === b || Boolean(a && b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height);

const near = (a: ScreenRect, b: ScreenRect) =>
  [a.x - b.x, a.y - b.y, a.x + a.width - b.x - b.width, a.y + a.height - b.y - b.height].every((gap) => Math.abs(gap) <= SAME_SPOT);

/** Two picks of the same thing, which a message carries once: the same kind of mark on the same element (a trail's
 * start too) in the same app, a spot held within a few points of another where no element was found, or an area whose
 * every edge is within a few points of another's. */
export function sameScreenPick(a: ScreenPick, b: ScreenPick): boolean {
  if (a.what !== b.what || a.app?.name !== b.app?.name || a.app?.bundleId !== b.app?.bundleId) return false;
  if (a.what === "area") return Boolean(a.area && b.area && near(a.area, b.area));
  if (a.element && b.element) {
    return a.element.role === b.element.role && sameRect(a.element.rect, b.element.rect) && sameRect(a.startElement?.rect, b.startElement?.rect);
  }
  return a.what === "spot" && !a.element && !b.element && Math.hypot(a.point.x - b.point.x, a.point.y - b.point.y) <= SAME_SPOT;
}

/** A new conversation's title for a pick: "App: element", "App", or "". At most `limit` characters. */
export function screenPickTitle(pick: Pick<ScreenPick, "app" | "element">, limit = 60): string {
  const app = (pick.app?.name ?? "").replace(/[\p{Cc}\s]+/gu, " ").trim();
  const words = screenPickWords(pick.element);
  const title = app && words ? `${app}: ${words}` : app || words;
  const chars = Array.from(title);
  return chars.length > limit ? `${chars.slice(0, limit - 1).join("")}…` : title;
}
