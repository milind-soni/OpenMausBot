export type { CommandsBetween } from "./place-commands.mjs";

/** Where a bot lives: this computer, or the person's My Cloud. */
export type BotHome = "computer" | "cloud";

/** A place's key in the one list: this computer, My Cloud, or a server of the person's own by `s` and the 8 hex the
 * bot link knows it by (shared/place-ids.ts, electron/own-places.mjs `ownPlaceKey`). Never an address. */
export type OwnPlaceKey = BotHome | `s${string}`;

/** How a place of the person's own is doing. `reconnecting`: it is being reached (an ssh tunnel is connecting, or reads
 * have failed for under two minutes). `signed-out`: this window's sign-in there ended. `outdated`: it is the person's own
 * and answered, but not with a list of bots this app can read. All but `ready` keep the bots it gave last. */
export type OwnPlaceState = "ready" | "asleep" | "waking" | "reconnecting" | "offline" | "signed-out" | "outdated";

/** A row of `places`: as a row of `other`, with `home` its place's key. */
export type OwnPlaceRow = Omit<PlaceBotRow, "home"> & { home: OwnPlaceKey };

/** One place of the person's own, as this computer's page lists it. */
export interface OwnPlace {
  key: OwnPlaceKey;
  kind: "this-computer" | "my-cloud" | "own-server" | "home-computer";
  /** The name the person saved a server under; null for this computer and My Cloud, which the page words itself. */
  name: string | null;
  /** A server's identity; null for this computer and My Cloud. */
  environmentId: string | null;
  state: OwnPlaceState;
  /** Epoch ms it last answered with its bots, kept through restarts for a server; null when it never did. */
  lastSeenAt: number | null;
  /** Its bots, each row's `home` its key. Rows kept from before a restart carry a name, a look and a department only.
   * Empty for the place whose page asked (`here`), which has its own. */
  bots: OwnPlaceRow[];
  sections: string[];
  newBot: boolean;
  /** The place whose page asked. */
  here?: true;
  /** The person's home place, where main knows it: at most one entry. */
  home?: true;
  /** The person turned this place off on its own (`setPlace`): not asked, and no bots. */
  off?: true;
  /** A server: how it works with this computer and with My Cloud. */
  link?: PlaceLink;
}

/** How a server's bots work with the person's other places (electron/bot-link-main.mjs `placeLink`). `link`: this
 * computer's link to it: `linked`, `held` (its SSH tunnel is down), `pairing`, or why it is not linked (`outdated`: its
 * version does not link yet; `refused`; `unreached`; `other-server`: another server answers at its address; and
 * `tunnel-down`, `no-server`); null while it was never asked. `cloud`, once linked: its own link to My Cloud: `linked`,
 * `asleep`, `offline`, `pairing`, or why not (`server-outdated`, `cloud-outdated`, `server-refused`, `cloud-refused`,
 * `unreached`, `cloud-unreached`). */
export interface PlaceLink {
  link: string | null;
  cloud?: string;
}

/** A bot of the other place, as the sidebar draws it. */
export interface PlaceBotRow {
  home: BotHome;
  id: string;
  /** Its address over the link between the two places (`link-<place key>-<id>`): the id of this place's stand-in record
   * for it, and what a room, a Chief or an automation here names it by. Absent while no link of this Cloud and account
   * is on; the row is listed all the same. */
  address?: string;
  threadId: string;
  name: string;
  title?: string;
  color?: string;
  mascotBody?: string;
  mascotFaceColor?: string;
  mascotBodyColor?: string;
  mascotMaterial?: string;
  /** Display-only bounded raster data URL copied by main from the owning place; never the raw attachment path. */
  avatarPicture?: string;
  avatarCrop?: string;
  avatarZoom?: number;
  avatarFocusX?: number;
  avatarFocusY?: number;
  chief?: true;
  waiting?: true;
  working?: true;
  unread?: true;
  /** The start of its newest message while that is words said (at most PREVIEW_MAX characters, Markdown as written):
   * its second line in the one list, as this page's own rows show theirs. Absent for a step, a card or a file. */
  preview?: string;
  /** The title of the conversation it has open there: its second line while no preview came. */
  chat?: string;
  /** The department it is in there, if any: where the one list draws it on the other page. */
  section?: string;
  /** Epoch ms its conversations last moved there (the newest thread's `updatedAt`): Unread's order across places. */
  lastAt?: number;
}

