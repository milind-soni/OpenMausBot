import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

import { THEME_COLOR_ROLES } from "../shared/theme-tokens.ts";
import { CHROME_RAIL_PATH, CHROME_RAIL_WIDTH, LOOK_COLOR_ROLES, RAIL_OFFER_GRACE_MS, TABS_LOADING_GRACES, TABS_ROOM_CSS, TABS_ROOM_MAX_HEIGHT, TABS_ROOM_MIN_WIDTH, collapsedTabsRoom, createChromeRail, readLook, readTabsRoom } from "./chrome-rail.mjs";
import { TRAFFIC_LIGHTS, lightsInBar } from "./window-chrome.mjs";

const RAIL = "http://127.0.0.1:8799/rail";

/** The app's window: its page (what it is told, and the rail's state once it asked) and the views laid over it. */
function appWindow() {
  const page = Object.assign(new EventEmitter(), { mainFrame: { id: "page-frame" }, told: [], states: [], acts: [], css: [], focused: 0, destroyed: false,
    insertCSS(css) { this.css.push(css); return Promise.resolve("key"); },
    send(channel, value) { if (channel === "rail:beside") this.told.push(value); if (channel === "rail:state") this.states.push(value); if (channel === "rail:act") this.acts.push(value); },
    focus() { this.focused++; }, isDestroyed() { return this.destroyed; } });
  const children = [];
  const win = Object.assign(new EventEmitter(), { webContents: page, size: [1440, 900], destroyed: false, lights: [],
    getContentSize() { return this.size; }, isDestroyed() { return this.destroyed; }, setWindowButtonPosition(point) { this.lights.push(point); },
    contentView: { addChildView: (view) => children.push(view), removeChildView: (view) => children.splice(children.indexOf(view), 1) } });
  return { win, page, children };
}

function viewMaker() {
  const made = [];
  const createView = (options) => {
    const contents = Object.assign(new EventEmitter(), { mainFrame: { id: "rail-frame" }, loaded: [], sent: [], focused: 0, closed: false, opener: null,
      loadURL(url) { this.loaded.push(url); return Promise.resolve(); }, setWindowOpenHandler(handler) { this.opener = handler; },
      send(channel, ...values) { this.sent.push([channel, ...values]); }, focus() { this.focused++; }, isDestroyed() { return this.closed; }, close() { this.closed = true; } });
    const view = { options, webContents: contents, bounds: null, background: null, setBounds(bounds) { this.bounds = bounds; }, setBackgroundColor(color) { this.background = color; } };
    made.push(view);
    return view;
  };
  return { made, createView };
}

function world({ wanted = true, hidden = false, frame = true, openComputer = null } = {}) {
  const { win, page, children } = appWindow();
  const { made, createView } = viewMaker();
  const state = { wanted, hidden, changes: 0 };
  const prefs = { railHidden: () => state.hidden, setRailHidden: (value) => { state.hidden = value; }, windowFrame: () => frame };
  const rail = createChromeRail({ createView, preload: "/app/preload.cjs", args: () => ["--omb-local-origin=http://127.0.0.1:8799", "--omb-company-desktop=1"], url: () => RAIL,
    wanted: () => state.wanted, prefs: () => prefs, changed: () => { state.changes++; }, openComputer });
  const handlers = new Map(), listeners = new Map();
  rail.install({ handle: (channel, handler) => handlers.set(channel, handler), on: (channel, listener) => listeners.set(channel, listener) });
  /** The page beside the rail asks, from its main frame. */
  const ask = (channel, ...values) => handlers.get(channel)({ sender: page, senderFrame: page.mainFrame }, ...values);
  /** A page says something without waiting for an answer: the page beside the rail unless another is named. */
  const say = (channel, value, from = { sender: page, senderFrame: page.mainFrame }) => listeners.get(channel)(from, value);
  /** The rail stands beside the window, whose page draws no top bar of its own for the tabs: they are at its left edge. */
  const attach = (into = win) => { rail.attach(into); handlers.get("rail:tabs")({ sender: into.webContents, senderFrame: into.webContents.mainFrame }, null); };
  return { rail, win, page, children, made, state, handlers, ask, say, attach, settle: () => new Promise((resolve) => setImmediate(resolve)) };
}

test("two places or more: the rail's own page in a view at the window's left edge, and the page beside it moves over", async () => {
  const w = world();
  w.attach();
  await w.settle();
  assert.equal(w.made.length, 1);
  const [view] = w.made;
  assert.deepEqual(w.children, [view]);
  assert.deepEqual(view.bounds, { x: 0, y: 0, width: CHROME_RAIL_WIDTH, height: 900 });
  assert.equal(view.background, "#00000000", "transparent where the rail draws nothing");
  assert.deepEqual(view.webContents.loaded, [RAIL]);
  assert.deepEqual(view.options.webPreferences, { contextIsolation: true, sandbox: true, nodeIntegration: false, preload: "/app/preload.cjs",
    additionalArguments: ["--omb-local-origin=http://127.0.0.1:8799", "--omb-company-desktop=1"] });
  assert.deepEqual(w.page.told, [CHROME_RAIL_WIDTH], "the page beside it is told how wide the rail is");
  w.win.size = [1000, 700];
  w.win.emit("resize");
  assert.deepEqual(view.bounds, { x: 0, y: 0, width: CHROME_RAIL_WIDTH, height: 700 }, "the rail follows the window's height");
  assert.equal(w.rail.shown(), true);
});

