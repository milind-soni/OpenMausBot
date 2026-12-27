// The rail at the window's left edge, for everyone: one tile per Cloud, team's Cloud, server or This computer,
// the place on screen marked, ⋯ for the rest past eight, then ＋; at its foot, Plan & billing, a ring for each AI's usage and
// for this computer's memory, CPU and disk while This computer is on screen (RailUsage), Announcements and Help (RailFoot). A Cloud's tile has a small cloud at its corner, a server of
// the person's own a server and a workspace of this computer's own with a name of its own a laptop, so each reads at a
// glance. Main lists the places and opens one by its id; the rail never names an address. A right-click on a tile (or its
// row past eight) opens that place's menu: a workspace of this computer's own is renamed, recoloured or removed there (asked
// first); a server saved by hand is renamed there too (on this computer only); for the rest, its colour, changed
// here for every place whatever its server runs, Remove from list for a Cloud of the person's own that ended or was
// never paid for (asked first; main takes it off their list on the Admin), and Make … my home for a server of theirs that
// main says this computer's bots may move to (one tap: main starts the move). With several accounts signed in here, the tiles
// are grouped by account with a thin divider, and a click on another account's tile switches to it first (main does that).
// Where main puts the window's own rail in the top bar of the page beside it, the same places are tabs there (PlaceTabs),
// with ⋯ and ＋ at their end and no foot; menus and sheets open under the bar.
import { useEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from "react";
import { Check, Cloud, House, Laptop, Loader2, MoreHorizontal, Plus, Search, Server } from "lucide-react";
import type { CloudSwatch } from "../../electron/cloud-list.mjs";
import type { PlaceColorOutcome } from "../../electron/place-look.mjs";
import { track } from "@/lib/analytics";
import { cn } from "@/lib/cn";
import { activeLocale, t } from "@/lib/i18n";
import { localizedRelativeTime } from "@/lib/relative-time";
import { imeComposing } from "@/lib/send-key";
import { REACH_SHORT } from "@/lib/place-reach";
import { productName } from "@/lib/brand";
import { useAdvancedMode } from "@/lib/interface-mode";
import { useBesideFramed, useRailTabs } from "@/lib/chrome-rail";
import { computerName, editLocal, recolorPlace, removeLocal, removePlace, renamePlace, setTogetherFromRail, usePlaces, type RailPlace } from "@/lib/places";
import { AccountsSheet, switchNote } from "./AccountMenu";
import { useDesktopCapabilities, windowFramed } from "./DesktopCapabilities";
import { MakeHomeConfirm } from "./MakeHomeLine";
import { MENU_ROW, MENU_SHEET } from "./menu-recipe";
import { PlaceAddSheet } from "./PlaceAddSheet";
import { PlaceMark, TILE, tileRadius } from "./PlaceMark";
import { PLACE_TAB_BUTTON, PlaceTabs } from "./PlaceTabs";
import { RailFoot } from "./rail-foot-lazy";
import { SwatchRadios } from "./SwatchRadios";

/** Tiles before ⋯ opens the searchable list of every place. */
export const RAIL_SHOWN = 8;

/** A tile's words for its tooltip and a screen reader: the place, and what it is doing now. A server of the person's
 * own that signed in with their account says so, whether it is online, and why there is nothing to open when it is only
 * reachable on its own network. */
export function placeLabel(place: RailPlace, now = Date.now()): string {
  if (place.restoring) return t("rail.restoring");
  if (place.settling !== undefined) return place.settling ? t("rail.settling", { name: computerName(place), bot: place.settling }) : t("rail.settlingAny", { name: computerName(place) });
  if (place.profile) return place.named ? t("rail.localPlace", { name: computerName(place) }) : t("rail.profile", { name: computerName(place) });
  const own = place.kind === "account" ? null : place.email ?? null;
  return [placeStatus(place, now), own, place.signIn && t("accounts.needsSignIn")].filter(Boolean).join(" · ");
}

function placeStatus(place: RailPlace, now: number): string {
  const name = place.kind === "computer" ? computerName(place) : place.server ? t("rail.ownServer", { name: place.name }) : place.name;
  if (place.waiting) return t("rail.waiting", { name });
  if (place.progress !== undefined) return t("rail.settingUp", { name });
  if (place.attention) return t("rail.attention", { name });
  if (place.ended) return t("rail.ended", { name });
  const status = place.reach ? t("rail.reach", { name, state: t(REACH_SHORT[place.reach], { app: productName() }) })
    : place.offline
    ? place.lastSeenAt ? t("rail.lastSeen", { name, when: localizedRelativeTime(place.lastSeenAt, activeLocale(), now) }) : t("rail.offline", { name })
    : place.pairs ? t("rail.notConnected", { name }) : name;
  return [status, place.update && t("rail.update", place.update), place.ownNetwork && t("rail.ownNetwork")].filter(Boolean).join(" · ");
}

/** A Cloud of the person's own, a team's Cloud or another account's: not a server they run, this computer or an account. */
export const cloudTile = (place: RailPlace): boolean => (place.kind === "cloud" || place.kind === "team") && !place.server;

/** What a screen reader hears for a tile: its words, and that it is a Cloud when it is one. */
export const tileLabel = (place: RailPlace, now = Date.now()): string => (cloudTile(place) ? t("rail.cloudLabel", { label: placeLabel(place, now) }) : placeLabel(place, now));

/** Whether a tile does anything: opens its place, or, for a server of the person's own not connected yet, shows how
 * to connect it (only where a pairing link can be pasted). */
export const placeActs = (place: RailPlace, canPair: boolean): boolean => place.opens || (place.pairs === true && canPair);

/** The tiles before ⋯: every place up to RAIL_SHOWN; past that the first ones, with the place on screen always among them. */
export function shownPlaces(places: RailPlace[], limit = RAIL_SHOWN): RailPlace[] {
  if (places.length <= limit) return places;
  const first = places.slice(0, limit - 1), active = places.find((place) => place.active);
  return [...first, active && !first.includes(active) ? active : places[limit - 1]!];
}

/** Places whose name, or account's address, has every word typed, in the rail's order. */
export function matchingPlaces(places: RailPlace[], query: string): RailPlace[] {
  const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return places.filter((place) => {
    const name = `${place.kind === "computer" ? computerName(place) : place.name} ${place.email ?? ""}`.toLocaleLowerCase();
    return words.every((word) => name.includes(word));
  });
}

/** A divider goes between two places of different groups; with one account no place has a group, so none does. */
export const startsGroup = (places: RailPlace[], at: number): boolean => at > 0 && places[at]!.group !== places[at - 1]!.group;

/** The tile's progress, drawn round its edge: a 2px line 1px off the tile, its corners in step with the tile's, on whole
 * pixels at any scale. The line starts at the top edge's middle and runs clockwise. */
function ProgressRing({ value = 0, waiting = false }: { value?: number; waiting?: boolean }) {
  const box = TILE + 6, inset = 1, side = box - 2 * inset, corner = tileRadius(TILE) + 2;
  const around = 4 * (side - 2 * corner) + 2 * Math.PI * corner;
  const shown = waiting ? 0.28 : Math.max(0.06, Math.min(1, value));
  const edge = `M ${box / 2} ${inset} H ${box - inset - corner} A ${corner} ${corner} 0 0 1 ${box - inset} ${inset + corner} V ${box - inset - corner}`
    + ` A ${corner} ${corner} 0 0 1 ${box - inset - corner} ${box - inset} H ${inset + corner} A ${corner} ${corner} 0 0 1 ${inset} ${box - inset - corner}`
    + ` V ${inset + corner} A ${corner} ${corner} 0 0 1 ${inset + corner} ${inset} Z`;
  return <svg aria-hidden="true" data-rail-ring={waiting ? "waiting" : Math.round(value * 100)} width={box} height={box} viewBox={`0 0 ${box} ${box}`}
    className={cn("pointer-events-none absolute -left-[3px] -top-[3px]", waiting && "animate-pulse motion-reduce:animate-none")}>
    <path d={edge} fill="none" stroke="var(--color-hairline)" strokeWidth={2} />
    <path d={edge} fill="none" stroke="var(--color-accent)" strokeWidth={2} strokeLinecap="round" strokeDasharray={`${shown * around} ${around}`}
      className="transition-[stroke-dasharray] duration-500 motion-reduce:transition-none" />
  </svg>;
}

/** What kind of place a mark is, at its bottom-right corner: a cloud for a Cloud, a server for a server of the person's
 * own, a laptop for a workspace of this computer's own with a name of its own. The ring is the rail's own surface, so it
 * reads on any tile colour in either theme. */
function KindBadge({ place }: { place: RailPlace }) {
  if (cloudTile(place)) return <span aria-hidden="true" data-rail-cloud
    className="pointer-events-none absolute -bottom-1 -right-1 grid size-3.5 place-items-center rounded-full border-2 border-(--rail-surface) bg-ink text-(--rail-surface)">
    <Cloud size={9} strokeWidth={3} />
  </span>;
  const Icon = place.server ? Server : place.named ? Laptop : null;
  if (!Icon) return null;
  return <span aria-hidden="true" data-rail-server={place.server ? "" : undefined} data-rail-local={place.server ? undefined : ""}
    className="pointer-events-none absolute -bottom-1 -right-1 grid size-3 place-items-center rounded-full border border-hairline bg-(--rail-surface) text-ink-secondary">
    <Icon size={7} strokeWidth={2.25} />
  </span>;
}

/** A place's menu opens where it was asked for: beside its tile, or its row past eight. */
type MenuAt = { place: RailPlace; from: HTMLElement };
/** The right-click (or the keyboard's menu key) on a place with a colour to show, or one to remove from the list, opens its
 * menu; elsewhere, nothing. */
const menuOpener = (place: RailPlace, onMenu: (at: MenuAt) => void) => (event: ReactMouseEvent<HTMLElement>) => {
  event.preventDefault();
  if (place.paint || place.removable || place.together !== undefined) onMenu({ place, from: event.currentTarget });
};

/** How far down (or along) the rail an element of it sits, in the rail's own units (offsets, not the screen's: the rail's
 * page takes out the zoom it shares with this app's page). */
export function topWithin(element: HTMLElement, rail: HTMLElement, along = false): number {
  let at = 0;
  for (let node: HTMLElement | null = element; node && node !== rail; node = node.offsetParent as HTMLElement | null) at += along ? node.offsetLeft : node.offsetTop;
  for (let up = element.parentElement; up && up !== rail; up = up.parentElement) at -= along ? up.scrollLeft : up.scrollTop;
  return at;
}

/** The rail's view's height in the window's points: its page takes this app's zoom back out on its root (electron/preload.cjs). */
const viewPoints = () => window.innerHeight / (Number(document.documentElement.style.zoom) || 1);

/** A place's tile: its mark, with a pill on the rail's edge for the place on screen (a short one on hover), and its dots,
 * badge and progress round it, all inside the rail. */
function PlaceTile({ place, canPair, pending, onOpen, onMenu }: { place: RailPlace; canPair: boolean; pending: boolean; onOpen: (place: RailPlace) => void; onMenu: (at: MenuAt) => void }) {
  const label = placeLabel(place), acts = placeActs(place, canPair);
  return <button type="button" aria-label={tileLabel(place)} title={label} aria-current={place.active ? "page" : undefined} aria-disabled={acts ? undefined : true} aria-busy={pending || undefined}
    data-rail-place={place.id} data-rail-kind={place.kind} data-rail-pending={pending ? "" : undefined} onClick={() => { if (acts) onOpen(place); }} onContextMenu={menuOpener(place, onMenu)}
    className={cn("group/tile relative shrink-0 rounded-[8px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
      !acts && cn("cursor-default", !place.offline && "opacity-75"))}>
    <span aria-hidden="true" data-rail-pill={place.active ? "page" : acts ? "hover" : undefined}
      className={cn("pointer-events-none absolute -left-1.5 top-1/2 w-[3px] -translate-y-1/2 rounded-r-full bg-ink transition-[height,opacity] duration-150 motion-reduce:transition-none",
        place.active ? "h-4" : acts ? "h-2 opacity-0 group-hover/tile:opacity-100" : "hidden")} />
    <PlaceMark place={place} />
    {(place.progress !== undefined || place.settling !== undefined || place.restoring || pending) && <ProgressRing value={place.progress} waiting={place.waiting === true || place.settling !== undefined || place.restoring === true || pending} />}
    {place.attention && <span aria-hidden="true" data-rail-dot className="absolute -right-1 -top-1 size-2.5 rounded-full border-2 border-(--rail-surface) bg-danger" />}
    {place.update && !place.attention && <span aria-hidden="true" data-rail-update className="absolute -right-1 -top-1 size-2.5 rounded-full border-2 border-(--rail-surface) bg-accent" />}
    <KindBadge place={place} />
  </button>;
}

/** Remove from list in a place's menu: asked first, in plain words; once main took it off the list, the menu closes and the
 * tile goes with main's next list. */
function RemoveRow({ place, onRemoved }: { place: RailPlace; onRemoved: () => void }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<"refused" | "failed" | null>(null);
  const confirm = () => {
    setBusy(true); setSaid(null);
    void removePlace(place.id).then((outcome) => {
      setBusy(false);
      if (outcome === "removed" || outcome === "gone") { onRemoved(); return; }
      setAsking(false); setSaid(outcome === "refused" ? "refused" : "failed");
    });
  };
  return <div data-rail-remove className="flex flex-col gap-1.5 border-t border-hairline/50 px-0.5 pt-1.5">
    {asking
      ? <div role="alertdialog" aria-label={t("rail.remove")} className="flex flex-col gap-2 px-1.5 pb-1">
        <p className="text-[12px] leading-snug text-ink">{t(place.forget ? "rail.removeServerAsk" : "rail.removeAsk", { name: place.name })}</p>
        <div className="flex gap-2">
          <button type="button" data-rail-remove-confirm className="ui-button ui-button-primary" disabled={busy} onClick={confirm}>{t("rail.removeYes")}</button>
          <button type="button" className="ui-button" disabled={busy} onClick={() => setAsking(false)}>{t("rail.removeNo")}</button>
        </div>
      </div>
      : <button type="button" data-rail-remove-ask className={MENU_ROW} onClick={() => { setSaid(null); setAsking(true); }}>{t("rail.remove")}</button>}
    {said && <p role="alert" className="px-1.5 pb-1 text-[12px] text-danger">{t(said === "refused" ? "rail.removeRefused" : "rail.removeFailed")}</p>}
  </div>;
}

/** Show bots together in the menu of This computer (or the workspace of its own that runs) and of My Cloud: one checkable
 * row for the same switch as Settings → Plan & billing; main says what it is once it changed, and the menu stays open. */
function TogetherRow({ on }: { on: boolean }) {
  const [shown, setShown] = useState(on);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => setShown(on), [on]);
  const turn = () => {
    if (busy) return;
    setBusy(true); setFailed(false);
    void setTogetherFromRail(!shown).then((now) => { setBusy(false); if (now === null) setFailed(true); else setShown(now); });
  };
  return <div data-rail-together className="flex flex-col gap-0.5 border-t border-hairline/50 px-0.5 pt-1.5">
    <button type="button" role="checkbox" aria-checked={shown} data-rail-together-row className={MENU_ROW} disabled={busy} aria-busy={busy || undefined} onClick={turn}>
      <span className="min-w-0 flex-1 truncate text-start">{t("rail.together")}</span>
      {busy ? <Loader2 size={15} aria-hidden="true" className="shrink-0 animate-spin motion-reduce:animate-none" /> : shown && <Check size={15} aria-hidden="true" className="shrink-0" />}
    </button>
    {failed && <p role="alert" className="px-1.5 pb-1 text-[12px] text-danger">{t("together.switch.failed")}</p>}
  </div>;
}

