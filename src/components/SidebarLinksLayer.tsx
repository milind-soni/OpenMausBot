import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { ArrowRight } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { MausColor } from "@/lib/mascot";
import { useOtherPlaceBots } from "@/lib/place-rows";
import { useStoreSelector } from "@/state/store-select";
import { placeKeyOf } from "../../shared/place-ids";
import { HOVER_CLOSE_GRACE_MS, HOVER_OPEN_DELAY_MS, LONG_PRESS_MS, placeCard } from "./LinkHoverCard";
import { resolveSidebarLinks, sidebarLinkPairs, useSidebarLinks, type SidebarLink } from "@/lib/sidebar-links";

export interface RowBox { id: string; left: number; top: number; width: number; height: number }

export interface SidebarLinkLine {
  key: string;
  sourceBotId: string;
  targetBotId: string;
  summary: string;
  path: string;
  arrow: string;
  start: { x: number; y: number };
  end: { x: number; y: number };
  middle: { x: number; y: number };
}

export interface SidebarLinksGeometry {
  left: number;
  top: number;
  width: number;
  height: number;
  rtl: boolean;
  lines: SidebarLinkLine[];
}

const LANE_STEP = 3;
const LANES = 3;
/** How far outside its row's start edge a line begins, and how much further out it ends. */
const START_OUTSET = 4;
const END_STEP = 2;
/** How far the run along the gutter lies outside the line's own ends. */
const TURN = 6;
const ARROW_LENGTH = 6.5;
const ARROW_HALF = 3;
const MIN_GUTTER = 10;
const ROW_SELECTOR = "[data-sidebar-bot-row]:not([data-sidebar-tile]):not([data-sidebar-pinned-circle])";

interface Curve { sx: number; sy: number; bow: number; ex: number; ey: number; firstY: number; secondY: number }

function pointAt({ sx, sy, bow, ex, ey, firstY, secondY }: Curve, at: number) {
  const u = 1 - at;
  return {
    x: u * u * u * sx + 3 * u * u * at * bow + 3 * u * at * at * bow + at * at * at * ex,
    y: u * u * u * sy + 3 * u * u * at * firstY + 3 * u * at * at * secondY + at * at * at * ey,
  };
}

function layout(row: RowBox, index: number, count: number): number {
  const center = row.top + row.height / 2;
  return count <= 1 ? center : Math.min(row.top + row.height - 10, Math.max(row.top + 10, center + (index - (count - 1) / 2) * 7));
}

/**
 * The curves between bots that have an open hand-off, drawn in the start gutter of a sidebar `width` wide.
 * One link per pair; lines sharing a row are spread a little along its edge. A line leaves its bot toward the
 * window's edge, runs along the gutter and turns in to the bot that took the work, so its head continues the line
 * into that bot's row. Each further lane lies `LANE_STEP` further out, as far as the gutter has room for.
 */
export function sidebarLinkLines(links: readonly SidebarLink[], boxes: ReadonlyMap<string, RowBox>, rtl: boolean, width: number): SidebarLinkLine[] {
  const pairs = sidebarLinkPairs(links).filter((link) => boxes.has(link.sourceBotId) && boxes.has(link.targetBotId));
  const counts = new Map<string, number>();
  for (const link of pairs) for (const id of [link.sourceBotId, link.targetBotId]) counts.set(id, (counts.get(id) ?? 0) + 1);
  const used = new Map<string, number>();
  const edgeOf = (row: RowBox) => rtl ? row.left + row.width : row.left;
  const direction = rtl ? -1 : 1;
  const lines: SidebarLinkLine[] = [];
  pairs.forEach((link, index) => {
    const from = boxes.get(link.sourceBotId)!, to = boxes.get(link.targetBotId)!;
    // What lies outside both rows, from the nearer of their start edges to the sidebar's own start edge.
    const outside = rtl ? width - Math.max(edgeOf(from), edgeOf(to)) : Math.min(edgeOf(from), edgeOf(to));
    if (outside < MIN_GUTTER) return;
    let lane = index % LANES;
    while (lane > 0 && outside < START_OUTSET + lane * LANE_STEP + TURN) lane -= 1;
    const outset = START_OUTSET + lane * LANE_STEP;
    const take = (id: string) => {
      const at = used.get(id) ?? 0;
      used.set(id, at + 1);
      return layout(boxes.get(id)!, at, counts.get(id)!);
    };
    const sy = take(link.sourceBotId), ey = take(link.targetBotId);
    const sx = edgeOf(from) - direction * outset, ex = edgeOf(to) - direction * (outset + END_STEP);
    const bow = (rtl ? width : 0) + direction * (outside - outset - TURN);
    const firstY = sy + (ey - sy) * 0.2, secondY = ey;
    const curve: Curve = { sx, sy, bow, ex, ey, firstY, secondY };
    const middle = pointAt(curve, 0.5);
    const arrowBase = ex - direction * ARROW_LENGTH;
    lines.push({
      key: `${link.sourceBotId}\u0000${link.targetBotId}`,
      sourceBotId: link.sourceBotId,
      targetBotId: link.targetBotId,
      summary: link.summary,
      path: `M ${sx} ${sy} C ${bow} ${firstY} ${bow} ${secondY} ${ex} ${ey}`,
      arrow: `M ${ex} ${ey} L ${arrowBase} ${ey - ARROW_HALF} L ${arrowBase} ${ey + ARROW_HALF} Z`,
      start: { x: sx, y: sy },
      end: { x: ex, y: ey },
      middle: { x: middle.x, y: middle.y },
    });
  });
  return lines;
}