test("a sheet of the rail's covers the whole window until it closes; only the rail's page may ask", async () => {
  const w = world();
  const handlers = w.handlers;
  w.attach();
  const [view] = w.made;
  const fromRail = { sender: view.webContents, senderFrame: view.webContents.mainFrame };
  handlers.get("rail:expand")(fromRail, true);
  assert.deepEqual(view.bounds, { x: 0, y: 0, width: 1440, height: 900 });
  assert.equal(view.webContents.focused, 1, "the sheet takes the keyboard");
  handlers.get("rail:expand")(fromRail, false);
  assert.deepEqual(view.bounds, { x: 0, y: 0, width: CHROME_RAIL_WIDTH, height: 900 });
  for (const event of [{ sender: w.page, senderFrame: w.page.mainFrame }, { sender: view.webContents, senderFrame: { id: "an-iframe" } }, {}]) {
    assert.throws(() => handlers.get("rail:expand")(event, true), /only available to the window's rail/);
  }
  assert.equal(w.rail.owns(fromRail), true);
  assert.equal(w.rail.owns({ sender: w.page, senderFrame: w.page.mainFrame }), false, "a place's page is never the rail");
});

test("every document beside the rail has its tabs' room taken out of the window's drag, an older Cloud's page too", () => {
  const w = world();
  w.attach();
  w.page.emit("dom-ready");
  w.page.emit("did-navigate");
  w.page.emit("dom-ready");
  assert.deepEqual(w.page.css, [TABS_ROOM_CSS, TABS_ROOM_CSS], "once for each document");
  assert.match(TABS_ROOM_CSS, /\[data-window-drag\] \[data-frame-tabs-room\]\s*\{\s*-webkit-app-region:\s*no-drag/);
});

test("each new document beside the rail is told again; with fewer than two places the rail goes and the page has the window", async () => {
  const w = world();
  w.attach();
  w.page.emit("dom-ready");
  assert.deepEqual(w.page.told, [CHROME_RAIL_WIDTH, CHROME_RAIL_WIDTH], "the next server's page moves over too");
  w.state.wanted = false;
  w.rail.refresh();
  assert.deepEqual(w.children, []);
  assert.deepEqual(w.page.told.at(-1), 0, "the room is given back");
  w.page.emit("dom-ready");
  assert.equal(w.page.told.length, 3, "a page with no rail beside it is told nothing more");
  w.rail.expand(true);
  assert.equal(w.rail.expanded(), false, "nothing to cover while there is no rail");
  w.state.wanted = true;
  w.rail.refresh();
  assert.equal(w.made.length, 1, "the same page comes back");
  assert.deepEqual(w.children, [w.made[0]]);
});

test("the rail's page stays this app's rail: no other page, no new window; the window closing closes it", async () => {
  const w = world();
  w.attach();
  const contents = w.made[0].webContents;
  for (const [target, kept] of [[RAIL, true], ["https://evil.example.test/", false], ["http://127.0.0.1:8799/", false]]) {
    let prevented = false;
    contents.emit("will-navigate", { preventDefault: () => { prevented = true; } }, target);
    assert.equal(prevented, !kept, target);
  }
  assert.deepEqual(contents.opener({ url: "https://evil.example.test/" }), { action: "deny" });
  w.win.emit("closed");
  assert.equal(contents.closed, true);
  assert.equal(w.rail.shown(), false);
});

test("nothing to show: no view is made at all", () => {
  const w = world({ wanted: false });
  w.attach();
  assert.deepEqual([w.made.length, w.children.length, w.page.told.length], [0, 0, 0]);
});

test("the page beside the rail offers the button: hiding gives the page the whole window, and this desktop keeps the choice", () => {
  const w = world();
  w.attach();
  const [view] = w.made;
  assert.deepEqual(w.ask("rail:offer"), { available: true, hidden: false }, "whether there is a rail to hide, never its places");
  assert.deepEqual(w.ask("rail:hide", true), { available: true, hidden: true });
  assert.equal(w.state.hidden, true, "kept with this desktop's own preferences");
  assert.deepEqual([w.children, w.page.told.at(-1), w.rail.shown(), w.state.changes], [[], 0, false, 2], "the page has the whole window, and pages hear the rail went");
  assert.deepEqual(w.ask("rail:hide", "yes"), { available: true, hidden: false }, "only true hides it");
  assert.deepEqual([w.children, w.page.told.at(-1), w.made.length], [[view], CHROME_RAIL_WIDTH, 1], "the same page comes back beside it");
  w.ask("rail:hide", true);
  w.state.wanted = false;
  w.rail.refresh();
  assert.deepEqual(w.page.states, [{ available: false, hidden: true }], "told when there is no rail to show any more, and never what it was just answered");
});

test("only the page beside the rail, in its main frame, offers the button: never the rail's own page, a frame inside the page or another window", () => {
  const w = world();
  w.attach();
  const [view] = w.made, other = appWindow().page;
  for (const event of [{ sender: view.webContents, senderFrame: view.webContents.mainFrame }, { sender: w.page, senderFrame: { id: "an-iframe" } },
    { sender: other, senderFrame: other.mainFrame }, {}]) {
    assert.throws(() => w.handlers.get("rail:offer")(event), /only available to the page beside the window's rail/);
    assert.throws(() => w.handlers.get("rail:hide")(event, true), /only available to the page beside the window's rail/);
  }
  assert.deepEqual([w.state.hidden, w.rail.shown()], [false, true], "nothing hidden, nothing kept");
});

test("the rail's foot: only the rail's own page asks the page beside to open one of a fixed few things; only that page sets the news dot", () => {
  const w = world();
  w.attach();
  const [view] = w.made, other = appWindow().page;
  const fromRail = (channel, ...values) => w.handlers.get(channel)({ sender: view.webContents, senderFrame: view.webContents.mainFrame }, ...values);
  for (const event of [{ sender: w.page, senderFrame: w.page.mainFrame }, { sender: view.webContents, senderFrame: { id: "an-iframe" } }, { sender: other, senderFrame: other.mainFrame }, {}]) {
    assert.throws(() => w.handlers.get("rail:act")(event, "plan"), /only available to the window's rail/);
  }
  assert.throws(() => fromRail("rail:act", "javascript:alert(1)"), /opens only team-map, plan, announcements, shortcuts, about, usage/);
  fromRail("rail:act", "plan");
  fromRail("rail:act", "announcements");
  fromRail("rail:act", "usage");
  assert.throws(() => fromRail("rail:act", "storage"));
  assert.deepEqual(w.page.acts, ["plan", "announcements", "usage"]);
  assert.equal(w.page.focused, w.page.acts.length, "the keyboard goes to the page that opened it");
  for (const event of [{ sender: view.webContents, senderFrame: view.webContents.mainFrame }, { sender: w.page, senderFrame: { id: "an-iframe" } }, { sender: other, senderFrame: other.mainFrame }]) {
    assert.throws(() => w.handlers.get("rail:unread")(event, true), /only available to the page beside the window's rail/);
  }
  const said = () => view.webContents.sent.filter(([channel]) => channel === "rail:unread").map(([, value]) => value);
  view.webContents.emit("did-finish-load");
  assert.deepEqual(said(), [null], "before the page beside says anything, the rail's page hears it can't open the foot's buttons");
  w.ask("rail:unread", "yes");
  w.ask("rail:unread", true);
  assert.deepEqual(said(), [null, false, true], "the page beside answers (it can open them); only a real true lights the dot");
  view.webContents.emit("did-finish-load");
  assert.deepEqual(said().at(-1), true, "a rail's page that loads again hears it too");
  w.page.emit("did-navigate");
  assert.deepEqual(said().at(-1), null, "the next document has to say again: an older Cloud's page never does");
  w.page.emit("did-navigate");
  assert.equal(said().length, 5, "said once, not again for each document that stays quiet");
});

test("Switch to This computer: only the page beside the rail may ask, and main gets a settings page's plain name or nothing", () => {
  const opened = [];
  const w = world({ openComputer: (page) => { opened.push(page); } });
  w.attach();
  const [view] = w.made, other = appWindow().page;
  for (const event of [{ sender: view.webContents, senderFrame: view.webContents.mainFrame }, { sender: w.page, senderFrame: { id: "an-iframe" } }, { sender: other, senderFrame: other.mainFrame }]) {
    assert.throws(() => w.handlers.get("rail:open-computer")(event, "phone"), /only available to the page beside the window's rail/);
  }
  w.ask("rail:open-computer", "phone");
  w.ask("rail:open-computer", "https://evil.example/");
  w.ask("rail:open-computer", 7);
  assert.deepEqual(opened, ["phone", "", ""]);
  const bare = world();
  bare.attach();
  assert.throws(() => bare.ask("rail:open-computer", "phone"), /not available/, "without main's way there, nothing opens");
});

test("after the page moves on, a hidden rail waits a few seconds for the new page's button: this app's page keeps it hidden, an older one gets it back", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const w = world({ hidden: true });
  w.attach();
  assert.deepEqual([w.rail.shown(), w.made.length], [false, 0], "hidden while the window's first page loads");
  w.page.emit("did-navigate");
  t.mock.timers.tick(RAIL_OFFER_GRACE_MS - 1);
  w.ask("rail:offer");
  t.mock.timers.tick(RAIL_OFFER_GRACE_MS);
  assert.deepEqual([w.rail.shown(), w.made.length, w.page.told], [false, 0, []], "the page offered its button in time: no flicker");
  w.page.emit("did-navigate");
  t.mock.timers.tick(RAIL_OFFER_GRACE_MS - 1);
  assert.equal(w.rail.shown(), false, "still time for the next page");
  t.mock.timers.tick(1);
  assert.deepEqual([w.rail.shown(), w.page.told.at(-1)], [true, CHROME_RAIL_WIDTH], "an older server's page with no button: the rail comes back");
  assert.equal(w.state.hidden, true, "and the choice is kept");
  w.page.emit("did-navigate");
  t.mock.timers.tick(RAIL_OFFER_GRACE_MS);
  assert.equal(w.rail.shown(), true, "a rail back beside a page with no button stays while the next one loads");
  w.ask("rail:offer");
  assert.deepEqual([w.rail.shown(), w.page.told.at(-1)], [false, 0], "until that one offers its button");
});

test("a rail's page that loads after the page beside said its skin still wears it", () => {
  const w = world();
  w.attach();
  w.rail.refresh();
  const looks = () => w.made[0].webContents.sent.filter(([channel]) => channel === "rail:look").map(([, value]) => value);
  w.made[0].webContents.emit("did-finish-load");
  assert.deepEqual(looks(), [], "nothing said yet: the rail keeps its own skin");
  w.rail.wearSkin("graphite");
  assert.deepEqual(looks(), [{ skin: "graphite", paint: {} }], "told at once");
  w.made[0].webContents.emit("did-finish-load");
  assert.deepEqual(looks().at(-1), { skin: "graphite", paint: {} }, "and again when its page loads again");
});

test("the rail wears the whole look the page beside tells, theme and all, until that page's next document", () => {
  const w = world();
  w.attach();
  w.rail.refresh();
  const looks = () => w.made[0].webContents.sent.filter(([channel]) => channel === "rail:look").map(([, value]) => value);
  const themed = { skin: "midnight", paint: { "--color-frame": "#101418", "--color-ink": "rgb(236 238 240)", "--font-sans": "\"Inter\", sans-serif" } };
  w.say("rail:look", themed);
  assert.deepEqual(looks(), [themed]);
  w.rail.wearSkin("atelier");
  assert.deepEqual(looks().at(-1), themed, "that page's chosen skin never paints over the theme it wears");
  const other = Object.assign(new EventEmitter(), { mainFrame: {} });
  w.say("rail:look", { skin: "atelier", paint: {} }, { sender: other, senderFrame: other.mainFrame });
  assert.deepEqual(looks().at(-1), themed, "another window's look isn't the rail's");
  w.page.emit("did-navigate");
  assert.deepEqual(looks().at(-1), { skin: "atelier", paint: {} }, "the next document's look is its own: the last one's theme goes at once");
  w.rail.wearSkin("lagoon");
  assert.deepEqual(looks().at(-1), { skin: "lagoon", paint: {} }, "an older release's document tells its skin alone");
  w.win.emit("closed");
  const again = appWindow();
  w.attach(again.win);
  w.rail.refresh();
  w.made[1].webContents.emit("did-finish-load");
  assert.deepEqual(w.made[1].webContents.sent.filter(([channel]) => channel === "rail:look"), [], "a window opened again hears its own page's look, not the last window's");
});

test("a look carries a known skin and only what a theme may paint, by a theme file's own rules", () => {
  assert.deepEqual(LOOK_COLOR_ROLES, THEME_COLOR_ROLES, "the same colour roles a theme has");
  assert.deepEqual(readLook({ skin: "lagoon" }), { skin: "lagoon", paint: {} });
  const font = `"${"Long Family ".repeat(20)}", sans-serif`;
  const paint = { "--color-frame": "oklch(0.97 0.01 90)", "--code-color-scheme": "light", "--tracking-ui": "0", "--font-sans": font };
  assert.deepEqual(readLook({ skin: "lagoon", paint }), { skin: "lagoon", paint }, "a font as long as a theme allows");
  for (const bad of [null, "midnight", { skin: "nope" }, { skin: "lagoon", paint: { color: "red" } }, { skin: "lagoon", paint: { "--color-sidebar-x": "red" } },
    { skin: "lagoon", paint: { "--color-ink": "red; background: blue" } }, { skin: "lagoon", paint: { "--color-ink": "url(https://example.com/a)" } },
    { skin: "lagoon", paint: { "--color-ink": "image-set(\"https://example.com/a\" 1x)" } }, { skin: "lagoon", paint: { "--color-ink": 3 } },
    { skin: "lagoon", paint: { "--font-sans": "a{}" } }, { skin: "lagoon", paint: { "--code-color-scheme": "auto" } }])
    assert.equal(readLook(bad), null, JSON.stringify(bad));
});

test("the traffic lights sit in the frame's top bar beside a page that draws it, and go back where an older release left room for them", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const w = world();
  w.attach();
  const framed = () => w.made[0].webContents.sent.filter(([channel]) => channel === "rail:framed").map(([, value]) => value);
  t.mock.timers.tick(RAIL_OFFER_GRACE_MS - 1);
  w.ask("rail:draws-frame", true, 40);
  t.mock.timers.tick(RAIL_OFFER_GRACE_MS);
  assert.deepEqual([w.rail.framed(), w.win.lights, framed()], [true, [], []], "this app's page draws its 40px bar in time: the window stays as it opened");
  assert.deepEqual(TRAFFIC_LIGHTS.framed, { x: 12, y: 13 }, "the lights centred in that bar");
  w.page.emit("did-navigate");
  t.mock.timers.tick(RAIL_OFFER_GRACE_MS - 1);
  assert.equal(w.rail.framed(), true, "still time for the next page");
  t.mock.timers.tick(1);
  assert.deepEqual([w.rail.framed(), w.win.lights, framed()], [false, [TRAFFIC_LIGHTS.unframed], [false]],
    "an older Cloud's page, which never says so: the lights go back to its row, and the rail's places under them");
  w.made[0].webContents.emit("did-finish-load");
  assert.deepEqual(framed(), [false, false], "the rail's page, loaded again, hears it too");
  w.page.emit("did-navigate");
  w.ask("rail:draws-frame");
  assert.deepEqual([w.rail.framed(), w.win.lights.at(-1), framed().at(-1)], [true, lightsInBar(28), true], "an older page draws its 28px bar: the lights centred in that one, at once");
  w.ask("rail:draws-frame", true, 40);
  assert.deepEqual(w.win.lights.at(-1), TRAFFIC_LIGHTS.framed, "and in this release's bar again for the next one of this release");
  const [view] = w.made;
  for (const event of [{ sender: view.webContents, senderFrame: view.webContents.mainFrame }, { sender: w.page, senderFrame: { id: "an-iframe" } }, {}]) {
    assert.throws(() => w.handlers.get("rail:draws-frame")(event), /only available to the page beside the window's rail/);
  }
});

test("a page with the frame turned off says it draws none: the traffic lights go back at once, and the window opens that way next time", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const w = world();
  w.attach();
  w.ask("rail:draws-frame", true, 40);
  w.ask("rail:draws-frame", false);
  assert.deepEqual([w.rail.framed(), w.win.lights], [false, [TRAFFIC_LIGHTS.unframed]], "no grace to wait out: the page said so");
  w.ask("rail:draws-frame", true, 40);
  assert.deepEqual([w.rail.framed(), w.win.lights.at(-1)], [true, TRAFFIC_LIGHTS.framed], "and back in the bar when it is turned on again");
  const off = world({ frame: false });
  off.attach();
  t.mock.timers.tick(RAIL_OFFER_GRACE_MS);
  assert.deepEqual([off.rail.framed(), off.win.lights], [false, []], "a window made with the frame off opened its lights where they stay (windowChromeOptions)");
});

test("a page that stops responding, crashes or gives way to an error page gets the rail back", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const w = world({ hidden: true });
  w.attach();
  w.ask("rail:offer");
  w.page.emit("unresponsive");
  assert.equal(w.rail.shown(), true, "a hung page can't bring it back");
  w.page.emit("responsive");
  assert.equal(w.rail.shown(), false, "hidden again once it answers");
  w.page.emit("render-process-gone");
  t.mock.timers.tick(RAIL_OFFER_GRACE_MS);
  assert.equal(w.rail.shown(), true, "its page crashed, and nothing offered the button since");
  w.ask("rail:offer");
  w.page.emit("did-fail-load", {}, -3, "ERR_ABORTED", "https://cloud.example.test/", true);
  w.page.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", "https://cdn.example.test/", false);
  t.mock.timers.tick(RAIL_OFFER_GRACE_MS);
  assert.equal(w.rail.shown(), false, "a load cut short by another, or a frame inside the page that failed, leaves the page as it was");
  w.page.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", "https://cloud.example.test/", true);
  t.mock.timers.tick(RAIL_OFFER_GRACE_MS);
  assert.equal(w.rail.shown(), true, "an error page in its place has no button");
  w.win.emit("closed");
  t.mock.timers.tick(RAIL_OFFER_GRACE_MS);
});

test("main's own wiring: the choice is this desktop's, and the pages hear the rail come and go", () => {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const start = main.indexOf("const chromeRail = createChromeRail("), end = main.indexOf("chromeRail.install(ipcMain);", start);
  assert.ok(start >= 0 && end > start, "main makes the window's rail");
  const { made, createView } = viewMaker();
  const kept = { hidden: false }, signals = [], handlers = new Map();
  let listed = [{ id: "local" }, { id: "home" }];
  const context = vm.createContext({ createChromeRail, CHROME_RAIL_PATH, WebContentsView: function WebContentsView(options) { return createView(options); },
    path: { join: (...parts) => parts.join("/") }, __dirname: "/app", slog: () => {}, desktopCompanionRendererArguments: () => [],
    app: { isPackaged: true, getVersion: () => "0.1.133" }, desktopRemoteAccess: null, rendererOrigin: () => "http://127.0.0.1:8799", serverReady: true,
    railList: () => listed, desktopPrefs: { railHidden: () => kept.hidden, setRailHidden: (hidden) => { kept.hidden = hidden; } },
    rail: { changed: () => signals.push("changed") }, ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on: () => {} }, placesTogether: { railCovered: () => false } });
  const chromeRail = vm.runInContext(`${main.slice(start, end)}chromeRail.install(ipcMain); chromeRail`, context);
  const { win, page } = appWindow();
  chromeRail.attach(win);
  const beside = { sender: page, senderFrame: page.mainFrame };
  handlers.get("rail:tabs")(beside, { x: 80, width: 400, height: 40 });
  assert.deepEqual(made.map((view) => view.webContents.loaded), [["http://127.0.0.1:8799/rail"]]);
  assert.deepEqual([chromeRail.shown(), made[0].bounds], [true, { x: 80, y: 0, width: 400, height: 40 }], "two places: tabs in the page's top bar");
  listed = [{ id: "local" }];
  chromeRail.refresh();
  assert.equal(chromeRail.shown(), false, "one place: a plain top bar");
  listed = [{ id: "local" }, { id: "home" }];
  handlers.get("rail:tabs")(beside, null);
  handlers.get("rail:hide")(beside, true);
  assert.deepEqual([kept.hidden, chromeRail.shown(), signals], [true, false, ["changed", "changed", "changed", "changed"]]);
});

/** The app's preload in a page of the window, with what the room needs of the page: its document, size and zoom. */
function pageWithPreload(origin = "https://bots.example.test", pathname = "/", answer = () => undefined, globals = {}) {
  const listeners = new Map(), handlers = new Map(), invoked = [];
  const head = { children: [], append(node) { this.children.push(node); node.isConnected = true; } };
  const document = { documentElement: { style: { zoom: "" } }, head, createElement: () => ({ textContent: "", isConnected: false, remove() { head.children.splice(head.children.indexOf(this), 1); this.isConnected = false; } }) };
  const frame = { zoom: 1 }, navigator = { userActivation: { isActive: false } };
  let bridge = null;
  vm.runInNewContext(readFileSync(new URL("./preload.cjs", import.meta.url), "utf8"), {
    process: { platform: "darwin", argv: ["--omb-local-origin=http://127.0.0.1:8799", "--omb-company-desktop=1"] },
    location: { origin, pathname }, navigator, TextEncoder, localStorage: { getItem: () => null }, queueMicrotask, document, ...globals,
    window: { addEventListener: (type, listener) => listeners.set(type, listener) },
    require: () => ({ webUtils: {}, webFrame: { getZoomFactor: () => frame.zoom }, contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } },
      ipcRenderer: { on: (channel, handler) => handlers.set(channel, new Set([...(handlers.get(channel) ?? []), handler])), removeListener: (channel, handler) => handlers.get(channel)?.delete(handler),
        send: (...args) => invoked.push(args), sendSync: () => null, invoke: (channel, ...values) => { invoked.push([channel, ...values]); return Promise.resolve(answer(channel, ...values)); } } }),
  });
  // Every listener on the channel hears it, as with Electron's.
  const hear = (channel, ...values) => { for (const handler of handlers.get(channel) ?? []) handler({}, ...values); };
  return { head, frame, root: document.documentElement, bridge, invoked, navigator, tell: (width, framed) => hear("rail:beside", width, framed), resize: () => listeners.get("resize")(), hear };
}

test("every page beside the rail, from any server, moves over by the rail's width at any zoom, and back when it goes", () => {
  const page = pageWithPreload();
  page.tell(CHROME_RAIL_WIDTH);
  assert.equal(page.head.children.length, 1);
  assert.match(page.head.children[0].textContent, /padding-left: 36px !important; --rail-beside: 36px;/, "and the page can read how far it moved");
  assert.match(page.head.children[0].textContent, /box-shadow: inset 36px 0 0 0 var\(--color-frame, var\(--color-panel\)\) !important;/,
    "the room shows the page's own frame colour, under a rail that paints none of its own");
  assert.doesNotMatch(page.head.children[0].textContent, /background/, "and the page's own background stays as it was");
  page.tell(CHROME_RAIL_WIDTH, false);
  assert.match(page.head.children[0].textContent, /box-shadow: inset 36px 0 0 0 var\(--color-panel\) !important;/, "its sidebar's colour while it draws no frame");
  page.tell(CHROME_RAIL_WIDTH, true);
  page.frame.zoom = 1.25;
  page.resize();
  assert.match(page.head.children[0].textContent, /padding-left: 28\.8px !important; --rail-beside: 28\.8px;/, "zoomed in, the same 36 points on screen");
  page.tell("9999");
  assert.match(page.head.children[0].textContent, /padding-left: 160px/, "never more than 200 points, whatever is sent");
  page.tell(0);
  assert.equal(page.head.children.length, 0, "the page has the whole window again");
});

test("the rail's own page keeps its size at any zoom of this app's page (Chromium shares a host's zoom); no other page is touched", () => {
  const rail = pageWithPreload("http://127.0.0.1:8799", "/rail");
  rail.frame.zoom = 1.25;
  rail.resize();
  assert.equal(rail.root.style.zoom, "0.8", "zoomed in, the rail takes the zoom back out");
  rail.frame.zoom = 1;
  rail.resize();
  assert.equal(rail.root.style.zoom, "");
  for (const [origin, pathname] of [["http://127.0.0.1:8799", "/"], ["https://bots.example.test", "/rail"]]) {
    const page = pageWithPreload(origin, pathname);
    page.frame.zoom = 1.25;
    page.resize();
    assert.equal(page.root.style.zoom, "", `${origin}${pathname} keeps its zoom`);
  }
});

test("every page beside the rail, from any server, gets the button's bridge, learns only whether there is a rail to hide, and says when it draws the frame; the rail's own channels stay this app's", async () => {
  const remote = pageWithPreload("https://bots.example.test", "/", (channel) => (channel === "rail:offer" ? { available: "yes", hidden: 1, places: [{ id: "home" }] } : { available: true, hidden: true }));
  assert.deepEqual(Object.keys(remote.bridge.rail), ["state", "drawsFrame", "tabs", "setHidden", "onState", "openComputer", "onAct", "setUnread", "showLook"]);
  /** A value made in the page's own context, as this one sees it. */
  const plain = (value) => JSON.parse(JSON.stringify(value));
  assert.deepEqual(plain(await remote.bridge.rail.state()), { available: false, hidden: false }, "two plain answers, nothing else main might send");
  await assert.rejects(remote.bridge.rail.setHidden(true), /Choose to hide or show/, "a server's page hides it only from the person's click");
  await assert.rejects(remote.bridge.rail.openComputer("phone"), /Choose Switch to This computer/, "a Cloud's page opens This computer only from the person's click");
  remote.navigator.userActivation.isActive = true;
  assert.deepEqual(plain(await remote.bridge.rail.setHidden(true)), { available: true, hidden: true });
  await remote.bridge.rail.drawsFrame();
  await remote.bridge.rail.drawsFrame(false);
  await remote.bridge.rail.openComputer("phone");
  await remote.bridge.rail.openComputer("../../etc");
  assert.deepEqual(plain(remote.invoked), [["rail:offer"], ["rail:hide", true], ["rail:draws-frame", true], ["rail:draws-frame", false], ["rail:open-computer", "phone"], ["rail:open-computer", ""]],
    "only a settings page's plain name goes to main");
  const heard = [];
  const stop = remote.bridge.rail.onState((state) => heard.push(state));
  remote.hear("rail:state", { available: true, hidden: false, places: ["home"] });
  stop();
  remote.hear("rail:state", { available: true, hidden: true });
  assert.deepEqual(plain(heard), [{ available: true, hidden: false }]);
  const local = pageWithPreload("http://127.0.0.1:8799", "/");
  assert.deepEqual(Object.keys(local.bridge.rail), ["state", "drawsFrame", "tabs", "setHidden", "onState", "openComputer", "onAct", "setUnread", "showLook", "act", "onUnread", "expand", "onTabs", "onLook", "onSkin", "onFramed"]);
  const framed = [];
  const unheard = local.bridge.rail.onFramed((value) => framed.push(value));
  local.hear("rail:framed", false);
  local.hear("rail:framed", "yes");
  unheard();
  local.hear("rail:framed", true);
  assert.deepEqual(framed, [false, false], "only true is framed");
  const early = pageWithPreload("http://127.0.0.1:8799", "/rail");
  early.hear("rail:unread", false);
  const heardEarly = [];
  early.bridge.rail.onUnread((value) => heardEarly.push(value));
  assert.deepEqual(heardEarly, [false], "the foot subscribes after main said the page beside answers: it still hears it");
  const themed = { skin: "midnight", paint: { "--color-frame": "#101418" } };
  early.hear("rail:look", themed);
  early.hear("rail:look", "midnight");
  const looks = [], skins = [];
  const unheardLooks = early.bridge.rail.onLook((look) => looks.push(look));
  early.hear("rail:look", { skin: "atelier", paint: {} });
  early.hear("rail:look", { paint: {} });
  unheardLooks();
  assert.deepEqual(looks, [themed, { skin: "atelier", paint: {} }], "the rail's page hears the look main told before it listened, and only looks");
  early.bridge.rail.onSkin((skin) => skins.push(skin));
  early.hear("rail:look", { skin: "lagoon", paint: {} });
  assert.deepEqual(skins, ["atelier", "lagoon"], "the older name hears the skin alone");
  const news = [];
  const unheardNews = local.bridge.rail.onUnread((value) => news.push(value));
  for (const value of [null, false, true, "yes", 1, { unread: true }]) local.hear("rail:unread", value);
  unheardNews();
  local.hear("rail:unread", true);
  assert.deepEqual(news, [null, false, true, null, null, null], "the dot is a plain yes or no; anything else is the page beside not saying");
  const acts = [];
  const unheardActs = remote.bridge.rail.onAct((action) => acts.push(action));
  for (const action of ["plan", "settings", "about", "javascript:alert(1)", { action: "plan" }]) remote.hear("rail:act", action);
  unheardActs();
  assert.deepEqual(acts, ["plan", "about"], "a page beside, from any server, hears only the fixed few");
  await local.bridge.rail.setHidden(false);
  assert.deepEqual(plain(local.invoked), [["rail:hide", false]], "this app's own page, as for its other choices");
});

test("the accounts sheet holds the rail's page up, even for someone who hid the rail or has one place, and letting go puts things back", () => {
  const w = world({ wanted: false, hidden: true });
  w.attach();
  assert.equal(w.rail.shown(), false);
  w.rail.holdOpen(true);
  assert.equal(w.rail.shown(), true);
  w.rail.expand(true);
  assert.equal(w.made[0].bounds.width, 1440, "the sheet has the whole window");
  w.rail.expand(false);
  w.rail.holdOpen(false);
  assert.equal(w.rail.shown(), false);
  w.state.hidden = false; w.state.wanted = true;
  w.rail.refresh();
  w.rail.holdOpen(true); w.rail.holdOpen(false);
  assert.equal(w.rail.shown(), true, "a rail that was there stays");
});

test("the rail's page that couldn't load (this app's server was restarting) loads again at the next refresh, so it isn't left a blank strip", () => {
  const w = world();
  w.attach();
  const contents = w.made[0].webContents, loads = () => contents.loaded.length;
  assert.equal(loads(), 1);
  w.rail.refresh();
  assert.equal(loads(), 1, "loaded or on its way: not loaded again");
  contents.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", "http://127.0.0.1:8799/rail", true);
  assert.equal(loads(), 1, "nothing retries until the server says it is ready");
  w.rail.refresh();
  assert.equal(loads(), 2, "the next refresh loads it");
  w.rail.refresh();
  assert.equal(loads(), 2, "once");
  contents.emit("did-fail-load", {}, -3, "ERR_ABORTED", "http://127.0.0.1:8799/rail", true);
  w.rail.refresh();
  assert.equal(loads(), 2, "a load cut short by another isn't a failure");
  contents.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", "https://cdn.example.test/", false);
  w.rail.refresh();
  assert.equal(loads(), 2, "nor a frame inside it");
  contents.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", "http://127.0.0.1:8799/rail", true);
  contents.emit("did-finish-load");
  w.rail.refresh();
  assert.equal(loads(), 3, "the error page that replaced it finishing loading isn't the rail's page loading (seen in the real app)");
  contents.emit("did-finish-load");
  w.rail.refresh();
  assert.equal(loads(), 3, "and the load that worked stays");
});

test("in a window whose page draws its top bar, two places or more are tabs in the room it leaves there, until its next document has had its few seconds", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const w = world({ hidden: true });
  w.rail.attach(w.win);
  assert.equal(w.rail.shown(), false, "the first document has its few seconds to say where its tabs go");
  assert.deepEqual(w.ask("rail:offer"), { available: false, hidden: true }, "and no button to hide them meanwhile");
  w.win.webContents.getZoomFactor = () => 1.25;
  w.ask("rail:tabs", { x: 80, width: 400, height: 40 });
  const [view] = w.made, tabs = () => view.webContents.sent.filter(([channel]) => channel === "rail:tabs").map(([, room]) => room);
  assert.equal(w.rail.shown(), true, "the person hid the rail at the edge; tabs have no button that hides them");
  assert.deepEqual(view.bounds, { x: 100, y: 0, width: 500, height: 50 }, "the room in the window's points, at the page's zoom");
  assert.deepEqual(tabs().at(-1), { x: 100, width: 500, height: 50 }, "the rail's page hears where it sits");
  assert.equal(w.page.told.at(-1), 0, "the page beside keeps its whole width");
  assert.deepEqual(w.ask("rail:offer"), { available: false, hidden: true }, "and still no button to hide them");
  w.win.size = [400, 900];
  w.win.emit("resize");
  assert.deepEqual(view.bounds, { x: 100, y: 0, width: 300, height: 50 }, "never past the window's edge");
  w.rail.expand(true);
  assert.deepEqual(view.bounds, { x: 0, y: 0, width: 400, height: 900 }, "a sheet still covers the window");
  w.rail.expand(false);
  w.state.wanted = true;
  w.page.emit("did-navigate");
  assert.deepEqual(view.bounds, { x: 100, y: 0, width: 300, height: 50 }, "the next document: the tabs stay where they were");
  const changes = w.state.changes;
  t.mock.timers.tick(RAIL_OFFER_GRACE_MS);
  assert.equal(w.state.changes, changes + 1, "the page beside hears its tabs went: its bar names the place again");
  assert.deepEqual([tabs().at(-1), w.rail.tabs(), w.rail.shown()], [null, null, true], "an older page never says: the rail back at the edge, as beside any page with no button to hide it");
  w.ask("rail:tabs", { x: 80, width: 400, height: 40 });
  w.ask("rail:draws-frame", false);
  assert.deepEqual([w.rail.tabs(), w.rail.shown(), w.page.told.at(-1)], [null, true, CHROME_RAIL_WIDTH], "the frame turned off: no top bar, so the rail at the edge at once");
  assert.throws(() => w.handlers.get("rail:tabs")({ sender: view.webContents, senderFrame: view.webContents.mainFrame }, { x: 0, width: 10, height: 20 }), /only available to the page beside/);
  w.win.emit("closed");
});

