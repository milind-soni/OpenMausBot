// The sidebar's list of every place of the person's own (src/lib/place-list.ts), around the list this page already
// draws for its own bots: this computer's header above it (PlaceListTop), and each other place's bots under a header of
// their own after it (PlaceGroups). The avatars-only sidebar has no headers: a thin line stands between places.
import type { ComponentType, Dispatch } from "react";
import { Plus } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { layPlaceGroup } from "@/lib/one-list";
import { madeHere, makePlaceBot } from "@/lib/place-chat";
import { forgetPlaceFilter, listedPlaces, placeHealth, placeName, type PlaceHealthLine } from "@/lib/place-list";
import type { PlacedBot } from "@/lib/place-rows";
import { newBotInOtherPlace, newBotOnOwnPlace, openOwnPlace, usePlacesTogetherPart, type OwnPlace, type PlacesTogetherState } from "@/lib/places-together";
import { ipcErrorText } from "@/lib/cloud-send";
import { askServerSetup } from "@/lib/server-setup-request";
import type { Action, Bot } from "@/state/store";
import { PlaceGroupHeader } from "./PlaceGroupHeader";
import type { BotRowProps } from "./Sidebar";
import { SidebarFold } from "./SidebarFold";
import { SidebarSectionHeader } from "./SidebarSectionHeader";
import { SidebarRailSeparator } from "./SidebarSimpleRail";

interface ListedPlace {
  own: OwnPlace;
  name: string;
  health: PlaceHealthLine;
  /** Its rows, as the search left them: empty for this page's own place, whose bots the sidebar holds itself. */
  bots: PlacedBot[];
  count: number;
}

export interface PlaceList {
  places: ListedPlace[];
  here: ListedPlace;
  /** Each place has a header: there is room for one. */
  grouped: boolean;
  /** This page's own bots are drawn. */
  ownShown: boolean;
  searching: boolean;
  icons: boolean;
  /** Main took the window's rail away because this list holds every place it had: the place switcher goes with it. */
  coversRail: boolean;
  /** This page's own MausBot is drawn where it is with one place: there are no headers. */
  chiefAsBefore: boolean;
  collapsed(id: string): boolean;
  toggle?(id: string): void;
}

const groupId = (key: string) => `place:${key}`;
const departmentId = (key: string, department: string) => `${groupId(key)}:${department}`;
const openMyCloud = () => window.ogb?.cloudSendPage?.openMyCloud;
const railAside = (state: PlacesTogetherState | null): boolean => state?.railAside === true;

/** The list of places for this page, or null while the sidebar lists its own place alone: main lists fewer than two.
 * `placed`: every other place's rows, search applied; `ownCount`: this page's own bots that the sidebar shows. */
export function usePlaceList(placed: readonly PlacedBot[], ownCount: number, query: string, icons: boolean,
  sections: { interactive: boolean; collapsed(id: string): boolean; toggle(id: string): void }): PlaceList | null {
  const listed = usePlacesTogetherPart(listedPlaces), coversRail = usePlacesTogetherPart(railAside);
  forgetPlaceFilter();
  if (!listed.length) return null;
  const searching = Boolean(query), now = Date.now();
  const places = listed.map((own): ListedPlace => {
    const bots = own.here ? [] : placed.filter((bot) => bot.placedFrom.place.key === own.key);
    return { own, name: placeName(own), health: placeHealth(own, now), bots, count: own.here ? ownCount : bots.length };
  });
  const here = places.find((place) => place.own.here)!;
  return { places, here, grouped: !icons, searching, icons, coversRail,
    ownShown: searching ? ownCount > 0 : icons || !sections.collapsed(groupId(here.own.key)),
    chiefAsBefore: icons,
    collapsed: (id) => !icons && sections.collapsed(id), toggle: sections.interactive ? sections.toggle : undefined };
}

/** Every header the places draw that can be folded: each place's own, and the departments of the others. */
export const placeFoldIds = (list: PlaceList | null): string[] => (list?.places ?? []).flatMap(({ own, bots }) => [groupId(own.key),
  ...(own.here ? [] : layPlaceGroup(bots, own.sections, (bot) => bot.placedFrom.chief === true).departments.map(({ name }) => departmentId(own.key, name)))]);

/** What a place's health line does when chosen. */
function act(place: ListedPlace, dispatch: Dispatch<Action>): (() => void) | undefined {
  if (place.health.act === "devices") return () => dispatch({ type: "toggleAppSettings", open: true, section: "devices" });
  if (place.health.act !== "open") return undefined;
  if (place.own.kind !== "my-cloud") return () => openOwnPlace(place.own.key);
  const open = openMyCloud();
  return open ? () => { void open().catch(() => {}); } : undefined;
}

/** A new bot on a server of the person's own: made there and opened here, or the window goes there; the person is told
 * when neither happened. */
