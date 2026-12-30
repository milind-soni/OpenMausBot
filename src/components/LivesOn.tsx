// Where a bot lives, once the person has more than one place: the ＋ menu's New bot says where it makes the bot, and New
// bot on… makes it in another place; a bot's panel says where it lives, with the moves that exist today under Change.
// With one place, none of it shows.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Bot as BotIcon, Check, ChevronLeft, ChevronRight, Cloud, Laptop, Loader2, Monitor, Server } from "lucide-react";
import { cn } from "@/lib/cn";
import { ipcErrorText, MY_CLOUD_TEAM } from "@/lib/cloud-send";
import { t } from "@/lib/i18n";
import { botMoves, homeOf, livingPlaces, unreachable, type LivingPlace, type LivingPlaceKind, type PageOf } from "@/lib/lives-on";
import { targetDetail, targetKind, targetLine } from "@/lib/place-move";
import { aiLabel, newBotDifference, newBotInOtherPlace, readNewBotChoice, usePlacesTogether, type NewBotChoice } from "@/lib/places-together";
import { madeHere, makePlaceBot } from "@/lib/place-chat";
import { isPlacedBot } from "@/lib/place-rows";
import type { SavedServer, SavedServerStatus as ServerStatus } from "@/lib/saved-servers";
import type { Bot, InstanceInfo } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { engineReady, providerName } from "./EngineLibrary";
import { MakeHomeConfirm } from "./MakeHomeLine";
import { MENU_HEADING, MENU_ITEM_SEPARATOR, MENU_SHEET, SIMPLE_MENU_META } from "./menu-recipe";
import { useMoveToMyCloud } from "./MoveToMyCloud";
import { useMoveToPlace } from "./MoveToPlace";
import { ShortcutHint } from "./ShortcutHint";
import { navigateThreadMenu } from "./BotProjects";

const ogb = () => (typeof window === "undefined" || window.ogb?.remoteClient?.active ? undefined : window.ogb);

/** This page's place: My Cloud's own page (main says so for the two places together), this computer's (under a
 * workspace's own name), or none on any other place's page. */
async function readPage(): Promise<PageOf> {
  const workspaces = ogb()?.workspaces;
  if (!workspaces) return null;
  const place = await workspaces.state().catch(() => null);
  if (place?.local) return { kind: "computer", name: place.profile ? place.profileName ?? null : null };
  return null;
}

// Kept for the page's life, so a menu or panel opened again draws its places at once instead of a moment later.
let knownPage: PageOf = null, knownSaved: SavedServer[] | null = null, knownStatus: ServerStatus[] = [];

/** The person's places as this page can tell them. `live`: a menu is open, so how each saved server is doing is asked
 * now (main starts checking on the first ask) and followed while it stays open. */
export function useLivingPlaces({ live = false }: { live?: boolean } = {}): LivingPlace[] {
  const together = usePlacesTogether();
  const [page, setPage] = useState<PageOf>(knownPage);
  const [saved, setSaved] = useState<SavedServer[] | null>(knownSaved);
  const [status, setStatus] = useState<ServerStatus[]>(knownStatus);
  useEffect(() => {
    let alive = true;
    const environments = ogb()?.environments;
    const read = () => {
      void readPage().then((next) => { knownPage = next; if (alive) setPage(next); });
      void environments?.state().then((next) => { knownSaved = next.environments; if (alive) setSaved(next.environments); }, () => {});
    };
    read();
    const off = ogb()?.workspaces?.onChanged?.(read);
    window.addEventListener("focus", read);
    return () => { alive = false; off?.(); window.removeEventListener("focus", read); };
  }, []);
  useEffect(() => {
    const environments = ogb()?.environments;
    if (!live || !environments?.status) return;
    let alive = true;
    const read = () => void environments.status!().then((rows) => { knownStatus = rows; if (alive) setStatus(rows); }, () => {});
    read();
    const off = environments.onStatus?.(read);
    return () => { alive = false; off?.(); };
  }, [live]);
  const here: PageOf = together?.here === "cloud" ? { kind: "cloud" } : page;
  return livingPlaces({ page: here, saved, status, together });
}