test("a switch of place never blinks the tabs: the next document's bar, squeezed to nothing until it hears of the places, leaves them where they were", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const w = world();
  w.rail.attach(w.win);
  w.ask("rail:tabs", { x: 80, width: 440, height: 40 });
  const [view] = w.made, bounds = [];
  view.setBounds = (next) => { view.bounds = next; bounds.push(next); };
  const changes = w.state.changes;
  for (let i = 0; i < 10; i++) {
    w.page.emit("did-navigate");
    w.ask("rail:draws-frame", true, 40);
    w.ask("rail:tabs", { x: 80, width: 1, height: 40 });
    w.ask("rail:tabs", { x: 80, width: 0, height: 40 });
    t.mock.timers.tick(RAIL_OFFER_GRACE_MS - 1);
    assert.deepEqual(w.rail.tabs(), { x: 80, width: 440, height: 40 }, "its bar said it has a room: the tabs wait for it to hear of the places");
    w.ask("rail:tabs", { x: 80, width: 440, height: 40 });
  }
  assert.deepEqual([...new Set(bounds.map((b) => JSON.stringify(b)))], [JSON.stringify({ x: 80, y: 0, width: 440, height: 40 })], "ten switches, and the tabs never moved");
  assert.equal(w.state.changes, changes, "nor did the page beside hear of any change");
  w.ask("rail:tabs", { x: 80, width: 600, height: 40 });
  assert.deepEqual(view.bounds, { x: 80, y: 0, width: 600, height: 40 }, "a real room is taken at once: the window grew");
  w.win.emit("closed");
});