/** Make … my home in a server's menu: it asks first (MakeHomeConfirm, drawn by the rail itself so the menu can close). */
function MakeHomeRow({ place, onAsk }: { place: RailPlace; onAsk: (place: RailPlace) => void }) {
  return <div data-rail-make-home className="flex flex-col gap-0.5 border-t border-hairline/50 px-0.5 pt-1.5">
    <button type="button" data-rail-make-home-start className={cn(MENU_ROW, "h-auto min-h-[30px] items-start py-1.5 touch:h-auto")} onClick={() => onAsk(place)}>
      <House size={15} aria-hidden="true" className="mt-0.5 shrink-0" />
      <span className="flex min-w-0 flex-col text-start">
        <span className="text-[13px] text-ink">{t("rail.makeHome", { name: place.name })}</span>
        <span className="text-[12px] leading-snug text-ink-secondary">{t("rail.makeHomeSub", { name: place.name })} {t("rail.makeHomeDataStays", { name: place.name })}</span>
      </span>
    </button>
  </div>;
}

/** A place's own menu on the window's rail: its name and its colour, in the six swatches, saved by main for every place
 * whatever its server runs (on the Admin for a Cloud), and Remove from list for a Cloud its owner may take off their list.
 * A team member sees who may change its colour. The sidebar's place headers open it too (PlaceGroupHeader.tsx). */
