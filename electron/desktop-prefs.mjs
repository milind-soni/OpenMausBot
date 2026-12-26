// What this desktop keeps whatever page its window shows, whichever port its own page is served on: the notices someone
// closed, its usage-analytics switch, the app's language, its answer to the product-updates email question, whether
// the person hid the window's rail of places, whether they turned the window's frame off and the zoom they chose.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import nativeText from "./native-text.cjs";
import { onboardingHints } from "./onboarding-record.mjs";
import { DEFAULT_TALK_KEY, isTalkKey } from "./talk-keys.mjs";
import { createUpdatesConsent, parseUpdatesConsent, registerUpdatesConsent } from "./updates-consent.mjs";
import { accountFullName } from "./system-name.mjs";
import { isZoomStep } from "./app-zoom.mjs";

export { DESKTOP_PORTS } from "./desktop-ports.mjs";
/** The only notices a page may record, so no page can write anything else into the file. "boat-credit-2026-11" is
 * retired: this app shows no such card, but a Cloud on an older version still asks, and a desktop that closed the card
 * goes on answering that it was seen. */
export const DESKTOP_NOTICES = Object.freeze(["whats-new-2026-11", "boat-credit-2026-11", "grok-move-2026-11", "modelgo-offer-2026-11", "teams-2026-11b", "whats-new-2026-11b", "whats-new-2026-11c",
  "modelgo-offer-2026-12", "cloud-offer-2026-12", "whats-new-2026-12",
  "adplug-offer-2026-12", "hindsight-offer-2026-12"]);
const WHATS_NEW = DESKTOP_NOTICES[0];
/** A card from the project's announcements file someone closed (src/lib/announcements.ts), and the last day a sponsor's
 * card was shown: kept beside the fixed notices, the newest few only. */
const ANNOUNCEMENT_SEEN = /^announcement:[a-z0-9][a-z0-9-]{2,39}$/;
const ANNOUNCEMENT_SPONSOR_DAY = /^announcement-sponsor:\d{4}-\d{2}-\d{2}$/;
/** When the person last opened Announcements (shared/cloud-hints.ts ANNOUNCEMENTS_READ_HINT): the newest one only. */
const ANNOUNCEMENTS_READ = /^announcements-read-(\d{1,16})$/;
const MAX_ANNOUNCEMENTS_SEEN = 40;
const readAt = id => Number(ANNOUNCEMENTS_READ.exec(id)[1]);
const keptAnnouncements = list => {
  const marks = list.filter(id => typeof id === "string" && ANNOUNCEMENT_SEEN.test(id));
  const days = list.filter(id => typeof id === "string" && ANNOUNCEMENT_SPONSOR_DAY.test(id)).sort();
  const read = list.filter(id => typeof id === "string" && ANNOUNCEMENTS_READ.test(id)).sort((a, b) => readAt(a) - readAt(b));
  return [...new Set(marks)].slice(-MAX_ANNOUNCEMENTS_SEEN).concat(days.slice(-1), read.slice(-1));
};
/** A locale code such as "de" or "pt-br", or "" for following the system. */
const LANGUAGE = /^(?:[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2})?$/i;
const isLanguage = value => typeof value === "string" && value.length <= 24 && LANGUAGE.test(value);
const CHAT_ID = /^[\w-]{1,128}$/;
const INSTALL_ID = /^[A-Za-z0-9_-]{22,64}$/;
const LOCAL_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Security: a write that fails (a full disk, a kill mid-write) leaves the last whole record, analytics opt-out included.
 * A file another tool saved with a byte-order mark (Notepad on Windows) still reads. */
export function jsonFile(file, files = fs) {
  return {
    read: () => JSON.parse(files.readFileSync(file, "utf8").replace(/^\uFEFF/, "")),
    write: value => {
      const temporary = `${file}.${process.pid}.tmp`;
      try {
        files.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
        files.renameSync(temporary, file);
      } catch (error) {
        try { files.rmSync(temporary, { force: true }); } catch {}
        throw error;
      }
    },
  };
}

const parseChat = value => value && typeof value === "object" && typeof value.botId === "string" && typeof value.threadId === "string"
  && CHAT_ID.test(value.botId) && CHAT_ID.test(value.threadId) ? { botId: value.botId, threadId: value.threadId } : null;