test("a room squeezed to nothing is taken as it is with one place, and in a window that had no tabs yet", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  assert.deepEqual([collapsedTabsRoom({ width: 1 }), collapsedTabsRoom({ width: 0 }), collapsedTabsRoom({ width: TABS_ROOM_MIN_WIDTH }), collapsedTabsRoom({ width: 20 }, 2), collapsedTabsRoom(null), collapsedTabsRoom({ width: "1" })],
    [true, true, false, false, false, false]);
  let several = false;
  const { win, page } = appWindow(), { createView } = viewMaker(), handlers = new Map();
  const rail = createChromeRail({ createView, preload: "/app/preload.cjs", args: () => [], url: () => RAIL, wanted: () => true, several: () => several });
  rail.install({ handle: (channel, handler) => handlers.set(channel, handler), on: () => {} });
  rail.attach(win);
  const say = (room) => handlers.get("rail:tabs")({ sender: page, senderFrame: page.mainFrame }, room);
  say({ x: 80, width: 1, height: 40 });
  assert.deepEqual(rail.tabs(), { x: 80, width: 1, height: 40 }, "one place: the bar's hairline is its room, and no tabs show");
  several = true;
  say({ x: 80, width: 440, height: 40 });
  say({ x: 80, width: 1, height: 40 });
  assert.deepEqual(rail.tabs(), { x: 80, width: 440, height: 40 }, "several places: held");
  several = false;
  say({ x: 80, width: 1, height: 40 });
  assert.deepEqual(rail.tabs(), { x: 80, width: 1, height: 40 }, "one place again: taken");
  win.emit("closed");
  const first = world();
  first.rail.attach(first.win);
  first.ask("rail:tabs", { x: 80, width: 1, height: 40 });
  assert.deepEqual(first.rail.tabs(), { x: 80, width: 1, height: 40 }, "the window's first bar: tabs there at all, so the page hears of them and widens its room");
  first.win.emit("closed");
});

