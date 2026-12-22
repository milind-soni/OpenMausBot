import { useEffect, useLayoutEffect, useRef, type CSSProperties } from "react";
import { Pin } from "lucide-react";

import { cn } from "@/lib/cn";
import {
  armEdge, disarmEdge, dismissEdges, EDGES, edgeShown, leaveEdge, moveOnEdge, openEdge, readEdgePull, setEdgePin, stayOnEdge, toggleEdgePin, useEdgePull, type Edge,
} from "@/lib/edge-pull";
import { t } from "@/lib/i18n";
import { isMacPlatform } from "@/lib/keyboard-shortcuts";
import { useStoreDispatch } from "@/state/store-select";

import { BOT_PANEL_ID } from "./bot-panel/side-panel";

/** What each edge pulls in, found by what it already is: the frame's top bar, the sidebar, Simple's bot panel. */
const PANEL: Record<Edge, string> = { top: "[data-window-frame-bar]", left: "[data-sidebar-root]", right: `#${BOT_PANEL_ID}` };
/** Menus and modal sheets a panel opens sit outside it in the page; the cursor on one is still on the panel. */
const FLOATING = '[role="menu"], [role="listbox"], [aria-modal="true"]';
const LABEL: Record<Edge, Parameters<typeof t>[0]> = { top: "edgePull.keepOpen.top", left: "edgePull.keepOpen.left", right: "edgePull.keepOpen.right" };
const KEY: Partial<Record<Edge, string>> = { left: "\\", right: "." };
// SAFETY: Electron's -webkit-app-region is not in React's CSSProperties type; an edge over the frame's top bar must take
// the cursor, which a drag region never gives the page.
const NO_DRAG = { WebkitAppRegion: "no-drag" } as CSSProperties;

/** Whether the cursor at `target` is on the edge's panel. A field being typed in keeps its panel too: the text would go. */
export function onPanel(edge: Edge, target: EventTarget | null, doc: Document = document): boolean {
  const panel = doc.querySelector(PANEL[edge]);
  if (!panel) return false;
  const typing = doc.activeElement instanceof HTMLElement && panel.contains(doc.activeElement)
    && (doc.activeElement.isContentEditable || doc.activeElement.matches("input, textarea, select"));
  return typing || (target instanceof Node && panel.contains(target)) || (target instanceof Element && target.closest(FLOATING) !== null);
}

/** Keep open: a small pin on each pulled panel (its name in the tooltip); filled while the panel is kept. */
export function KeepOpen({ edge, className }: { edge: Edge; className?: string }) {
  const on = useEdgePull().pinned[edge];
  const key = KEY[edge], keys = key ? ` (${isMacPlatform() ? "⌘" : "Ctrl+"}${key})` : "";
  return (
    <button type="button" data-keep-open={edge} aria-pressed={on} aria-label={t(LABEL[edge])} title={`${t(LABEL[edge])}${keys}`}
      onClick={() => toggleEdgePin(edge)} style={NO_DRAG}
      className={cn("flex size-7 shrink-0 items-center justify-center rounded-full transition-colors duration-200 motion-reduce:transition-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus",
        on ? "bg-ink text-app" : "bg-ink/[0.07] text-ink-secondary hover:text-ink", className)}>
      <Pin size={13} aria-hidden="true" fill={on ? "currentColor" : "none"} />
    </button>
  );
}

const GLOW = "pointer-events-none fixed z-[46] bg-[rgba(245,245,245,0.45)] shadow-[0_0_8px_rgba(245,245,245,0.25)] transition-opacity duration-[120ms] motion-reduce:transition-none";
// The right edge reaches over the window's margin into the chat card's empty edge (no button sits within 40px of it): a
// thin edge meant hunting for the last pixel. The left has the whole rail; the top, in a window, the whole strip.
const ZONE: Record<Edge, string> = { top: "inset-x-0 top-0 h-2", left: "bottom-0 left-0 top-10 w-2", right: "bottom-0 right-0 top-10 w-8" };
const LINE: Record<Edge, string> = { top: "inset-x-[120px] top-0 h-px", left: "inset-y-[120px] left-0 w-px", right: "inset-y-[120px] right-0 w-px" };

/**
 * The focus layout's edges: the cursor resting on one (ARM_MS) pulls its panel in, a faint line marking the push; the
 * panel goes LEAVE_MS after the cursor leaves it, unless it is kept open. `top`: whether the frame's top bar takes part.
 * `botPanel`: the bot panel is open, from its edge or a click. `canOpenBotPanel`: a bot's chat is on screen.
 * `captionRoom`: the Windows caption buttons' width at the top right, which no edge covers.
 */
