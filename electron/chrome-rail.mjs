// The rail of places as the window's own chrome: this app's small page in a view of its own at the window's left edge,
// beside whichever place's page the window shows. Every place gets it, whatever that server runs, and no place's page
// ever reads the list of places: the rail's page is this app's own, and only main switches places.
//
// The page beside it leaves the rail its width: main tells each of its documents how wide the rail is (`rail:beside`),
// and the app's preload, which every page in the window gets, moves the page over by that much at any zoom. The room
// shows that page's frame colour, or its sidebar's beside a page that draws no frame, so main says which. The rail's
// sheets (＋, the list past eight) open over the whole window: while one is open the view covers the window,
// transparent but for the sheet, and goes back to its strip when it closes.
//
// The page beside the rail draws the window's frame (its top bar, with the traffic lights in it) when it says so, as each
// document does once it is on screen. One that doesn't, a Cloud or a server of the person's own on an older release,
// gets the window as that release made it: the traffic lights back where it left room for them, and the rail's places
// under them. A new document has the same few seconds as for the button before the window changes back.
//
// The rail wears the look of the page beside it, never one of its own: that page tells its skin and its theme's colours
// (`rail:look`), and paints its own frame colour under the rail (the preload), so the two read as one surface. A page on
// an older release tells only its skin.
//
// In a window whose frame the page beside draws, the places are tabs in that frame's top bar instead: the page says
// where in its bar they may go (`rail:tabs`), main puts the rail's view there, and the rail's page draws them as tabs.
// They show only for two places or more, and no button hides them. A page that leaves no such room (the frame turned off,
// Linux's own title bar, an older release) has the rail at its left edge. A new document has the same few seconds to say
// so, and the tabs stay where they were meanwhile; one still loading gets that long again, at most TABS_LOADING_GRACES
// times in all, since tabs left over a page that never said where they go take no clicks. A page that says it draws a bar
// of a release before the tabs has no room for them, and the rail goes to the edge at once. Every switch of place loads a
// new document, whose bar says a room squeezed to nothing until it hears there are several places: the tabs keep where
// they were through that too, for the same few seconds, so they never blink out and back on a switch.
//
// The person may hide it with a button on the page beside it. That page may be a Cloud or a server of their own on an
// older release with no such button, so the rail hides only beside a document that offered one; a new document has a
// few seconds to offer it, and the rail comes back beside one that doesn't, or that stops responding.

import { warmWorkspaces } from "./warm-workspaces.mjs";
import { PAGE_SETTLE_MS } from "./place-switch.mjs";
import { fromPageOf, pageOf } from "./place-page.mjs";
import { isKnownSkin } from "./skin-overlay.cjs";
import { FRAME_BAR_HEIGHT, TRAFFIC_LIGHTS, lightsInBar } from "./window-chrome.mjs";

export const CHROME_RAIL_WIDTH = 36;
export const CHROME_RAIL_PATH = "/rail";
/** The tabs' view lies over the page's top bar, which drags the window, and macOS gives a press there to the drag, not
 * to the view. A page from 0.1.203 on leaves its tabs' room out of the drag itself; a Cloud or server still on 0.1.202
 * doesn't, so the window does it for every document beside the rail. */
export const TABS_ROOM_CSS = "[data-window-drag] [data-frame-tabs-room] { -webkit-app-region: no-drag !important; }";

/** The tallest room for the tabs a page may ask for, in its own pixels: a top bar, never a cover for the page. */
export const TABS_ROOM_MAX_HEIGHT = 48;
/** A room narrower than one tab, in the window's points: the bar a page draws before it has heard there are several places
 * (WindowFrameBar's hairline, from 0.1.203 on, until its list of places arrives), not a room the tabs could stand in. */
export const TABS_ROOM_MIN_WIDTH = 28;

/** Whether a page's word for its tabs' room is a room squeezed to nothing (0 to TABS_ROOM_MIN_WIDTH wide), at its zoom. */
export function collapsedTabsRoom(value, zoom = 1) {
  const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const width = typeof value?.width === "number" && Number.isFinite(value.width) ? value.width * scale : NaN;
  return width >= 0 && width < TABS_ROOM_MIN_WIDTH;
}