test("a document still loading gets its few seconds again, at most TABS_LOADING_GRACES times in all: tabs left over a page that never says take no clicks", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  assert.equal(TABS_LOADING_GRACES, 3);
  const w = world();
  w.rail.attach(w.win);
  w.ask("rail:draws-frame", true, 40);
  w.ask("rail:tabs", { x: 80, width: 440, height: 40 });
  w.page.isLoadingMainFrame = () => true;
  w.page.emit("did-navigate");
  w.ask("rail:draws-frame", true, 40);
  const lights = w.win.lights.length;
  for (let i = 1; i < TABS_LOADING_GRACES; i++) t.mock.timers.tick(RAIL_OFFER_GRACE_MS);
  t.mock.timers.tick(RAIL_OFFER_GRACE_MS - 1);
  assert.deepEqual([w.rail.tabs(), w.rail.framed(), w.win.lights.length], [{ x: 80, width: 440, height: 40 }, true, lights], "a slow page: nothing moves while it loads");
  t.mock.timers.tick(1);
  assert.deepEqual([w.rail.tabs(), w.rail.framed(), w.rail.shown(), w.page.told.at(-1)], [null, true, true, CHROME_RAIL_WIDTH], "a page that drew its bar but never its room, still loading at the cap (one request never answers): the rail at the edge");
  w.win.emit("closed");
  const quiet = world();
  quiet.rail.attach(quiet.win);
  quiet.ask("rail:draws-frame", true, 40);
  quiet.page.isLoadingMainFrame = () => true;
  quiet.page.emit("did-navigate");
  for (let i = 1; i < TABS_LOADING_GRACES; i++) t.mock.timers.tick(RAIL_OFFER_GRACE_MS);
  assert.equal(quiet.rail.framed(), true, "a page that has said nothing, still loading: framed meanwhile");
  t.mock.timers.tick(RAIL_OFFER_GRACE_MS);
  assert.equal(quiet.rail.framed(), false, "and at the cap, the traffic lights go back where an older page left room for them");
  quiet.win.emit("closed");
  const loaded = world();
  loaded.rail.attach(loaded.win);
  loaded.ask("rail:draws-frame", true, 40);
  loaded.ask("rail:tabs", { x: 80, width: 440, height: 40 });
  let loading = true;
  loaded.page.isLoadingMainFrame = () => loading;
  loaded.page.emit("did-navigate");
  t.mock.timers.tick(RAIL_OFFER_GRACE_MS);
  loading = false;
  t.mock.timers.tick(RAIL_OFFER_GRACE_MS);
  assert.deepEqual([loaded.rail.tabs(), loaded.rail.framed()], [null, false], "loaded, and its few seconds passed with nothing said: an older page's window");
  loaded.win.emit("closed");
});

