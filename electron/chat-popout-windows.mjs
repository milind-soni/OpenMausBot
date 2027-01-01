// A chat in a window of its own: this computer's page at a chat link (/?thread=…&bot=…&popout=1), with the main window's
// preload and the same guards, its size remembered per chat. Closing it leaves the chat running.
import { appFrameNavigationAllowed } from "./app-frame-guard.mjs";
import { chatLinkFrom } from "./chat-link.mjs";
import { appWindowSize, createAppWindowSizes } from "./local-app-windows.mjs";

export const CHAT_WINDOW_SIZE = { width: 560, height: 720 };
export const CHAT_WINDOW_MIN = { width: 360, height: 360 };
/** What the page's address carries besides the chat link: the app without its sidebar (src/lib/chat-popout.ts). */
export const POPOUT_FLAG = "popout=1";

const popoutWindows = new Set();
const THREAD_LINK = /^openmausbot:\/\/thread\/([A-Za-z0-9._~%-]{1,256})(?:\?bot=([A-Za-z0-9._~%-]{1,256}))?$/i;

/** True for a chat's own window: it is never the window a link, the Dock or a quit check means. */
export function isChatPopoutWindow(win) {
  return Boolean(win) && popoutWindows.has(win);
}

/** The chat windows open now, for what the app tells every window it owns (capabilities, language). */
export const chatPopoutWindows = () => [...popoutWindows];

/** `openmausbot://thread/<threadId>?bot=<botId>` with each id as the page encodes it; null for anything else. */
export function chatFromLink(link) {
  const chat = chatLinkFrom(link);
  const match = chat ? THREAD_LINK.exec(chat) : null;
  return match ? { thread: match[1], bot: match[2] ?? "" } : null;
}

/** The size store's key: a thread id as a chat link carries it. */
export const validChatId = (id) => typeof id === "string" && /^[A-Za-z0-9._~%-]{1,256}$/.test(id);

/** The address of the chat's own page on `origin`, or null for anything but an http(s) origin and a thread link. */
export function chatWindowUrl(origin, link) {
  const chat = chatFromLink(link);
  if (!chat || typeof origin !== "string") return null;
  let parsed;
  try { parsed = new URL(origin); } catch { return null; }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.origin !== origin) return null;
  return `${origin}/?thread=${chat.thread}${chat.bot ? `&bot=${chat.bot}` : ""}&${POPOUT_FLAG}`;
}

/** The size a chat's window opens at: the one it last had, within the largest screen, else the default. */
export const chatWindowSize = (saved, workAreas = []) => appWindowSize(saved, workAreas, { min: CHAT_WINDOW_MIN, size: CHAT_WINDOW_SIZE });

/** Each chat's last window size by its thread id, newest last. */
export const createChatWindowSizes = ({ file, log = () => {} }) => createAppWindowSizes({ file, valid: validChatId, log });

function originOf(url) {
  try { return new URL(url).origin; } catch { return null; }
}

/**
 * `guard(channel, handler)`: who may open one (this computer's page); `origin()`: this computer's server, or null before
 * it is up; `webPreferences()`: the main window's; `chrome()`: the window's title bar options, the main window's own, so the
 * page's frame and caption buttons land in the window they were drawn for; `openExternal(url)`: the person's browser, which
 * decides what a link may be, and throws for one it refuses; `contextMenu(win, params)`: the page's right-click menu, the
 * main window's; `sizes` (createChatWindowSizes), `workAreas()`, `icon`, `background()`: as an app's window.
 */
export function installChatPopoutWindows({
  ipcMain, guard, BrowserWindow, webPreferences, origin, openExternal, contextMenu, sizes, workAreas = () => [], icon, background = () => undefined, chrome = () => ({}), log = () => {},
}) {
  const open = new Map();
  // A refused link is not an error of this window: the main window's own handler lets it pass the same way.
  const openOutside = (target) => {
    try {
      void Promise.resolve(openExternal(target)).catch(() => log("chat window: the link could not be opened"));
    } catch (error) {
      log(`chat window: the link was not opened: ${error?.message ?? error}`);
    }
  };

  function openWindow(link) {
    const url = chatWindowUrl(origin(), link);
    if (!url) return false;
    const existing = open.get(url);
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore();
      existing.show();
      existing.focus();
      return true;
    }
    const { thread } = chatFromLink(link);
    const win = new BrowserWindow({
      ...chatWindowSize(sizes.get(thread), workAreas()),
      minWidth: CHAT_WINDOW_MIN.width,
      minHeight: CHAT_WINDOW_MIN.height,
      show: false,
      ...(icon ? { icon } : {}),
      backgroundColor: background(),
      autoHideMenuBar: true,
      ...chrome(),
      webPreferences: webPreferences(),
    });
    popoutWindows.add(win);
    open.set(url, win);
    const remember = () => {
      if (!win.isDestroyed() && !win.isMaximized() && !win.isFullScreen()) sizes.set(thread, win.getNormalBounds?.() ?? win.getBounds());
    };
    win.on("resize", remember);
    win.on("close", remember);
    win.once("closed", () => { popoutWindows.delete(win); if (open.get(url) === win) open.delete(url); });
    win.once("ready-to-show", () => { if (!win.isDestroyed()) { win.show(); win.focus(); } });
    // The page's caption buttons read the state once, then wait for this (src/components/WindowCaptionButtons.tsx).
    const pushMaximized = () => { if (!win.isDestroyed()) win.webContents.send("window:maximized-changed", win.isMaximized()); };
    win.on("maximize", pushMaximized);
    win.on("unmaximize", pushMaximized);

    win.webContents.setWindowOpenHandler(({ url: target }) => {
      openOutside(target);
      return { action: "deny" };
    });
    if (contextMenu) win.webContents.on("context-menu", (_event, params) => contextMenu(win, params));
    // The window only ever shows its own chat's page: anything else is refused, and a web link goes to the browser.
    const guardNavigation = (event, target) => {
      if (target === url) return;
      event.preventDefault();
      if (/^https?:\/\//i.test(target) && originOf(target) !== origin()) openOutside(target);
      log(`chat window: blocked navigation to ${originOf(target) ?? "an invalid address"}`);
    };
    win.webContents.on("will-navigate", guardNavigation);
    win.webContents.on("will-redirect", guardNavigation);
    // A sandboxed frame may only load its own document, as in the main window; the app's own frames (a saved app beside
    // the chat) load as they do there.
    win.webContents.on("will-frame-navigate", (details) => {
      if (!details.isMainFrame && !appFrameNavigationAllowed(details)) details.preventDefault();
    });
    void win.loadURL(url).catch((error) => log(`chat window failed to load: ${error?.message ?? error}`));
    return true;
  }

  ipcMain.handle("chat-popout:open", guard("chat-popout:open", (_event, link) => openWindow(link)));

  return { openWindow, windows: () => [...open.values()].filter((win) => !win.isDestroyed()) };
}
