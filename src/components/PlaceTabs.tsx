import { useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { cn } from "@/lib/cn";
import { computerName, type RailPlace } from "@/lib/places";
import { PlaceMark } from "./PlaceMark";

const TAB = "relative flex h-7 shrink-0 items-center gap-1.5 rounded-full text-[13px] leading-[18px] transition-colors duration-[120ms] motion-reduce:transition-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus";
/** The round button at the end of the tabs (⋯, ＋), in the tabs' size. */
export const PLACE_TAB_BUTTON = "grid size-7 shrink-0 place-items-center rounded-full text-ink-secondary transition-colors duration-[120ms] hover:bg-ink/[0.06] hover:text-ink motion-reduce:transition-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus aria-expanded:bg-ink/[0.06] aria-expanded:text-ink";

const tabName = (place: RailPlace): string => (place.kind === "computer" ? computerName(place) : place.name);

/** The places as tabs along the window's top bar: each its mark and name, or its mark alone once the names no longer fit
 * in `width`. The place on screen is the filled tab. A click opens a place, a right-click (or the menu key) its menu;
 * `end` (⋯ and ＋) stays after the tabs, which scroll once even the marks don't fit. */
export function PlaceTabs({ places, pending, label, width, acts, divides, tabLabel, tabTitle, onOpen, onMenu, end, style }: {
  places: RailPlace[];
  /** The place a click is opening now: its tab reads as chosen at once, and busy. */
  pending: string | null;
  label: string;
  width: number;
  acts: (place: RailPlace) => boolean;
  /** A divider goes before the place at this index: another account's places start there. */
  divides: (at: number) => boolean;
  tabLabel: (place: RailPlace) => string;
  tabTitle: (place: RailPlace) => string;
  onOpen: (place: RailPlace) => void;
  onMenu: (place: RailPlace) => (event: ReactMouseEvent<HTMLElement>) => void;
  end?: ReactNode;
  style?: CSSProperties;
}) {
  const list = useRef<HTMLDivElement>(null);
  const fit = `${width}\n${places.map((place) => `${place.id}\n${tabName(place)}`).join("\n")}`;
  const [fitted, setFitted] = useState({ fit: "", folded: false });
  const folded = fitted.fit === fit && fitted.folded;
  useLayoutEffect(() => {
    if (fitted.fit === fit) return;
    const row = list.current;
    setFitted({ fit, folded: Boolean(row && row.scrollWidth > row.clientWidth + 1) });
  }, [fit, fitted.fit]);
  return <div role="group" aria-label={label} data-place-tabs={folded ? "marks" : "named"} className="flex min-w-0 items-center gap-1" style={style}>
    <div ref={list} className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {places.map((place, at) => {
        const on = pending ? pending === place.id : place.active === true, able = acts(place);
        const busy = pending === place.id || place.progress !== undefined || place.settling !== undefined;
        return [
          divides(at) && <span key={`${place.id}:divider`} role="separator" data-rail-divider className="mx-0.5 h-4 w-px shrink-0 bg-hairline" />,
          <button key={place.id} type="button" data-place-tab={place.id} aria-label={tabLabel(place)} title={tabTitle(place)}
            aria-current={place.active ? "page" : undefined} aria-disabled={able ? undefined : true} aria-busy={busy || undefined}
            onClick={() => { if (able) onOpen(place); }} onContextMenu={onMenu(place)}
            className={cn(TAB, folded ? "w-7 justify-center" : "max-w-44 ps-1.5 pe-3", on ? "bg-ink/[0.08] font-medium text-ink" : "text-ink-secondary hover:bg-ink/[0.06] hover:text-ink",
              !able && "cursor-default opacity-75")}>
            <span className="relative grid shrink-0 place-items-center">
              {busy ? <Loader2 size={16} aria-hidden="true" data-place-tab-busy className="animate-spin text-ink-secondary motion-reduce:animate-none" /> : <PlaceMark place={place} size={16} />}
              {(place.attention || place.update) && <span aria-hidden="true" data-place-tab-dot className={cn("absolute -end-1 -top-1 size-2 rounded-full border border-(--rail-surface)", place.attention ? "bg-danger" : "bg-accent")} />}
            </span>
            {!folded && <span data-place-tab-name className="min-w-0 truncate">{tabName(place)}</span>}
          </button>,
        ];
      })}
    </div>
    {end}
  </div>;
}
