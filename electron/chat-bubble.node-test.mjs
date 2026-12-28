import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import test, { mock } from "node:test";
import { fileURLToPath } from "node:url";
import nativeText from "./native-text.cjs";
import { CHAT_BUBBLE, chatBubbleBounds, chatBubbleHtml, chatBubbleRecord, createChatBubble, isChatBubble, isChatBubblePage } from "./chat-bubble.mjs";

const flush = () => new Promise(resolve => setImmediate(resolve));
const settle = () => new Promise(resolve => setTimeout(resolve, 5));
const pick = (object, keys) => Object.fromEntries(keys.map(key => [key, object[key]]));
const painted = win => JSON.parse(win.webContents.scripts.at(-1).slice(7, -1));

const APP_ICON = fileURLToPath(new URL("./resources/app-icon.png", import.meta.url));
const PRIMARY = { id: 1, workArea: { x: 0, y: 25, width: 1440, height: 875 } };
const LEFT = { id: 2, workArea: { x: -1920, y: 0, width: 1920, height: 1080 } };
const SIZE = { width: CHAT_BUBBLE.width, height: CHAT_BUBBLE.height };

function harness({ saved, platform = "darwin", t, displays = [PRIMARY, LEFT], writeFails = false, app = null, windows = () => [] } = {}) {
  const made = [];
  const writes = [];
  const opened = [];
  const changes = [];
  const logs = [];
  const nativeImage = {
    createFromPath: path => ({
      isEmpty: () => !existsSync(path),
      resize: size => ({ toPNG: () => Buffer.from(`png ${size.width}x${size.height}`) }),
    }),
  };
  class FakeBrowserWindow {
    constructor(options) {
      const { x, y, width, height } = options;
      Object.assign(this, { options, url: "", bounds: { x, y, width, height }, calls: [], destroyed: false, openHandler: null });
      this.webContents = Object.assign(new EventEmitter(), {
        scripts: [],
        executeJavaScript: async script => { this.webContents.scripts.push(script); },
        setWindowOpenHandler: handler => { this.openHandler = handler; },
      });
      this.events = new EventEmitter();
      made.push(this);
    }
    on(...args) { this.events.on(...args); }
    setAlwaysOnTop(...args) { this.calls.push(["setAlwaysOnTop", ...args]); }
    setVisibleOnAllWorkspaces(...args) { this.calls.push(["setVisibleOnAllWorkspaces", ...args]); }
    getBounds() { return this.bounds; }
    moveTo(x, y) { this.bounds = { ...this.bounds, x, y }; this.events.emit("move"); }
    show() { this.calls.push(["show"]); }
    focus() { this.calls.push(["focus"]); }
    showInactive() { this.calls.push(["showInactive"]); app?.orderedIn(); }
    loadURL(url) { this.url = url; return Promise.resolve(); }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.events.emit("closed"); }
  }
  const screen = { getPrimaryDisplay: () => displays[0], getAllDisplays: () => displays };
  const store = {
    read: () => { if (saved === undefined) throw new Error("ENOENT"); return saved; },
    write: value => { if (writeFails) throw new Error("disk full"); writes.push(value); },
  };
  const bubble = createChatBubble({ BrowserWindow: FakeBrowserWindow, screen, nativeImage, iconPath: APP_ICON, store, platform, t,
    app, windows, onOpen: () => opened.push(1), onChange: on => changes.push(on), log: line => logs.push(line) });
  return { bubble, made, writes, opened, changes, logs };
}

async function loaded(win) {
  win.webContents.emit("did-finish-load");
  await flush();
}

test("with no saved place the bubble sits bottom-right of the primary display", () => {
  assert.deepEqual(chatBubbleBounds(null, [PRIMARY.workArea, LEFT.workArea]),
    { x: 1440 - 24 - CHAT_BUBBLE.width, y: 25 + 875 - 24 - CHAT_BUBBLE.height, ...SIZE });
});

test("a saved place comes back on its own display, at the bubble's size, and an unreachable one moves onto the primary display", () => {
  const areas = [PRIMARY.workArea, LEFT.workArea];
  assert.deepEqual(chatBubbleBounds({ x: -300, y: 500, width: 999, height: 999 }, areas), { x: -300, y: 500, ...SIZE });
  assert.deepEqual(chatBubbleBounds({ x: 1430, y: 890, ...SIZE }, areas), { x: 1440 - CHAT_BUBBLE.width, y: 900 - CHAT_BUBBLE.height, ...SIZE });
  const lost = chatBubbleBounds({ x: 9000, y: 9000, ...SIZE }, areas);
  assert.deepEqual(lost, { x: Math.round((1440 - CHAT_BUBBLE.width) / 2), y: 25 + Math.round((875 - CHAT_BUBBLE.height) / 2), ...SIZE });
});