export function PlaceMenu({ place, top, left, onClose, onMakeHome }: { place: RailPlace; top: number; left?: number; onClose: () => void; onMakeHome: (place: RailPlace) => void }) {
  if (place.profile) return <LocalMenu place={place} top={top} left={left} onClose={onClose} />;
  return <ListedMenu place={place} top={top} left={left} onClose={onClose} onMakeHome={onMakeHome} />;
}

/** Where a place's menu opens: beside the rail at `top`, or with `left` under a tab, at that point of the window. */
const menuAt = (top: number, left: number | undefined) => ({ className: cn("z-50 w-72", MENU_SHEET, left === undefined ? "absolute left-full ml-2" : "fixed"), style: { top, left } });

function ListedMenu({ place, top, left, onClose, onMakeHome }: { place: RailPlace; top: number; left?: number; onClose: () => void; onMakeHome: (place: RailPlace) => void }) {
  const paint = place.paint;
  const [pending, setPending] = useState<CloudSwatch | null>(null);
  const [outcome, setOutcome] = useState<PlaceColorOutcome | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { (ref.current?.querySelector<HTMLElement>("[data-rail-rename], [role='radio'][tabindex='0']") ?? ref.current?.querySelector<HTMLElement>("[data-rail-remove-ask], [data-rail-make-home-start]"))?.focus(); }, []);
  if (!paint && !place.removable && !place.makeHome && !place.renames && place.together === undefined) return null;
  const name = place.kind === "computer" ? computerName(place) : place.name;
  const choose = (swatch: CloudSwatch) => {
    if (!paint || paint.locked || pending || swatch === paint.swatch) return;
    setPending(swatch); setOutcome(null);
    void recolorPlace(place.id, swatch).then((answer) => { setPending(null); setOutcome(answer); if (answer === "saved") onClose(); });
  };
  const note = paint?.locked === "member" || outcome === "refused" ? t("placeLook.member") : paint?.locked === "signed-out" ? t("placeLook.signedOut")
    : outcome === "unsupported" ? t("placeLook.unsupported") : null;
  return <div ref={ref} role="dialog" aria-label={name} data-rail-menu={place.id} {...menuAt(top, left)}
    onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}>
    <div className="flex items-center gap-2 px-2 pt-1">
      <PlaceMark place={place} size={22} />
      <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-ink">{name}</span>
    </div>
    {place.renames && <div className="px-0.5 pt-1"><RenameRow current={place.name} save={(next) => renamePlace(place.id, next)} onSaved={onClose} /></div>}
    {paint && <>
      <p className="px-2 pt-1 text-[12px] text-ink-secondary">{t("placeLook.title")}</p>
      <div className="px-2 pb-1.5 pt-0.5">
        <SwatchRadios value={pending ?? paint.swatch} onChange={choose} label={t("placeLook.aria", { name })} disabled={Boolean(paint.locked)} offset="menu" none />
      </div>
      {note && <p data-rail-menu-note className="px-2 pb-1 text-[12px] text-ink-secondary">{note}</p>}
      {outcome === "failed" && <p role="alert" className="px-2 pb-1 text-[12px] text-danger">{t("placeLook.failed")}</p>}
    </>}
    {place.together !== undefined && <TogetherRow on={place.together} />}
    {place.makeHome && <MakeHomeRow place={place} onAsk={onMakeHome} />}
    {place.removable && <RemoveRow place={place} onRemoved={onClose} />}
  </div>;
}

