// A bot's notification on the desktop app, shown by main. A page's own `new Notification` dies with the page: Electron 43
// hands its click to the page that made it, so a banner clicked after a reload, an update or a move to another place does
// nothing, and `window.focus()` from a page never raises a window (shell/browser/api/electron_api_browser_window.cc,
// OnActivateContents). Main knows which page asked, so the click comes back to that place whatever is on screen by then.

import { execFile as nodeExecFile } from "node:child_process";
import nodeFs from "node:fs";
import { pageOf } from "./place-page.mjs";

const ID = /^[\w-]{1,128}$/;
const TEXT_LIMIT = 1024;
/** A click waits this long for its place to open (a Cloud may have to wake), and no longer: opening that place hours later
 * must not jump to an old banner's thread. */
const PLACE_WAIT_MS = 2 * 60_000;
const ICON_WAIT_MS = 1_500;
/** How long a test waits for the system to say it showed or refused the banner. */
export const TEST_WAIT_MS = 8_000;
const REGISTRY_WAIT_MS = 3_000;

/** The system's own notification settings for this app; `?id=` opens its row on macOS 13 and later. */
export const SETTINGS_URL = Object.freeze({
  darwin: "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=com.openmausbot.app",
  win32: "ms-settings:notifications",
});

/**
 * What the system did with the notifications main showed. Electron 43 reads no permission state: macOS's answer to its
 * one request (UNUserNotificationCenter, asked when the first banner is made) and a Windows toast refused by its
 * settings both come back only as that banner's `failed` event, and a banner the system took as `show`.
 * `unasked` is macOS before any banner; `asking` is a first refusal there, which may be macOS still waiting on its question.
 */
export function systemNotificationState({ supported, platform, last, refusedThisRun, windowsOff }) {
  if (!supported) return "unsupported";
  if (windowsOff || last === "failed") return "blocked";
  if (last === "shown") return "on";
  if (platform === "darwin") return refusedThisRun ? "asking" : "unasked";
  return "on";
}

/** The HRESULTs of a Windows toast its settings refused ("Settings prevent the notification [type] from being delivered",
 * Electron 43 shell/browser/notifications/win/windows_toast_notification.cc); any other failure is not about settings. */
const WINDOWS_REFUSED = /\(HRESULT: (?:-2143420143|-2143420140)\)/;
/** Whether a banner's failure means the system refuses this app's notifications. macOS says why only in localized words. */
export const refusedBySystem = (platform, error) => platform !== "win32" || WINDOWS_REFUSED.test(String(error));
const WINDOWS_READ_FOR_MS = 30_000;

/** The last outcome, kept as `{ v: 1, last }`. */
export function parseNotificationOutcome(text) {
  try {
    const value = JSON.parse(text);
    return value?.v === 1 && (value.last === "shown" || value.last === "failed") ? value.last : null;
  } catch { return null; }
}

/** Windows' switch for every app's notifications (Settings → System → Notifications); null when it can't be read. */
export function readWindowsNotificationsOff(execFile = nodeExecFile) {
  return new Promise((resolve) => {
    execFile("reg", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\PushNotifications", "/v", "ToastEnabled"],
      { timeout: REGISTRY_WAIT_MS, windowsHide: true }, (error, stdout) => {
        if (error) return resolve(null);
        const value = /ToastEnabled\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(String(stdout));
        resolve(value ? Number.parseInt(value[1], 16) === 0 : null);
      });
  });
}

const text = (value) => (typeof value === "string" ? value.slice(0, TEXT_LIMIT) : "");
const REQUEST_ID = /^[\x21-\x7e]{1,256}$/;
const LABEL_LIMIT = 40;

/** The banner's Allow and Deny buttons for a low-risk approval, or null for a banner that only opens its thread. Electron 43
 * renders notification buttons on macOS (UNNotificationAction); Windows toasts are left click-to-open. A label or request
 * that is not well formed shows no buttons: the person then opens the card as before. */
export function answerButtons(platform, answer) {
  if (platform !== "darwin" || !answer || typeof answer !== "object") return null;
  const { threadId, requestId, allow, deny } = answer;
  if (!ID.test(String(threadId)) || typeof requestId !== "string" || !REQUEST_ID.test(requestId)) return null;
  const allowText = text(allow).trim().slice(0, LABEL_LIMIT), denyText = text(deny).trim().slice(0, LABEL_LIMIT);
  if (!allowText || !denyText) return null;
  return {
    request: { threadId, requestId },
    actions: [{ type: "button", text: allowText }, { type: "button", text: denyText }],
  };
}

