// The pill above the sidebar's list of every place (src/lib/place-list.ts): All places, or one of them. One place
// narrows the list to its bots, drawn as that place's own page draws them. The choice is this window's own.
import { useRef, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { setPlaceFilter, type PlaceHealthLine } from "@/lib/place-list";
import { usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { navigateThreadMenu } from "./BotProjects";
import { MENU_ITEM_SEPARATOR, MENU_SHEET, SIMPLE_MENU_ROW } from "./menu-recipe";
import { PlaceDot } from "./PlaceGroupHeader";

export interface PlaceChoice {
  key: string;
  name: string;
  health: PlaceHealthLine;
  count: number;
}

export function PlaceFilter({ places, chosen }: { places: readonly PlaceChoice[]; chosen: string | null }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null), opener = useRef<HTMLButtonElement>(null);
  const close = () => { setOpen(false); opener.current?.focus(); };
  usePopoverDismiss(open, root, close);
  const current = places.find((place) => place.key === chosen) ?? null;
  const pick = (key: string | null) => { setPlaceFilter(key); close(); };
  const count = (value: number) => <span className="shrink-0 text-[12px] leading-[18px] tabular-nums text-ink-tertiary">{value}</span>;
  const check = <Check size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-accent" />;
  return (
    <div ref={root} data-place-filter-row="" className="relative flex items-center px-2 pb-1 pt-0.5">
      <button ref={opener} type="button" data-place-filter={current?.key ?? "all"} aria-haspopup="menu" aria-expanded={open} aria-label={t("places.filter.aria", { place: current?.name ?? t("places.all") })}
        onClick={() => setOpen((value) => !value)} onKeyDown={(event) => { if (event.key === "ArrowDown" && !open) { event.preventDefault(); setOpen(true); } }}
        className="inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-full bg-ink/[0.04] px-2.5 text-[13px] leading-[18px] text-ink-secondary transition-colors duration-[120ms] hover:bg-ink/[0.07] hover:text-ink aria-expanded:bg-ink/[0.08] aria-expanded:text-ink motion-reduce:transition-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus touch:h-9">
        {current && <PlaceDot dot={current.health.dot} />}
        <span className="min-w-0 truncate" dir="auto">{current?.name ?? t("places.all")}</span>
        <ChevronDown size={12} aria-hidden="true" className="shrink-0" />
      </button>
      {open && <div role="menu" data-place-filter-menu="" aria-label={t("places.filter.menu")} onKeyDown={navigateThreadMenu}
        ref={(menu) => { if (menu && !menu.contains(document.activeElement)) menu.querySelector<HTMLElement>('[aria-checked="true"]')?.focus(); }}
        className={cn("absolute start-2 top-full z-40 mt-1 w-64 max-w-[calc(100%-1rem)]", MENU_SHEET)}>
        <button type="button" role="menuitemradio" aria-checked={!current} data-place-choice="all" onClick={() => pick(null)} className={cn(SIMPLE_MENU_ROW, !current && "bg-menu-active")}>
          <span className="min-w-0 flex-1 truncate text-start">{t("places.all")}</span>
          {count(places.reduce((sum, place) => sum + place.count, 0))}
          {!current && check}
        </button>
        <div role="separator" className={MENU_ITEM_SEPARATOR} />
        {places.map((place) => <button key={place.key} type="button" role="menuitemradio" aria-checked={current === place} data-place-choice={place.key} onClick={() => pick(place.key)}
          className={cn(SIMPLE_MENU_ROW, "items-start", current === place && "bg-menu-active")}>
          <span className="flex h-[18px] shrink-0 items-center"><PlaceDot dot={place.health.dot} /></span>
          <span className="flex min-w-0 flex-1 flex-col text-start">
            <span className="truncate" dir="auto">{place.name}</span>
            {place.health.line && <span className="whitespace-normal text-[12px] leading-4 text-ink-tertiary">{place.health.line}</span>}
          </span>
          {count(place.count)}
          {current === place && check}
        </button>)}
      </div>}
    </div>
  );
}