const rowText = (place: RailPlace) => [placeStatus(place, Date.now()), place.signIn && t("accounts.needsSignIn")].filter(Boolean).join(" · ");

/** Rename in a place's menu (a workspace of this computer's own, or a server saved by hand): its name in a field, saved on
 * Enter or Save by `save`; Escape or Cancel leaves it as it was. */
function RenameRow({ current, save: saveName, onSaved }: { current: string; save: (name: string) => Promise<"saved" | "name" | "taken" | "failed">; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<"taken" | "failed" | null>(null);
  const start = () => { setName(current); setSaid(null); setEditing(true); };
  const save = () => {
    const next = name.trim();
    if (!next || busy) return;
    if (next === current) { setEditing(false); return; }
    setBusy(true); setSaid(null);
    void saveName(next).then((outcome) => {
      setBusy(false);
      if (outcome === "saved") { setEditing(false); onSaved(); return; }
      setSaid(outcome === "taken" ? "taken" : "failed");
    });
  };
  if (!editing) return <button type="button" data-rail-rename className={MENU_ROW} onClick={start}>{t("rail.rename")}</button>;
  return <form data-rail-rename-form className="flex flex-col gap-1.5 px-1.5 pb-1" onSubmit={(event) => { event.preventDefault(); save(); }}>
    <input autoFocus value={name} maxLength={80} disabled={busy} aria-label={t("rail.rename")} aria-invalid={said ? true : undefined}
      onChange={(event) => { setName(event.target.value); setSaid(null); }}
      onKeyDown={(event) => {
        if (imeComposing(event.nativeEvent)) { event.stopPropagation(); return; }
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setEditing(false); }
      }}
      className="h-8 w-full rounded-md border border-hairline/60 bg-inset px-2 text-[13px] text-ink outline-none focus:border-accent/50" />
    {said && <p role="alert" className="text-[12px] text-danger">{t(said === "taken" ? "rail.localTaken" : "rail.localFailed")}</p>}
    <div className="flex gap-2">
      <button type="submit" data-rail-rename-save className="ui-button ui-button-primary" disabled={busy || !name.trim()}>{t("rail.renameSave")}</button>
      <button type="button" className="ui-button" disabled={busy} onClick={() => setEditing(false)}>{t("rail.removeNo")}</button>
    </div>
  </form>;
}

