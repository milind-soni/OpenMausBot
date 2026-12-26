import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

import { cn } from "@/lib/cn";
import { PHONE_LAYOUT } from "@/lib/use-media-query";

export const BOT_PANEL_ID = "bot-panel";

const PANEL_WIDTH = {
  bot: "[--side-panel-w:370px]",
  room: "[--side-panel-w:320px]",
  team: "[--side-panel-w:360px]",
  advanced: "[--side-panel-w:min(420px,42vw)]",
} as const;

/** Simple's bot panel, a room's panel, a team's bot settings, or Advanced's wider bot panel. */
export type SidePanelKind = keyof typeof PANEL_WIDTH;

/** From md up the panel takes its room at once and slides in from the window's edge on the compositor
 * (`panel-beside-in`, styles.css), so neither the chat nor anything in the panel rewraps on the way. A panel beside the
 * chat comes from the left edge in right-to-left; a floating one is pinned to the right in both. */
export const sidePanelCls = (overlay: boolean, kind: SidePanelKind) => cn(
  "animate-sheet-in md:animate-panel-beside-in absolute inset-0 z-40 flex h-full min-w-0 flex-col outline-none focus-visible:outline-none! motion-reduce:animate-none",
  PANEL_WIDTH[kind],
  kind === "team" || (kind !== "advanced" && !overlay) ? "border-l-[0.5px] border-ink/[0.06] bg-app" : "border-l border-hairline/40 bg-panel",
  overlay
    ? "md:inset-auto md:right-0 md:top-0 md:bottom-0 md:w-(--side-panel-w) md:shadow-2xl"
    : "md:static md:z-auto md:w-(--side-panel-w) md:shrink-0 rtl:[--side-panel-toward:-1]",
);

const LEAVE_MS = 200;
const LEAVE_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";

const HANDOFF_MS = 1200;
let handoffUntil = 0;

/** The next panel to close is about to be replaced by one that loads first (Computer): it holds still while it leaves, so the
 * chat keeps its width, until that panel arrives; if it never does, it slides out after `HANDOFF_MS`. */
export function holdSidePanelForHandoff(): void {
  handoffUntil = Date.now() + HANDOFF_MS;
}

