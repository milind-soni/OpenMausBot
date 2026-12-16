// The place's page: the web page that shows the current place (this computer, a saved server, My Cloud, /home, /pair).
// By default it is the main window's own page, `BrowserWindow.webContents`, and the window a page belongs to is
// `BrowserWindow.fromWebContents`. When the window comes to own its top bar, the page moves into a child view of the
// window; main reaches the page, the window a sender belongs to and the page's area only through this module, so that
// move changes this file and the making of the window only. place-page.node-test.mjs fails on any other way in.
//
// No electron import: main installs what this needs once (installPlacePage), and node tests use fakes.
//
// Behind an internal launch switch (PAGE_VIEW_SWITCH, off unless the app is started with it; no setting shows it), the
// place's page is instead the page of a child view that fills the place window's whole content area, and the window's own
// page stays blank, with no preload. Main lays that view out on every resize, and this module answers the view's page
// wherever the place's page is asked for.
import localOrigin from "./local-origin.cjs";

let placeWindowNow = () => null;
let windowOfContents = () => null;
let focusedContents = () => null;
let allContents = () => [];
let createPageView = null;
let quitAsked = () => false;
let quitAgain = () => {};
let pagePlaced = () => {};
/** The place window's page view, by window, while the switch is on. */
const pageViews = new WeakMap();

/** The internal switch that puts the place's page in a child view of its own: `--omb-place-page-view`. */
export const PAGE_VIEW_SWITCH = "omb-place-page-view";
/** The place window's own page while its place's page is in a view: blank, no preload, nothing it may run. */
export const BLANK_PAGE_PREFERENCES = Object.freeze({ contextIsolation: true, sandbox: true, nodeIntegration: false });
/** The window's events after which the page view is laid out again. */
const LAYOUT_EVENTS = ["resize", "maximize", "unmaximize", "restore", "enter-full-screen", "leave-full-screen", "enter-html-full-screen", "leave-html-full-screen"];
/** The longest a closing window or a quit waits for the page view's beforeunload and unload before it goes anyway. */
export const PAGE_UNLOAD_MS = 3_000;

/** Whether this launch asked for the place's page in a view of its own: Electron's `app.commandLine`. */
export function pageViewWanted(commandLine) {
  return Boolean(commandLine?.hasSwitch?.(PAGE_VIEW_SWITCH));
}

/**
 * `window()`: the window that shows the places (main's mainWindow), or null. `BrowserWindow` and `webContents`: Electron's,
 * for the window a sender belongs to and the page a menu command acts on. `createView`: makes Electron's WebContentsView,
 * given only when the place's page goes in a view of its own (pageViewWanted). `quitting()`: whether the app is quitting,
 * and `quit()`, Electron's app.quit: a quit that waited on the page view's unload is asked for again. `placed(win, page)`:
 * told of a page put in a view of its own, last thing as it is placed (main's launch timing watches that page's loads).
 */
export function installPlacePage({ window, BrowserWindow = null, webContents = null, createView = null, quitting = () => false, quit = () => {}, placed = () => {} }) {
  placeWindowNow = window;
  windowOfContents = (contents) => BrowserWindow?.fromWebContents(contents) ?? null;
  focusedContents = () => webContents?.getFocusedWebContents() ?? null;
  allContents = () => webContents?.getAllWebContents() ?? [];
  createPageView = createView;
  quitAsked = quitting;
  quitAgain = quit;
  pagePlaced = placed;
}

/** The web preferences the place window is made with: the page's own, or with the page in a view, a blank page's. */
export function placeWindowPreferences(pagePreferences) {
  return createPageView ? BLANK_PAGE_PREFERENCES : pagePreferences;
}

/** Where the place's page lies in `win`'s content area: all of it. */
export function pageBounds(win) {
  const [width, height] = win.getContentSize();
  return { x: 0, y: 0, width, height };
}

/**
 * With the switch on, puts the place's page in a view of its own that fills `win`, made with `pagePreferences` (the
 * preload and arguments the window's own page would have had), under every other view, and keeps it laid out, focused
 * when the window is, and unloaded before the window closes. Returns that page; null with the switch off, when nothing
 * changes. Main calls this as soon as the window is made, before the rail is laid over the page. The window takes its
 * own page's title by itself, not a view's: main's title handler gives the window the returned page's title.
 */