/** Remove in a workspace's menu: asked first, in plain words; main stops it first if it runs, and its folder goes to the
 * Trash. */
function RemoveLocalRow({ place, onRemoved }: { place: RailPlace; onRemoved: () => void }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const confirm = () => {
    setBusy(true); setFailed(false);
    void removeLocal(place.id).then((outcome) => {
      setBusy(false);
      if (outcome === "removed") { onRemoved(); return; }
      setAsking(false); setFailed(true);
    });
  };
  const ask = t(window.ogb?.platform === "win32" ? "rail.localRemoveAskWin" : "rail.localRemoveAsk", { name: computerName(place) });
  return <div data-rail-remove className="flex flex-col gap-1.5 border-t border-hairline/50 px-0.5 pt-1.5">
    {asking
      ? <div role="alertdialog" aria-label={t("rail.localRemove")} className="flex flex-col gap-2 px-1.5 pb-1">
        <p className="text-[12px] leading-snug text-ink">{ask}</p>
        <div className="flex gap-2">
          <button type="button" data-rail-remove-confirm className="ui-button ui-button-primary inline-flex items-center gap-1.5" disabled={busy} onClick={confirm}>
            {busy && <Loader2 size={13} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />}{t("rail.removeYes")}
          </button>
          <button type="button" data-rail-remove-cancel className="ui-button" disabled={busy} onClick={() => setAsking(false)}>{t("rail.removeNo")}</button>
        </div>
      </div>
      : <button type="button" data-rail-remove-ask className={MENU_ROW} onClick={() => { setFailed(false); setAsking(true); }}>{t("rail.localRemove")}</button>}
    {failed && <p role="alert" className="px-1.5 pb-1 text-[12px] text-danger">{t("rail.localRemoveFailed")}</p>}
  </div>;
}

/** A workspace of this computer's own: its name (Rename), its colour in the six swatches, and Remove. */
function LocalMenu({ place, top, left, onClose }: { place: RailPlace; top: number; left?: number; onClose: () => void }) {
  const [pending, setPending] = useState<CloudSwatch | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.querySelector<HTMLElement>("[data-rail-rename]")?.focus(); }, []);
  const name = computerName(place), swatch = place.paint?.swatch ?? null;
  const choose = (next: CloudSwatch) => {
    const value = next === "slate" ? null : next;
    if (pending !== undefined || value === swatch) return;
    setPending(value); setFailed(false);
    void editLocal(place.id, { color: value }).then((outcome) => { setPending(undefined); if (outcome === "saved") onClose(); else setFailed(true); });
  };
  return <div ref={ref} role="dialog" aria-label={name} data-rail-menu={place.id} {...menuAt(top, left)}
    onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}>
    <div className="flex items-center gap-2 px-2 pt-1">
      <PlaceMark place={place} size={22} />
      <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-ink">{name}</span>
    </div>
    <div className="px-0.5 pt-1"><RenameRow current={computerName(place)} save={(next) => editLocal(place.id, { name: next })} onSaved={onClose} /></div>
    <p className="px-2 pt-1 text-[12px] text-ink-secondary">{t("placeLook.title")}</p>
    <div className="px-2 pb-1.5 pt-0.5" data-rail-local-color>
      <SwatchRadios value={(pending === undefined ? swatch : pending) ?? "slate"} onChange={choose} label={t("placeLook.aria", { name })} offset="menu" none />
    </div>
    {failed && <p role="alert" className="px-2 pb-1 text-[12px] text-danger">{t("placeLook.failed")}</p>}
    {place.together !== undefined && <TogetherRow on={place.together} />}
    <RemoveLocalRow place={place} onRemoved={onClose} />
  </div>;
}

