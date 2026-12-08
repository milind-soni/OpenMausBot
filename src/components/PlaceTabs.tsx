import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from "react";
import { ChevronDown, Loader2, Plus } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { computerName, editLocal, renamePlace, type RailPlace } from "@/lib/places";
import { PlaceMark } from "./PlaceMark";

/** The places in the window's top bar, as much of each as the bar has room for: every place by its mark and name on a
 * chip of its own; else only the one on screen named; else marks alone in one small filled pill, which scroll once they
 * no longer fit. The one on screen is lifted; where it has a menu, a chevron says a click opens it. The ＋ stays at the end. */
const TAB = "relative flex h-5 w-7 shrink-0 items-center justify-center rounded-full transition-colors duration-150 motion-reduce:transition-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus";
const TAB_ON = "bg-app shadow-[0_0_0_0.5px_var(--color-edge)]";
const QUIET = "text-ink-secondary hover:bg-ink/[0.07] hover:text-ink";
const CHIP = "relative flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-full text-[13px] font-medium leading-none transition-colors duration-150 motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus";
// The place on screen wears a soft fill and no ring; the others are bare until hovered, so one chip stands out.
const CHIP_ON = "bg-ink/[0.09] text-ink";
const CHIP_QUIET = "text-ink-secondary hover:bg-ink/[0.06] hover:text-ink";
/** How much of each place the bar shows: every name, the name of the one on screen, or marks alone. */
type Detail = 2 | 1 | 0;

const tabName = (place: RailPlace): string => (place.kind === "computer" ? computerName(place) : place.name);

type Renamed = "saved" | "name" | "taken" | "failed";
/** Who saves a place's new name: main, for a workspace of this computer's own or a server saved by hand; null for the rest. */
function renamer(place: RailPlace): ((name: string) => Promise<Renamed>) | null {
  if (place.profile) return (name) => editLocal(place.id, { name });
  if (place.renames) return (name) => renamePlace(place.id, name);
  return null;
}

function RenameField({ place, save, onDone }: { place: RailPlace; save: (name: string) => Promise<Renamed>; onDone: () => void }) {
  const current = tabName(place);
  const [name, setName] = useState(current);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<"taken" | "failed" | null>(null);
  const submit = () => {
    const next = name.trim();
    if (!next || busy) return;
    if (next === current) { onDone(); return; }
    setBusy(true);
    void save(next).then((outcome) => {
      setBusy(false);
      if (outcome === "saved") onDone(); else setSaid(outcome === "taken" ? "taken" : "failed");
    });
  };
  const problem = said && t(said === "taken" ? "rail.localTaken" : "rail.localFailed");
  return <form data-place-tab-rename className="flex shrink-0" onSubmit={(event) => { event.preventDefault(); submit(); }}>
    <input autoFocus value={name} maxLength={80} disabled={busy} aria-label={t("rail.rename")} aria-invalid={said ? true : undefined} title={problem || undefined}
      onFocus={(event) => event.target.select()} onBlur={() => { if (!busy) onDone(); }}
      onChange={(event) => { setName(event.target.value); setSaid(null); }}
      onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onDone(); } }}
      className={cn("h-5 w-32 rounded-md border bg-inset px-2 text-[13px] text-ink outline-none", said ? "border-danger" : "border-hairline focus:border-accent/50")} />
    {problem && <span role="alert" className="sr-only">{problem}</span>}
  </form>;
}

/** The marks after a tab's name, as the rail's tile shows them at its corner: busy, something waits, an update. */
function TabMark({ place, busy }: { place: RailPlace; busy: boolean }) {
  if (busy || place.progress !== undefined || place.settling !== undefined) return <Loader2 size={11} aria-hidden="true" data-place-tab-busy className="animate-spin motion-reduce:animate-none" />;
  if (place.attention) return <span aria-hidden="true" data-place-tab-dot className="size-1.5 rounded-full bg-danger" />;
  if (place.update) return <span aria-hidden="true" data-place-tab-update className="size-1.5 rounded-full bg-accent" />;
  return null;
}

/** The window rail's places on their side, as one pill of marks: the one on screen lifted, then ＋. The rail's own page
 * draws it and says what a click, a right-click and ＋ do; a double-click or F2 renames a place main says can be renamed,
 * in the pill itself. */