export function placePageIn(win, pagePreferences) {
  if (!createPageView) return null;
  const view = createPageView({ webPreferences: pagePreferences });
  const page = view.webContents;
  // See-through until the page paints, as the window's own page was: the window's background shows, skin changes included.
  view.setBackgroundColor?.("#00000000");
  win.contentView.addChildView(view, 0);
  pageViews.set(win, view);
  const layout = () => { if (!win.isDestroyed()) view.setBounds(pageBounds(win)); };
  layout();
  for (const event of LAYOUT_EVENTS) win.on(event, layout);
  // Electron gives the keyboard to the window's own page when the window gains focus and no other view has it.
  win.on("focus", () => {
    const now = focusedContents();
    if (!page.isDestroyed() && (!now || now === win.webContents)) page.focus();
  });
  // Nothing ever loads in the window's own page.
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  // Electron runs a window's own page's beforeunload and unload before the window closes, and before a quit goes on; a
  // view's page would outlive its window, and a quit would end it unloaded. So a close the window would go through with
  // waits for the page view to unload and be gone (PAGE_UNLOAD_MS at most), then closes the window, or quits, again.
  // Registered after the window's other close listeners (main's are added as it is made), so a close one of them keeps
  // from happening (Windows hides to the tray) leaves the page as it is.
  let unloaded = false, unloading = false;
  const unload = (then) => {
    if (unloading) return;
    unloading = true;
    const done = () => { if (unloaded) return; unloaded = true; clearTimeout(timer); then(); };
    const timer = setTimeout(done, PAGE_UNLOAD_MS);
    page.once("destroyed", done);
    page.on("will-prevent-unload", (event) => event.preventDefault());
    page.close({ waitForBeforeUnload: true });
  };
  process.nextTick(() => win.on("close", (event) => {
    if (unloaded || event.defaultPrevented || page.isDestroyed()) return;
    event.preventDefault();
    unload(() => {
      if (quitAsked()) quitAgain();
      else if (!win.isDestroyed()) win.close();
    });
  }));
  // A window destroyed without closing, or a page still there once the wait ran out: the page goes with the window.
  win.once("closed", () => {
    if (!page.isDestroyed()) page.close();
  });
  pagePlaced(win, page);
  return page;
}

/** Whether `win`'s page is in a view of its own that is one of the window's views (smoke tests ask). */
export function pageInView(win) {
  const view = win ? pageViews.get(win) : undefined;
  return Boolean(view) && !win.isDestroyed() && win.contentView.children.includes(view);
}

/** The window that shows the places, while it is open; null before it opens and once it is destroyed. */
export function placeWindow() {
  const win = placeWindowNow();
  return win && !win.isDestroyed() ? win : null;
}

/**
 * The page `win` shows: for the place window, the place's page; for any other window, its own page. Both are
 * `win.webContents`, which throws for a destroyed window as Electron's own getter does, unless the place's page is in a
 * view of its own (placePageIn): then it is that view's page. Null for no window.
 */
export function pageOf(win) {
  if (!win) return null;
  const view = pageViews.get(win);
  return view ? view.webContents : win.webContents;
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

/** The size of the area `win`'s page fills, `[width, height]`: the window's whole content area, or its page view's. */
export function pageSize(win) {
  if (!pageViews.has(win)) return win.getContentSize();
  const { width, height } = pageBounds(win);
  return [width, height];
}

/** A rectangle given in `win`'s page coordinates, in the window's content coordinates (for a native view laid over it). */
export function pageToWindow(win, bounds) {
  if (!pageViews.has(win)) return { ...bounds };
  const at = pageBounds(win);
  return { ...bounds, x: bounds.x + at.x, y: bounds.y + at.y };
}

/**
 * The page a View menu command (Reload, Force Reload, Developer Tools, zoom) acts on: the page with keyboard focus, and
 * with `owner`, the page whose DevTools have it, exactly as Electron 43's own roles choose (menu-item-roles.ts). Null
 * when no page has focus.
 */
export function menuPage(owner = true) {
  let focused = focusedContents();
  // The place window's own blank page, should it have the keyboard, stands for the place's page in its view.
  const win = focused && createPageView ? windowOfContents(focused) : null;
  if (win && pageViews.has(win) && !win.isDestroyed() && win.webContents === focused) focused = pageOf(win);
  if (!focused || !owner) return focused;
  return allContents().find((contents) => contents.devToolsWebContents === focused) ?? focused;
}