function parse(raw) {
  const record = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const seen = Array.isArray(record.seen) ? [...DESKTOP_NOTICES.filter(id => record.seen.includes(id)), ...keptAnnouncements(record.seen)] : [];
  const updatesConsent = parseUpdatesConsent(record.updatesConsent);
  const quickAsks = record.quickAsks && typeof record.quickAsks === "object" && !Array.isArray(record.quickAsks)
    ? Object.fromEntries(Object.entries(record.quickAsks).flatMap(([server, chat]) => { const parsed = parseChat(chat); return parsed ? [[server, parsed]] : []; }))
    : {};
  // Security: with usage data off, its id is not kept, whatever the file says.
  const analyticsOn = record.analytics !== false;
  return { seen, ...(typeof record.analytics === "boolean" ? { analytics: record.analytics } : {}),
    ...(analyticsOn && typeof record.analyticsId === "string" && INSTALL_ID.test(record.analyticsId) ? { analyticsId: record.analyticsId } : {}),
    ...(typeof record.checkinId === "string" && INSTALL_ID.test(record.checkinId) ? { checkinId: record.checkinId } : {}),
    ...(typeof record.activeDay === "string" && LOCAL_DAY.test(record.activeDay) ? { activeDay: record.activeDay } : {}),
    ...(isLanguage(record.language) ? { language: record.language } : {}),
    ...(typeof record.installId === "string" && INSTALL_ID.test(record.installId) ? { installId: record.installId } : {}),
    ...(updatesConsent ? { updatesConsent } : {}),
    ...(typeof record.talkShortcut === "boolean" ? { talkShortcut: record.talkShortcut } : {}),
    ...(isTalkKey(record.talkKey) ? { talkKey: record.talkKey } : {}),
    ...(typeof record.railHidden === "boolean" ? { railHidden: record.railHidden } : {}),
    ...(typeof record.windowFrame === "boolean" ? { windowFrame: record.windowFrame } : {}),
    ...(isZoomStep(record.zoom) ? { zoom: record.zoom } : {}),
    ...(typeof record.autoUpdates === "boolean" ? { autoUpdates: record.autoUpdates } : {}),
    ...(Object.keys(quickAsks).length ? { quickAsks } : {}) };
}

/** Main's own words in the language this desktop's record keeps, with that record as `prefs`. Electron knows the
 * system's language only once the app is ready. */
export function createDesktopText(app, prefs = createDesktopPrefs(jsonFile(path.join(app.getPath("userData"), "desktop-prefs.json")))) {
  return Object.assign(nativeText.createNativeText({ saved: prefs.language(), system: () => (app.isReady() ? app.getLocale() : "") }), { prefs });
}

export function relabelDesktop({ menu, trays, window, title, badge }) {
  menu();
  for (const tray of trays) tray?.relabel();
  if (window && !window.isDestroyed()) window.setTitle(title());
  badge();
}