test("the tabs leave stale bounds at once: for the room a loading page says, or a bar it says has none", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const w = world();
  w.rail.attach(w.win);
  w.ask("rail:draws-frame", true, 40);
  w.ask("rail:tabs", { x: 80, width: 440, height: 40 });
  w.page.isLoadingMainFrame = () => true;
  w.page.emit("did-navigate");
  w.ask("rail:tabs", { x: 96, width: 300, height: 40 });
  assert.deepEqual(w.made[0].bounds, { x: 96, y: 0, width: 300, height: 40 }, "a real room, still loading: taken at once");
  for (const height of [undefined, 28]) {
    w.ask("rail:tabs", { x: 80, width: 440, height: 40 });
    w.page.emit("did-navigate");
    w.ask("rail:draws-frame", true, height);
    assert.deepEqual([w.rail.tabs(), w.rail.framed(), w.page.told.at(-1)], [null, true, CHROME_RAIL_WIDTH], `a bar of a release before the tabs (height ${height}): the rail at the edge at once`);
  }
  w.ask("rail:tabs", { x: 80, width: 440, height: 40 });
  w.page.emit("did-navigate");
  w.ask("rail:tabs", null);
  assert.deepEqual([w.rail.tabs(), w.page.told.at(-1)], [null, CHROME_RAIL_WIDTH], "a page that says it has no room: at once");
  w.ask("rail:tabs", { x: 80, width: 440, height: 40 });
  w.page.emit("did-navigate");
  w.ask("rail:tabs", { x: 80, width: 1, height: 40 });
  t.mock.timers.tick(RAIL_OFFER_GRACE_MS - 1);
  assert.deepEqual(w.rail.tabs(), { x: 80, width: 440, height: 40 }, "a bar squeezed to nothing: held while it hears of the places");
  t.mock.timers.tick(1);
  assert.deepEqual([w.rail.tabs(), w.page.told.at(-1)], [null, CHROME_RAIL_WIDTH], "one that never widens: the rail at the edge, not dead tabs over its bar");
  w.win.emit("closed");
});