export interface PlacesTogetherState {
  v: 1;
  /** The person has a My Cloud and this computer is a place of its own: the switch is offered. */
  available: boolean;
  on: boolean;
  /** The place whose page asked. */
  here: BotHome;
  /** While the switch is on: the person's home place (My Cloud once their bots moved there), the same on both pages. The
   * one list shows its bots first and the other place's second, whichever page is open. Absent from older apps: this computer. */
  home?: BotHome;
  /** The other place's bots while the switch is on. `state`: how that place is doing: asleep, waking and offline keep the
   * bots it gave last; "signin" is a My Cloud this window has not signed in to yet, which lists none. */
  other: { home: BotHome; state: "ready" | "loading" | "asleep" | "waking" | "offline" | "signin"; bots: PlaceBotRow[];
    /** That place's departments in its own order, while it said them. */
    sections?: string[]; newBot?: boolean } | null;
  /** This computer's page only, while the switch is on: every place of the person's own, this
   * computer first, then My Cloud (the same rows as `other`), then each server that proved it is theirs alone. Absent
   * otherwise, and from older apps: `other` alone stands then. */
  places?: OwnPlace[];
  /** With `places`: the window's rail of places stands aside, since the list holds every place it had. */
  railAside?: true;
  /** While the switch is on: where the person put bots in the one list, kept for their account through restarts and the
   * switch going off. A bot with no entry is where its own place keeps it (home) or in its place's department (other). */
  arranged?: ArrangedBot[];
  /** This computer's page shows the one-time notice that this is on by default: the person never chose, and has not closed it. */
  notice?: true;
  /** With the notice, for a person whose home is My Cloud: this computer's own workspace now starts with the app. */
  profileHome?: true;
  /** This computer's page while the switch is offered: whether the person's Clouds may run commands on this computer now,
   * as lending says it (the notice's second switch). */
  commands?: boolean;
}

/** One bot's place in the one list: its key (`computer:<id>` or `cloud:<id>`), its department ("" for none, or the mark
 * for the place's own department, src/lib/one-list.ts LANDING_SECTION) and the key of the bot drawn just above it in that
 * list (null at its top). */
export interface ArrangedBot {
  key: string;
  section: string;
  after: string | null;
}

/** `window.ogb.placesTogether`: this computer's page and My Cloud's own page. */
export interface PlacesTogetherBridge {
  state(): Promise<PlacesTogetherState>;
  /** Turning it on is this computer's page's alone; main refuses it from My Cloud's page. */
  set(on: boolean, from?: "notice"): Promise<PlacesTogetherState>;
  /** Opens the other place at one of its listed bots. False when main does not list that bot. `place` (this computer's
   * page only): a listed server of the person's own, whose own page opens at that bot. */
  open(botId: string, place?: string): Promise<boolean>;
  /** This computer's page only: gets one of My Cloud's listed bots ready to open in this window (main opens the session
   * this computer's server forwards it with, waking My Cloud first if it sleeps). `ok` false: open it with `open` instead.
   * `key`: a listed server of the person's own instead of My Cloud, whose bot opens the same way. Older apps lack it. */
  openInPlace?(botId: string, fresh?: boolean, key?: string): Promise<{ ok: boolean }>;
  /** This computer's page only: turns one listed place (`cloud` or a server's key) off or back on by itself. Older apps lack it. */
  setPlace?(key: string, on: boolean): Promise<PlacesTogetherState>;
  /** This computer's page only: whether My Cloud is awake now, by the Admin's word (never asking My Cloud). */
  cloudAwake?(): Promise<boolean>;
  onChanged(callback: () => void): () => void;
  /** Keeps where the person moved bots in the one list; what main keeps now. Older apps lack it. */
  arrange?(entries: ArrangedBot[]): Promise<ArrangedBot[]>;
  /** The other place as the ＋ shows it: how it is doing and the AIs ready there (null while it can't be asked). Null with the switch off. */
  newBotChoice(): Promise<NewBotChoice | null>;
  /** Opens the other place, which makes a new bot there by its own rules. False with the switch off, and for a place
   * whose page would not hear it (`other.newBot` false: it runs a version from before this). `{ place }` (a server's key,
   * this computer's page only): nothing opened, as the page makes the bot there itself through this computer's server
   * (`/api/places/<key>/bots`) and opens it in place. */
  newBot(place?: string): Promise<boolean | { place: string }>;
  /** This computer's page only: a listed place as the window's rail has it, for its menu in the list. Older apps lack it. */
  placeOnRail?(place: string): Promise<import("./cloud-rail.mjs").RailPlace | null>;
  /** The other place asked this one to make a new bot. */
  onNewBot(callback: () => void): () => void;
  /** This computer's page drew the notice of the default: from now on it is on. True when it is on now. Older apps lack it. */
  noticeShown?(): Promise<boolean>;
  /** The notice's second switch: whether My Cloud's bots may run commands on this computer. What it is now. */
  setCommands?(on: boolean): Promise<boolean>;
  /** The person closed the notice: it never shows again. */
  noticeDone?(): Promise<void>;
  /** This computer's page only, while every place works together: whether My Cloud and each server that links it may run
   * commands on each other, as the place keeping each says now. Older apps lack it. */
  commandsBetween?(): Promise<import("./place-commands.mjs").CommandsBetween[]>;
  /** One of those turned on or off; every one as it is after. */
  setCommandsBetween?(from: string, to: string, on: boolean): Promise<import("./place-commands.mjs").CommandsBetween[]>;
}

