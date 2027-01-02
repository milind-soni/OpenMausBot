import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { CHAT_WINDOW_MIN, CHAT_WINDOW_SIZE, chatFromLink, chatPopoutWindows, chatWindowUrl, chatWindowSize, createChatWindowSizes, installChatPopoutWindows, isChatPopoutWindow, validChatId } from "./chat-popout-windows.mjs";

const THREAD = "0f1e2d3c-4b5a-4968-8777-66554433aabb";
const LINK = `openmausbot://thread/${THREAD}?bot=morning`;

test("a chat link is this computer's page at the chat, without the sidebar", () => {
  assert.equal(chatWindowUrl("http://127.0.0.1:8799", LINK), `http://127.0.0.1:8799/?thread=${THREAD}&bot=morning&popout=1`);
  assert.equal(chatWindowUrl("http://127.0.0.1:8799", `openmausbot://thread/${THREAD}`), `http://127.0.0.1:8799/?thread=${THREAD}&popout=1`);
  assert.equal(chatWindowUrl("http://127.0.0.1:8799", `  ${LINK}  `), `http://127.0.0.1:8799/?thread=${THREAD}&bot=morning&popout=1`);
  assert.deepEqual(chatFromLink(`openmausbot://thread/${THREAD}?bot=a%20b`), { thread: THREAD, bot: "a%20b" });
  for (const [origin, link] of [["http://127.0.0.1:8799", "openmausbot://bot/morning"], ["http://127.0.0.1:8799", `openmausbot://thread/${THREAD}?bot=x&y=1`],
    ["http://127.0.0.1:8799", `openmausbot://thread/${THREAD}/more`], ["http://127.0.0.1:8799", `openmausbot://thread/${THREAD}?bot=a/b`],
    ["http://127.0.0.1:8799", "openmausbot://app/la_0123456789abcdef"], ["http://127.0.0.1:8799", `openmausbot://thread/${"x".repeat(257)}`],
    ["http://127.0.0.1:8799", null], ["http://127.0.0.1:8799", { link: LINK }], [null, LINK], ["file:///", LINK], ["javascript:alert(1)", LINK],
    ["http://127.0.0.1:8799/app", LINK], ["https://user:pw@127.0.0.1:8799", LINK]]) assert.equal(chatWindowUrl(origin, link), null, `${origin} ${link}`);
  assert.equal(validChatId(THREAD), true);
  assert.equal(validChatId("a/b"), false);
  assert.equal(validChatId({ id: THREAD }), false);
});

test("a window opens at its remembered size, within the largest screen, else the chat's default", () => {
  assert.deepEqual(chatWindowSize(null, [{ width: 1440, height: 900 }]), CHAT_WINDOW_SIZE);
  assert.deepEqual(chatWindowSize(null, [{ width: 480, height: 300 }]), { width: 480, height: CHAT_WINDOW_MIN.height });
  assert.deepEqual(chatWindowSize({ width: 900.4, height: 500 }, [{ width: 1440, height: 900 }]), { width: 900, height: 500 });
  assert.deepEqual(chatWindowSize({ width: 10, height: 10 }, [{ width: 1440, height: 900 }]), CHAT_WINDOW_MIN);
  assert.deepEqual(chatWindowSize({ width: 5000, height: 10 }, [{ width: 1440, height: 900 }, { width: 2560, height: 1400 }]), { width: 2560, height: CHAT_WINDOW_MIN.height });
});

test("sizes are kept per chat, and only for a thread link's id", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omb-chat-windows-"));
  const sizes = createChatWindowSizes({ file: () => path.join(dir, "chat-windows.json") });
  sizes.set(THREAD, { width: 900.6, height: 700 });
  sizes.set("not an id/..", { width: 1, height: 1 });
  assert.deepEqual(sizes.get(THREAD), { width: 901, height: 700 });
  assert.equal(sizes.get("not an id/.."), null);
});

class FakeContents extends EventEmitter {
  constructor() { super(); this.opener = null; this.sent = []; }
  setWindowOpenHandler(handler) { this.opener = handler; }
  send(channel, value) { this.sent.push([channel, value]); }
}
class FakeWindow extends EventEmitter {
  static made = [];
  constructor(options) {
    super();
    this.options = options;
    this.webContents = new FakeContents();
    this.destroyed = false;
    this.minimized = false;
    this.maximized = false;
    this.loaded = null;
    this.focused = 0;
    this.bounds = { x: 0, y: 0, width: options.width, height: options.height };
    FakeWindow.made.push(this);
  }
  loadURL(url) { this.loaded = url; return Promise.resolve(); }
  isDestroyed() { return this.destroyed; }
  isMinimized() { return this.minimized; }
  isMaximized() { return this.maximized; }
  isFullScreen() { return false; }
  restore() { this.minimized = false; }
  show() {}
  focus() { this.focused += 1; }
  getNormalBounds() { return this.bounds; }
  close() { this.emit("close"); this.destroyed = true; this.emit("closed"); }
}