test("tabs only for two places or more: one place has a plain top bar", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let several = false;
  const { win, page } = appWindow(), { made, createView } = viewMaker(), handlers = new Map();
  const rail = createChromeRail({ createView, preload: "/app/preload.cjs", args: () => [], url: () => RAIL, wanted: () => true, several: () => several });
  rail.install({ handle: (channel, handler) => handlers.set(channel, handler), on: () => {} });
  rail.attach(win);
  handlers.get("rail:tabs")({ sender: page, senderFrame: page.mainFrame }, { x: 80, width: 400, height: 40 });
  assert.deepEqual([rail.shown(), made.length], [false, 0], "one place: nothing over the bar");
  several = true;
  rail.refresh();
  assert.deepEqual([rail.shown(), made[0].bounds], [true, { x: 80, y: 0, width: 400, height: 40 }], "a second place: the tabs");
  handlers.get("rail:tabs")({ sender: page, senderFrame: page.mainFrame }, null);
  assert.deepEqual([rail.shown(), made[0].bounds, page.told.at(-1)], [true, { x: 0, y: 0, width: CHROME_RAIL_WIDTH, height: 900 }, CHROME_RAIL_WIDTH], "no room: the rail at the edge");
  win.emit("closed");
});

test("an older page first in the window never says where tabs go: no rail for its few seconds, then the rail at the edge", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const w = world();
  w.rail.attach(w.win);
  t.mock.timers.tick(RAIL_OFFER_GRACE_MS - 1);
  assert.deepEqual([w.rail.shown(), w.made.length], [false, 0], "nothing yet, so this release's page never sees the rail at the edge first");
  t.mock.timers.tick(1);
  assert.deepEqual([w.rail.shown(), w.made[0].bounds, w.page.told.at(-1)], [true, { x: 0, y: 0, width: CHROME_RAIL_WIDTH, height: 900 }, CHROME_RAIL_WIDTH]);
  const off = world({ frame: false });
  off.rail.attach(off.win);
  assert.equal(off.rail.shown(), true, "a window made with the frame off has no top bar: the rail at the edge at once");
});