function sameGeometry(a: SidebarLinksGeometry | null, b: SidebarLinksGeometry | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.left !== b.left || a.top !== b.top || a.width !== b.width || a.height !== b.height || a.rtl !== b.rtl || a.lines.length !== b.lines.length) return false;
  return a.lines.every((line, index) => {
    const other = b.lines[index]!;
    return line.key === other.key && line.path === other.path && line.arrow === other.arrow && line.summary === other.summary;
  });
}

function measure(sidebar: HTMLElement, links: readonly SidebarLink[]): SidebarLinksGeometry | null {
  const rect = sidebar.getBoundingClientRect();
  if (rect.width < 140 || rect.height < 1) return null;
  const rtl = getComputedStyle(sidebar).direction === "rtl";
  const boxes = new Map<string, RowBox>();
  for (const element of sidebar.querySelectorAll<HTMLElement>(ROW_SELECTOR)) {
    const id = element.dataset.sidebarBotRow;
    if (!id) continue;
    const box = element.getBoundingClientRect();
    if (box.width < 1 || box.height < 1 || box.bottom < rect.top || box.top > rect.bottom) continue;
    boxes.set(id, { id, left: box.left - rect.left, top: box.top - rect.top, width: box.width, height: box.height });
  }
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height, rtl, lines: sidebarLinkLines(links, boxes, rtl, rect.width) };
}

