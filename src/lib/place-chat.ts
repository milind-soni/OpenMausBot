// A My Cloud bot opened in place: clicking its row in the one list shows its conversation here, in this window, with
// the sidebar and everything else as they were. This page still talks only to its own server: the bot is this page's
// as `cloud:<id>` (shared/place-ids.ts), and this computer's server forwards what is asked of it to My Cloud
// (server/places/place-proxy.ts) with the session main opened there for it (electron/place-chat-main.mjs).
//
// A bot on a server of the person's own opens the same way, as `s<8 hex>:<id>`: everything below takes the place's
// key, and without one means My Cloud. A server never sleeps, so nothing about waking applies to it.
//
// The bot is in the page's store only while it is the one open: it comes in when its row is chosen, and goes when
// another bot or page is chosen (PlaceChatKeeper). Its live turns come on a stream of their own, cut to that bot, and
// feed the store exactly as this page's own stream does.
//
// A My Cloud that can't do this (an app from before it, a sign-in that fails, a route it lacks) opens as before: main
// moves the window to My Cloud's own page at that bot. Nothing is half-shown.
import type { Dispatch } from "react";
import { CLOUD_PLACE, isPlaceId, isPlaceKey, ownId, placeBotsPath, placeEventsPath, placeId, placeKeyOf, type PlaceKey } from "../../shared/place-ids";
import type { ServerFrame } from "../../shared/wire";
import { LIVE_EVENTS_STALE_MS, placeFrame } from "./live-events";
import { t } from "./i18n";
import { openOtherPlaceBot, ownServerName } from "./places-together";
import { api } from "@/state/api";
import { forgetSilence } from "@/state/turn-status";
import type { Action, Bot } from "@/state/store";

export { isPlaceId };

/** How many of its newest messages the conversation opens with, as switching to one of this page's own conversations. */
const OPEN_MESSAGES = 80;
export const PLACE_EVENTS_PATH = placeEventsPath(CLOUD_PLACE);
const RETRY_MS = [1_000, 2_000, 5_000, 15_000];
/** A stream that never opened after this many tries: the conversation can't be kept live here, so it opens there. */
const FIRST_TRIES = 3;

const bridge = () => (typeof window === "undefined" || window.ogb?.remoteClient?.active ? undefined : window.ogb?.placesTogether);

/** The bots a fresh read of this page's own server keeps: the one My Cloud bot open in place is not its server's to list. */
export function keptPlaceBots<T extends { id: string }>(bots: readonly T[]): T[] {
  return bots.filter((bot) => isPlaceId(bot.id));
}

/** My Cloud's bot as this page holds it. Never this page's Chief (there is one per place), and nothing of it notifies here. */
export function placeBot(bot: Bot): Bot {
  return { ...bot, chiefOfStaff: false, notifications: false, messages: bot.messages ?? [] } as Bot;
}

/** What the person last chose in this page (PlaceChatKeeper keeps it): a click that is overtaken by another choice lands nowhere. */
let chosen: string | null = null;
let clicks = 0;
let live: { key: string; stop: () => void } | null = null;
/** When the open bot's stream last brought anything, its server's pings included; never, while it is closed. */
let heardAt = -Infinity;

/** Whether the open bot's stream is known to be up. A connection can die without closing, so only what arrives says so. */
export const placeStreamLive = (now: number): boolean => now - heardAt < LIVE_EVENTS_STALE_MS;

export function noteChosen(id: string | null): void {
  chosen = id;
}

/** Opens the bot `id` (its id in its own place) of `place` here: My Cloud, or a server of the person's own by its key.
 * `dispatch` is this page's store. Falls back to opening that place's own page at it whenever it can't open here. */
export async function openPlaceBot(id: string, dispatch: Dispatch<Action>, place: PlaceKey = CLOUD_PLACE): Promise<"here" | "there" | "overtaken"> {
  const mine = ++clicks, before = chosen, key = placeId(id, place);
  const overtaken = () => mine !== clicks || chosen !== before;
  const there = () => { openOtherPlaceBot(id, place); return "there" as const; };
  const page = bridge();
  if (!page?.openInPlace) return there();
  const ready = (fresh: boolean) => (place === CLOUD_PLACE ? (fresh ? page.openInPlace!(id, true) : page.openInPlace!(id)) : page.openInPlace!(id, fresh, place));
  let opened: { ok: boolean } | null = null;
  try { opened = await ready(false); } catch { opened = null; }
  if (overtaken()) return "overtaken";
  if (!opened?.ok) return there();
  let bot: Bot | null = null;
  const read = async () => {
    const answer = await api<{ bot: Bot }>(`/api/bots/${encodeURIComponent(key)}?messages=${OPEN_MESSAGES}`);
    if (!answer?.bot || answer.bot.id !== key) throw new Error("not this bot");
    return answer.bot;
  };
  try { bot = await read(); } catch (error) {
    // The session was signed out at My Cloud, or this computer's server restarted without it: main opens a new one, once.
    const code = (error as { body?: { code?: unknown } }).body?.code;
    if (!overtaken() && (code === "place_signin" || code === "place_closed")) {
      try { if ((await ready(true))?.ok && !overtaken()) bot = await read(); } catch { bot = null; }
    }
  }
  if (overtaken()) return "overtaken";
  if (!bot) return there();
  dispatch({ type: "botPatched", bot: placeBot(bot) });
  dispatch({ type: "select", id: key });
  chosen = key;
  keepLive(key, () => there());
  return "here";
}