/** Every place, searchable: ⋯ once there are more than RAIL_SHOWN. */
function MorePlaces({ places, canPair, below = false, onOpen, onMenu, onClose }: { places: RailPlace[]; canPair: boolean; below?: boolean; onOpen: (place: RailPlace) => void; onMenu: (at: MenuAt) => void; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const found = matchingPlaces(places, query);
  const search = t(places.some((place) => place.profile) ? "rail.searchAny" : "rail.search");
  return <div role="dialog" aria-label={search} data-rail-more className={cn("absolute z-50 w-64", below ? "end-0 top-full mt-1" : "bottom-0 left-full ml-2", MENU_SHEET)}
    onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}>
    <label className="flex h-8 items-center gap-2 rounded-md bg-ink/[0.05] px-2">
      <Search size={14} aria-hidden="true" className="shrink-0 text-ink-secondary" />
      <input autoFocus value={query} onChange={(event) => setQuery(event.target.value)} placeholder={search} aria-label={search}
        onKeyDown={(event) => {
          if (imeComposing(event.nativeEvent)) { event.stopPropagation(); return; }
          if (event.key === "Enter" && found[0] && placeActs(found[0], canPair)) { onOpen(found[0]); onClose(); }
        }}
        className="w-full bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-tertiary" />
    </label>
    <ul className="max-h-72 overflow-y-auto">
      {found.map((place, at) => <li key={place.id}>
        {startsGroup(found, at) && <div data-rail-group className="mt-1 truncate border-t border-hairline/50 px-2 pt-1.5 text-[12px] text-ink-tertiary">{place.kind === "account" ? "" : place.email ?? ""}</div>}
        <button type="button" disabled={!placeActs(place, canPair)} aria-current={place.active ? "page" : undefined} onClick={() => { onOpen(place); onClose(); }}
          aria-label={cloudTile(place) ? t("rail.cloudLabel", { label: rowText(place) }) : undefined}
          onContextMenu={menuOpener(place, (menu) => { onClose(); onMenu(menu); })} className={cn(MENU_ROW, "h-9")}>
          <span className="relative shrink-0"><PlaceMark place={place} size={22} /><KindBadge place={place} /></span>
          <span className="min-w-0 flex-1 truncate">{rowText(place)}</span>
        </button>
      </li>)}
    </ul>
    {found.length === 0 && <p className="px-2 py-1.5 text-[12px] text-ink-tertiary">{t("rail.noMatch")}</p>}
  </div>;
}

/** The place on screen as the rail should mark it: the one just clicked, from that very click, if there is one. */
export const markingClicked = (places: RailPlace[], clicked: string | null): RailPlace[] => (clicked === null ? places
  : places.map(({ active: _active, ...place }) => (place.id === clicked ? { ...place, active: true as const } : place)));

type PlaceClick = { id: string; from: string | null; openNow: boolean };

/** `chrome`: the window's own rail (ChromeRail), drawn whatever the window's width, whose sheets ask main for the whole
 * window while open. Without it, a rail drawn on a page from a list main gave that page: wide windows only. */