/** The room a page leaves for the places' tabs along the window's top, in the window's points at the page's zoom; null
 * unless it is one. Security: the page beside may be any server's, and this places this app's own view over it. */
export function readTabsRoom(value, zoom = 1) {
  const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const given = (key) => (typeof value?.[key] === "number" && Number.isFinite(value[key]) ? value[key] : NaN);
  const x = given("x"), width = given("width"), height = given("height");
  if (!(x >= 0 && width > 0 && height > 0 && height <= TABS_ROOM_MAX_HEIGHT)) return null;
  return { x: Math.round(x * scale), width: Math.round(width * scale), height: Math.round(height * scale) };
}
/** What the rail's foot asks the page beside it to open: Plan & billing, Announcements, the keyboard shortcuts, About. */
export const RAIL_ACTIONS = Object.freeze(["team-map", "plan", "announcements", "shortcuts", "about", "usage", "storage"]);
/** How long a rail the person hid stays hidden, and a framed window stays framed, for the page's next document. */
export const RAIL_OFFER_GRACE_MS = 5_000;
/** The most of those few seconds a document still loading gets, in all, to say where its tabs go and that it draws the
 * frame: 15 s. A page of this app's says it within a second of arriving, loaded or not (measured: 30 to 840 ms), so this
 * is only ever reached by an older release's page that waits on its load; its tabs meanwhile lie over a bar that drags
 * the window, so they take no clicks, and three times the old wait bounds that. */
export const TABS_LOADING_GRACES = 3;