const KIND_ICON: Record<LivingPlaceKind, typeof Laptop> = { "this-computer": Laptop, "my-cloud": Cloud, "own-server": Server, "home-computer": Monitor };

export function PlaceIcon({ place, size = 16, className }: { place: Pick<LivingPlace, "kind">; size?: number; className?: string }) {
  const Icon = KIND_ICON[place.kind];
  return <Icon size={size} aria-hidden="true" className={cn("shrink-0", className)} />;
}

/** A place's name in a list: This computer and My Cloud in their own words, a server or workspace by the person's. */
export const placeTitle = (place: LivingPlace): string => place.name ?? (place.kind === "my-cloud" ? t("cloudSetup.myCloud") : t("rail.thisComputer"));

/** "On this computer" under New bot. */
export const onLine = (place: LivingPlace): string => place.name ? t("livesOn.on.named", { place: place.name })
  : t(place.kind === "my-cloud" ? "livesOn.on.cloud" : "livesOn.on.computer");

/** "Lives on this computer" on the bot. */
export const livesLine = (place: LivingPlace): string => place.name ? t("together.mark.livesOn", { place: place.name })
  : t(place.kind === "my-cloud" ? "together.mark.livesCloud" : "together.mark.livesComputer");

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** Why a place can't be used now, in Settings → Servers' own words for a server. */
export function blockLine(place: LivingPlace): string | null {
  switch (place.block) {
    case undefined: return null;
    case "old": return t("livesOn.old");
    case "offline": return t("livesOn.offline");
    case "checking": return t("servers.state.checking");
    case "reconnecting": return t("servers.state.reconnecting");
    case "cantReach": return t("servers.state.cantReach", { time: clock(place.since ?? Date.now()) });
    case "signedOut": return t("servers.state.signedOut");
    case "insecure": return t("servers.state.insecure");
  }
}

const list = (names: readonly string[]): string => new Intl.ListFormat(undefined, { style: "short", type: "conjunction" }).format(names);
const engineName = (kind: string): string => providerName({ driverKind: kind } as InstanceInfo);

/** An AI a new bot could run on: installed and signed in, never one that only works through free no-login models. The
 * same rule main applies to the other place's AIs. */
export const readyForNewBot = (instance: InstanceInfo): boolean => engineReady(instance) && instance.snapshot.freeFallback !== true;

/** What differs about making a bot in the other of the two places together: it sleeps, no AI is ready there, or which
 * AIs are signed in on one side only. */
export function differenceLine(hereAis: readonly string[], choice: NewBotChoice | null): string | null {
  const differs = newBotDifference(hereAis, choice && { ...choice, ais: choice.ais?.map((ai) => aiLabel(ai.name, ai.kind, engineName)) ?? null });
  if (!differs) return null;
  if (differs.kind === "asleep") return t("sidebar.newBotOn.asleep");
  if (differs.kind === "noAi") return t("sidebar.newBotOn.noAi");
  return [differs.onlyThere.length ? t("sidebar.newBotOn.onlyThere", { ais: list(differs.onlyThere) }) : "",
    differs.onlyHere.length ? t("sidebar.newBotOn.onlyHere", { ais: list(differs.onlyHere) }) : ""].filter(Boolean).join(" ");
}

/** A place's second line in New bot on…: why it can't take one now, what differs there, or what it is. */
function newBotDetail(place: LivingPlace, difference: string | null): string | null {
  const blocked = blockLine(place);
  if (blocked) return blocked;
  if (place.here) return t("livesOn.where");
  if (place.make?.by === "together" && difference) return difference;
  if (place.kind === "my-cloud") return t("livesOn.cloud");
  if (place.kind === "own-server") return t("livesOn.server");
  return null;
}