function makeOn(place: ListedPlace, dispatch: Dispatch<Action>) {
  const failed = (cause?: unknown, words: "livesOn.failed" | "places.newBotFailed" = "livesOn.failed") => dispatch({ type: "error", message: (cause === undefined ? null : ipcErrorText(cause)) ?? t(words, { place: place.name }) });
  void newBotOnOwnPlace(place.own.key).then((opened) => {
    const here = madeHere(opened);
    if (here) return makePlaceBot(here, place.name, dispatch).catch((cause: unknown) => failed(cause, "places.newBotFailed"));
    if (!opened) failed();
  }, failed);
}

function header(list: PlaceList, place: ListedPlace, simple: boolean, dispatch: Dispatch<Action>, first: boolean) {
  const id = groupId(place.own.key), { own } = place;
  const makes = own.here || (own.newBot && (own.state === "ready" || (own.kind === "my-cloud" && own.state !== "signed-out" && own.state !== "offline")));
  return <PlaceGroupHeader place={own.key} name={place.name} health={place.health} count={place.count} simple={simple} first={first}
    collapsed={list.collapsed(id)} onToggle={list.toggle && !list.searching ? () => list.toggle!(id) : undefined} onAct={act(place, dispatch)}
    onNewBot={!makes || list.searching ? undefined : own.here ? () => dispatch({ type: "newBot" }) : own.kind === "my-cloud" ? newBotInOtherPlace : () => makeOn(place, dispatch)} />;
}

export function PlaceListTop({ list, simple, dispatch }: { list: PlaceList; simple: boolean; dispatch: Dispatch<Action> }) {
  const { here } = list;
  const shown = list.grouped && (!list.searching || here.count > 0);
  return <>
    {/* Simple's Everyone row leaves room above this header, and search results start right under the field; Advanced's
      recent chats end in a row, so there it keeps the space every other place's header has. */}
    {shown && <div data-place-group={here.own.key} className="flex flex-col">{header(list, here, simple, dispatch, simple || list.searching)}</div>}
  </>;
}

/** After this page's own list: each other place's bots, and the way to add a place. `row` and `Item`: the sidebar's own
 * row, so a bot of another place is drawn exactly as one of this place. */
export function PlaceGroups({ list, simple, dispatch, row, Item }: { list: PlaceList; simple: boolean; dispatch: Dispatch<Action>; row: (bot: Bot) => BotRowProps; Item: ComponentType<BotRowProps> }) {
  // Another place's rows keep their place: nothing here is dragged, and nothing is dropped on them.
  const draw = (bot: Bot) => { const { botDrag: _drag, botDrop: _drop, botDragging: _dragging, ...props } = row(bot); return <Item key={bot.id} {...props} />; };
  const others = list.places.filter((place) => !place.own.here && (!list.searching || place.bots.length > 0));
  return <>
    {others.map((place) => {
      const { own } = place, id = groupId(own.key), folded = list.grouped && list.collapsed(id);
      const { loose, departments } = layPlaceGroup(place.bots, own.sections, (bot) => bot.placedFrom.chief === true);
      return <div key={own.key} data-place-group={own.key} data-place-dimmed={place.health.dim || undefined} className="flex flex-col gap-0.5">
        {list.icons ? <SidebarRailSeparator /> : header(list, place, simple, dispatch, false)}
        <SidebarFold open={!folded} className={cn("flex flex-col gap-1", place.health.dim && "opacity-60")}>
          {loose.map(draw)}
          {departments.map((department) => {
            const foldId = departmentId(own.key, department.name), shut = !list.icons && list.collapsed(foldId);
            return <div key={department.name} data-place-department={department.name} className="flex flex-col gap-1">
              {!list.icons && <SidebarSectionHeader name={department.name} department line={simple} reserveMenu={simple} collapsed={shut} reorderable={false} dragging={false}
                onToggle={list.toggle ? () => list.toggle!(foldId) : undefined} />}
              <SidebarFold open={!shut}>{department.bots.map(draw)}</SidebarFold>
            </div>;
          })}
          {place.bots.length === 0 && !list.icons && own.state === "ready" && <p className="px-2.5 py-1.5 text-[12px] leading-4 text-ink-tertiary">{t("places.empty")}</p>}
        </SidebarFold>
      </div>;
    })}
    {!list.searching && !list.icons && <button type="button" data-place-add="" onClick={() => { askServerSetup(); dispatch({ type: "toggleAppSettings", open: true, section: "devices" }); }}
      className="mx-2 mt-2 flex items-center gap-1.5 self-start rounded-md px-2 py-1.5 text-[12px] leading-4 text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus">
      <Plus size={13} aria-hidden="true" /> {t("places.add")}
    </button>}
  </>;
}