test("an unreadable record is off, with no saved place", () => {
  assert.deepEqual(chatBubbleRecord(null), { shown: false, bounds: null });
  assert.deepEqual(chatBubbleRecord([true]), { shown: false, bounds: null });
  assert.deepEqual(chatBubbleRecord({ shown: "yes", bounds: { x: 1, y: 2, width: 0, height: 3 } }), { shown: false, bounds: null });
  assert.deepEqual(chatBubbleRecord({ shown: true, bounds: { x: 1, y: 2, width: 3, height: 4 } }), { shown: true, bounds: { x: 1, y: 2, width: 3, height: 4 } });
});

test("off by default: launch shows nothing, and nothing is saved", () => {
  const { bubble, made, writes } = harness();
  bubble.restore();
  assert.equal(bubble.shown(), false);
  assert.deepEqual([made.length, writes.length], [0, 0]);
});

test("on macOS the bubble is a non-activating panel on every Space, above other apps, shown without focus once its page loads", async () => {
  const { bubble, made } = harness({ saved: { shown: true, bounds: { x: 200, y: 300, ...SIZE } } });
  bubble.restore();
  const win = made[0];
  assert.equal(isChatBubble(win), true);
  assert.deepEqual(pick(win.options, ["type", "focusable", "frame", "transparent", "skipTaskbar", "resizable", "maximizable", "show", "acceptFirstMouse", "hiddenInMissionControl"]),
    { type: "panel", focusable: false, frame: false, transparent: true, skipTaskbar: true, resizable: false, maximizable: false, show: false, acceptFirstMouse: true, hiddenInMissionControl: true });
  assert.deepEqual(pick(win.options, ["x", "y", "width", "height"]), { x: 200, y: 300, ...SIZE });
  assert.deepEqual(win.calls, [["setAlwaysOnTop", true, "floating"], ["setVisibleOnAllWorkspaces", true, { visibleOnFullScreen: true, skipTransformProcessType: true }]]);
  assert.ok(win.url.startsWith("data:text/html"));
  assert.equal(win.options.webPreferences.preload, fileURLToPath(new URL("./chat-bubble-preload.cjs", import.meta.url)));
  assert.deepEqual(pick(win.options.webPreferences, ["contextIsolation", "sandbox", "nodeIntegration"]), { contextIsolation: true, sandbox: true, nodeIntegration: false });
  await loaded(win);
  assert.deepEqual(painted(win), { open: "Open OpenMausBot", hide: "Hide bubble" });
  assert.deepEqual(win.calls.slice(2).map(c => c[0]), ["showInactive"]);
});

test("on Windows the bubble is a tool window and on Linux a plain one; both can take focus so it can be dragged", () => {
  for (const [platform, type] of [["win32", "toolbar"], ["linux", undefined]]) {
    const { bubble, made } = harness({ platform });
    bubble.set(true);
    assert.deepEqual(pick(made[0].options, ["type", "focusable", "skipTaskbar"]), { type, focusable: true, skipTaskbar: true }, platform);
  }
});

test("turning it on and off keeps the choice and the place for the next launch, and tells main each time", async () => {
  const { bubble, made, writes, changes } = harness();
  bubble.set(true);
  assert.equal(bubble.shown(), true);
  assert.equal(made.length, 1);
  assert.deepEqual(writes.at(-1), { shown: true, bounds: chatBubbleBounds(null, [PRIMARY.workArea, LEFT.workArea]) });
  bubble.set(true);
  assert.equal(made.length, 1);
  made[0].moveTo(300, 400);
  bubble.set(false);
  assert.equal(made[0].destroyed, true);
  assert.deepEqual(writes.at(-1), { shown: false, bounds: { x: 300, y: 400, ...SIZE } });
  assert.deepEqual(changes, [true, false]);
  bubble.set(true);
  assert.deepEqual(pick(made[1].options, ["x", "y"]), { x: 300, y: 400 });
});

test("a move is saved a quarter second after the bubble stops", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { bubble, made, writes } = harness();
    bubble.set(true);
    const before = writes.length;
    made[0].moveTo(10, 40);
    made[0].moveTo(20, 50);
    mock.timers.tick(CHAT_BUBBLE.saveMs - 1);
    assert.equal(writes.length, before);
    mock.timers.tick(1);
    assert.deepEqual(writes.slice(before), [{ shown: true, bounds: { x: 20, y: 50, ...SIZE } }]);
  } finally {
    mock.timers.reset();
  }
});