function reducedMotion(doc: Document): boolean {
  return doc.documentElement.dataset.reducedMotion === "true" || doc.defaultView?.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

/** The panel is gone the moment it closes: focus has gone back and its keys are off. Beside the chat, its own element
 * is put back, inert, over the window's edge and slides out on the compositor over 200ms while the chat takes its room
 * at once, the way it slid in. A floating panel, reduced motion, or another panel taking this one's place (a different
 * bot's, or Computer) leaves nothing, or ends it. `scrolled` are the parts the person scrolled: an element put back
 * into the page starts at the top. */
export function leaveSidePanel(panel: HTMLElement, scrolled: Iterable<Element> = []): void {
  const parent = panel.parentElement, doc = panel.ownerDocument;
  const held = Date.now() < handoffUntil;
  handoffUntil = 0;
  if (!parent || typeof panel.animate !== "function" || reducedMotion(doc)) return;
  const style = doc.defaultView?.getComputedStyle(panel);
  if (style?.position && style.position !== "static") return;
  const width = panel.getBoundingClientRect().width;
  if (width <= 0) return;
  const toward = style?.direction === "rtl" ? -1 : 1;
  const before = new Set(parent.querySelectorAll(":scope > aside"));
  const next = panel.nextSibling;
  const places = [...scrolled].flatMap((node) =>
    panel.contains(node) && (node.scrollTop || node.scrollLeft) ? [[node, node.scrollTop, node.scrollLeft] as const] : []);
  // After the commit that removed it: by then a panel that replaces it has been placed.
  queueMicrotask(() => {
    if (panel.isConnected || !parent.isConnected) return;
    if ([...parent.querySelectorAll(":scope > aside")].some((node) => !before.has(node))) return;
    // HTML ids go (no duplicates for labels or tests to find); SVG ones stay, since its marks fill through them.
    for (const node of [panel, ...panel.querySelectorAll("[id]")]) if (!(node instanceof SVGElement)) node.removeAttribute("id");
    for (const node of panel.querySelectorAll("iframe, video, audio")) node.remove();
    for (const name of ["role", "aria-labelledby", "aria-modal", "tabindex"]) panel.removeAttribute(name);
    panel.setAttribute("aria-hidden", "true");
    panel.inert = true;
    panel.dataset.sidePanelLeaving = "";
    Object.assign(panel.style, { animation: "none", pointerEvents: "none" });
    parent.insertBefore(panel, next?.parentNode === parent ? next : null);
    for (const [node, top, left] of places) { node.scrollTop = top; node.scrollLeft = left; }
    const slide = () => {
      Object.assign(panel.style, {
        position: "absolute", insetBlock: "0", insetInlineStart: "auto", insetInlineEnd: "0", width: `${width}px`, zIndex: "40",
      });
      return panel.animate(
        [{ transform: "translateX(0)", opacity: 1 }, { transform: `translateX(${toward * width}px)`, opacity: 0 }],
        { duration: LEAVE_MS, easing: LEAVE_EASE, fill: "forwards" },
      );
    };
    // A panel that arrives a little later (one that loads first, like Computer) takes the room at once.
    let arrivals: MutationObserver | null = null, wait: ReturnType<typeof setTimeout> | undefined;
    const done = () => { clearTimeout(wait); arrivals?.disconnect(); panel.remove(); };
    if (typeof MutationObserver === "function") {
      arrivals = new MutationObserver((changes) => {
        if (changes.some((change) => [...change.addedNodes].some((node) => node instanceof HTMLElement && node.tagName === "ASIDE"))) done();
      });
      arrivals.observe(parent, { childList: true });
    }
    if (held) {
      wait = setTimeout(() => { slide().finished.then(done, done); }, HANDOFF_MS);
    } else {
      slide().finished.then(done, done);
    }
  });
}

/** What a panel that fills a phone's window lies over, besides the parts drawn before it in its own row. */
const UNDER_PANELS = "[data-under-panels]";

const panelsOver = new WeakMap<Element, number>();

function putUnder(element: Element): () => void {
  const others = panelsOver.get(element) ?? 0;
  if (!others && element.hasAttribute("inert")) return () => {};
  panelsOver.set(element, others + 1);
  element.setAttribute("inert", "");
  return () => {
    const left = panelsOver.get(element)! - 1;
    panelsOver.set(element, left);
    if (!left) element.removeAttribute("inert");
  };
}

/** Below md the panel fills the window: until it closes or the window widens, nothing it covers takes the keyboard or is
 * read out. The function returned gives it all back and answers whether anything was covered. */
function coverWhatLiesUnder(panel: HTMLElement): () => boolean {
  const doc = panel.ownerDocument, row = panel.parentElement, phone = doc.defaultView?.matchMedia?.(PHONE_LAYOUT);
  if (!row || !phone) return () => false;
  const covered = new Map<Element, () => void>();
  const cover = (fills = phone.matches) => {
    const parts = [...row.children];
    const below = fills ? [...parts.slice(0, parts.indexOf(panel)), ...doc.querySelectorAll(UNDER_PANELS)] : [];
    for (const [part, giveBack] of covered) if (!below.includes(part)) { giveBack(); covered.delete(part); }
    for (const part of below) if (!covered.has(part)) covered.set(part, putUnder(part));
  };
  const onResize = () => {
    cover();
    if (doc.activeElement?.closest("[inert]")) (panel.hasAttribute("tabindex") ? panel : panel.querySelector("button"))?.focus({ preventScroll: true });
  };
  const arrivals = new MutationObserver(() => cover());
  cover();
  arrivals.observe(row, { childList: true });
  phone.addEventListener("change", onResize);
  return () => {
    const any = covered.size > 0;
    arrivals.disconnect();
    phone.removeEventListener("change", onResize);
    cover(false);
    return any;
  };
}

/** Slides the panel out when it unmounts (`leaveSidePanel`), back at the places the person scrolled it to. In the team
 * layout it also keeps what it covers on a phone out of reach, and hands the focus back to what opened it. */
export function useSidePanelLeave(ref: RefObject<HTMLElement | null>): void {
  const uncover = useRef<() => boolean>(() => false);
  useLayoutEffect(() => {
    const panel = ref.current;
    if (!panel) return;
    const doc = panel.ownerDocument, opener = doc.activeElement;
    const scrolled = new Set<Element>();
    const noteScroll = (event: Event) => { if (event.target instanceof Element) scrolled.add(event.target); };
    panel.addEventListener("scroll", noteScroll, { capture: true, passive: true });
    return () => {
      panel.removeEventListener("scroll", noteScroll, { capture: true });
      if (uncover.current()) queueMicrotask(() => {
        for (const place of [opener, doc.querySelector(UNDER_PANELS)]) {
          if (doc.activeElement === doc.body && place instanceof HTMLElement) place.focus({ preventScroll: true });
        }
      });
      leaveSidePanel(panel, scrolled);
    };
  }, [ref]);
  // Passive: a browser takes the focus from an inert element at the next paint, and panels note who had it in theirs.
  useEffect(() => {
    const panel = ref.current;
    if (panel?.ownerDocument.documentElement.hasAttribute("data-team-layout")) uncover.current = coverWhatLiesUnder(panel);
  }, [ref]);
}