function install(overrides = {}) {
  FakeWindow.made = [];
  const handlers = new Map();
  const saved = new Map(), external = [], refused = [], logs = [];
  const ipcMain = { handle: (channel, handler) => handlers.set(channel, handler) };
  const result = installChatPopoutWindows({
    ipcMain,
    guard: (channel, handler) => (event, ...args) => {
      if (event.page === "other") { refused.push(channel); throw new Error("refused"); }
      return handler(event, ...args);
    },
    BrowserWindow: FakeWindow,
    webPreferences: () => ({ contextIsolation: true, preload: "/app/preload.cjs" }),
    origin: () => "http://127.0.0.1:8799",
    // As the app's opener decides it (electron/app-permissions.mjs): web, mail and note links, none carrying credentials,
    // refused before any promise exists.
    openExternal: (url) => {
      if (!/^(https?:|mailto:|obsidian:)/i.test(url)) throw new Error("Only web links can be opened");
      if (/^https?:\/\/[^/]*@/i.test(url)) throw new Error("Web links must not include user credentials");
      external.push(url);
      return Promise.resolve();
    },
    sizes: { get: (id) => saved.get(id) ?? null, set: (id, size) => saved.set(id, size) },
    workAreas: () => [{ width: 1440, height: 900 }],
    icon: "/app/icon.ico",
    chrome: () => ({ titleBarStyle: "hidden" }),
    log: (line) => logs.push(line),
    ...overrides,
  });
  const call = (channel, event, ...args) => handlers.get(channel)(event, ...args);
  return { result, call, saved, external, refused, logs };
}

const fromMain = { page: "local" };
const OTHER = "openmausbot://thread/11111111-2222-4333-8444-555555555555?bot=morning";

test("opens one window per chat, with the main window's preload and title bar, and focuses it again", async () => {
  const { call, result } = install();
  assert.equal(await call("chat-popout:open", fromMain, LINK), true);
  const [win] = FakeWindow.made;
  assert.equal(win.loaded, `http://127.0.0.1:8799/?thread=${THREAD}&bot=morning&popout=1`);
  assert.deepEqual(win.options.webPreferences, { contextIsolation: true, preload: "/app/preload.cjs" });
  assert.equal(win.options.titleBarStyle, "hidden");
  assert.equal(win.options.icon, "/app/icon.ico");
  assert.equal(win.options.show, false);
  assert.deepEqual([win.options.width, win.options.height, win.options.minWidth, win.options.minHeight], [CHAT_WINDOW_SIZE.width, CHAT_WINDOW_SIZE.height, CHAT_WINDOW_MIN.width, CHAT_WINDOW_MIN.height]);
  assert.ok(isChatPopoutWindow(win));
  assert.equal(isChatPopoutWindow(null), false);
  win.minimized = true;
  assert.equal(await call("chat-popout:open", fromMain, LINK), true);
  assert.equal(FakeWindow.made.length, 1);
  assert.equal(win.minimized, false);
  assert.equal(win.focused, 1);
  await call("chat-popout:open", fromMain, OTHER);
  assert.equal(FakeWindow.made.length, 2);
  assert.equal(result.windows().length, 2);
});

test("refuses a bad link, a server not up yet, and a page the guard turns away", async () => {
  const { call, refused } = install();
  assert.equal(await call("chat-popout:open", fromMain, "openmausbot://bot/morning"), false);
  assert.equal(await call("chat-popout:open", fromMain, "https://example.com"), false);
  assert.throws(() => call("chat-popout:open", { page: "other" }, LINK));
  assert.deepEqual(refused, ["chat-popout:open"]);
  const down = install({ origin: () => null });
  assert.equal(await down.call("chat-popout:open", fromMain, LINK), false);
  assert.equal(FakeWindow.made.length, 0);
});

test("remembers the window's size as it closes, and opens there next time", async () => {
  const { call, saved } = install();
  await call("chat-popout:open", fromMain, LINK);
  const [win] = FakeWindow.made;
  win.bounds = { x: 10, y: 10, width: 820, height: 640 };
  win.close();
  assert.deepEqual(saved.get(THREAD), { x: 10, y: 10, width: 820, height: 640 });
  await call("chat-popout:open", fromMain, LINK);
  assert.equal(FakeWindow.made.length, 2);
  assert.equal(FakeWindow.made[1].options.width, 820);
});

