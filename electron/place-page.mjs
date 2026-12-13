// The place's page: the web page that shows the current place (this computer, a saved server, My Cloud, /home, /pair).
// Today it is the main window's own page, `BrowserWindow.webContents`, and the window a page belongs to is
// `BrowserWindow.fromWebContents`. When the window comes to own its top bar, the page moves into a child view of the
// window; main reaches the page, the window a sender belongs to and the page's area only through this module, so that
// move changes this file and nothing else. place-page.node-test.mjs fails on any other way in.
//
// No electron import: main installs what this needs once (installPlacePage), and node tests use fakes.
import localOrigin from "./local-origin.cjs";

let placeWindowNow = () => null;
let windowOfContents = () => null;
let focusedContents = () => null;
let allContents = () => [];

/**
 * `window()`: the window that shows the places (main's mainWindow), or null. `BrowserWindow` and `webContents`: Electron's,
 * for the window a sender belongs to and the page a menu command acts on.
 */
export function installPlacePage({ window, BrowserWindow = null, webContents = null }) {
  placeWindowNow = window;
  windowOfContents = (contents) => BrowserWindow?.fromWebContents(contents) ?? null;
  focusedContents = () => webContents?.getFocusedWebContents() ?? null;
  allContents = () => webContents?.getAllWebContents() ?? [];
}

/** The window that shows the places, while it is open; null before it opens and once it is destroyed. */
export function placeWindow() {
  const win = placeWindowNow();
  return win && !win.isDestroyed() ? win : null;
}

/**
 * The page `win` shows: for the place window, the place's page; for any other window, its own page. Today both are
 * `win.webContents`, which throws for a destroyed window as Electron's own getter does. Null for no window.
 */
export function pageOf(win) {
  return win ? win.webContents : null;
}

/** The place's page, while the place window is open; null otherwise. */
export function placePage() {
  const win = placeWindow();
  return win ? pageOf(win) : null;
}

/** Whether `contents` is the place's page. False when there is no page, so a check built on it fails closed. */
export function isPlacePage(contents) {
  const page = placePage();
  return Boolean(page) && contents === page;
}

/** Whether the place's page shows this computer's own server (the local origin). False when there is no page. */
export function placePageIsLocal() {
  return localOrigin.isLocalSender({ sender: placePage() });
}

/**
 * The window a sender (an IPC event's WebContents) belongs to, or null when it belongs to none: callers that gate on it
 * refuse then, never fall back to the main window.
 */
export function windowOf(sender) {
  return sender ? windowOfContents(sender) ?? null : null;
}

/** Whether an IPC event comes from the top frame of `win`'s page: not another window, another view, or a frame inside. */
export function fromPageOf(event, win) {
  if (!win || win.isDestroyed()) return false;
  const page = pageOf(win);
  return Boolean(page) && event?.sender === page && Boolean(event.senderFrame) && event.senderFrame === page.mainFrame;
}

/** The size of the area `win`'s page fills, `[width, height]`; today the window's whole content area. */
export function pageSize(win) {
  return win.getContentSize();
}

/** A rectangle given in `win`'s page coordinates, in the window's content coordinates (for a native view laid over it). */
export function pageToWindow(win, bounds) {
  return { ...bounds };
}

/**
 * The page a View menu command (Reload, Force Reload, Developer Tools, zoom) acts on: the page with keyboard focus, and
 * with `owner`, the page whose DevTools have it, exactly as Electron 43's own roles choose (menu-item-roles.ts). Null
 * when no page has focus.
 */
export function menuPage(owner = true) {
  const focused = focusedContents();
  if (!focused || !owner) return focused;
  return allContents().find((contents) => contents.devToolsWebContents === focused) ?? focused;
}