/** A row in the place menus: icon, title, a 12px line, a check for the place it is about, dimmed while it can't be used. */
export function PlaceRow({ place, title, detail, checked, disabled, busy, onClick, data }: { place: LivingPlace; title: ReactNode; detail?: ReactNode; checked?: boolean; disabled?: boolean; busy?: boolean; onClick: () => void; data: Record<string, string> }) {
  return (
    <button type="button" role={checked === undefined ? "menuitem" : "menuitemradio"} aria-checked={checked} disabled={disabled || busy} aria-busy={busy || undefined} onClick={onClick} {...data}
      className={cn("flex w-full min-w-0 shrink-0 items-start gap-2 rounded-md px-2 py-1.5 text-start focus-visible:outline-none",
        checked ? "bg-menu-active" : "hover:bg-menu-hover focus-visible:bg-menu-hover", disabled && "cursor-default opacity-50 hover:bg-transparent")}>
      {busy ? <Loader2 size={16} aria-hidden="true" className="mt-px shrink-0 animate-spin text-ink-secondary motion-reduce:animate-none" /> : <PlaceIcon place={place} className="mt-px text-ink-secondary" />}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-[14px] leading-[18px] text-ink" dir="auto">{title}</span>
        {detail && <span className="text-[12px] leading-4 text-ink-secondary">{detail}</span>}
      </span>
      {checked && <Check size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-accent" />}
    </button>
  );
}

/** The ＋ menu's New bot. One place: today's one item. More: New bot still makes the bot at once where the person is (its
 * second line says where), and New bot on… lists every place, this one first and checked, the ones that can't take a bot
 * now dimmed with why. Choosing another place makes the bot there: the other of the two places together makes it as
 * before, and a saved place opens and makes it. `onChoosing`: the list takes the menu's place while it is open. */
export function NewBotItems({ itemClass, advanced, onClose, onNewBot, onChoosing }: { itemClass: string; advanced: boolean; onClose(): void; onNewBot(): void; onChoosing(choosing: boolean): void }) {
  const [choosing, setChoosing] = useState(false);
  const places = useLivingPlaces({ live: choosing });
  const opener = useRef<HTMLButtonElement>(null), list = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const dispatch = useStoreDispatch();
  const hereAis = useStoreSelector((state) => state.instances.filter(readyForNewBot).map((instance) => aiLabel(instance.displayName, instance.driverKind, engineName)), (a, b) => a.join("\n") === b.join("\n"));
  const [choice, setChoice] = useState<NewBotChoice | null>(null);
  const joined = places.some((place) => place.make?.by === "together");
  useEffect(() => {
    if (!choosing || !joined) return;
    let alive = true;
    void readNewBotChoice().then((next) => { if (alive) setChoice(next); });
    return () => { alive = false; };
  }, [choosing, joined]);
  useEffect(() => { onChoosing(choosing); }, [choosing, onChoosing]);
  useEffect(() => () => onChoosing(false), [onChoosing]);
  const here = places[0], many = places.length > 1;
  const label = advanced ? t("sidebar.newBot") : t("sidebar.newBotSimple");
  const moved = useRef(false);
  const open = (next: boolean) => { moved.current = true; setChoosing(next); setFailed(null); };
  // Focus follows the level the person moved to: the first place they can pick, or back on New bot on….
  useEffect(() => {
    if (!moved.current) return;
    (choosing ? list.current?.querySelector<HTMLElement>("[data-new-bot-place]:not([disabled])") : opener.current)?.focus();
  }, [choosing]);
  const make = (place: LivingPlace) => {
    const how = place.make;
    if (!how || busy) return;
    if (how.by === "here") { onClose(); onNewBot(); return; }
    if (how.by === "together") { onClose(); newBotInOtherPlace(); return; }
    const there = ogb()?.environments?.newBotThere;
    if (!there) return;
    setBusy(place.key); setFailed(null);
    // The window goes to that place: this page stays only if the switch didn't happen. A server of the one list makes it
    // without the window going anywhere, and it opens here.
    const title = placeTitle(place);
    void there(how.id).then((answer) => {
      const here = madeHere(answer);
      if (!here) return onClose();
      return makePlaceBot(here, title, dispatch).then(onClose, (cause: unknown) => setFailed(ipcErrorText(cause) ?? t("places.newBotFailed", { place: title })));
    }, (cause: unknown) => setFailed(ipcErrorText(cause) ?? t("livesOn.failed", { place: title }))).finally(() => setBusy(null));
  };
  if (choosing && many) return (
    <div ref={list} data-new-bot-places="" className="flex w-[288px] max-w-full flex-col gap-0.5 whitespace-normal"
      onKeyDown={(event) => {
        if (event.key === "Escape" || (event.key === "ArrowLeft" && document.dir !== "rtl")) { event.preventDefault(); event.stopPropagation(); open(false); return; }
        // The menu's own arrow keys would walk the rows this list hides.
        if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) { event.stopPropagation(); navigateThreadMenu(event); }
      }}>
      <button type="button" role="menuitem" data-new-bot-back="" onClick={() => open(false)} className={cn(itemClass, "text-ink-secondary")}>
        <ChevronLeft size={16} aria-hidden="true" className="shrink-0 rtl:-scale-x-100" />
        <span className="flex-1 text-start">{t("livesOn.newBotOnTitle")}</span>
      </button>
      <div role="separator" className={MENU_ITEM_SEPARATOR} />
      {places.map((place) => <PlaceRow key={place.key} place={place} title={placeTitle(place)} checked={place.here} busy={busy === place.key}
        detail={newBotDetail(place, place.make?.by === "together" ? differenceLine(hereAis, choice) : null)} disabled={!place.make}
        data={{ "data-new-bot-place": place.key }} onClick={() => make(place)} />)}
      {failed && <p role="alert" className="px-2 pb-1 text-[12px] leading-4 text-danger">{failed}</p>}
    </div>
  );
  return <>
    <button type="button" role="menuitem" data-new-bot="" className={itemClass} onClick={() => { onClose(); onNewBot(); }}>
      <BotIcon size={16} className="shrink-0 text-ink-secondary" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span>{label}</span>
        {many && here && <span data-new-bot-here={here.key} className={SIMPLE_MENU_META}>{onLine(here)}</span>}
      </span>
      {advanced && <ShortcutHint id="new-bot" />}
    </button>
    {many && <button ref={opener} type="button" role="menuitem" aria-haspopup="menu" data-new-bot-on="" className={itemClass} onClick={() => open(true)}>
      <span className="size-4 shrink-0" aria-hidden="true" />
      <span className="flex-1">{t("livesOn.newBotOn")}</span>
      <ChevronRight size={14} aria-hidden="true" className="shrink-0 text-ink-tertiary rtl:-scale-x-100" />
    </button>}
  </>;
}

