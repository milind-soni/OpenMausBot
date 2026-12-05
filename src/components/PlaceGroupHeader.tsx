// A place's header in the sidebar's list of every place (src/lib/place-list.ts): its dot and name, a fold, a ＋ that
// makes a bot there and a ⋯ that opens the menu its circle on the window's rail has; under it, one line while the place
// is not answering, which opens what fixes it where something does.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, MoreHorizontal, Plus } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { PlaceHealthLine } from "@/lib/place-list";
import type { RailPlace } from "@/lib/places";
import { readPlaceOnRail } from "@/lib/places-together";
import { usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { MakeHomeConfirm } from "./MakeHomeLine";
import { PlaceMenu } from "./PlacesRail";

/** Reachable: a quiet filled dot (green stays a bot's "working"). Not answering: a hollow ring, never an alarm colour.
 * On its way back: the same dot, pulsing. */
export function PlaceDot({ dot }: { dot: PlaceHealthLine["dot"] }) {
  return <span aria-hidden="true" data-place-dot={dot} className={cn("size-1.5 shrink-0 rounded-full",
    dot === "off" ? "border border-ink-tertiary" : cn("bg-ink-tertiary", dot === "pulse" && "animate-pulse motion-reduce:animate-none"))} />;
}

/** Whether a circle's menu has anything in it (PlacesRail.tsx PlaceMenu draws nothing otherwise). */
const offers = (circle: RailPlace | null): circle is RailPlace => Boolean(circle && (circle.profile || circle.paint || circle.removable || circle.makeHome || circle.renames || circle.together !== undefined));

const MENU_WIDTH = 288;
const ACTION = "flex size-6 shrink-0 items-center justify-center rounded-[6px] text-ink-tertiary opacity-0 transition-opacity hover:bg-raised hover:text-ink focus-visible:opacity-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus group-hover/section:opacity-100 group-focus-within/section:opacity-100 aria-expanded:bg-raised aria-expanded:text-ink aria-expanded:opacity-100 touch:opacity-100";

export interface PlaceGroupHeaderProps {
  /** The place's key in the list. */
  place: string;
  name: string;
  health: PlaceHealthLine;
  /** How many bots it lists, said beside its name while it is folded. */
  count: number;
  collapsed: boolean;
  onToggle?: () => void;
  simple: boolean;
  /** Makes a bot there; none while the place can't take one. */
  onNewBot?: () => void;
  /** What its health line does when chosen; none for a line that only says. */
  onAct?: () => void;
  first: boolean;
}

export function PlaceGroupHeader({ place, name, health, count, collapsed, onToggle, simple, onNewBot, onAct, first }: PlaceGroupHeaderProps) {
  const [circle, setCircle] = useState<RailPlace | null>(null);
  const [menu, setMenu] = useState<{ left: number; top: number } | null>(null);
  const [homeAsk, setHomeAsk] = useState<RailPlace | null>(null);
  const root = useRef<HTMLDivElement>(null), opener = useRef<HTMLButtonElement>(null), sheet = useRef<HTMLDivElement>(null);
  const read = () => readPlaceOnRail(place).then((next) => { setCircle(next); return next; });
  useEffect(() => {
    let alive = true;
    void readPlaceOnRail(place).then((next) => { if (alive) setCircle(next); });
    return () => { alive = false; };
  }, [place, name]);
  const close = () => { setMenu(null); void read(); };
  usePopoverDismiss(menu !== null, root, close);
  const open = () => {
    const rect = opener.current?.getBoundingClientRect();
    if (!rect) return;
    // The menu is the circle's own, which hangs to the right of an 8px gap: its left edge is the header's ⋯, kept on screen.
    setMenu({ left: Math.max(8, Math.min(rect.right - MENU_WIDTH, window.innerWidth - MENU_WIDTH - 8)) - 8, top: rect.bottom + 4 });
    void read();
  };
  // A header near the window's foot: its menu moves up until all of it shows.
  useLayoutEffect(() => {
    const drawn = sheet.current?.firstElementChild?.getBoundingClientRect();
    if (!menu || !drawn) return;
    const top = Math.max(8, Math.min(menu.top, window.innerHeight - drawn.height - 8));
    if (top !== menu.top) setMenu({ ...menu, top });
  }, [menu, circle]);
  const Chevron = collapsed ? ChevronRight : ChevronDown;
  const title = health.line ? `${name}: ${health.line}` : name;
  const label = <>
    <PlaceDot dot={health.dot} />
    <span className="min-w-0 truncate text-[13px] leading-[18px] text-ink-secondary" dir="auto">{name}</span>
    {collapsed && <span data-place-count="" className="shrink-0 text-[12px] leading-4 tabular-nums text-ink-tertiary">{count}</span>}
    {onToggle && <Chevron size={12} aria-hidden="true" className={cn("shrink-0 text-ink-secondary rtl:-scale-x-100", simple && "opacity-0 transition-opacity group-hover/section:opacity-100 group-focus-within/section:opacity-100 touch:opacity-100")} />}
  </>;
  const line = "min-w-0 text-[12px] leading-4 text-ink-tertiary";
  return (
    <div ref={root} data-place-header={place} data-place-state={health.dot} className={cn("flex flex-col", !first && (simple ? "mt-2" : "pt-3"))}>
      <div className={cn("group/section flex items-center", simple ? "h-[30px] gap-1.5 rounded-[6px] px-2 pb-1.5 pt-2 hover:bg-raised/50" : "gap-1 rounded-md px-2 pb-1")}>
        {onToggle ? <button type="button" aria-expanded={!collapsed} onClick={onToggle} title={title} aria-label={t(collapsed ? "sidebar.section.expand" : "sidebar.section.collapse", { name: title })}
          className={cn("flex min-w-0 flex-1 items-center gap-1.5 text-start focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus", simple ? "rounded" : "rounded-md px-1 py-0.5 hover:bg-raised/50")}>{label}</button>
          : <div title={title} className={cn("flex min-w-0 flex-1 items-center gap-1.5", !simple && "px-1 py-0.5")}>{label}</div>}
        {onNewBot && <button type="button" data-place-new-bot="" aria-label={t("places.newBotOn", { name })} title={t("places.newBotOn", { name })} onClick={onNewBot} className={ACTION}>
          <Plus size={14} aria-hidden="true" />
        </button>}
        {offers(circle) && <button ref={opener} type="button" data-place-menu-button="" aria-label={t("places.actions", { name })} title={t("places.actions", { name })} aria-haspopup="dialog" aria-expanded={menu !== null}
          onClick={() => (menu ? close() : open())} className={ACTION}>
          <MoreHorizontal size={15} aria-hidden="true" />
        </button>}
      </div>
      {health.line && (onAct
        ? <button type="button" data-place-health="" onClick={onAct} className={cn(line, "mx-2 mb-1 rounded-[6px] py-0.5 text-start hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus", simple ? "ps-3" : "ps-4")}>{health.line}</button>
        : <p role="status" data-place-health="" className={cn(line, "mx-2 mb-1 py-0.5", simple ? "ps-3" : "ps-4")}>{health.line}</p>)}
      {menu && offers(circle) && <div data-place-menu={place} className="fixed z-50 size-0" style={{ left: menu.left, top: menu.top }}>
        <div ref={sheet} className="absolute left-0 top-0 size-0"><PlaceMenu place={circle} top={0} onClose={close} onMakeHome={(asked) => { close(); setHomeAsk(asked); }} /></div>
      </div>}
      <MakeHomeConfirm id={homeAsk?.id ?? null} name={homeAsk?.name ?? ""} open={homeAsk !== null} onCancel={() => setHomeAsk(null)} onStarted={() => setHomeAsk(null)} />
    </div>
  );
}