test("a room for the tabs is a thin strip along the window's top, whatever a page sends", () => {
  assert.deepEqual(readTabsRoom({ x: 80, width: 400, height: 40 }), { x: 80, width: 400, height: 40 });
  assert.deepEqual(readTabsRoom({ x: 80.4, width: 400, height: 40, y: 600 }, 2), { x: 161, width: 800, height: 80 }, "at the page's zoom; it never says how far down");
  for (const room of [{ x: 0, width: 400, height: TABS_ROOM_MAX_HEIGHT + 1 }, { x: -1, width: 10, height: 20 }, { x: 0, width: 0, height: 20 }, { x: "0", width: 10, height: 20 },
    { x: 0, width: Infinity, height: 20 }, { x: 0, width: 10 }, "top", null]) {
    assert.equal(readTabsRoom(room), null, `never a cover for the page: ${JSON.stringify(room)}`);
  }
});

test("the page beside says its top bar's height and its tabs' room in plain numbers; the rail's page hears where its tabs are, even said before it listened", async () => {
  const remote = pageWithPreload("https://bots.example.test", "/");
  await remote.bridge.rail.drawsFrame(true, 40);
  await remote.bridge.rail.tabs({ x: 80, width: 400, height: 40, toString: () => "x" });
  await remote.bridge.rail.tabs("top");
  assert.deepEqual(JSON.parse(JSON.stringify(remote.invoked)), [["rail:draws-frame", true, 40], ["rail:tabs", { x: 80, width: 400, height: 40 }], ["rail:tabs", null]]);
  assert.equal(remote.bridge.rail.onTabs, undefined, "only this app's own pages hear where the tabs are");
  const rail = pageWithPreload("http://127.0.0.1:8799", "/rail");
  rail.hear("rail:tabs", { x: 100, width: 500, height: 50 });
  const heard = [];
  const stop = rail.bridge.rail.onTabs((room) => heard.push(room));
  rail.hear("rail:tabs", null);
  stop();
  rail.hear("rail:tabs", { x: 1, width: 2, height: 3 });
  assert.deepEqual(JSON.parse(JSON.stringify(heard)), [{ x: 100, width: 500, height: 50 }, null]);
});

test("a switch waits for the current document's own frame, including after a redirect", async () => {
  const w = world();
  w.attach();
  const checks = [];
  w.page.send = (channel, ticket) => { if (channel === "rail:check-paint") checks.push(ticket); };
  let loading = true, done = false;
  w.page.isLoadingMainFrame = () => loading;
  const wait = w.rail.pageSettled().then(() => { done = true; });
  assert.deepEqual(checks, []);
  loading = false;
  w.page.emit("did-stop-loading");
  assert.equal(checks.length, 1);
  w.page.emit("did-navigate");
  assert.equal(checks.length, 2);
  w.say("rail:painted", checks[0]);
  w.say("rail:painted", checks[1], { sender: w.page, senderFrame: {} });
  await w.settle();
  assert.equal(done, false);
  w.say("rail:painted", checks[1]);
  await wait;
  assert.equal(w.page.listenerCount("destroyed"), 0);
  assert.equal(w.page.listenerCount("did-stop-loading"), 0);
  w.win.emit("closed");
});

test("a missing paint reply cannot strand a subsequent switch, a failed load or a closed window", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const w = world();
  w.attach();
  const first = w.rail.pageSettled();
  const next = w.rail.pageSettled();
  await first;
  assert.equal(w.page.listenerCount("destroyed"), 1);
  w.page.emit("did-fail-load", {}, -105, "", "", true);
  await next;
  const stuck = w.rail.pageSettled();
  t.mock.timers.tick(30_000);
  await stuck;
  assert.equal(w.page.listenerCount("destroyed"), 0);
  const closing = w.rail.pageSettled();
  w.win.emit("closed");
  await closing;
  assert.equal(w.page.listenerCount("destroyed"), 0);
});

test("preload waits for content and a paint opportunity, dropping superseded checks", () => {
  const root = { firstElementChild: null }, frames = new Map();
  let notify, next = 0;
  const page = pageWithPreload(undefined, undefined, undefined, {
    setTimeout, clearTimeout, document: { getElementById: () => root },
    MutationObserver: class {
      constructor(callback) { notify = callback; }
      observe(target) { assert.equal(target, root); }
      disconnect() { notify = null; }
    },
    requestAnimationFrame(callback) { frames.set(++next, callback); return next; },
    cancelAnimationFrame(id) { frames.delete(id); },
  });
  const frame = () => { const callbacks = [...frames.values()]; frames.clear(); for (const run of callbacks) run(); };
  const replies = () => page.invoked.filter(([channel]) => channel === "rail:painted");
  page.hear("rail:check-paint", 1);
  assert.equal(frames.size, 0);
  root.firstElementChild = {};
  notify();
  assert.equal(notify, null);
  frame();
  page.hear("rail:check-paint", 2);
  frame();
  assert.deepEqual(replies(), []);
  frame();
  assert.deepEqual(replies(), [["rail:painted", 2]]);
  assert.equal(frames.size, 0);
});

test("the window discards its recent snapshots when closed, even if a new window opens the same origin", () => {
  const w = world();
  w.attach();
  w.page.mainFrame.url = "https://team.example/";
  w.ask("workspaces:warm", "save", "a".repeat(64), "text");
  assert.equal(w.rail.recent("https://team.example"), true);
  w.win.emit("closed");
  assert.equal(w.rail.recent("https://team.example"), false);
});
