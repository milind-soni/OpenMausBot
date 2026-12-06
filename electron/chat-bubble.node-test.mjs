import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import test, { mock } from "node:test";
import { fileURLToPath } from "node:url";
import nativeText from "./native-text.cjs";
import { CHAT_BUBBLE, chatBubbleBounds, chatBubbleHtml, chatBubbleRecord, createChatBubble, isChatBubble } from "./chat-bubble.mjs";

const flush = () => new Promise(resolve => setImmediate(resolve));
const pick = (object, keys) => Object.fromEntries(keys.map(key => [key, object[key]]));
const painted = win => JSON.parse(win.webContents.scripts.at(-1).slice(7, -1));

const APP_ICON = fileURLToPath(new URL("./resources/app-icon.png", import.meta.url));
const PRIMARY = { id: 1, workArea: { x: 0, y: 25, width: 1440, height: 875 } };
const LEFT = { id: 2, workArea: { x: -1920, y: 0, width: 1920, height: 1080 } };
const SIZE = { width: CHAT_BUBBLE.width, height: CHAT_BUBBLE.height };

function harness({ saved, platform = "darwin", t, displays = [PRIMARY, LEFT], writeFails = false } = {}) {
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
    showInactive() { this.calls.push(["showInactive"]); }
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
    onOpen: () => opened.push(1), onChange: on => changes.push(on), log: line => logs.push(line) });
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

test("the bubble follows the app's skin and language", async () => {
  const text = nativeText.createNativeText({ saved: "pt-br" });
  const { bubble, made } = harness({ t: text.t });
  bubble.skin("not-a-skin");
  bubble.skin("daylight");
  bubble.set(true);
  await loaded(made[0]);
  assert.deepEqual(painted(made[0]), { open: "Abrir o OpenMausBot", hide: "Ocultar bolha", theme: "light" });
  bubble.skin("midnight");
  await flush();
  assert.equal(painted(made[0]).theme, "dark");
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

test("main keeps the bubble in its own file, offers it in the Window menu and the tray, opens the main window from it, and closes it on quit", () => {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  assert.match(main, /const chatBubble = createChatBubble\(\{ BrowserWindow, screen, nativeImage, iconPath: APP_ICON, store: jsonFile\(path\.join\(app\.getPath\("userData"\), "chat-bubble\.json"\)\), onOpen: \(\) => revealForLink\(\),/);
  assert.match(main, /onChange: \(\) => \{ refreshApplicationMenu\(\); desktopTray\?\.relabel\(\); linuxTray\?\.relabel\(\); \}/);
  assert.equal(main.match(/chatBubble: \{ checked: (?:\(\) => )?chatBubble\.shown\(\), onToggle: on => chatBubble\.set\(on\) \}/g).length, 2);
  assert.match(main, /chatBubble\.restore\(\); talk\.start\(/);
  assert.match(main, /talk\.skin\(skin\); chatBubble\.skin\(skin\);/);
  assert.match(main, /app\.on\("before-quit", \(e\) => \{\s*talk\.close\(\); chatBubble\.close\(\);/);
  assert.doesNotMatch(main, /desktop-prefs\.json"\)\)[^;]*chatBubble/);
});