test("its page can't navigate elsewhere or open windows; web links go to the browser", async () => {
  const { call, external } = install();
  await call("chat-popout:open", fromMain, LINK);
  const { webContents } = FakeWindow.made[0];
  assert.deepEqual(webContents.opener({ url: "https://example.com/" }), { action: "deny" });
  assert.deepEqual(webContents.opener({ url: "file:///etc/passwd" }), { action: "deny" });
  let prevented = 0;
  const event = { preventDefault: () => { prevented += 1; } };
  webContents.emit("will-navigate", event, "http://127.0.0.1:8799/");
  webContents.emit("will-navigate", event, "https://elsewhere.example/");
  webContents.emit("will-redirect", event, "http://127.0.0.1:8799/settings");
  webContents.emit("will-navigate", event, `http://127.0.0.1:8799/?thread=${THREAD}&bot=morning&popout=1`);
  assert.equal(prevented, 3);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(external, ["https://example.com/", "https://elsewhere.example/"]);
  let frames = 0;
  const frame = (details) => webContents.emit("will-frame-navigate", { ...details, preventDefault: () => { frames += 1; } });
  frame({ isMainFrame: true, url: "https://example.com/" });
  frame({ isMainFrame: false, url: "about:srcdoc", frame: { origin: "null" } });
  frame({ isMainFrame: false, url: "https://example.com/", frame: { origin: "null" } });
  frame({ isMainFrame: false, url: "http://127.0.0.1:8799/local-app?id=la_0123456789abcdef", frame: { origin: "http://127.0.0.1:8799" } });
  assert.equal(frames, 1);
});

test("a mail or note link opens as in the main window, and one the opener refuses raises nothing", async () => {
  const { call, external, logs } = install();
  await call("chat-popout:open", fromMain, LINK);
  const { webContents } = FakeWindow.made[0];
  for (const url of ["mailto:ada@example.com", "obsidian://open?vault=Notes&file=Plan", "https://user:pw@example.com/", "file:///etc/passwd", "javascript:alert(1)"]) {
    assert.deepEqual(webContents.opener({ url }), { action: "deny" }, url);
  }
  let prevented = 0;
  webContents.emit("will-navigate", { preventDefault: () => { prevented += 1; } }, "https://user:pw@example.com/");
  assert.equal(prevented, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(external, ["mailto:ada@example.com", "obsidian://open?vault=Notes&file=Plan"]);
  assert.deepEqual(logs, [
    "chat window: the link was not opened: Web links must not include user credentials",
    "chat window: the link was not opened: Only web links can be opened",
    "chat window: the link was not opened: Only web links can be opened",
    "chat window: the link was not opened: Web links must not include user credentials",
    "chat window: blocked navigation to https://example.com",
  ]);
});

test("a link the browser then cannot open is said in the log, and the page stays", async () => {
  const { call, logs } = install({ openExternal: async () => { throw new Error("no mail app"); } });
  await call("chat-popout:open", fromMain, LINK);
  assert.deepEqual(FakeWindow.made[0].webContents.opener({ url: "mailto:ada@example.com" }), { action: "deny" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(logs, ["chat window: the link could not be opened"]);
});

test("the page has the app's right-click menu, and hears when its window is maximized", async () => {
  const menus = [];
  const { call } = install({ contextMenu: (...args) => menus.push(args) });
  await call("chat-popout:open", fromMain, LINK);
  const [win] = FakeWindow.made;
  const params = { x: 12, y: 20, selectionText: "hello" };
  win.webContents.emit("context-menu", { _urlChain: [] }, params);
  assert.deepEqual(menus, [[win, params]]);
  assert.deepEqual(win.webContents.sent, []);
  win.maximized = true;
  win.emit("maximize");
  win.maximized = false;
  win.emit("unmaximize");
  assert.deepEqual(win.webContents.sent, [["window:maximized-changed", true], ["window:maximized-changed", false]]);
});

test("a window without the menu or a page that is gone raises nothing", async () => {
  const { call } = install();
  await call("chat-popout:open", fromMain, LINK);
  const [win] = FakeWindow.made;
  win.webContents.emit("context-menu", {}, {});
  win.close();
  win.emit("maximize");
  assert.deepEqual(win.webContents.sent, []);
});

test("the app can tell its chat windows what it tells every window it owns, until one closes", async () => {
  const { call } = install();
  await call("chat-popout:open", fromMain, LINK);
  await call("chat-popout:open", fromMain, OTHER);
  const [first, second] = FakeWindow.made;
  assert.ok(chatPopoutWindows().includes(first) && chatPopoutWindows().includes(second));
  first.close();
  assert.equal(chatPopoutWindows().includes(first), false);
  assert.ok(chatPopoutWindows().includes(second));
  assert.equal(isChatPopoutWindow(first), false);
});