test("quitting closes the bubble but keeps it on, with a move still waiting to be saved", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { bubble, made, writes } = harness({ saved: { shown: true } });
    bubble.restore();
    made[0].moveTo(70, 80);
    bubble.close();
    assert.equal(made[0].destroyed, true);
    assert.deepEqual(writes, [{ shown: true, bounds: { x: 70, y: 80, ...SIZE } }]);
    assert.equal(bubble.shown(), true);
  } finally {
    mock.timers.reset();
  }
});

test("a close from outside the bubble, such as Ctrl+W, turns it off and keeps its place", () => {
  const { bubble, made, writes, changes } = harness();
  bubble.set(true);
  const win = made[0];
  assert.equal(isChatBubblePage(win.webContents), true);
  win.bounds = { ...win.bounds, x: 90, y: 60 };
  win.events.emit("close");
  win.destroyed = true;
  win.events.emit("closed");
  assert.equal(bubble.shown(), false);
  assert.deepEqual(writes.at(-1), { shown: false, bounds: { x: 90, y: 60, ...SIZE } });
  assert.deepEqual(changes, [true, false]);
  bubble.set(true);
  assert.equal(made.length, 2);
});

test("a save that fails is logged and the bubble stays as chosen", () => {
  const { bubble, logs } = harness({ writeFails: true });
  bubble.set(true);
  assert.equal(bubble.shown(), true);
  assert.deepEqual(logs, ["chat bubble save failed: disk full"]);
});

