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
// The page beside may ask for the rail on its side, as a strip of tabs in the room it leaves in its own top bar
// (`rail:top`, with that room). The view then sits there and the page gets its whole width back; the next document
// has to ask again, so a page that leaves no such room (an older release) has the rail at its left edge as before.
//
// The person may hide it with a button on the page beside it. That page may be a Cloud or a server of their own on an
// older release with no such button, so the rail hides only beside a document that offered one; a new document has a
// few seconds to offer it, and the rail comes back beside one that doesn't, or that stops responding.

import { isKnownSkin } from "./skin-overlay.cjs";
import { TRAFFIC_LIGHTS } from "./window-chrome.mjs";

export const CHROME_RAIL_WIDTH = 36;
export const CHROME_RAIL_PATH = "/rail";
/** The tallest strip a page may ask for: a top bar's height, never a cover for the page. */
export const RAIL_STRIP_MAX_HEIGHT = 48;
/** The lowest a strip may reach from the window's top: the page's top bar and the first row under it, no further. */
export const RAIL_STRIP_MAX_BOTTOM = 120;
/** How long a strip takes to slide along its row. */
const STRIP_SLIDE_MS = 180;
/** Where a strip is drawn now: `strip`, or on its way there from `slide.from` (`done` 0 to 1, eased out). */
export function stripAt(strip, slide) {
  if (!strip || !slide || !(slide.done < 1)) return strip;
  const eased = 1 - (1 - Math.max(0, slide.done)) ** 3, between = (from, to) => Math.round(from + (to - from) * eased);
  return { ...strip, x: between(slide.from.x, strip.x), width: between(slide.from.width, strip.width) };
}

/** The room a page leaves for the rail near its top (its top bar, or the first row of its sidebar), in the window's own
 * points: null unless it is a real strip. No y is the window's top. */
export function readStrip(value, zoom = 1) {
  const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const point = (given) => (typeof given === "number" && Number.isFinite(given) ? Math.round(given * scale) : NaN);
  const x = point(value?.x), y = value?.y === undefined ? 0 : point(value.y), width = point(value?.width), height = point(value?.height);
  return x >= 0 && y >= 0 && width > 0 && height > 0 && height <= RAIL_STRIP_MAX_HEIGHT && y + height <= RAIL_STRIP_MAX_BOTTOM ? { x, y, width, height } : null;
}
/** What the rail's foot asks the page beside it to open: Plan & billing, Announcements, the keyboard shortcuts, About. */
export const RAIL_ACTIONS = Object.freeze(["team-map", "plan", "announcements", "shortcuts", "about"]);
/** How long a rail the person hid stays hidden, and a framed window stays framed, for the page's next document. */
export const RAIL_OFFER_GRACE_MS = 5_000;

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

/** How long the rail's page takes to fade out (styles.css) before its tucked view goes out of sight. */
const TUCK_FADE_MS = 200;

/** ⌃1–9 on macOS, where ⌘1–9 picks a bot: the place it opens. Elsewhere Ctrl+1–9 is the bots' key, so none. */
export function placeKey(input, platform = process.platform) {
  if (platform !== "darwin" || input?.type !== "keyDown" || !input.control || input.meta || input.alt || input.shift) return null;
  return typeof input.key === "string" && /^[1-9]$/.test(input.key) ? Number(input.key) : null;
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
 * }} deps `url()`: the rail's page on this app's own server; `wanted()`: whether the window has a place to show it for
 * (railPlaces: everyone has one); `args()`: the preload's arguments, as the window's own page gets them; `prefs()`:
 * where this desktop keeps the person's choice to hide it; `changed()`: the rail came or went beside the page.
 */
