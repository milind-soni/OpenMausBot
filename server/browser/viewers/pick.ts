// The person points at the bot's page in their view: the element under a point, or only which page and where it was
// scrolled, for an area they marked. The picked fields follow T3 Code's element pick (pingdotgg/t3code@aadf2c57
// apps/desktop/src/preview/PickPreload.ts captureElement, MIT License, Copyright (c) 2026 T3 Tools Inc., full text in
// third_party/t3-code/LICENSE); the selector, role and text follow OpenMausBot's own Point (shared/app-frame/point.ts).
// Modified: read from a remote Chrome through CDP's isolated world instead of a preload in a local webview, and no
// React component or source lookup.
//
// Security: the script only reads the page and runs where the page cannot see it, so a pick needs no hold and never
// pauses the bot. Everything it returns is the page's word: clipped here, and fenced as records before a model reads it.
import { valueInWorld } from "../cdp/evaluate.ts";
import type { CdpPage } from "../cdp/page.ts";
import type { BrowserPickRect, PagePick } from "../../../shared/browser-pick.ts";

export type { PagePick };

export const PICK_LIMITS = { id: 64, url: 2_000, title: 200, tag: 41, role: 40, text: 200, selector: 300, html: 600 } as const;

type PickRect = BrowserPickRect;

const PICK_AT = `((x, y, wantElement) => {
  const ROLES = { a: "link", button: "button", h1: "heading", h2: "heading", h3: "heading", h4: "heading", h5: "heading", h6: "heading",
    img: "img", svg: "img", input: "textbox", textarea: "textbox", select: "combobox", li: "listitem", ul: "list", ol: "list", nav: "navigation",
    table: "table", tr: "row", td: "cell", th: "columnheader", form: "form", header: "banner", footer: "contentinfo", main: "main",
    section: "region", article: "article", aside: "complementary", dialog: "dialog", p: "paragraph" };
  const root = document.documentElement;
  const segment = (node) => {
    const tag = node.tagName.toLowerCase();
    for (const key of ["data-testid", "data-id", "data-name"]) {
      const value = node.getAttribute(key);
      if (value && /^[\\w -]{1,60}$/.test(value)) return tag + "[" + key + "=\\"" + value + "\\"]";
    }
    const siblings = node.parentElement ? [...node.parentElement.children].filter((child) => child.tagName === node.tagName) : [node];
    return siblings.length > 1 ? tag + ":nth-of-type(" + (siblings.indexOf(node) + 1) + ")" : tag;
  };
  const selectorOf = (element) => {
    const parts = [];
    for (let node = element; node && node.nodeType === 1 && node !== root && node !== document.body && parts.length < 6; node = node.parentElement) {
      if (node.id && /^[A-Za-z][\\w-]{0,63}$/.test(node.id)) { parts.unshift("#" + node.id); return parts.join(" > "); }
      parts.unshift(segment(node));
    }
    return parts.join(" > ") || element.tagName.toLowerCase();
  };
  let element = null;
  if (wantElement) {
    element = document.elementFromPoint(x, y);
    while (element && element.shadowRoot) {
      const inner = element.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === element) break;
      element = inner;
    }
    if (element === root || element === document.body) element = null;
  }
  const page = { pageUrl: location.href, title: document.title || "", viewport: { width: innerWidth, height: innerHeight }, scroll: { x: scrollX, y: scrollY } };
  if (!element) return { ...page, element: null };
  const tag = element.tagName.toLowerCase();
  const text = (typeof element.innerText === "string" ? element.innerText : element.textContent || "").trim()
    || element.getAttribute("aria-label") || element.getAttribute("alt") || element.getAttribute("placeholder") || element.getAttribute("title") || "";
  const box = element.getBoundingClientRect();
  return { ...page, element: { tag, role: element.getAttribute("role") || ROLES[tag] || "", text: text.slice(0, 1000),
    selector: selectorOf(element).slice(0, 1000), html: element.outerHTML.slice(0, 2000),
    rect: { x: box.x, y: box.y, width: box.width, height: box.height } } };
})`;

const finite = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** One line, no control characters, at most `limit` code points. */
export function clip(value: unknown, limit: number): string {
  if (typeof value !== "string") return "";
  const control = (code: number) => code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
  const flat = Array.from(value.slice(0, limit * 4), (char) => (control(char.codePointAt(0)!) ? " " : char)).join("").replace(/\s+/g, " ").trim();
  const points = Array.from(flat);
  return points.length <= limit ? flat : `${points.slice(0, limit - 1).join("").trimEnd()}…`;
}

const rectOf = (value: unknown): PickRect => {
  const rect = (value ?? {}) as Record<string, unknown>;
  return { x: finite(rect.x), y: finite(rect.y), width: Math.max(0, finite(rect.width)), height: Math.max(0, finite(rect.height)) };
};

/** The page's answer, checked field by field: the page could have changed any of it. */
export function pagePickOf(found: unknown): PagePick | null {
  if (!found || typeof found !== "object") return null;
  const answer = found as Record<string, unknown>;
  const view = (answer.viewport ?? {}) as Record<string, unknown>;
  const scroll = (answer.scroll ?? {}) as Record<string, unknown>;
  const raw = answer.element && typeof answer.element === "object" ? answer.element as Record<string, unknown> : null;
  const tag = typeof raw?.tag === "string" ? raw.tag.toLowerCase() : "";
  const element = raw && /^[a-z][a-z0-9-]{0,40}$/.test(tag) ? {
    tag,
    role: typeof raw.role === "string" && /^[a-z-]{1,40}$/.test(raw.role) ? raw.role : "",
    text: clip(raw.text, PICK_LIMITS.text),
    selector: clip(raw.selector, PICK_LIMITS.selector) || tag,
    html: clip(raw.html, PICK_LIMITS.html),
    rect: rectOf(raw.rect),
  } : null;
  return {
    pageUrl: clip(answer.pageUrl, PICK_LIMITS.url),
    title: clip(answer.title, PICK_LIMITS.title),
    viewport: { width: Math.max(0, finite(view.width)), height: Math.max(0, finite(view.height)) },
    scroll: { x: finite(scroll.x), y: finite(scroll.y) },
    element,
  };
}

/** What is at a point of the tab's main frame, in page CSS px, read in the isolated world. */
export async function pickAt(page: CdpPage, x: number, y: number, element: boolean): Promise<PagePick | null> {
  return pagePickOf(await valueInWorld<unknown>(page.frames, page.frames.mainFrameId, `${PICK_AT}(${finite(x)}, ${finite(y)}, ${element})`));
}

/** The person points at the page their view shows, while no other person's hold hides it. Reading only, so it neither
 * needs nor takes the hold; the answer names no page when the view moved to another tab meanwhile. */
export async function answerPick(viewer: { tab: { page: CdpPage } | null; push(output: { type: "picked"; id: string; pick: PagePick | null }): void },
  message: Record<string, unknown>, hidden: boolean): Promise<void> {
  const id = typeof message.id === "string" ? message.id.slice(0, PICK_LIMITS.id) : "";
  const tab = viewer.tab;
  if (!id || hidden) return;
  const pick = tab ? await pickAt(tab.page, finite(message.x), finite(message.y), message.element === true).catch(() => null) : null;
  viewer.push({ type: "picked", id, pick: viewer.tab === tab ? pick : null });
}