/** The sidebar's hand-off links: an animated curve from one bot to another, and a card on hover, focus or a long press. */
export function SidebarLinksLayer({ enabled }: { enabled: boolean }) {
  const bots = useStoreSelector((state) => state.bots);
  const selectedId = useStoreSelector((state) => state.selectedId);
  const otherBots = useOtherPlaceBots("");
  const activePlace = selectedId ? placeKeyOf(selectedId) : null;
  const links = useSidebarLinks(enabled, activePlace);
  const [geometry, setGeometry] = useState<SidebarLinksGeometry | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<{ left: number; top: number; width: number; height: number; right: number; bottom: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pressed = useRef(false);
  const pressStart = useRef<{ x: number; y: number } | null>(null);
  const gradientPrefix = `sidebar-link-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const addressToRowId = useMemo(() => {
    const map = new Map<string, string>();
    for (const bot of otherBots) {
      if (bot.placedFrom.address) map.set(bot.placedFrom.address, bot.id);
    }
    return map;
  }, [otherBots]);
  const pairs = useMemo(() => sidebarLinkPairs(resolveSidebarLinks(links, addressToRowId)), [links, addressToRowId]);
  const pairsKey = pairs.map((link) => `${link.sourceBotId}\u0000${link.targetBotId}\u0000${link.summary}`).join("|");
  const botById = useMemo(() => {
    const map = new Map<string, { id: string; name: string; color: MausColor }>();
    for (const bot of bots) map.set(bot.id, { id: bot.id, name: bot.name, color: bot.color as MausColor });
    for (const bot of otherBots) {
      if (!map.has(bot.id)) map.set(bot.id, { id: bot.id, name: bot.name, color: bot.color as MausColor });
    }
    return map;
  }, [bots, otherBots]);

  useLayoutEffect(() => {
    if (!enabled) { setGeometry(null); return; }
    let frame = 0;
    let watched: HTMLElement | null = null;
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => schedule());
    const observeRows = (sidebar: HTMLElement) => {
      resize?.disconnect();
      if (!resize) return;
      resize.observe(sidebar);
      for (const row of sidebar.querySelectorAll(ROW_SELECTOR)) resize.observe(row);
    };
    const run = () => {
      frame = 0;
      const sidebar = document.querySelector<HTMLElement>("[data-sidebar-root]");
      if (!sidebar || sidebar.matches("[inert]")) { setGeometry(null); return; }
      if (watched !== sidebar) { watched = sidebar; observeRows(sidebar); }
      const next = measure(sidebar, pairs);
      setGeometry((previous) => sameGeometry(previous, next) ? previous : next);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(run); };
    run();
    const sidebar = document.querySelector<HTMLElement>("[data-sidebar-root]");
    const mutation = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => { if (sidebar && watched === sidebar) observeRows(sidebar); schedule(); });
    if (sidebar && mutation) mutation.observe(sidebar, { childList: true, subtree: true, attributes: true, attributeFilter: ["inert"] });
    window.addEventListener("resize", schedule);
    document.addEventListener("scroll", schedule, true);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      resize?.disconnect();
      mutation?.disconnect();
      window.removeEventListener("resize", schedule);
      document.removeEventListener("scroll", schedule, true);
    };
  }, [enabled, pairsKey, pairs]);

  const clearTimer = useCallback(() => { if (timer.current !== undefined) clearTimeout(timer.current); timer.current = undefined; }, []);
  useEffect(() => {
    clearTimer();
    return clearTimer;
  }, [clearTimer]);
  const close = useCallback(() => { clearTimer(); setActive(null); anchorRef.current = null; }, [clearTimer]);
  const open = useCallback((key: string) => {
    clearTimer();
    const sidebar = document.querySelector<HTMLElement>("[data-sidebar-root]");
    const line = geometry?.lines.find((candidate) => candidate.key === key);
    if (!sidebar || !line) return;
    const box = sidebar.getBoundingClientRect();
    anchorRef.current = { left: box.left + line.middle.x, top: box.top + line.middle.y, width: 1, height: 1, right: box.left + line.middle.x + 1, bottom: box.top + line.middle.y + 1 };
    setActive(key);
  }, [clearTimer, geometry]);
  const later = useCallback((key: string | null, ms: number) => {
    clearTimer();
    timer.current = setTimeout(() => { if (key) open(key); else close(); }, ms);
  }, [open, close, clearTimer]);

  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    const outside = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (target?.closest?.("[data-sidebar-link-hit], [data-sidebar-link-card]")) return;
      close();
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", outside, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", outside, true);
    };
  }, [active, close]);

  useEffect(() => {
    if (!active) return;
    const onScroll = () => close();
    window.addEventListener("resize", onScroll);
    document.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("resize", onScroll);
      document.removeEventListener("scroll", onScroll, true);
    };
  }, [active, close]);

  useLayoutEffect(() => {
    if (!active || !cardRef.current || !anchorRef.current) return;
    const card = cardRef.current;
    const spot = placeCard(anchorRef.current, { width: card.offsetWidth, height: card.offsetHeight }, { width: window.innerWidth, height: window.innerHeight });
    card.style.left = `${spot.left}px`;
    card.style.top = `${spot.top}px`;
    card.style.visibility = "visible";
  }, [active]);

  if (!enabled || !geometry || geometry.lines.length === 0) return null;
  const activeLine = geometry.lines.find((line) => line.key === active);
  const activeSource = activeLine ? botById.get(activeLine.sourceBotId) : undefined;
  const activeTarget = activeLine ? botById.get(activeLine.targetBotId) : undefined;
  const paint = (botId: string) => {
    const color = botById.get(botId)?.color;
    return color ? `var(--identity-${color})` : "var(--color-ink-secondary)";
  };
  const label = (line: SidebarLinkLine) => {
    const source = botById.get(line.sourceBotId)?.name ?? line.sourceBotId;
    const target = botById.get(line.targetBotId)?.name ?? line.targetBotId;
    return line.summary ? t("sidebar.link.aria", { source, target, summary: line.summary }) : t("sidebar.link.ariaEmpty", { source, target });
  };
  const onEnter = (line: SidebarLinkLine) => (event: ReactPointerEvent<SVGPathElement>) => { if (event.pointerType !== "touch") later(line.key, HOVER_OPEN_DELAY_MS); };
  const onLeave = (event: ReactPointerEvent<SVGPathElement>) => { if (event.pointerType !== "touch") later(null, HOVER_CLOSE_GRACE_MS); };
  const onPointerDown = (line: SidebarLinkLine) => (event: ReactPointerEvent<SVGPathElement>) => {
    if (event.pointerType !== "touch") return;
    pressed.current = false;
    pressStart.current = { x: event.clientX, y: event.clientY };
    clearTimer();
    timer.current = setTimeout(() => { pressed.current = true; open(line.key); }, LONG_PRESS_MS);
  };
  const onPointerMove = (event: ReactPointerEvent<SVGPathElement>) => {
    const start = pressStart.current;
    if (event.pointerType !== "touch" || !start || pressed.current) return;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) { pressStart.current = null; clearTimer(); }
  };
  const onPointerUp = (event: ReactPointerEvent<SVGPathElement>) => {
    if (event.pointerType !== "touch") return;
    pressStart.current = null;
    if (!pressed.current) clearTimer();
  };
  const onKeyDown = (line: SidebarLinkLine) => (event: ReactKeyboardEvent<SVGPathElement>) => {
    if (event.key === "Escape" && active) { event.stopPropagation(); close(); }
    else if (event.key === "Enter" || event.key === " ") { event.preventDefault(); if (active === line.key) close(); else open(line.key); }
  };

  return (
    <>
      <div data-sidebar-links="" role="group" aria-label={t("sidebar.link.region")} className="pointer-events-none fixed z-30 overflow-hidden"
        style={{ left: geometry.left, top: geometry.top, width: geometry.width, height: geometry.height }}>
        <svg aria-hidden="true" className="absolute inset-0 size-full overflow-visible">
          <defs>
            {geometry.lines.map((line, index) => (
              <linearGradient key={line.key} id={`${gradientPrefix}-${index}`} gradientUnits="userSpaceOnUse" x1={line.start.x} y1={line.start.y} x2={line.end.x} y2={line.end.y}>
                <stop offset="0%" stopColor={paint(line.sourceBotId)} />
                <stop offset="100%" stopColor={paint(line.targetBotId)} />
              </linearGradient>
            ))}
          </defs>
          {geometry.lines.map((line, index) => (
            <g key={line.key} data-sidebar-link-line={`${line.sourceBotId}:${line.targetBotId}`} data-from={line.sourceBotId} data-to={line.targetBotId}
              className={cn("transition-opacity duration-150 motion-reduce:transition-none", active && active !== line.key && "opacity-50")}>
              <path d={line.path} fill="none" stroke={`url(#${gradientPrefix}-${index})`} strokeWidth={active === line.key ? 2.2 : 1.7} strokeLinecap="round" strokeDasharray="5 4" className="animate-link-flow motion-reduce:animate-none" />
              <path d={line.arrow} fill={paint(line.targetBotId)} />
              <circle cx={line.start.x} cy={line.start.y} r={2.2} fill={paint(line.sourceBotId)} />
            </g>
          ))}
        </svg>
      </div>
      <div data-sidebar-links-hits="" className="pointer-events-none fixed z-30"
        style={{ left: geometry.left, top: geometry.top, width: geometry.width, height: geometry.height }}>
        <svg className="pointer-events-none absolute inset-0 size-full overflow-visible">
          {geometry.lines.map((line) => (
            <path key={line.key} d={line.path} fill="none" stroke="transparent" strokeWidth={10} strokeLinecap="round" tabIndex={0} role="button"
              data-sidebar-link-hit={`${line.sourceBotId}:${line.targetBotId}`} aria-label={label(line)} style={{ pointerEvents: "stroke" }}
              className="cursor-pointer outline-none"
              onPointerEnter={onEnter(line)} onPointerLeave={onLeave} onPointerDown={onPointerDown(line)} onPointerMove={onPointerMove} onPointerUp={onPointerUp}
              onFocus={(event) => { if (event.currentTarget.matches(":focus-visible")) open(line.key); }}
              onBlur={() => later(null, 0)} onKeyDown={onKeyDown(line)}
              onClick={(event) => { if (pressed.current) { event.preventDefault(); pressed.current = false; } }}
              onContextMenu={(event) => { if (pressed.current || active !== null) event.preventDefault(); }}
            />
          ))}
        </svg>
      </div>
      {activeLine && activeSource && activeTarget && createPortal(
        <div ref={cardRef} role="tooltip" data-sidebar-link-card="" data-look="tooltip" className="fixed z-50" style={{ left: 0, top: 0, visibility: "hidden" }}
          onPointerEnter={(event) => { if (event.pointerType !== "touch") clearTimer(); }}
          onPointerLeave={(event) => { if (event.pointerType !== "touch") later(null, HOVER_CLOSE_GRACE_MS); }}>
          <div className="w-[min(18rem,calc(100vw-1rem))] rounded-2xl bg-composer p-3 text-ink shadow-lg ring-1 ring-hairline/40">
            <div className="flex items-center gap-1.5 text-[13px] font-medium leading-5">
              <span className="size-2 shrink-0 rounded-full" style={{ background: paint(activeSource.id) }} />
              <span className="min-w-0 truncate">{activeSource.name}</span>
              <ArrowRight size={13} aria-hidden="true" className="shrink-0 text-ink-tertiary rtl:-scale-x-100" />
              <span className="size-2 shrink-0 rounded-full" style={{ background: paint(activeTarget.id) }} />
              <span className="min-w-0 truncate">{activeTarget.name}</span>
            </div>
            <div dir="auto" className="mt-1 line-clamp-3 break-words text-[13px] leading-5 text-ink-secondary">
              {activeLine.summary || t("sidebar.link.noSummary")}
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