/** Which answer a tap on the banner's button at `index` gives; null for anything else. */
export const behaviorOfAction = (index) => (index === 0 ? "allow" : index === 1 ? "deny" : null);
const originOf = (url) => { try { return new URL(url).origin; } catch { return null; } };

/**
 * @param {{ ipcMain: { handle(channel: string, handler: (event: any, note: any) => unknown): void },
 *   Notification: { new(options: object): any, isSupported(): boolean },
 *   nativeImage: { createFromBuffer(buffer: Buffer): { isEmpty(): boolean } },
 *   fetch: (url: string, init: { signal: AbortSignal }) => Promise<{ ok: boolean, arrayBuffer(): Promise<ArrayBuffer> }>,
 *   window: () => any,
 *   mayNotify: (contents: unknown, url: string) => boolean,
 *   reveal: () => void,
 *   openPlace: (origin: string) => unknown,
 *   openExternal?: (url: string) => unknown,
 *   stateFile?: () => string,
 *   platform?: string,
 *   fs?: { readFileSync(path: string, encoding: "utf8"): string, writeFileSync(path: string, text: string): void },
 *   windowsOff?: () => Promise<boolean | null>,
 *   now?: () => number }} deps
 * `window`: the main window, if any. `mayNotify`: the same rule that lets its page use `new Notification`. `reveal`: raises
 * the window. `openPlace`: main's own switch to the place at an origin. `stateFile`: where the system's last answer is kept.
 */