test("the page's bridge is open and hide, and they count only from this window", async () => {
  const preload = readFileSync(new URL("./chat-bubble-preload.cjs", import.meta.url), "utf8");
  assert.deepEqual([...preload.matchAll(/ipcRenderer\.(\w+)\("([^"]+)"/g)].map(m => [m[1], m[2]]), [["send", "chat-bubble:open"], ["send", "chat-bubble:hide"]]);
  const { bubble, made, opened, changes } = harness();
  bubble.set(true);
  made[0].webContents.emit("ipc-message", {}, "chat-bubble:open");
  made[0].webContents.emit("ipc-message", {}, "chat-bubble:other");
  assert.deepEqual([opened.length, bubble.shown()], [1, true]);
  made[0].webContents.emit("ipc-message", {}, "chat-bubble:hide");
  assert.deepEqual([bubble.shown(), made[0].destroyed, changes], [false, true, [true, false]]);
});

test("navigation and new windows are refused", () => {
  const { bubble, made } = harness();
  bubble.set(true);
  const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  made[0].webContents.emit("will-navigate", event);
  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(made[0].openHandler(), { action: "deny" });
});

const LAGOON = "color-scheme:light;--menu:#ffffff;--hairline:#aebfbd;--ink:#14201f;--ink2:#4d5c5b;--accent:#11736d";

test("a hidden launch restores the bubble in the skin it last saw, before any page paints", async () => {
  assert.deepEqual(chatBubbleRecord({ shown: true, skin: "lagoon" }), { shown: true, bounds: null, skin: "lagoon" });
  assert.deepEqual(chatBubbleRecord({ shown: true, skin: "sepia" }), { shown: true, bounds: null });
  const first = harness({ saved: { shown: false } });
  first.bubble.skin("lagoon");
  assert.deepEqual(first.writes.at(-1), { shown: false, skin: "lagoon" });
  const { bubble, made } = harness({ saved: { shown: true, skin: "lagoon" } });
  bubble.restore();
  await loaded(made[0]);
  assert.equal(painted(made[0]).paint, LAGOON);
});

test("the bubble follows the app's skin and language", async () => {
  const text = nativeText.createNativeText({ saved: "pt-br" });
  const { bubble, made } = harness({ t: text.t });
  bubble.skin("not-a-skin");
  bubble.skin("lagoon");
  bubble.set(true);
  await loaded(made[0]);
  assert.deepEqual(painted(made[0]), { open: "Abrir o OpenMausBot", hide: "Ocultar bolha", paint: LAGOON });
  bubble.skin("foundry");
  await flush();
  assert.match(painted(made[0]).paint, /^color-scheme:dark;--menu:#1e1a14;.*--accent:#d99a3e$/);
  text.set("ja");
  bubble.relabel();
  await flush();
  assert.deepEqual(pick(painted(made[0]), ["open", "hide"]), { open: "OpenMausBot を開く", hide: "バブルを隠す" });
});

test("the page draws only its own words, with no network and no HTML from outside", () => {
  const html = chatBubbleHtml("AAAA");
  assert.match(html, /default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"/);
  assert.match(html, /-webkit-app-region:drag/);
  assert.match(html, /button\{-webkit-app-region:no-drag/);
  assert.match(html, /prefers-color-scheme: light/);
  assert.doesNotMatch(html, /innerHTML|insertAdjacentHTML|outerHTML|https?:\/\/(?!www\.w3\.org)/);
});

/**
 * AppKit as the bubble meets it: hide() orders every window out; ordering any window in while hidden unhides the app
 * without activating it, and every window the hide took comes back. How each one comes back is `back`: "now" (visible
 * at once, with a show event), "late" (a show event after the unhide returns) or "silent" (visible a little later, with
 * no show event at all).
 */
function fakeMac() {
  const app = Object.assign(new EventEmitter(), { hidden: false, taken: [], windows: [], isHidden() { return this.hidden; } });
  class AppWindow extends EventEmitter {
    constructor(name, { visible = true, minimized = false, focusable = true, back = "now" } = {}) {
      super();
      Object.assign(this, { name, visible, minimized, focusable, back, calls: [] });
    }
    isDestroyed() { return false; }
    isVisible() { return this.visible && !this.minimized; }
    isMinimized() { return this.minimized; }
    isFocusable() { return this.focusable; }
    show() { this.calls.push("show"); this.visible = true; this.emit("show"); }
    showInactive() { this.calls.push("showInactive"); this.visible = true; this.emit("show"); }
    hide() { this.calls.push("hide"); this.visible = false; this.emit("hide"); }
  }
  app.hide = bubbleWindow => {
    app.hidden = true;
    app.taken = app.windows.filter(win => win.visible && !win.minimized);
    for (const win of app.taken) win.visible = false;
    bubbleWindow?.events.emit("hide");
  };
  app.orderedIn = () => {
    if (!app.hidden) return;
    app.hidden = false;
    for (const win of app.taken) {
      if (win.back === "late") setImmediate(() => { win.visible = true; win.emit("show"); });
      else if (win.back === "silent") setTimeout(() => { win.visible = true; }, 120);
      else { win.visible = true; win.emit("show"); }
    }
    app.taken = [];
  };
  return { app, AppWindow };
}

test("on macOS, hiding the app leaves the bubble on screen and every other window hidden, without activating the app", async () => {
  const { app, AppWindow } = fakeMac();
  const main = new AppWindow("main", { back: "silent" });
  const late = new AppWindow("late", { back: "late" });
  const talk = new AppWindow("talk", { focusable: false });
  const parked = new AppWindow("parked", { visible: false });
  const docked = new AppWindow("docked", { minimized: true });
  app.windows = [main, late, talk, parked, docked];
  const { bubble, made } = harness({ app, windows: () => [...made, ...app.windows] });
  bubble.set(true);
  await loaded(made[0]);
  app.hide(made[0]);
  await settle();
  assert.equal(app.isHidden(), false, "the bubble's showInactive unhid the app");
  assert.deepEqual(made[0].calls.filter(c => ["show", "focus", "showInactive"].includes(c[0])).map(c => c[0]), ["showInactive", "showInactive"]);
  await new Promise(resolve => setTimeout(resolve, 120 + 3 * CHAT_BUBBLE.recheckMs));
  assert.deepEqual(app.windows.map(win => win.isVisible()), [false, false, false, false, false], "a window back with no show event is hidden again too");
  assert.deepEqual(app.windows.map(win => win.calls), [["hide"], ["hide"], ["hide"], [], []]);
  app.emit("did-become-active");
  assert.deepEqual(app.windows.map(win => win.isVisible()), [true, true, true, false, false], "the person came back to the app: its windows return");
  assert.deepEqual(app.windows.map(win => win.calls.at(-1)), ["show", "show", "showInactive", undefined, undefined], "a window that cannot take focus comes back without it");
  main.hide();
  main.show();
  main.visible = true;
  await new Promise(resolve => setTimeout(resolve, 2 * CHAT_BUBBLE.recheckMs));
  assert.equal(main.isVisible(), true, "after the person is back, the bubble leaves the windows alone");
});

test("on macOS, the bubble stops looking once the settle time has passed", async () => {
  const { app, AppWindow } = fakeMac();
  const main = new AppWindow("main", { back: "silent" });
  app.windows = [main];
  const { bubble, made } = harness({ app, windows: () => app.windows });
  bubble.set(true);
  await loaded(made[0]);
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  try {
    app.hide(made[0]);
    mock.timers.tick(0);
    mock.timers.tick(CHAT_BUBBLE.settleMs);
    assert.deepEqual([main.isVisible(), main.calls], [false, ["hide"]], "back at 120 ms, inside the settle time: hidden again");
    main.visible = true;
    mock.timers.tick(5 * CHAT_BUBBLE.recheckMs);
    assert.deepEqual([main.isVisible(), main.calls], [true, ["hide"]], "after it, a window that shows is left alone");
  } finally {
    mock.timers.reset();
  }
});

test("on macOS, the bubble's open button brings back the windows the hide took, then opens the chat", async () => {
  const { app, AppWindow } = fakeMac();
  const main = new AppWindow("main");
  app.windows = [main];
  const { bubble, made, opened } = harness({ app, windows: () => app.windows });
  bubble.set(true);
  await loaded(made[0]);
  app.hide(made[0]);
  await settle();
  assert.equal(main.visible, false);
  made[0].webContents.emit("ipc-message", {}, "chat-bubble:open");
  assert.deepEqual([main.visible, opened.length], [true, 1]);
});

test("a bubble hidden while the app stays shown (another window covers it), or off, or on Windows and Linux, is left alone", async () => {
  for (const [platform, shown, hidden] of [["darwin", true, false], ["darwin", false, true], ["win32", true, true], ["linux", true, true]]) {
    const { app, AppWindow } = fakeMac();
    const main = new AppWindow("main");
    app.windows = [main];
    const { bubble, made } = harness({ platform, app, windows: () => app.windows });
    if (shown) {
      bubble.set(true);
      await loaded(made[0]);
    }
    app.hidden = hidden;
    made[0]?.events.emit("hide");
    await settle();
    const label = `${platform} shown=${shown} hidden=${hidden}`;
    assert.equal(made[0]?.calls.filter(c => c[0] === "showInactive").length ?? 0, shown ? 1 : 0, label);
    assert.deepEqual(main.calls, [], label);
    app.emit("did-become-active");
    assert.deepEqual(main.calls, [], label);
  }
});

test("main keeps the bubble in its own file, offers it in the Window menu and the tray, opens the main window from it, and closes it on quit", () => {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  assert.match(main, /const chatBubble = createChatBubble\(\{ BrowserWindow, screen, nativeImage, iconPath: APP_ICON, store: jsonFile\(path\.join\(app\.getPath\("userData"\), "chat-bubble\.json"\)\), app, onOpen: \(\) => openFromBubble\(\),/);
  assert.match(main, /onChange: \(\) => \{ refreshApplicationMenu\(\); desktopTray\?\.relabel\(\); linuxTray\?\.relabel\(\); \}/);
  assert.equal(main.match(/chatBubble: \{ checked: (?:\(\) => )?chatBubble\.shown\(\), onToggle: on => chatBubble\.set\(on\) \}/g).length, 2);
  const restore = main.indexOf("if (!desktopShutdownStarted) chatBubble.restore();");
  const serverStart = main.indexOf("const booted = await startServerPackaged();");
  assert.ok(restore >= 0 && serverStart > restore, "the saved bubble shows before the server start, which a restore install can hold");
  const reveal = main.slice(main.indexOf("function openFromBubble()"), main.indexOf("\n}", main.indexOf("function revealForLink()")) + 2);
  const open = Function("desktopTray", "appWindows", "activateExistingWindow", "startupScreen", "openWindowForLink", `let bubbleOpenWaiting = false; ${reveal}; openFromBubble(); return bubbleOpenWaiting;`);
  assert.equal(open({ show: () => false }, () => [], () => false, true, null), true);
  assert.equal(open({ show: () => true }, () => [], () => false, true, null), false);
  const handler = main.indexOf("openWindowForLink = () => {");
  const flush = main.indexOf("if (bubbleOpenWaiting && !desktopShutdownStarted) { bubbleOpenWaiting = false; revealForLink(); }");
  assert.ok(handler > serverStart && flush > handler, "an Open from the bubble during startup opens the window once the handler exists");
  assert.match(main, /talk\.skin\(skin\); chatBubble\.skin\(skin\);/);
  assert.match(main, /app\.on\("before-quit", \(e\) => \{\s*talk\.close\(\); chatBubble\.close\(\);/);
  assert.doesNotMatch(main, /desktop-prefs\.json"\)\)[^;]*chatBubble/);
});