export function createChromeRail({ createView, preload, args, url, wanted, prefs = () => null, changed = () => {}, log = () => {}, openComputer = null, platform = process.platform }) {
  let view = null, win = null, shown = false, expanded = false, held = false;
  // The rail's page didn't load (this app's server was restarting): it loads again at the next refresh, or it stays a blank strip.
  let unloaded = false;
  // Whether the page beside draws the frame; the window opens as if it does (windowChromeOptions).
  let framed = true, frameGrace = null;
  // The document beside the rail offered its button; a new one may still (`grace`); the page stopped responding.
  let offered = false, grace = null, hung = false, told = "";
  // The room the document beside leaves for the rail in its top bar, while it asks for the rail there; tucked away with
  // that bar's other contents, and out of sight (`veiled`) once the rail's page has faded.
  let strip = null, tucked = false, veiled = false, veilTimer = null;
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
  // A strip that only moves along its row (full screen takes the traffic lights away) slides there instead of jumping.
  let slide = null;
  const stopSlide = () => { clearInterval(slide?.timer); slide = null; };
  const layout = () => {
    if (!view || !shown || !alive()) return;
    const [width, height] = win.getContentSize();
    const at = stripAt(strip, slide && { from: slide.from, done: (Date.now() - slide.began) / STRIP_SLIDE_MS });
    view.setVisible?.(!(veiled && at && !expanded));
    if (at && !expanded) view.setBounds({ x: Math.min(at.x, width), y: Math.min(at.y, height), width: Math.max(0, Math.min(at.width, width - at.x)), height: Math.max(0, Math.min(at.height, height - at.y)) });
    else view.setBounds({ x: 0, y: 0, width: expanded ? width : Math.min(CHROME_RAIL_WIDTH, width), height });
  };
  const page = () => (alive() && !win.webContents.isDestroyed() ? win.webContents : null);
  /** The page beside the rail moves over by its width (0: it has the whole window again). */
  // The third word: the window is full screen, where macOS shows no traffic lights and the top bar starts at its edge.
  const tellPage = () => page()?.send("rail:beside", shown && !strip ? CHROME_RAIL_WIDTH : 0, framed, win.isFullScreen?.() === true);
  const choseHidden = () => prefs()?.railHidden() === true;
  /** Hidden by the person's choice, beside a document that can bring it back. A strip of tabs has no button that hides it. */
  const hidden = () => !strip && choseHidden() && !hung && (offered || grace !== null);
  const pageState = () => ({ available: alive() && wanted(), hidden: choseHidden() });
  /** The document that offered the button hears when it would change. */
  const tellState = () => {
    const state = pageState(), key = JSON.stringify(state);
    if (!offered || key === told) return;
    told = key;
    page()?.send("rail:state", state);
  };
  const stopGrace = () => { clearTimeout(grace); grace = null; };
  const tuck = (on) => {
    if (on === tucked) return;
    tucked = on;
    clearTimeout(veilTimer); veilTimer = null;
    rail.send("rail:tucked", on);
    if (on) veilTimer = setTimeout(() => { veilTimer = null; veiled = true; layout(); }, TUCK_FADE_MS);
    else { veiled = false; layout(); }
  };
  const startGrace = () => {
    stopGrace();
    grace = setTimeout(() => { grace = null; rail.refresh(); }, RAIL_OFFER_GRACE_MS);
  };
  /** The traffic lights where the page beside makes room for them (macOS only), and the rail's page told. */
  const frameDrawn = (next) => {
    clearTimeout(frameGrace); frameGrace = null;
    if (next === framed) return;
    framed = next;
    if (alive()) win.setWindowButtonPosition?.(framed ? TRAFFIC_LIGHTS.framed : TRAFFIC_LIGHTS.unframed);
    rail.send("rail:framed", framed);
    if (shown) tellPage();
  };
  /** A framed window stays framed while the next document has its few seconds to say it draws the frame too. */
  const awaitFrame = () => {
    clearTimeout(frameGrace);
    frameGrace = framed ? setTimeout(() => frameDrawn(false), RAIL_OFFER_GRACE_MS) : null;
  };
  /** The page beside the rail has another document, or lost the one it had. */
  const nextDocument = () => {
    if (strip) { strip = null; rail.send("rail:strip", null); }
    tuck(false);
    const keep = hidden();
    offered = false; hung = false; told = "";
    // The next document tells its own look, or its skin alone; the last one's theme isn't its.
    look = null;
    tellLook();
    if (unread !== null) { unread = null; rail.send("rail:unread", null); }
    if (keep) startGrace(); else stopGrace();
    awaitFrame();
    rail.refresh();
  };
  /** The page beside the rail asks: the window's own page, in its main frame (never a frame inside it). */
  const pageBeside = (event) => Boolean(page() && event?.sender === win.webContents && event.senderFrame === win.webContents.mainFrame);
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
    contents.on("did-finish-load", () => { contents.send("rail:framed", framed); const now = worn(); if (now) contents.send("rail:look", now); contents.send("rail:unread", unread); contents.send("rail:strip", strip); contents.send("rail:tucked", tucked); });
    // Only a load's failing says so: the error page that replaces it finishes loading too.
    contents.on("did-fail-load", (_event, code, _description, _url, mainFrame) => { if (mainFrame && code !== ABORTED) unloaded = true; });
    load(contents);
    return view;
  };
  const rail = {
    /** The window the rail stands beside: its size moves the rail, and each of its documents gets the room again. */
    attach(next) {
      win = next;
      shown = false; expanded = false; held = false; offered = false; hung = false; told = ""; strip = null; tucked = false; veiled = false;
      skin = null; look = null;
      framed = prefs()?.windowFrame?.() !== false;
      // The window's first document has the same time as any other to offer the button and to draw the frame.
      if (choseHidden()) startGrace(); else stopGrace();
      awaitFrame();
      win.on("resize", layout);
      win.on("enter-full-screen", tellPage);
      win.on("leave-full-screen", tellPage);
      const contents = win.webContents;
      // Each new document is told again, once it is ready.
      contents.on("dom-ready", () => { if (shown) tellPage(); });
      contents.on("did-navigate", nextDocument);
      contents.on("render-process-gone", nextDocument);
      // Electron 43 reports an error page that replaced the document here, not as did-navigate.
      contents.on("did-fail-load", (_event, code, _description, _url, mainFrame) => { if (mainFrame && code !== ABORTED) nextDocument(); });
      contents.on("unresponsive", () => { hung = true; rail.refresh(); });
      // Main takes ⌃1–9 before the page beside (where Ctrl is the bots' key off macOS), and the rail's page opens that place.
      contents.on("before-input-event", (event, input) => {
        const place = placeKey(input, platform);
        if (place === null || !shown || !view) return;
        event.preventDefault();
        rail.send("rail:place-key", place);
      });
      contents.on("responsive", () => { hung = false; rail.refresh(); });
      win.once("closed", () => {
        if (view && !view.webContents.isDestroyed()) view.webContents.close?.({ waitForBeforeUnload: false });
        stopGrace(); stopSlide(); clearTimeout(frameGrace); frameGrace = null; clearTimeout(veilTimer); veilTimer = null;
        view = null; win = null; shown = false; expanded = false; offered = false;
      });
      rail.refresh();
    },
    /** Shown while there is a place to show (railPlaces) and the person hasn't hidden it; the page beside it has the
     * whole window otherwise. */
    refresh() {
      const on = alive() && ((wanted() && !hidden()) || held);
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
    /** The rail's page asks for the whole window while a sheet of its own is open, and gives it back after. The page
     * beside it offers the button that hides and shows it; asking is the offer, made again by each document. */
    install(ipcMain) {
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
        unread = on === null ? null : on === true;
        rail.send("rail:unread", unread);
      });
      // The page beside only says where in its own top bar the rail may sit: main keeps that to a thin strip at the
      // window's top, and the rail's page hears the strip so its sheets open from the right place.
      ipcMain.handle("rail:top", (event, room) => {
        if (!pageBeside(event)) throw new Error("rail:top is only available to the page beside the window's rail");
        const next = readStrip(room, win.webContents.getZoomFactor?.() ?? 1);
        if (JSON.stringify(next) === JSON.stringify(strip)) return;
        const moved = Boolean(next) !== Boolean(strip);
        stopSlide();
        if (strip && next && strip.y === next.y && strip.height === next.height && !expanded) {
          slide = { from: strip, began: Date.now(), timer: setInterval(() => { if (!alive() || Date.now() - slide.began >= STRIP_SLIDE_MS) stopSlide(); layout(); }, 16) };
        }
        strip = next;
        if (!strip) tuck(false);
        if (moved) { rail.refresh(); if (shown) tellPage(); }
        layout();
        rail.send("rail:strip", strip);
      });
      // Every page tells its look as it changes; only the page beside the rail's is the rail's to wear.
      ipcMain.on("rail:look", (event, value) => {
        const next = pageBeside(event) ? readLook(value) : null;
        if (next) { look = next; tellLook(); }
      });
      // Security: a page beside tucks away only the tabs it asked for in its own top bar, which a room of a point wide
      // already could; the rail at the window's edge, and its sheets, stay in sight.
      ipcMain.handle("rail:tuck", (event, on) => {
        if (!pageBeside(event)) throw new Error("rail:tuck is only available to the page beside the window's rail");
        tuck(on === true);
      });
      ipcMain.handle("rail:draws-frame", (event, drawn) => {
        if (!pageBeside(event)) throw new Error("rail:draws-frame is only available to the page beside the window's rail");
        frameDrawn(drawn !== false);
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