/** A record that cannot be written is still kept for this launch. */
export function createDesktopPrefs({ read, write }) {
  let record = null;
  const current = () => {
    if (record) return record;
    let raw = null;
    try { raw = read(); } catch {}
    return (record = parse(raw));
  };
  const save = next => { record = next; try { write(next); } catch {} };
  return {
    seen: () => [...current().seen],
    markSeen(id) {
      const saved = current();
      if (saved.seen.includes(id)) return;
      if (DESKTOP_NOTICES.includes(id)) save({ ...saved, seen: [...saved.seen, id] });
      else if (typeof id === "string" && (ANNOUNCEMENT_SEEN.test(id) || ANNOUNCEMENT_SPONSOR_DAY.test(id) || ANNOUNCEMENTS_READ.test(id))) {
        const fixed = saved.seen.filter(seen => DESKTOP_NOTICES.includes(seen));
        save({ ...saved, seen: [...fixed, ...keptAnnouncements([...saved.seen, id])] });
      }
    },
    /** null until a choice is saved. */
    analytics: () => current().analytics ?? null,
    /** Security: turning the switch off deletes the analytics id; turning it on again starts a new id. The daily
     * check-in keeps its own id and day: it has a switch of its own. */
    setAnalytics(enabled) {
      const { analyticsId: _id, ...rest } = current();
      save(enabled === true ? { ...current(), analytics: true } : { ...rest, analytics: false });
    },
    /**
     * The one name usage analytics know this install by, from the app itself and from this computer's own page: random,
     * made on first use, from nothing of the computer or the person, and nothing else's name (never `installId`).
     * Security: null with the switch off, and none is made then.
     */
    analyticsId() {
      const saved = current();
      if (saved.analytics === false) return null;
      if (saved.analyticsId) return saved.analyticsId;
      const analyticsId = randomBytes(24).toString("base64url");
      save({ ...saved, analyticsId });
      return analyticsId;
    },
    /**
     * The daily check-in's own name for this install (desktop-active.mjs): random, made on first use, from nothing of the
     * computer or the person, and never the analytics id, so turning usage data off leaves it and the check-in alone.
     */
    checkinId() {
      const saved = current();
      if (saved.checkinId) return saved.checkinId;
      const checkinId = randomBytes(24).toString("base64url");
      save({ ...saved, checkinId });
      return checkinId;
    },
    /** Security: the daily check-in turned off deletes its id and its day; turned on again, it starts a new id. */
    forgetCheckin() {
      const { checkinId, activeDay, ...rest } = current();
      if (checkinId !== undefined || activeDay !== undefined) save(rest);
    },
    /** The last local day (YYYY-MM-DD) the app itself checked in; null before any. */
    activeDay: () => current().activeDay ?? null,
    setActiveDay(day) {
      const saved = current();
      if (typeof day === "string" && LOCAL_DAY.test(day) && saved.activeDay !== day) save({ ...saved, activeDay: day });
    },
    /** null until a language is picked; "" is a pick too: follow the system. */
    language: () => current().language ?? null,
    setLanguage(language) {
      if (!isLanguage(language)) return false;
      if (current().language !== language) save({ ...current(), language });
      return true;
    },
    /** Random, made on first use: the only name the Admin's no-account consent endpoint counts this computer by. */
    installId() {
      const saved = current();
      if (saved.installId) return saved.installId;
      const installId = randomBytes(24).toString("base64url");
      save({ ...saved, installId });
      return installId;
    },
    updatesConsent: () => current().updatesConsent ?? null,
    setUpdatesConsent(value) {
      const updatesConsent = parseUpdatesConsent(value);
      if (!updatesConsent) return false;
      save({ ...current(), updatesConsent });
      return true;
    },
    talkShortcut: () => current().talkShortcut ?? true,
    setTalkShortcut(enabled) { save({ ...current(), talkShortcut: enabled === true }); },
    talkKey: () => current().talkKey ?? DEFAULT_TALK_KEY,
    setTalkKey(id) {
      if (!isTalkKey(id)) return false;
      if (current().talkKey !== id) save({ ...current(), talkKey: id });
      return true;
    },
    quickAsksChat(server) {
      const quickAsks = current().quickAsks;
      return quickAsks && Object.hasOwn(quickAsks, server) ? { ...quickAsks[server] } : null;
    },
    setQuickAsksChat(server, chat) {
      const parsed = typeof server === "string" ? parseChat(chat) : null;
      if (parsed) save({ ...current(), quickAsks: { ...current().quickAsks, [server]: parsed } });
    },
    /** The window's rail of places is shown until the person hides it. */
    railHidden: () => current().railHidden === true,
    setRailHidden(hidden) {
      const railHidden = hidden === true;
      if ((current().railHidden === true) !== railHidden) save({ ...current(), railHidden });
    },
    /** The window draws its own frame until the person turns it off. */
    windowFrame: () => current().windowFrame !== false,
    setWindowFrame(on) {
      const windowFrame = on !== false;
      if ((current().windowFrame !== false) !== windowFrame) save({ ...current(), windowFrame });
    },
    /** null until the person zooms the window from the app. */
    zoom: () => current().zoom ?? null,
    setZoom(zoom) {
      if (isZoomStep(zoom) && current().zoom !== zoom) save({ ...current(), zoom });
    },
    /** The app fetches and installs its updates by itself until the person turns it off (updater.mjs). */
    autoUpdates: () => current().autoUpdates !== false,
    setAutoUpdates(on) {
      const autoUpdates = on !== false;
      if ((current().autoUpdates !== false) !== autoUpdates) save({ ...current(), autoUpdates });
    },
  };
}

/**
 * `cloudAccount()`: the MausBot Cloud sign-in client, for the product-updates question (updates-consent.mjs), which is
 * asked where Cloud offers are (`cloudOffered`); without it nothing is asked and null is returned.
 * `page(event)`: "local" for this computer's page, "cloud" for My Cloud's own page as main verifies it, "server" for
 * another saved server open in this desktop's window, null for anything else. `cloudOffered()`: this desktop sells
 * MausBot Cloud, asked once its Cloud sign-in is restored. `localConfig()`: This computer's own workspace's config.json.
 * `languageChanged(language, sender)`: tells this desktop's other pages the language picked on one of them;
 * `onLanguage(language)`: tells main, which draws its menus, tray and dialogs in it. `onShown(language, sender)`: the
 * language a page of the window shows, which main's words follow while nothing is picked. `prefs`: the record main reads too.
 * `silenced()`: this run sends no analytics whatever the switch says (launch-analytics.mjs analyticsSilenced).
 * `analyticsChosen()`: this computer's page saved the usage-data choice.
 */