/** A theme's colour roles, as shared/theme-tokens.ts lists them (a test keeps the two the same). */
export const LOOK_COLOR_ROLES = Object.freeze([
  "app", "panel", "frame", "raised", "raised-hover", "card", "inset", "control", "composer", "composer-ring",
  "menu", "menu-hover", "menu-active", "hairline", "edge", "scrollbar",
  "ink", "ink-secondary", "ink-tertiary", "accent", "accent-border", "accent-text", "accent-ink", "focus",
  "bubble-user", "bubble-user-ink", "success", "success-ink", "danger", "danger-ink", "warning",
]);
// What a theme may paint on a page's root (src/lib/theme/runtime.ts), held to a theme file's own rules (shared/theme-tokens.ts).
const plainColor = (value) => value.length <= 200 && /^[#a-z0-9(),.%\s/+-]+$/i.test(value) && !/url|image|src|attr/i.test(value);
const LOOK_PAINT = new Map([
  ...LOOK_COLOR_ROLES.map((role) => [`--color-${role}`, plainColor]),
  ["--code-color-scheme", (value) => value === "light" || value === "dark"],
  ["--font-sans", (value) => value.length <= 300 && /^[\w\s"',.-]*$/.test(value)],
  ["--tracking-ui", (value) => value === "0"],
]);

/** A look a page sent, if it is one. Security: the page beside may be any server's, and the rail is this app's own page,
 * so a look carries a skin this app knows and only what a theme may paint, by the theme's own rules: nothing that ends
 * a declaration or fetches. */
export function readLook(value) {
  if (!value || typeof value !== "object" || !isKnownSkin(value.skin)) return null;
  const paint = value.paint && typeof value.paint === "object" ? Object.entries(value.paint) : [];
  const allowed = ([property, given]) => typeof given === "string" && LOOK_PAINT.get(property)?.(given) === true;
  return paint.every(allowed) ? { skin: value.skin, paint: Object.fromEntries(paint) } : null;
}

/** Chromium's net::ERR_ABORTED: a load replaced by another, not a page that failed. */
const ABORTED = -3;

/**
 * @param {{
 *   createView: (options: object) => any,
 *   preload: string,
 *   args: () => string[],
 *   url: () => string,
 *   wanted: () => boolean,
 *   prefs?: () => { railHidden(): boolean, setRailHidden(hidden: boolean): void, windowFrame?(): boolean } | null,
 *   changed?: () => void,
 *   log?: (line: string) => void,
 *   openComputer?: ((page: string) => unknown) | null,
 *   several?: () => boolean,
 * }} deps `url()`: the rail's page on this app's own server; `wanted()`: whether the window has a place to show it for
 * (railPlaces: everyone has one); `several()`: whether it has two or more, for the tabs; `args()`: the preload's arguments, as the window's own page gets them; `prefs()`:
 * where this desktop keeps the person's choice to hide it; `changed()`: the rail came or went beside the page.
 */
export function createChromeRail({ createView, preload, args, url, wanted, several = () => true, prefs = () => null, changed = () => {}, log = () => {}, openComputer = null }) {
  let view = null, win = null, shown = false, expanded = false, held = false;
  // The rail's page didn't load (this app's server was restarting): it loads again at the next refresh, or it stays a blank strip.
  let unloaded = false;
  // Whether the page beside draws the frame; the window opens as if it does (windowChromeOptions).
  let framed = true, frameGrace = null, lights = TRAFFIC_LIGHTS.framed;
  // Where the document beside leaves room for the tabs in its top bar; a new document may still say (`tabsGrace`).
  let tabs = null, tabsGrace = null;
  // The document beside the rail offered its button; a new one may still (`grace`); the page stopped responding.
  let offered = false, grace = null, hung = false, told = "";
  // How the page beside looks, told again to a rail's page that loads after that page said it: the skin main hears from
  // any of its documents, and the whole look its document told, which wins until the next document.
  let skin = null, look = null;
  const worn = () => look ?? (skin ? { skin, paint: {} } : null);
  const tellLook = () => { const now = worn(); if (now) rail.send("rail:look", now); };
  // Whether the page beside has announcements new to the person, for the dot on the rail's Announcements button. Null
  // until this document says: a page that never does (an older Cloud's, or one not past its sign-in) can't open what
  // the foot's buttons ask for, so the rail leaves them out.
  let unread = null;
  const alive = () => Boolean(win && !win.isDestroyed());
  const layout = () => {
    if (!view || !shown || !alive()) return;
    const [width, height] = win.getContentSize();
    if (tabs && !expanded) view.setBounds({ x: Math.min(tabs.x, width), y: 0, width: Math.max(0, Math.min(tabs.width, width - tabs.x)), height: Math.min(tabs.height, height) });
    else view.setBounds({ x: 0, y: 0, width: expanded ? width : Math.min(CHROME_RAIL_WIDTH, width), height });
  };
  const page = () => (alive() && !pageOf(win).isDestroyed() ? pageOf(win) : null);
  /** The page beside the rail moves over by its width (0: it has the whole window again). */
  const tellPage = () => page()?.send("rail:beside", shown && !tabs ? CHROME_RAIL_WIDTH : 0, framed);
  const choseHidden = () => prefs()?.railHidden() === true;
  /** Hidden by the person's choice, beside a document that can bring it back. */
  const hidden = () => choseHidden() && !hung && (offered || grace !== null);
  /** The tabs have no button that hides them: the page beside offers one only for the rail at its edge. */
  const pageState = () => ({ available: alive() && wanted() && !tabs && tabsGrace === null, hidden: choseHidden() });
  /** The document that offered the button hears when it would change. */
  const tellState = () => {
    const state = pageState(), key = JSON.stringify(state);
    if (!offered || key === told) return;
    told = key;
    page()?.send("rail:state", state);
  };
  const stopGrace = () => { clearTimeout(grace); grace = null; };
  const startGrace = () => {
    stopGrace();
    grace = setTimeout(() => { grace = null; rail.refresh(); }, RAIL_OFFER_GRACE_MS);
  };
  /** The traffic lights where the page beside makes room for them (macOS only): centred in its top bar of `height`, an
   * older page's when it doesn't say. A page that draws no frame has no room for the tabs either. */
  const frameDrawn = (next, height) => {
    clearTimeout(frameGrace); frameGrace = null;
    const at = next ? lightsInBar(height) : TRAFFIC_LIGHTS.unframed;
    if (at.x !== lights.x || at.y !== lights.y) { lights = at; if (alive()) win.setWindowButtonPosition?.(at); }
    // No frame, or the bar of a release before the tabs (it says no height, or its 28px one): no room for them there.
    if (!next || !(Number.isFinite(height) && height >= FRAME_BAR_HEIGHT)) placeTabs(null);
    if (next === framed) return;
    framed = next;
    rail.send("rail:framed", framed);
    if (shown) tellPage();
  };
  const stopTabsGrace = () => { clearTimeout(tabsGrace); tabsGrace = null; };
  /** A document still loading may not have said anything yet: it gets its few seconds again, up to TABS_LOADING_GRACES. */
  const loading = () => { try { return page()?.isLoadingMainFrame?.() === true; } catch { return false; } };
  /** A room the page says, from its bar: one squeezed to nothing while the tabs stand in a room and there are several
   * places to show is a bar that hasn't heard of them yet, so the tabs keep where they are, for its few seconds to hear:
   * a bar that never does leaves them no room, and they go to the window's edge rather than lie dead over it. */
  const roomSaid = (value, zoom) => {
    if (tabs && several() && collapsedTabsRoom(value, zoom)) { stopTabsGrace(); tabsGrace = setTimeout(() => placeTabs(null), RAIL_OFFER_GRACE_MS); return; }
    placeTabs(readTabsRoom(value, zoom));
  };
  /** The tabs go where the document beside said, or to the window's left edge as the rail (null). */
  const placeTabs = (next) => {
    stopTabsGrace();
    const moved = JSON.stringify(next) !== JSON.stringify(tabs);
    const was = shown;
    tabs = next;
    rail.refresh();
    if (!moved) return;
    rail.send("rail:tabs", tabs);
    if (shown) tellPage();
    if (was && shown) changed();
  };
  const awaitTabs = (left = TABS_LOADING_GRACES) => {
    stopTabsGrace();
    tabsGrace = setTimeout(() => (left > 1 && (loading() || finishPaint) ? awaitTabs(left - 1) : placeTabs(null)), RAIL_OFFER_GRACE_MS);
  };
  /** A framed window stays framed while the next document has its few seconds to say it draws the frame too. */
  const awaitFrame = (left = TABS_LOADING_GRACES) => {
    clearTimeout(frameGrace);
    frameGrace = framed ? setTimeout(() => (left > 1 && (loading() || finishPaint) ? awaitFrame(left - 1) : frameDrawn(false)), RAIL_OFFER_GRACE_MS) : null;
  };
  /** The page beside the rail has another document, or lost the one it had. */
  const nextDocument = () => {
    const keep = hidden();
    offered = false; hung = false; told = "";
    // The next document tells its own look, or its skin alone; the last one's theme isn't its.
    look = null;
    tellLook();
    if (unread !== null) { unread = null; rail.send("rail:unread", null); }
    if (keep) startGrace(); else stopGrace();
    awaitFrame();
    if (tabs) awaitTabs();
    rail.refresh();
  };
  /** The page beside the rail asks: the window's place page, in its main frame (never a frame inside it). */
  const pageBeside = (event) => Boolean(page()) && fromPageOf(event, win);
  const warm = warmWorkspaces();
  let paintTicket = 0, finishPaint = null;
  function pageSettled() {
    finishPaint?.();
    const contents = page();
    if (!contents || (!shown && !loading())) return;
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        contents.removeListener("did-navigate", waitForDocument);
        contents.removeListener("did-stop-loading", check);
        contents.removeListener("destroyed", finish);
        finishPaint = null;
        resolve();
      };
      const check = () => {
        if (!shown || contents !== page()) return finish();
        try { contents.send("rail:check-paint", paintTicket); } catch { finish(); }
      };
      const waitForDocument = () => {
        paintTicket++;
        contents.removeListener("did-stop-loading", check);
        if (loading()) contents.once("did-stop-loading", check);
        else check();
      };
      const timer = setTimeout(finish, PAGE_SETTLE_MS);
      timer.unref?.();
      finishPaint = finish;
      contents.once("destroyed", finish);
      contents.on("did-navigate", waitForDocument);
      waitForDocument();
    });
  }
  const load = (contents) => { void contents.loadURL(url()).catch((error) => log(`chrome rail: ${error?.message ?? error}`)); };
  const ensureView = () => {
    if (view) return view;
    view = createView({ webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, preload, additionalArguments: args() } });
    view.setBackgroundColor?.("#00000000");
    const contents = view.webContents;
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    const stay = (event, target) => { if (target !== url()) event.preventDefault(); };
    contents.on("will-navigate", stay);
    contents.on("will-redirect", stay);
    contents.on("render-process-gone", () => { log("chrome rail: its page went away; loading it again"); void contents.loadURL(url()).catch(() => {}); });
    contents.on("did-finish-load", () => { contents.send("rail:framed", framed); const now = worn(); if (now) contents.send("rail:look", now); contents.send("rail:unread", unread); contents.send("rail:tabs", tabs); });
    // Only a load's failing says so: the error page that replaces it finishes loading too.
    contents.on("did-fail-load", (_event, code, _description, _url, mainFrame) => { if (mainFrame && code !== ABORTED) unloaded = true; });
    load(contents);
    return view;
  };
  const rail = {
    pageSettled,
    accountChanged: warm.accountChanged,
    recent: warm.recent,
    /** The window the rail stands beside: its size moves the rail, and each of its documents gets the room again. */
    attach(next) {
      win = next;
      shown = false; expanded = false; held = false; offered = false; hung = false; told = "";
      skin = null; look = null; tabs = null;
      framed = prefs()?.windowFrame?.() !== false;
      lights = framed ? TRAFFIC_LIGHTS.framed : TRAFFIC_LIGHTS.unframed;
      // The window's first document has the same time as any other to offer the button, to draw the frame and to say
      // where its tabs go.
      if (choseHidden()) startGrace(); else stopGrace();
      awaitFrame();
      if (framed) awaitTabs(); else stopTabsGrace();
      win.on("resize", layout);
      const contents = pageOf(win);
      // Each new document is told again, once it is ready.
      contents.on("dom-ready", () => {
        void contents.insertCSS?.(TABS_ROOM_CSS)?.catch?.((error) => log(`chrome rail: ${error?.message ?? error}`));
        if (shown) tellPage();
      });
      contents.on("did-navigate", nextDocument);
      const failed = () => { finishPaint?.(); nextDocument(); };
      contents.on("render-process-gone", failed);
      // Electron 43 reports an error page that replaced the document here, not as did-navigate.
      contents.on("did-fail-load", (_event, code, _description, _url, mainFrame) => { if (mainFrame && code !== ABORTED) failed(); });
      contents.on("unresponsive", () => { hung = true; rail.refresh(); });
      contents.on("responsive", () => { hung = false; rail.refresh(); });
      win.once("closed", () => {
        warm.clear();
        finishPaint?.();
        if (view && !view.webContents.isDestroyed()) view.webContents.close?.({ waitForBeforeUnload: false });
        stopGrace(); stopTabsGrace(); clearTimeout(frameGrace); frameGrace = null;
        view = null; win = null; shown = false; expanded = false; offered = false;
      });
      rail.refresh();
    },
    /** Shown while there is a place to show (railPlaces) and the person hasn't hidden it, or as tabs while there are two
     * or more; the page beside it has the whole window otherwise. */
    refresh() {
      const on = alive() && (held || (wanted() && (tabs ? several() : tabsGrace === null && !hidden())));
      if (view && unloaded && on) { unloaded = false; load(view.webContents); }
      if (on === shown) layout();
      else {
        shown = on;
        if (on) {
          win.contentView.addChildView(ensureView());
          layout();
        } else {
          expanded = false;
          if (view) win.contentView.removeChildView(view);
        }
        tellPage();
        changed();
      }
      tellState();
    },
    /** A sheet the rail's page shows for the page beside it (the person's accounts): the rail's page is up meanwhile, even
     * for someone who hid the rail. */
    holdOpen(on) {
      held = on === true;
      rail.refresh();
    },
    /** A sheet of the rail's is open: the view covers the window until it closes. */
    expand(on) {
      const was = expanded;
      expanded = on === true && shown;
      layout();
      // The keyboard goes with the sheet, and back to the page once it closes.
      if (expanded) view?.webContents.focus();
      else if (was) page()?.focus?.();
    },
    /** The rail's own page asks (never a place's page). */
    owns: (event) => Boolean(view && event?.sender === view.webContents && event.senderFrame === view.webContents.mainFrame),
    shown: () => shown,
    framed: () => framed,
    expanded: () => expanded,
    tabs: () => tabs,
    /** The rail's page asks for the whole window while a sheet of its own is open, and gives it back after. The page
     * beside it offers the button that hides and shows it; asking is the offer, made again by each document. */
    install(ipcMain) {
      warm.install(ipcMain, pageBeside);
      ipcMain.on("rail:painted", (event, ticket) => {
        if (ticket === paintTicket && pageBeside(event)) finishPaint?.();
      });
      ipcMain.handle("rail:expand", (event, on) => {
        if (!rail.owns(event)) throw new Error("rail:expand is only available to the window's rail");
        rail.expand(on === true);
      });
      // Security: the page beside the rail learns only whether there is one to hide, never the places on it.
      const fromPage = (channel, act) => ipcMain.handle(channel, (event, ...values) => {
        if (!pageBeside(event)) throw new Error(`${channel} is only available to the page beside the window's rail`);
        offered = true; stopGrace();
        act(...values);
        const state = pageState();
        told = JSON.stringify(state);
        rail.refresh();
        return state;
      });
      fromPage("rail:offer", () => {});
      fromPage("rail:hide", (hide) => prefs()?.setRailHidden(hide === true));
      // A Cloud's page beside the rail can't list or open places; it may ask for This computer, with a settings page.
      ipcMain.handle("rail:open-computer", (event, page) => {
        if (!pageBeside(event)) throw new Error("rail:open-computer is only available to the page beside the window's rail");
        if (!openComputer) throw new Error("rail:open-computer is not available");
        return openComputer(typeof page === "string" && /^[a-z-]{1,32}$/.test(page) ? page : "");
      });
      // Security: the rail's page names one of a fixed few things for the page beside it to open; it never reaches into that page.
      ipcMain.handle("rail:act", (event, action) => {
        if (!rail.owns(event)) throw new Error("rail:act is only available to the window's rail");
        if (!RAIL_ACTIONS.includes(action)) throw new Error(`rail:act opens only ${RAIL_ACTIONS.join(", ")}`);
        page()?.send("rail:act", action);
        page()?.focus?.();
      });
      ipcMain.handle("rail:unread", (event, on) => {
        if (!pageBeside(event)) throw new Error("rail:unread is only available to the page beside the window's rail");
        unread = on === true;
        rail.send("rail:unread", unread);
      });
      // Every page tells its look as it changes; only the page beside the rail's is the rail's to wear.
      ipcMain.on("rail:look", (event, value) => {
        const next = pageBeside(event) ? readLook(value) : null;
        if (next) { look = next; tellLook(); }
      });
      ipcMain.handle("rail:draws-frame", (event, drawn, height) => {
        if (!pageBeside(event)) throw new Error("rail:draws-frame is only available to the page beside the window's rail");
        frameDrawn(drawn !== false, height);
      });
      ipcMain.handle("rail:tabs", (event, room) => {
        if (!pageBeside(event)) throw new Error("rail:tabs is only available to the page beside the window's rail");
        roomSaid(room, pageOf(win).getZoomFactor?.() ?? 1);
      });
    },
    /** The page beside the rail wears this skin: the rail's page wears it now, and whenever it loads again, unless that
     * page's document told its whole look. */
    wearSkin(next) {
      skin = next;
      tellLook();
    },
    /** Tells the rail's page something (the places changed, the capabilities). */
    send(channel, ...values) {
      if (view && !view.webContents.isDestroyed()) view.webContents.send(channel, ...values);
    },
  };
  return rail;
}