export function installDesktopNotifications({
  ipcMain, Notification, nativeImage, fetch, window, mayNotify, reveal, openPlace, openExternal = () => false, stateFile = null,
  platform = process.platform, fs = nodeFs, windowsOff = () => readWindowsNotificationsOff(), now = Date.now,
}) {
  // Electron drops a notification's handlers once nothing holds it, so each is held until it is replaced or dismissed.
  const live = new Map();
  /** Taps sent to a page to answer, by origin and request: only such a page may then ask for its card to be brought up. */
  const answering = new Map();
  let waiting = null;
  let last;
  let refusedThisRun = false;

  const lastOutcome = () => {
    if (last === undefined) { try { last = stateFile ? parseNotificationOutcome(fs.readFileSync(stateFile(), "utf8")) : null; } catch { last = null; } }
    return last;
  };
  /** A first refusal on macOS is not kept: the banner may have come before the person answered macOS's question. */
  const record = (outcome) => {
    if (outcome === "failed" && platform === "darwin" && lastOutcome() === null && !refusedThisRun) { refusedThisRun = true; return; }
    if (outcome === lastOutcome()) return;
    last = outcome;
    try { if (stateFile) fs.writeFileSync(stateFile(), JSON.stringify({ v: 1, last })); } catch { /* kept for this run */ }
  };
  const watch = (banner) => {
    banner.once("show", () => record("shown"));
    banner.once("failed", (_event, error) => { if (refusedBySystem(platform, error)) record("failed"); });
  };
  let windowsRead = null;
  const readWindows = () => {
    if (platform !== "win32") return null;
    if (!windowsRead || now() - windowsRead.at > WINDOWS_READ_FOR_MS) windowsRead = { at: now(), off: windowsOff().catch(() => null) };
    return windowsRead.off;
  };
  const status = async () => ({
    state: systemNotificationState({ supported: Notification.isSupported(), platform, last: lastOutcome(), refusedThisRun, windowsOff: await readWindows() }),
    settings: Object.hasOwn(SETTINGS_URL, platform),
  });

  const page = () => { const win = window(); return win && !win.isDestroyed() ? pageOf(win) : null; };
  /** The origin of the page on screen, null while one is loading. */
  const shownOrigin = () => { const contents = page(); return contents && !contents.isLoadingMainFrame() ? originOf(contents.getURL()) : null; };
  /** The window's own page may ask, in its main frame: never the rail, a viewer or a frame inside a page. */
  const askingOrigin = (event) => {
    const contents = page(), frame = event.senderFrame;
    return contents && event.sender === contents && frame === contents.mainFrame && mayNotify(contents, frame.url) ? originOf(frame.url) : null;
  };
  const open = (target) => page()?.send("desktop-notifications:open", target);
  /** A tap on Allow or Deny goes to the page that asked, which answers it as its card would. With another place on screen
   * by now, nothing is answered there: the banner's thread opens instead, and its card is answered where it is read. */
  const answerFrom = (origin, target, request, behavior) => {
    if (shownOrigin() !== origin) { bring(origin, target); return; }
    for (const [key, sent] of answering) if (now() - sent.at > PLACE_WAIT_MS) answering.delete(key);
    answering.set(`${origin}\n${request.requestId}`, { target, at: now() });
    page()?.send("desktop-notifications:answer", { botId: target.botId, ...request, behavior });
  };

  const bring = (origin, target) => {
    reveal();
    const shown = shownOrigin();
    if (shown === origin) { waiting = null; open(target); return; }
    waiting = { origin, target, at: now(), asked: shown !== null };
    if (waiting.asked) void openPlace(origin);
  };

  const pictureOf = async (origin, raw) => {
    if (typeof raw !== "string" || !raw) return null;
    try {
      const url = new URL(raw, origin);
      if (url.origin !== origin) return null;
      const answer = await fetch(url.href, { signal: AbortSignal.timeout(ICON_WAIT_MS) });
      if (!answer.ok) return null;
      const image = nativeImage.createFromBuffer(Buffer.from(await answer.arrayBuffer()));
      return image.isEmpty() ? null : image;
    } catch { return null; }
  };

  ipcMain.handle("desktop-notifications:show", async (event, note) => {
    const origin = askingOrigin(event);
    if (!origin || !Notification.isSupported() || !note || typeof note !== "object") return false;
    const { title, body, tag, silent, picture, botId, threadId } = note;
    if (!text(title) || !ID.test(String(botId)) || !ID.test(String(threadId))) return false;
    const key = `${origin}\n${text(tag) || threadId}`;
    const image = await pictureOf(origin, picture);
    const buttons = answerButtons(platform, note.answer);
    const shown = new Notification({
      title: text(title), body: text(body), silent: silent === true, ...(image ? { icon: image } : {}), ...(buttons ? { actions: buttons.actions } : {}),
    });
    const replaced = live.get(key);
    live.set(key, shown);
    replaced?.close();
    shown.on("close", () => { if (live.get(key) === shown) live.delete(key); });
    shown.on("click", () => { if (live.get(key) === shown) live.delete(key); bring(origin, { botId, threadId }); });
    if (buttons) {
      shown.on("action", (details, legacyIndex) => {
        if (live.get(key) === shown) live.delete(key);
        const behavior = behaviorOfAction(details?.actionIndex ?? legacyIndex);
        if (behavior) answerFrom(origin, { botId, threadId }, buttons.request, behavior);
        else bring(origin, { botId, threadId });
      });
    }
    watch(shown);
    shown.show();
    return true;
  });

  ipcMain.handle("desktop-notifications:unanswered", (event, requestId) => {
    const origin = askingOrigin(event), key = `${origin}\n${requestId}`, sent = origin ? answering.get(key) : undefined;
    if (!sent) return false;
    answering.delete(key);
    if (now() - sent.at > PLACE_WAIT_MS) return false;
    bring(origin, sent.target);
    return true;
  });

  ipcMain.handle("desktop-notifications:status", (event) => (askingOrigin(event) ? status() : null));

  ipcMain.handle("desktop-notifications:test", async (event, note) => {
    if (!askingOrigin(event)) return null;
    if (!Notification.isSupported() || !note || typeof note !== "object" || !text(note.title)) return status();
    const banner = new Notification({ title: text(note.title), body: text(note.body), silent: note.silent === true });
    const outcome = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ tested: "unknown" }), TEST_WAIT_MS);
      banner.once("show", () => { clearTimeout(timer); resolve({ tested: "shown" }); });
      banner.once("failed", (_event, error) => { clearTimeout(timer); resolve({ tested: "failed", detail: text(error).slice(0, 300) }); });
      live.set("test", banner);
      banner.on("click", () => reveal());
      watch(banner);
      banner.show();
    });
    return { ...(await status()), ...outcome };
  });

  ipcMain.handle("desktop-notifications:open-settings", (event) => {
    if (!askingOrigin(event) || !Object.hasOwn(SETTINGS_URL, platform)) return false;
    void openExternal(SETTINGS_URL[platform]);
    return true;
  });

  return {
    /** The window finished loading a page: a click that was waiting for this place lands now. */
    arrived() {
      if (!waiting) return;
      if (now() - waiting.at > PLACE_WAIT_MS) { waiting = null; return; }
      if (shownOrigin() !== waiting.origin) {
        if (!waiting.asked) { waiting.asked = true; void openPlace(waiting.origin); }
        return;
      }
      const { target } = waiting;
      waiting = null;
      open(target);
    },
  };
}