export function registerDesktopPrefs({ prefs: given, ipcMain, read, write, page, cloudOffered, cloudAccount, localConfig = () => null, languageChanged = () => {}, onLanguage = () => {}, onShown = () => {}, frame = null, silenced = () => false, analyticsChosen = () => {}, now = Date.now, systemName = accountFullName }) {
  let prefs = given ?? null;
  const store = () => prefs ??= createDesktopPrefs({ read, write });
  const from = (channel, pages, handler) => (event, ...args) => {
    const asking = page(event);
    if (!pages.includes(asking)) throw new Error(`${channel} is only available in this app's window`);
    return handler(asking, ...args);
  };
  // This computer's workspace record counts on every page, before This computer's page has loaded.
  const state = async () => {
    const cloud = await cloudOffered();
    let hints = [];
    try { hints = onboardingHints(localConfig()); } catch {}
    const seen = store().seen(), closed = hints.includes(WHATS_NEW);
    return { seen: closed && !seen.includes(WHATS_NEW) ? [...seen, WHATS_NEW] : seen, cloud };
  };
  const ANY = ["local", "cloud", "server"];
  ipcMain.handle("desktop-notices:state", from("desktop-notices:state", ANY, state));
  ipcMain.handle("desktop-notices:seen", from("desktop-notices:seen", ANY, (_, id) => store().markSeen(id)));
  // A first run's default name for the profile: this computer's own page only, never a server's.
  ipcMain.handle("desktop-profile:system-name", from("desktop-profile:system-name", ["local"], () => systemName()));
  // Security: a server's page learns only that this desktop turned analytics off, never that it is on. A silenced run
  // reads as off on every page, so a development build or a test run sends no page event either.
  ipcMain.on("desktop-analytics:read", event => {
    try {
      const asking = page(event), saved = silenced() ? false : store().analytics();
      event.returnValue = asking === "local" ? saved : asking && saved === false ? false : null;
    } catch { event.returnValue = null; }
  });
  // Security: only this computer's own page learns the id, so its events and the app's are one install's; a server's
  // page, My Cloud's included, never does. None is made or told with the switch off or in a silenced run.
  ipcMain.on("desktop-analytics:id", event => {
    try { event.returnValue = page(event) === "local" && !silenced() ? store().analyticsId() : null; } catch { event.returnValue = null; }
  });
  ipcMain.handle("desktop-analytics:set", from("desktop-analytics:set", ["local"], (_, enabled) => {
    store().setAnalytics(enabled === true);
    try { analyticsChosen(); } catch {}
  }));
  ipcMain.on("desktop-language:read", event => {
    try { event.returnValue = page(event) ? store().language() : null; } catch { event.returnValue = null; }
  });
  const setLanguage = from("desktop-language:set", ANY, (_, language) => {
    const before = store().language();
    return store().setLanguage(language) && before !== language;
  });
  ipcMain.handle("desktop-language:set", (event, language) => {
    if (setLanguage(event, language)) {
      try { languageChanged(language, event.sender); } catch {}
      try { onLanguage(language); } catch {}
    }
    return store().language() === language;
  });
  ipcMain.on("desktop-language:shown", (event, language) => {
    try { if (page(event) && isLanguage(language) && language) onShown(language, event.sender); } catch {}
  });
  // Every page of this desktop's window reads and sets the frame; a server's page sets it only from the person's click,
  // which the preload checks.
  const frameState = () => ({ on: store().windowFrame(), restart: Boolean(frame?.restarts) && frame.made() !== null && frame.made() !== store().windowFrame() });
  ipcMain.handle("window-frame:state", from("window-frame:state", ANY, () => frameState()));
  ipcMain.handle("window-frame:set", from("window-frame:set", ANY, (_, on) => {
    store().setWindowFrame(on === true);
    try { frame?.changed(); } catch {}
    return frameState();
  }));
  if (!cloudAccount) return null;
  const consent = createUpdatesConsent({ prefs: { installId: () => store().installId(), updatesConsent: () => store().updatesConsent(), setUpdatesConsent: value => store().setUpdatesConsent(value) },
    account: cloudAccount, available: cloudOffered, now });
  registerUpdatesConsent({ ipcMain, page, consent });
  void cloudOffered().then(offered => offered && consent.sync()).catch(() => {});
  return consent;
}