/** The servers a new bot is being made on now: a second click waits for the first. */
const making = new Set<PlaceKey>();

/** Main's answer to a new bot asked of a server: the key of the place this page makes it on itself, or null when main
 * opened that server's own page for it (or nothing). */
export function madeHere(answer: unknown): PlaceKey | null {
  const place = answer !== null && typeof answer === "object" ? (answer as { place?: unknown }).place : null;
  return isPlaceKey(place) && place !== CLOUD_PLACE ? place : null;
}

/** A new bot on a server of the person's own, made there with that server's own defaults through this computer's server
 * (main readied the session for it), then opened here. Nothing of this computer's New bot defaults is sent. Throws when
 * the server did not make it; once it did, it opens here, or on that server's own page when it can't. */
export async function makePlaceBot(place: PlaceKey, name: string, dispatch: Dispatch<Action>): Promise<void> {
  if (making.has(place)) return;
  making.add(place);
  try {
    const made = await api<{ bot?: { id?: unknown } }>(placeBotsPath(place), { method: "POST", body: "{}" });
    const id = made?.bot?.id;
    if (typeof id !== "string" || placeKeyOf(id) !== place) throw new Error(t("places.newBotFailed", { place: name }));
    await openPlaceBot(ownId(id), dispatch, place);
  } finally {
    making.delete(place);
  }
}

/** The person left the bot open in place: its stream ends, and it leaves the store. */
export function closePlaceBot(key: string): void {
  if (live?.key === key) { live.stop(); live = null; }
  placeFrame({ kind: "bot.deleted", botId: key });
}

/** Reads the bot again (the stream started over, or resumed from too far back): as background work, which My Cloud
 * never counts as the person using it. */
async function reread(key: string): Promise<void> {
  try {
    const { bot } = await api<{ bot: Bot }>(`/api/bots/${encodeURIComponent(key)}?messages=${OPEN_MESSAGES}`, { background: true });
    if (bot?.id === key && live?.key === key) placeFrame({ kind: "bot", bot: placeBot(bot) } as unknown as ServerFrame);
  } catch {
    // The stream's own retry reads again.
  }
}

interface Platform {
  createEventSource(url: string): { onopen: (() => void) | null; onerror: (() => void) | null; onmessage: ((event: { data: string; lastEventId?: string }) => void) | null; close(): void };
  visible(): boolean;
  /** Main's word that My Cloud is awake now (the Admin's, never a request to My Cloud, which would wake it). */
  awake(): Promise<boolean>;
  target?: Pick<Window, "addEventListener" | "removeEventListener">;
}

const browser = (): Platform => ({
  createEventSource: (url) => {
    const native = new EventSource(url);
    const source: ReturnType<Platform["createEventSource"]> = { onopen: null, onerror: null, onmessage: null, close: () => native.close() };
    native.onopen = () => source.onopen?.();
    native.onerror = () => source.onerror?.();
    native.onmessage = (event) => source.onmessage?.(event);
    return source;
  },
  visible: () => typeof document === "undefined" || document.visibilityState === "visible",
  awake: async () => { const page = bridge(); return page?.cloudAwake ? page.cloudAwake().catch(() => false) : true; },
  target: typeof window === "undefined" ? undefined : window,
});

/** How often the person's input may ask main whether My Cloud is awake, and the one look again after it said no. */
const AWAKE_LOOK_MS = 10_000;
const AWAKE_AGAIN_MS = 20_000;

/** The bot's live stream while it is open here and the page is in sight. Nothing here wakes My Cloud: the stream and its
 * reads are background work, and once it has gone quiet (My Cloud agreed to sleep, the connection dropped, the window was
 * hidden) it opens again only after main says My Cloud is awake: on a retry, or on the person's next click, key or
 * return to the window. A person who leaves the bot open never keeps My Cloud awake. Their own sends wake it. */
