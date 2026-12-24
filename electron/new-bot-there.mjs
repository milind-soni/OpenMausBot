// A new bot in another place of the person's, from this computer's ＋: a server they saved by hand, or My Cloud while
// its bots aren't listed here. The window opens that place, and its page makes the bot once it has loaded, on the same
// channel the two places together use: the preload holds it for a page still starting, and a page older than 0.1.165
// never hears it.
import { handSaved } from "./own-home-main.mjs";

/** How long the click waits for that place's page: My Cloud may have to wake first. */
export const NEW_BOT_THERE_WAIT_MS = 45_000;
export const NEW_BOT_CHANNEL = "places-together:new-bot";

/** A saved place a new bot may be made in this way: a server saved by hand, or the person's My Cloud. */
export const makesThere = (entry, cloudOrigin) => handSaved(entry) || (Boolean(entry?.origin) && (entry.home === true || entry.origin === cloudOrigin) && !entry.team);

const originOf = (url) => { try { return new URL(url).origin; } catch { return null; } };

/**
 * `open(id)`: main's own switch to that saved place. `shown()`: the address the window's page has now, or null while it
 * loads. `waking(url)`: the screen shown while My Cloud wakes. `send(channel)`: to the window's page. The wait ends when
 * the page arrives at that place (it is told), when it runs out, when the switch fails or leaves the window where it was,
 * and when the window goes to another place by any route.
 */
export function createNewBotThere({ open, shown, send, waking = () => false, later = setTimeout, cancel = clearTimeout }) {
  let pending = null;
  const drop = () => { if (!pending) return false; cancel(pending.timer); pending = null; return true; };
  return {
    /** The person picked that place: it opens, and its page is told to make the bot once it has loaded. With another
     * `channel` (and what it carries), that is what the page is told instead: to open one of its bots, say. */
    async ask(entry, channel = NEW_BOT_CHANNEL, value = undefined) {
      drop();
      const mine = { origin: originOf(entry.origin), channel, value, timer: null };
      mine.timer = later(() => { if (pending === mine) pending = null; }, NEW_BOT_THERE_WAIT_MS);
      mine.timer?.unref?.();
      pending = mine;
      try { await open(entry.id); } catch (error) { if (pending === mine) drop(); throw error; }
      // The switch is over: the window stayed where it was (the person declined, or it failed and said why), so the
      // click is too. A page still loading, or the screen My Cloud wakes behind, keeps waiting.
      const at = shown();
      if (pending === mine && at !== null && originOf(at) !== mine.origin && !waking(at)) drop();
      return true;
    },
    /** The window finished loading a page. */
    arrived() {
      const at = originOf(shown() ?? "");
      if (!pending || !at || at !== pending.origin) return;
      const { channel, value } = pending;
      drop();
      if (value === undefined) send(channel); else send(channel, value);
    },
    /** The window's page moved to `url`: anywhere but this app's own screens (loading, waking) or that place, and the
     * click is over. */
    navigated(url, own) {
      const at = originOf(url);
      if (pending && at && at !== pending.origin && at !== own) drop();
    },
    pending: () => pending?.origin ?? null,
  };
}

/** The channel this computer's page asks through (`guard`: this computer's own page in the main window). Only a saved
 * place `makesThere` allows, by main's own record of it. `inPlace(entry)`: `{ place }` when the page makes the bot on
 * that server itself and opens it in place (places-together.mjs `newBotInPlace`), which is then answered instead of
 * the window going there. */
export function installNewBotThere({ ipcMain, guard, saved, cloudOrigin, there, t, inPlace = async () => null }) {
  ipcMain.handle("environments:new-bot-there", guard("environments:new-bot-there", async (_event, id) => {
    const entry = saved().find((candidate) => candidate.id === (typeof id === "string" ? id : ""));
    if (!entry || !makesThere(entry, cloudOrigin())) throw new Error(t("native.places.noLongerHere"));
    const here = handSaved(entry) ? await Promise.resolve().then(() => inPlace(entry)).catch(() => null) : null;
    return here ?? there.ask(entry);
  }));
}