export function PlaceTabs({ places, pending, label, add, acts, menus, divides, tabLabel, tabTitle, onOpen, onMenu, style }: {
  places: RailPlace[];
  /** The place a click is opening now. */
  pending: string | null;
  label: string;
  add: { label: string; open: () => void } | null;
  acts: (place: RailPlace) => boolean;
  /** Whether the place has a menu of its own: a click on it while it is on screen opens that menu. */
  menus: (place: RailPlace) => boolean;
  /** A divider goes before this place: another account's places start here. */
  divides: (at: number) => boolean;
  tabLabel: (place: RailPlace) => string;
  tabTitle: (place: RailPlace) => string;
  onOpen: (place: RailPlace) => void;
  onMenu: (place: RailPlace) => (event: ReactMouseEvent<HTMLElement>) => void;
  style?: CSSProperties;
}) {
  const [renaming, setRenaming] = useState<string | null>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const onScreen = places.find((place) => place.active)?.id ?? null;
  useEffect(() => { rowRef.current?.querySelector("[aria-current]")?.scrollIntoView?.({ block: "nearest", inline: "nearest" }); }, [onScreen]);
  // Starts with every name and steps down while the row overflows; a wider bar, or other places, starts over.
  const [detail, setDetail] = useState<Detail>(2);
  const scrollRef = useRef<HTMLDivElement>(null);
  const named = places.map((place) => `${place.id}\n${tabName(place)}`).join("\n");
  // Reset while rendering: an effect's reset on mount would cancel the first step down.
  const shown = `${onScreen}\n${named}`, [was, setWas] = useState(shown);
  if (was !== shown) { setWas(shown); setDetail(2); }
  useEffect(() => {
    const bar = rowRef.current?.parentElement;
    if (!bar || typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(() => setDetail(2));
    watch.observe(bar);
    return () => watch.disconnect();
  }, []);
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (scroll && detail > 0 && scroll.scrollWidth > scroll.clientWidth + 1) setDetail((detail - 1) as Detail);
  });
  const chips = detail > 0;
  return <div ref={rowRef} role="group" aria-label={label} data-place-tabs data-place-detail={detail} style={style} className={cn("flex w-fit max-w-full items-center", chips ? "h-7 gap-1.5" : "h-6 rounded-full bg-ink/[0.06] p-0.5")}>
    <div ref={scrollRef} data-place-tabs-scroll className={cn("flex min-w-0 items-center overflow-x-auto rounded-full [scrollbar-width:none]", chips && "gap-1.5 p-px")}>
    {places.map((place, at) => {
      const save = renamer(place), able = acts(place);
      const divider = divides(at) && <span key={`${place.id}-divider`} role="separator" data-place-tab-divider className="mx-1 h-3 w-px shrink-0 bg-hairline" />;
      if (save && renaming === place.id) return [divider, <RenameField key={place.id} place={place} save={save} onDone={() => setRenaming(null)} />];
      const rename = save ? () => setRenaming(place.id) : undefined;
      // The tab a click asked for reads as chosen at once, before its page has loaded.
      const on = pending ? pending === place.id : place.active;
      const words = detail === 2 || (detail === 1 && on), menu = on && place.active && menus(place);
      return [divider, <button key={place.id} type="button" data-place-tab={place.id} data-rail-kind={place.kind} aria-label={tabLabel(place)} title={tabTitle(place)}
        aria-current={place.active ? "page" : undefined} aria-disabled={able ? undefined : true} aria-busy={pending === place.id || undefined} aria-haspopup={menu ? "menu" : undefined}
        onClick={(event) => { if (menu) onMenu(place)(event); else if (able) onOpen(place); }} onDoubleClick={rename} onContextMenu={onMenu(place)}
        onKeyDown={rename && ((event) => { if (event.key === "F2") { event.preventDefault(); rename(); } })}
        className={cn(chips ? cn(CHIP, on ? CHIP_ON : CHIP_QUIET, words ? "ps-1.5 pe-2.5" : "w-7") : cn(TAB, on ? TAB_ON : QUIET), !able && "cursor-default", (place.offline || place.ended || !able) && "opacity-60")}>
        <PlaceMark place={place} size={16} />
        {words && <span data-place-tab-name className="max-w-36 truncate">{tabName(place)}</span>}
        {words && menu && <ChevronDown size={11} aria-hidden="true" className="-ms-0.5 shrink-0 text-ink-secondary" />}
        <span className="absolute end-0.5 top-0 empty:hidden"><TabMark place={place} busy={pending === place.id} /></span>
      </button>];
    })}
    </div>
    {add && <button type="button" aria-label={add.label} title={add.label} aria-haspopup="dialog" data-rail-add onClick={add.open} className={chips ? cn(CHIP, CHIP_QUIET, "w-7") : cn(TAB, QUIET)}>
      <Plus size={14} aria-hidden="true" />
    </button>}
  </div>;
}