export function keepLive(key: string, cannot: () => void, platform: Platform = browser()): () => void {
  live?.stop();
  let source: ReturnType<Platform["createEventSource"]> | null = null, since: string | null = null, tries = 0, opened = false, stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null, again: ReturnType<typeof setTimeout> | null = null, looking = false, lookedAt = -Infinity;
  const place = placeKeyOf(key) ?? CLOUD_PLACE, ownServer = place !== CLOUD_PLACE;
  const close = () => {
    if (!source) return;
    source.onopen = source.onerror = source.onmessage = null;
    source.close();
    source = null;
    heardAt = -Infinity;
    if (!stopped) forgetSilence();
  };
  const connect = () => {
    if (stopped || source || !platform.visible()) return;
    const url = `${placeEventsPath(place)}?bot=${encodeURIComponent(key)}${since ? `&since=${encodeURIComponent(since)}` : ""}`;
    const current = platform.createEventSource(url);
    source = current;
    current.onopen = () => { opened = true; tries = 0; };
    current.onerror = () => {
      if (source !== current) return;
      close();
      tries += 1;
      if (!opened && tries >= FIRST_TRIES) { stop(); cannot(); return; }
      timer = setTimeout(() => { timer = null; void look(true); }, RETRY_MS[Math.min(tries - 1, RETRY_MS.length - 1)]);
    };
    current.onmessage = (event) => {
      if (source !== current) return;
      if (event.lastEventId) since = event.lastEventId;
      let frame: { kind?: unknown; resumed?: unknown; state?: unknown };
      try { frame = JSON.parse(event.data); } catch { return; }
      const now = Date.now();
      if (!placeStreamLive(now)) forgetSilence();
      heardAt = now;
      if (frame.kind === "ping") return;
      if (frame.kind === "hello") { if (frame.resumed !== true) void reread(key); return; }
      if (frame.kind === "power") {
        if (frame.state === "sleeping") close();
        return;
      }
      placeFrame(frame as ServerFrame);
    };
  };
  /** Opens the stream again once main says My Cloud is awake. `retry`: the stream's own retry, not the person. */
  const look = async (retry: boolean) => {
    if (stopped || source || looking || !platform.visible()) return;
    // Before the stream has ever opened, main has just readied the session (My Cloud answered it, woken by the click):
    // the Admin's word may lag behind that, so the first tries go straight on, and after them My Cloud's page opens.
    if (retry && !opened) { connect(); return; }
    if (!retry && performance.now() - lookedAt < AWAKE_LOOK_MS) return;
    looking = true;
    lookedAt = performance.now();
    let awake = false;
    // A server of the person's own never sleeps: only My Cloud is asked about.
    try { awake = ownServer || await platform.awake(); } catch { awake = false; }
    looking = false;
    if (stopped || source) return;
    if (!awake) {
      // Asleep, as far as main knows: one look again a while after the person's input (a send of theirs wakes it), then
      // nothing until they do something here again.
      if (!retry && again === null) again = setTimeout(() => { again = null; lookedAt = -Infinity; void look(true); }, AWAKE_AGAIN_MS);
      return;
    }
    // This computer's server may have restarted since, without the session: main tells it again.
    if (opened) await (ownServer ? bridge()?.openInPlace?.(ownId(key), false, place) : bridge()?.openInPlace?.(ownId(key)))?.catch(() => {});
    connect();
  };
  const input = () => {
    if (!platform.visible()) { close(); return; }
    if (!source && timer === null) void look(false);
  };
  const events = ["pointerdown", "keydown", "focus", "visibilitychange"] as const;
  for (const name of events) platform.target?.addEventListener(name, input, { capture: true });
  const stop = () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    if (again !== null) clearTimeout(again);
    close();
    for (const name of events) platform.target?.removeEventListener(name, input, { capture: true });
  };
  live = { key, stop };
  connect();
  return stop;
}

/** Opens the page of the place a bot open in place lives in, at that bot. */
export function openPlacedBotThere(key: string): void {
  openOtherPlaceBot(ownId(key), placeKeyOf(key) ?? undefined);
}

/** What a bot open in place says about what stays on its own place's page, naming a server of the person's own by the
 * name they gave it; My Cloud keeps its own words. */
export function placedWords(id: string | null | undefined, what: "files" | "openThere" | "liveThere"): string {
  const place = ownServerName(id);
  if (what === "openThere") return place ? t("together.openThereAt", { place }) : t("together.openThere");
  if (what === "liveThere") return place ? t("together.inPlace.liveThereAt", { place }) : t("together.inPlace.liveThere");
  return place ? t("together.inPlace.filesAt", { place }) : t("together.inPlace.files");
}

export function resetPlaceChatForTest(): void {
  live?.stop();
  live = null;
  chosen = null;
  clicks = 0;
  making.clear();
}