export interface NewBotChoice {
  home: BotHome;
  state: NonNullable<PlacesTogetherState["other"]>["state"];
  /** Each ready AI's name as the person sees it there, and its kind. */
  ais: Array<{ name: string; kind: string }> | null;
}

export const PLACES_TOGETHER_FILE: string;
export const START_QUIET_MS: number;
export function togetherComputer(input: { cloudHome: boolean; ownHome: boolean; frozen?: boolean; profile: string | null; running: string | null }): string | null;
export function readTogether(read: () => unknown, account?: string | null): { choice: boolean | null; kept: Record<string, unknown>; unreadable?: true; foreign?: true; corrupt?: true };
export function togetherPrefFile(file: string, fs?: unknown, now?: () => number): { read(): unknown; write(value: unknown): void; backup(): void };
export const PREVIEW_MAX: number;
export const PREVIEW_LOOK: number;
export function otherHome(asking: "local" | "cloud" | BotHome): BotHome;
/** Main's side of the switch (places-together.mjs), as a test drives it: the deps are its own, loosely typed here. */
export interface PlacesTogether {
  on(): boolean;
  switchOn(): boolean;
  offered(): { on: boolean } | null;
  state(asking: BotHome): PlacesTogetherState;
  set(asking: BotHome, value: boolean, options?: { listOnly?: boolean }): PlacesTogetherState;
  noticeShown(asking: BotHome): boolean;
  noticeDone(asking: BotHome): void;
  setCommands(asking: BotHome, value: boolean): Promise<boolean>;
  commandsChanged(on: boolean): void;
  switchedOff(): boolean;
  chosen(): boolean | null;
  open(asking: BotHome, botId: string, key?: string): boolean;
  openInPlace(asking: BotHome, botId: string, options?: { fresh?: boolean; place?: string }): Promise<{ ok: boolean }>;
  reconcile(): void;
  cloudAwake(asking: BotHome): Promise<boolean>;
  setPlace(asking: BotHome, key: string, value: boolean): PlacesTogetherState;
  commandsBetween(asking: BotHome): Promise<import("./place-commands.mjs").CommandsBetween[]>;
  setCommandsBetween(asking: BotHome, from: string, to: string, value: boolean): Promise<import("./place-commands.mjs").CommandsBetween[]>;
  open(asking: BotHome, botId: string, key?: string): boolean;
  newBot(asking: BotHome, key?: string): boolean | Promise<boolean | { place: string }>;
  newBotInPlace(asking: BotHome, entryId: string): Promise<{ place: string } | null>;
  railCovered(): boolean;
  listsCircle(id: string): boolean;
  placeOnRail(asking: BotHome, key: string): import("./cloud-rail.mjs").RailPlace | null;
  arrange(asking: BotHome, entries: unknown): ArrangedBot[];
  /** Main's own (own-places.mjs), null where it is not wired: `place(key)` is a listed server with its address and saved
   * entry, `row(key, botId)` the row main listed for that bot. Both null for anything main does not list now. */
  ownPlaces(): { on(): boolean; look(): void; again(): Promise<void>; settled(): Promise<unknown>; knows(key: string): boolean;
    place(key: string): { id: string; origin: string; name: string; environmentId: string; state: OwnPlaceState } | null;
    row(key: string, botId: string): OwnPlaceRow | null } | null;
  close(): void;
}
export function createPlacesTogether(deps: Record<string, unknown>): PlacesTogether;
export function installPlacesTogether(options: { ipcMain: { handle(channel: string, handler: (event: unknown, ...args: unknown[]) => unknown): void }; asking(event: unknown): "local" | "cloud" | null; together: PlacesTogether; rail?(event: unknown): boolean }): PlacesTogether;
