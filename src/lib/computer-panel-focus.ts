/** The chat header's computer button and the side panel it opens agree on one
 * thing: who opened the panel and where focus belongs while it is up. A panel
 * is a lazy screen, so the intent is recorded on open and taken by the panel's
 * first render, never by a timer on the opener's side. */
import { useEffect, useRef, type RefObject } from "react";
import { writeComputerPanelView, type ComputerPanelView } from "./computer-panel-view";

export type ComputerPanelOpen = {
  botId: string;
  opener: HTMLElement | null;
  /** The activation came from the keyboard, so the panel takes focus. */
  tabs: boolean;
  /** Open on the Browser view (the chat's Watch button during a browser call). */
  browser?: boolean;
};

let pendingTabFocus: string | null = null;
let pendingView: { botId: string; view: "browser" | "remote" } | null = null;
let opener: { botId: string; element: HTMLElement | null } | null = null;
const openPanels = new Map<string, (view: ComputerPanelView) => void>();

function askView(botId: string, view: ComputerPanelView | undefined): void {
  const openPanel = view && openPanels.get(botId);
  if (openPanel) openPanel(view);
  pendingView = (view === "browser" || view === "remote") && !openPanel ? { botId, view } : null;
}

export function rememberComputerPanelOpen(open: ComputerPanelOpen): void {
  opener = { botId: open.botId, element: open.opener };
  pendingTabFocus = open.tabs ? open.botId : null;
  askView(open.botId, open.browser ? "browser" : undefined);
}

export function askComputerPanelView(botId: string, view: ComputerPanelView): void {
  writeComputerPanelView(botId, view);
  askView(botId, view);
}

/** A mounted panel takes the views asked of its bot while it is open. */
export function useComputerPanelViewRequests(botId: string, show: (view: ComputerPanelView) => void): void {
  const latest = useRef(show);
  useEffect(() => {
    latest.current = show;
  });
  useEffect(() => {
    const take = (view: ComputerPanelView) => latest.current(view);
    openPanels.set(botId, take);
    return () => {
      if (openPanels.get(botId) === take) openPanels.delete(botId);
    };
  }, [botId]);
}

/** Opens the bot's panel on one view, whatever was viewed last. */
export function openComputerPanelOn(dispatch: (action: { type: "toggleComputer"; open: true; botId: string }) => void, botId: string, view: "browser" | "computer", opener: HTMLElement, keyboard: boolean): void {
  writeComputerPanelView(botId, view);
  rememberComputerPanelOpen({ botId, opener, tabs: keyboard, browser: view === "browser" });
  // The bot's own panel even when its chat opens later (a Team Cloud's own chat may still be loading).
  dispatch({ type: "toggleComputer", open: true, botId });
}

/** One shot per open, like the tab focus: whether this open asked for the Browser view. */
export function takeComputerPanelBrowserView(botId: string): boolean {
  if (pendingView?.view !== "browser") return false;
  return takeComputerPanelView(botId) === "browser";
}

/** One shot per open: the view this open asked for, when it asked for one Simple does not open on. */
export function takeComputerPanelView(botId: string): "browser" | "remote" | null {
  if (pendingView?.botId !== botId) return null;
  const { view } = pendingView;
  pendingView = null;
  return view;
}

/** One shot per open: a panel that remounts for the same bot (a bot switch, or
 * React's double-invoked effects in development) must not take focus again. */
export function takeComputerPanelTabFocus(botId: string): boolean {
  if (pendingTabFocus !== botId) return false;
  pendingTabFocus = null;
  return true;
}

/** The panel's own tab row. A browser tab strip nested in a panel is not it. */
function entryTab(root: HTMLElement | null): HTMLElement | null {
  for (const list of root?.querySelectorAll<HTMLElement>('[role="tablist"]') ?? []) {
    if (list.closest('[role="tabpanel"], [hidden]')) continue;
    return list.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
  }
  return null;
}

/** The first thing a keyboard user should reach: the active tab, or the close or back
 * button when the panel has no tab row. */
export function focusComputerPanelEntry(root: HTMLElement | null): void {
  (entryTab(root) ?? root?.querySelector<HTMLElement>("[data-computer-panel-close], [data-computer-panel-back]"))?.focus();
}

/** A panel's side of the hand-off: the one-shot intent is taken on the first
 * render, the entry point is focused a frame later, and the ring then follows
 * `selection` (the panel's own tab) until the keyboard user leaves the tab row. */
export function useComputerPanelEntry(botId: string, selection?: unknown): RefObject<HTMLElement | null> {
  const panelRef = useRef<HTMLElement>(null);
  // One shot per open, and it must survive React's double-invoked development effects.
  const entryFocus = useRef<boolean | undefined>(undefined);
  const following = useRef(false);
  if (entryFocus.current === undefined) entryFocus.current = takeComputerPanelTabFocus(botId);
  useEffect(() => {
    if (!entryFocus.current) return;
    const frame = requestAnimationFrame(() => {
      focusComputerPanelEntry(panelRef.current);
      following.current = true;
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  // Auto resolves its surface long after the panel is up, and a data result or a
  // sign-in moves the tab too.
  useEffect(() => {
    if (!following.current) return;
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || active.getAttribute("role") !== "tab" || !panelRef.current?.contains(active)) {
      following.current = false;
      return;
    }
    focusComputerPanelEntry(panelRef.current);
  }, [selection]);
  return panelRef;
}

function onScreen(element: HTMLElement): boolean {
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.left < window.innerWidth;
}

/** The sidebar row survives the panel, but at narrow widths the sidebar is an
 * off-canvas drawer: focusing the row there would focus something unseen. */
function sidebarBotRow(botId: string): HTMLElement | null {
  for (const row of document.querySelectorAll<HTMLElement>("[data-sidebar-bot-row]")) {
    if (row.dataset.sidebarBotRow === botId && onScreen(row)) return row;
  }
  return null;
}

/** Called by a panel's own close controls, before the close is dispatched:
 * unmounting drops focus to the body, and the panel is gone by then. */
export function releaseComputerPanelFocus(root: HTMLElement | null, botId: string): void {
  if (!root || !root.contains(document.activeElement)) return;
  const target = opener?.botId === botId && opener.element?.isConnected ? opener.element
    : document.querySelector<HTMLElement>('[data-tour="computer"]')
      ?? sidebarBotRow(botId)
      ?? document.querySelector<HTMLElement>('[data-tour="composer"] textarea');
  target?.focus();
}