export function PlacesRail({ chrome = false }: { chrome?: boolean }) {
  const state = usePlaces();
  const calm = !useAdvancedMode();
  const { capabilities } = useDesktopCapabilities();
  const besideFramed = useBesideFramed();
  const [more, setMore] = useState(false);
  const [adding, setAdding] = useState(false);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ place: RailPlace; top: number; left?: number } | null>(null);
  const railTabs = useRailTabs(), strip = chrome ? railTabs : null;
  // While a sheet is open the view covers the window: the tabs stay where they were, from the moment main widened it.
  const [viewHeight, setViewHeight] = useState(viewPoints);
  useEffect(() => { const measure = () => setViewHeight(viewPoints()); window.addEventListener("resize", measure); return () => window.removeEventListener("resize", measure); }, []);
  const [accounts, setAccounts] = useState<{ adding: string | null; note: string | null } | null>(null);
  const [footMenu, setFootMenu] = useState(false);
  const [homeAsk, setHomeAsk] = useState<RailPlace | null>(null);
  const moreRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // The place last clicked and the one on screen when it was, from the click until main is done with it: another click
  // replaces it at once, whether it goes elsewhere or back to the place on screen.
  const [clicked, setClicked] = useState<PlaceClick | null>(null);
  const lastClick = useRef<PlaceClick | null>(null);
  const clicks = useRef(0);
  const click = (next: PlaceClick | null) => { lastClick.current = next; setClicked(next); };
  // The place last asked for, until main lists it on screen: the one still marked meanwhile can be clicked to stay.
  const asked = useRef<string | null>(null);
  useEffect(() => { if (asked.current && state.places.find((place) => place.id === asked.current)?.active) asked.current = null; }, [state.places]);
  const navRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!more && !menu) return;
    const away = (event: MouseEvent) => {
      if (!moreRef.current?.contains(event.target as Node)) setMore(false);
      if (!menuRef.current?.contains(event.target as Node)) setMenu(null);
    };
    window.addEventListener("mousedown", away);
    return () => window.removeEventListener("mousedown", away);
  }, [more, menu]);
  const going = clicked && clicked.id !== clicked.from ? state.places.find((place) => place.id === clicked.id) ?? null : null;
  const veil = chrome && going?.settling === undefined ? going : null;
  // The place being opened: by this rail's own click while one is under way (none when it went back to the place on
  // screen), else by a switch main started elsewhere (the menu bar's Server list).
  const openingId = clicked ? going?.id ?? null : state.switching?.id ?? null;
  const covering = more || adding || connecting !== null || menu !== null || accounts !== null || veil !== null || footMenu || homeAsk !== null;
  useEffect(() => { if (chrome) void window.ogb?.rail?.expand?.(covering)?.catch(() => {}); }, [chrome, covering]);
  if (!state.places.length) return null;
  const bridge = window.ogb?.workspaces;
  const open = (place: RailPlace) => {
    if (!place.opens) { if (place.pairs) setConnecting(place.name); return; }
    const openNow = place.settling !== undefined;
    const previous = lastClick.current;
    if (previous?.id === place.id && (!openNow || previous.openNow)) return;
    const onScreen = state.places.find((entry) => entry.active)?.id ?? null;
    if (place.id === onScreen && (asked.current === null || asked.current === place.id)) return;
    asked.current = place.id;
    const mine = ++clicks.current;
    click({ id: place.id, from: onScreen, openNow });
    const done = () => { if (mine === clicks.current) click(null); };
    track("rail_place_opened", { kind: place.kind });
    void Promise.resolve(bridge?.open?.(place.id)).then((said) => {
      done();
      if (!said) return;
      if (said.outcome === "sign-in") setAccounts({ adding: said.email ?? place.email ?? "", note: null });
      else { const note = switchNote(said); if (note) setAccounts({ adding: null, note }); }
    }, done);
  };
  const framed = windowFramed(capabilities), draggable = capabilities.windowChrome !== "native";
  // In a framed window the rail is part of the frame: the window's own rail runs the full height, its top in the frame's
  // top bar (the traffic lights' place), so its places start under that bar. With the frame turned off, or beside a page
  // that doesn't draw it (an older release), they start under the traffic lights on macOS.
  const lights = capabilities.windowChrome === "mac-inset" ? "h-[52px]" : "h-3";
  const above = !framed ? lights : !chrome ? "h-[9px]" : besideFramed ? "h-[37px]" : lights;
  // SAFETY: Electron's -webkit-app-region is not in React's CSSProperties type; the renderer accepts it as an inline style.
  const drag = draggable ? ({ WebkitAppRegion: "drag" } as CSSProperties) : undefined;
  const noDrag = draggable ? ({ WebkitAppRegion: "no-drag" } as CSSProperties) : undefined;
  const places = markingClicked(state.places, clicked?.id ?? null);
  const shown = shownPlaces(places);
  const canPair = state.add.link || state.add.address, canAdd = state.add.cloud || canPair || state.add.organization === true || state.add.account === true || state.add.local === true;
  const addLabel = t(state.add.local ? "rail.addAny" : "rail.add");
  // The menu opens next to the tile or row it was asked from (measured now, while that row is there), within the rail.
  const openMenu = ({ place, from }: MenuAt) => {
    const nav = navRef.current;
    if (strip) setMenu({ place, top: strip.height + 4, left: strip.x + (nav ? Math.max(0, topWithin(from, nav, true)) : 0) });
    else setMenu({ place, top: nav ? Math.max(8, Math.min(topWithin(from, nav) - 6, nav.clientHeight - 200)) : 8 });
  };
  // The window's own rail paints nothing behind it: the page beside paints its frame colour there, or its sidebar's while
  // it draws no frame (electron/preload.cjs), so the rail and that page are one surface whatever look either wears.
  const surface = chrome ? (besideFramed ? "[--rail-surface:var(--color-frame)]" : "[--rail-surface:var(--color-panel)]")
    : framed ? "bg-frame [--rail-surface:var(--color-frame)]" : "bg-panel [--rail-surface:var(--color-panel)]";
  const sheets = <>
    {/* The list is read again while it is open: the menu shows the place as main lists it now. */}
    {menu && <div ref={menuRef} style={noDrag}>
      <PlaceMenu key={menu.place.id} place={state.places.find((entry) => entry.id === menu.place.id) ?? menu.place} top={menu.top} left={menu.left} onClose={() => setMenu(null)}
        onMakeHome={(place) => { setMenu(null); setHomeAsk(place); }} />
    </div>}
    <MakeHomeConfirm id={homeAsk?.id ?? null} name={homeAsk?.name ?? ""} open={homeAsk !== null} onCancel={() => setHomeAsk(null)} onStarted={() => setHomeAsk(null)} />
    {adding && <PlaceAddSheet choices={state.add} places={state.places} onClose={() => setAdding(false)} onAccount={() => { setAdding(false); setAccounts({ adding: "", note: null }); }} />}
    {accounts && <AccountsSheet adding={accounts.adding} note={accounts.note} onClose={() => setAccounts(null)} />}
    {connecting !== null && <PlaceAddSheet choices={state.add} connect={{ name: connecting }} onClose={() => setConnecting(null)} />}
  </>;
  const opening = veil && (veil.restoring ? t("rail.restoring") : state.switching?.id === veil.id && state.switching.waking ? t("homeScreen.waking") : t("homeScreen.openingNamed", { name: veil.kind === "computer" ? computerName(veil) : veil.name }));
  const moreLabel = t("rail.more", { count: state.places.length });
  const addPlace = () => { track("rail_add", { step: "opened" }); setAdding(true); };
  if (strip) {
    const spread = viewHeight > strip.height + 1;
    return <nav ref={navRef} aria-label={t("rail.label")} data-places-rail data-rail-tabs data-look="rail" style={{ ...drag, height: strip.height, width: strip.width, left: spread ? strip.x : 0 }}
      className="fixed top-0 flex items-center [--rail-surface:var(--color-frame)]">
      {places.length > 1 && <PlaceTabs places={shown} pending={openingId} label={t("rail.label")} width={strip.width} style={noDrag}
        acts={(place) => placeActs(place, canPair)} divides={(at) => startsGroup(shown, at)} tabLabel={tileLabel} tabTitle={placeLabel}
        onOpen={open} onMenu={(place) => menuOpener(place, openMenu)}
        end={<div ref={moreRef} className="relative flex shrink-0 items-center gap-1">
          {state.places.length > RAIL_SHOWN && <button type="button" aria-label={moreLabel} title={moreLabel} aria-haspopup="dialog" aria-expanded={more} data-rail-more-button
            onClick={() => setMore(!more)} className={PLACE_TAB_BUTTON}><MoreHorizontal size={15} aria-hidden="true" /></button>}
          {more && <MorePlaces places={places} canPair={canPair} below onOpen={open} onMenu={openMenu} onClose={() => setMore(false)} />}
          {canAdd && <button type="button" aria-label={addLabel} title={addLabel} aria-haspopup="dialog" data-rail-add onClick={addPlace} className={PLACE_TAB_BUTTON}>
            <Plus size={15} aria-hidden="true" />
          </button>}
        </div>} />}
      {sheets}
      {veil && <div role="status" data-rail-veil className="fixed bottom-0 z-40 flex flex-col items-center justify-center gap-3 bg-panel text-[13px] text-ink-secondary" style={{ top: strip.height, left: 0, right: 0 }}>
        <PlaceMark place={veil} size={40} />
        <span>{opening}</span>
      </div>}
    </nav>;
  }
  return <nav ref={navRef} aria-label={t("rail.label")} data-places-rail data-look="rail" style={drag}
    className={cn("relative w-9 shrink-0 flex-col items-center", chrome ? "flex h-full" : "hidden md:flex", surface,
      !framed && cn("border-r", calm ? "border-r-[0.5px] border-edge" : "border-hairline/50"))}>
    <div aria-hidden="true" className={cn(above, "shrink-0")} />
    {/* As wide as the rail, so nothing round a tile is cut off at the sides: a list that scrolls clips its overflow. */}
    <ul className="flex min-h-0 w-full flex-col items-center gap-2 overflow-y-auto py-1" style={noDrag}>
      {shown.map((place, at) => <li key={place.id} className="flex flex-col items-center gap-2">
        {startsGroup(shown, at) && <span role="separator" data-rail-divider className="h-px w-4 bg-hairline" />}
        <PlaceTile place={place} canPair={canPair} pending={place.id === openingId} onOpen={open} onMenu={openMenu} />
      </li>)}
    </ul>
    <div className="relative mt-2 flex flex-col items-center gap-2 pb-3" style={noDrag} ref={moreRef}>
      {state.places.length > RAIL_SHOWN && <button type="button" aria-label={moreLabel} title={moreLabel}
        aria-haspopup="dialog" aria-expanded={more} data-rail-more-button onClick={() => setMore(!more)}
        className="grid size-6 place-items-center rounded-[8px] text-ink-secondary hover:bg-ink/[0.06] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus aria-expanded:bg-ink/[0.06]">
        <MoreHorizontal size={13} aria-hidden="true" />
      </button>}
      {more && <MorePlaces places={places} canPair={canPair} onOpen={open} onMenu={openMenu} onClose={() => setMore(false)} />}
      {canAdd && <button type="button" aria-label={addLabel} title={addLabel} aria-haspopup="dialog" data-rail-add onClick={addPlace}
        className="grid size-6 place-items-center rounded-[8px] border border-dashed border-ink/25 text-ink-secondary hover:border-ink/40 hover:bg-ink/[0.04] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">
        <Plus size={13} aria-hidden="true" />
      </button>}
    </div>
    {chrome && <div data-rail-foot className="mt-auto flex flex-col items-center pb-3 pt-2" style={noDrag}>
      <RailFoot onMenu={setFootMenu} thisComputer={!openingId && state.places.some((place) => place.active && place.kind === "computer")} />
    </div>}
    {sheets}
    {veil && <div role="status" data-rail-veil style={drag} className="absolute inset-y-0 left-full z-40 flex w-[calc(100vw-2.25rem)] flex-col items-center justify-center gap-3 bg-panel text-[13px] text-ink-secondary">
      <PlaceMark place={veil} size={40} />
      <span>{opening}</span>
    </div>}
  </nav>;
}