export function EdgePull({ top, botPanelAtEdge, botPanel, canOpenBotPanel, captionRoom = 0 }: {
  top: boolean; botPanelAtEdge: boolean; botPanel: boolean; canOpenBotPanel: boolean; captionRoom?: number;
}) {
  const pull = useEdgePull(), dispatch = useStoreDispatch();
  const rightHover = canOpenBotPanel && botPanelAtEdge;
  const edges = EDGES.filter((edge) => (edge !== "top" || top) && (edge !== "right" || rightHover));
  const withTop = useRef(top);
  withTop.current = top;

  useLayoutEffect(() => {
    if (rightHover) return () => disarmEdge("right");
  }, [rightHover]);

  useEffect(() => {
    const move = (event: PointerEvent) => {
      const now = readEdgePull();
      for (const edge of EDGES) if (now.open[edge] && !now.pinned[edge]) (onPanel(edge, event.target) ? stayOnEdge : leaveEdge)(edge);
    };
    // Off the window's edge: the sidebar and the bot panel go. Not the top bar: the cursor on its tabs is in another view.
    // Full screen: macOS takes the top of the screen for its own menu bar, so a page edge there is hardly ever reached; the
    // cursor leaving through the top is the push, and the bar comes down with the system's.
    const out = (event: MouseEvent) => {
      if (withTop.current && event.clientY <= 2 && document.documentElement.hasAttribute("data-window-fullscreen")) openEdge("top");
      for (const edge of ["left", "right"] as const) leaveEdge(edge);
    };
    const keys = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const now = readEdgePull();
      if (event.key === "Escape" && !document.querySelector('[aria-modal="true"], dialog[open]') && EDGES.some((edge) => now.open[edge] || now.arming === edge)) dismissEdges();
      else if (event.key === "." && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey) { event.preventDefault(); toggleEdgePin("right"); }
    };
    document.addEventListener("pointermove", move, { passive: true });
    document.documentElement.addEventListener("mouseleave", out);
    window.addEventListener("keydown", keys);
    return () => {
      document.removeEventListener("pointermove", move);
      document.documentElement.removeEventListener("mouseleave", out);
      window.removeEventListener("keydown", keys);
    };
  }, []);

  // The bot panel is the store's: it opens while its edge is shown in a bot's chat, closes when the edge lets it go, and
  // closed any other way (its X, Esc, the bot's pill) it is no longer kept open.
  const right = edgeShown(pull, "right"), wanted = right && canOpenBotPanel;
  const wasRight = useRef(right), wasOpen = useRef(botPanel);
  useEffect(() => { if (wanted && !botPanel) dispatch({ type: "toggleSettings", open: true }); }, [wanted]);
  useEffect(() => {
    if (wasRight.current && !right && botPanel) dispatch({ type: "toggleSettings", open: false });
    wasRight.current = right;
  }, [right]);
  useEffect(() => {
    if (wasOpen.current && !botPanel && canOpenBotPanel && edgeShown(readEdgePull(), "right")) setEdgePin("right", false);
    wasOpen.current = botPanel;
  }, [botPanel]);

  return <>
    {edges.map((edge) => {
      const shown = edgeShown(pull, edge) || (edge === "right" && botPanel);
      return <div key={edge} aria-hidden="true" data-edge-zone={edge} style={{ ...NO_DRAG, ...(edge === "top" && captionRoom ? { right: captionRoom } : null) }}
        // A cursor dragging something, or sliding along the edge on its way elsewhere, is not pushing: see moveOnEdge.
        onPointerEnter={(event) => { if (event.buttons === 0) armEdge(edge, { x: event.clientX, y: event.clientY }); }}
        onPointerMove={(event) => moveOnEdge(edge, { x: event.clientX, y: event.clientY }, event.buttons)} onPointerLeave={() => disarmEdge(edge)}
        // A touch screen has no cursor to rest on an edge: there the zones would only take taps meant for what is under them.
        className={cn("fixed z-[45] pointer-coarse:hidden", ZONE[edge], shown && "pointer-events-none")} />;
    })}
    {edges.map((edge) => <div key={edge} aria-hidden="true" data-edge-line={edge} className={cn(GLOW, LINE[edge], pull.arming === edge ? "opacity-100" : "opacity-0")} />)}
  </>;
}