/** On the bot: "Lives on this computer · Change", once the person has more than one place. Change holds only the moves
 * that exist today: Move to My Cloud for this bot (its own confirm, as from its menu), and Make … my home for a server,
 * which moves every bot, asked first as everywhere (MakeHomeConfirm). With none, the line has no Change. */
export function LivesOnLine({ bot, align = "center" }: { bot: Bot; align?: "center" | "start" }) {
  const [open, setOpen] = useState(false);
  const places = useLivingPlaces({ live: open });
  const move = useMoveToMyCloud();
  const toPlace = useMoveToPlace();
  const [offers, setOffers] = useState<string[]>([]);
  const ref = useRef<HTMLDivElement>(null);
  const [homeAsk, setHomeAsk] = useState<LivingPlace | null>(null);
  usePopoverDismiss(open, ref, () => setOpen(false));
  useEffect(() => {
    const workspaces = ogb()?.workspaces;
    if (!workspaces?.homeOffers) return;
    let alive = true;
    const read = () => void workspaces.homeOffers!().then((ids) => { if (alive) setOffers(Array.isArray(ids) ? ids : []); }, () => {});
    read();
    const off = workspaces.onChanged?.(read);
    return () => { alive = false; off?.(); };
  }, []);
  if (places.length < 2 || isPlacedBot(bot)) return null;
  const place = homeOf(bot, places, MY_CLOUD_TEAM);
  if (!place) return null;
  const moves = place.here ? botMoves({ places, toCloud: move.can(bot), offers }) : [];
  const state = blockLine(place);
  // A server of the person's own this one bot can move to; the Chief's rows say why it stays.
  const servers = place.here ? toPlace.places(bot) : [];
  return (
    <div ref={ref} data-lives-on={place.key} onKeyDown={(event) => { if (open && event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setOpen(false); } }} className={cn("relative flex max-w-full items-center gap-1.5 text-[13px] leading-[18px] text-ink-secondary", align === "center" ? "justify-center" : "justify-start")}>
      <PlaceIcon place={place} size={13} className="text-ink-tertiary" />
      <span className="min-w-0 truncate" dir="auto">{livesLine(place)}</span>
      {moves.length + servers.length > 0 && <>
        <span aria-hidden="true" className="text-ink-tertiary">·</span>
        <button type="button" data-lives-on-change="" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((value) => !value)}
          className="-mx-1 shrink-0 rounded-[6px] px-1 text-ink-secondary hover:bg-ink/[0.04] hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus aria-expanded:bg-ink/[0.06] aria-expanded:text-ink">{t("livesOn.change")}</button>
      </>}
      {open && <div role="menu" aria-label={t("livesOn.heading", { name: bot.name })} data-lives-on-menu=""
        className={cn("absolute top-full z-40 mt-1.5 w-[300px] max-w-[calc(100vw-32px)] whitespace-normal text-start", align === "center" ? "start-1/2 -translate-x-1/2 rtl:translate-x-1/2" : "start-0", MENU_SHEET)}>
        <div className={MENU_HEADING} dir="auto">{t("livesOn.heading", { name: bot.name })}</div>
        <PlaceRow place={place} title={placeTitle(place)} detail={state ?? t("livesOn.hereLine")} checked data={{ "data-lives-on-row": "here" }} onClick={() => setOpen(false)} />
        {moves.map((entry) => entry.kind === "to-cloud"
          ? <PlaceRow key="to-cloud" place={{ ...place, kind: "my-cloud" }} title={t("cloudSend.botMove.menu")} detail={t("livesOn.moveLine", { name: bot.name })}
            data={{ "data-lives-on-row": "to-cloud" }} onClick={() => { setOpen(false); move.ask(bot); }} />
          : <PlaceRow key={entry.place.key} place={entry.place} title={t("rail.makeHome", { name: placeTitle(entry.place) })} disabled={unreachable(entry.place)}
            detail={blockLine(entry.place) && unreachable(entry.place) ? blockLine(entry.place) : `${t("livesOn.homeLine", { name: bot.name })} ${t("rail.makeHomeDataStays", { name: placeTitle(entry.place) })}`}
            data={{ "data-lives-on-row": `home:${entry.place.key}` }} onClick={() => { setOpen(false); setHomeAsk(entry.place); }} />)}
        {servers.map((target) => <PlaceRow key={`move:${target.key}`} place={{ key: target.key, kind: targetKind(target), name: target.name, here: false, make: null }}
          title={t("placeMove.menu", { place: target.name })} disabled={bot.chiefOfStaff === true || target.state !== "ready"} busy={toPlace.reading === target.key}
          detail={bot.chiefOfStaff ? t("placeMove.chiefStays") : targetLine(target) ?? (target.kind === "home-computer" ? targetDetail(target) : t("placeMove.moveLine", { name: bot.name }))}
          data={{ "data-lives-on-row": `move:${target.key}`, "data-place-move-state": target.state }} onClick={() => { void toPlace.ask(bot, target).then(() => setOpen(false)); }} />)}
      </div>}
      {move.dialog}{toPlace.dialog}
      <MakeHomeConfirm id={homeAsk?.key ?? null} name={homeAsk ? placeTitle(homeAsk) : ""} open={homeAsk !== null} onCancel={() => setHomeAsk(null)} onStarted={() => setHomeAsk(null)} />
    </div>
  );
}
