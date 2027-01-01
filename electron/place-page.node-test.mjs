import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import localOrigin from "./local-origin.cjs";
import { EventEmitter } from "node:events";
import { BLANK_PAGE_PREFERENCES, PAGE_UNLOAD_MS, PAGE_VIEW_SWITCH, fromPageOf, installPlacePage, isPlacePage, menuPage, pageInView, pageOf, pageSize, pageToWindow, pageViewWanted, placePage, placePageIn, placePageIsLocal, placeWindow, placeWindowPreferences, windowOf } from "./place-page.mjs";

const here = dirname(fileURLToPath(import.meta.url));

// Every way into the place's page, the window a page belongs to, or the page a View menu command acts on goes through
// place-page.mjs, so moving the page into a child view of the window changes that one file. This reads main's own
// sources and fails on any other way in.
const SOURCES = execFileSync("git", ["ls-files", "--", "."], { cwd: here, encoding: "utf8" }).split("\n")
  .filter((file) => /\.(mjs|cjs|js)$/.test(file) && !/(^|\/)(vendor|fixtures)\//.test(file))
  .filter((file) => !file.includes(".test.") && !file.includes("node-test") && !file.endsWith("test-fixture.mjs") && file !== "place-page.mjs");

// Pages that are not the place's page and never will be, by file: what `.webContents` (or `.loadURL`) is read on there.
const OWN_PAGES = {
  // A bot's browser tabs: native views of their own, and the page a tab's window.open made (`options.webContents`).
  "browser-pane-main.mjs": { "options": 2, "(popup ?? view)": 1 },
  // The rail of places: this app's /rail page in a view of its own over the window.
  "chrome-rail.mjs": { "view": 9 },
  // One private location document per consent, separate from the place window.
  "desktop-location.mjs": { "view": 1 },
  // The Local VM desktops: views of their own over the page.
  "desktop-workspace.cjs": { "entry.view": 5, "view": 1 },
  // The desktop viewer: a separate top-level window for a provider's desktop page (VNC token exchange), never a place.
  "main.mjs": { "viewer": 6 },
  // The startup screen's own splash window (a data: page), shown before the place window.
  "startup-screen.mjs": { "splash": 5 },
  // The point-and-ask input: a small panel window with its own page.
  "point-panels.mjs": { "target": 9, "win": 3 },
  "point-main.mjs": { "win": 1 },
  // The talk shortcut's floating panel window.
  "talk-panel.mjs": { "target": 7 },
  // The chat bubble: a small always-on-top window with its own page.
  "chat-bubble.mjs": { "target": 6, "win": 1 },
  // A saved app opened in a window of its own (openmausbot://app/<id>?window=1).
  "local-app-windows.mjs": { "win": 6 },
  // A chat in a window of its own (openmausbot://thread/…?bot=…): this computer's page without the sidebar.
  "chat-popout-windows.mjs": { "win": 7 },
  // The lending activity window.
  "lending-activity-window.mjs": { "opened": 2, "win": 1 },
  // Launch timing marks every window as it is made, before a page is placed in it, by the first page it loads; a place
  // page in a view of its own is handed to it by main (watchPage), never read from the window.
  "launch-record.mjs": { "win": 1 },
};
// Sizes of the whole window's content area, where the window itself is meant, not the page's area (use pageSize).
const WINDOW_AREA = {
  // The rail is laid over the window, beside or above the page.
  "chrome-rail.mjs": "the rail's own layout over the window",
  // A hidden pane is drawn past the window's corner for a capture.
  "browser-pane-main.mjs": "the window's corner",
  // The default when main passes no page area (tests); main passes place-page.mjs's.
  "desktop-workspace.cjs": "the default without main's page area",
};

const code = (source) => source.split("\n").map((line) => (/^\s*(\/\/|\*|\/\*)/.test(line) ? "" : line));

/** The expression `.webContents`, `.loadURL(`, `.reload()` is read on, as written: `mainWindow`, `win`, `(popup ?? view)`. */
function receiverBefore(line, at) {
  let end = at;
  while (end > 0 && line[end - 1] === "?") end -= 1;
  let callEnd = end;
  if (line.slice(0, end).endsWith("()")) callEnd = end - 2;
  if (line[callEnd - 1] === ")") {
    let depth = 0, start = callEnd - 1;
    for (; start >= 0; start -= 1) {
      if (line[start] === ")") depth += 1;
      else if (line[start] === "(" && (depth -= 1) === 0) break;
    }
    return line.slice(start, callEnd);
  }
  const match = /[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*$/.exec(line.slice(0, callEnd));
  return match ? match[0] : "";
}

function findingsIn(file, source, allowed = OWN_PAGES[file] ?? {}) {
  const found = [];
  const own = new Set(Object.keys(allowed)), used = {};
  code(source).forEach((line, index) => {
      const where = `${file}:${index + 1}`;
      if (/\bfromWebContents\s*\(/.test(line)) found.push(`${where}: BrowserWindow.fromWebContents: use windowOf(sender)`);
      if (/\b(getFocusedWebContents|getAllWebContents)\s*\(/.test(line)) found.push(`${where}: the focused page: use menuPage()`);
      if (/\bgetOwnerBrowserWindow\s*\(|\b(BrowserWindow|BaseWindow|webContents)\.fromId\s*\(/.test(line)) found.push(`${where}: a window or page by id or owner: use windowOf(sender) or pageOf(win)`);
      // `const { webContents } = win`, `({ webContents: page } = win)` and `win["webContents"]` read the page as well.
      if (/\{[^{}]*\bwebContents\b[^{}]*\}\s*=[^=>]/.test(line) || /\[\s*["'`]webContents["'`]\s*\]/.test(line)) found.push(`${where}: webContents read another way: use pageOf(win) or placePage()`);
      if (/\bwindowOf\([^)]*\)\s*\?\?\s*(mainWindow|placeWindow)\b/.test(line)) found.push(`${where}: a sender with no window falls back to the main window: refuse instead`);
      if (/\.(getContentSize|getContentBounds)\(/.test(line) && !WINDOW_AREA[file]) found.push(`${where}: the window's content area: use pageSize(win)`);
      // Electron's View menu roles act on the focused page: Reload, Developer Tools and zoom are place-page items.
      if (/role\s*(:|\(t,)\s*"(reload|forcereload|toggledevtools|resetzoom|zoomin|zoomout)"/i.test(line)) found.push(`${where}: a role that acts on the focused page: use menuPage()`);
      for (const match of line.matchAll(/\.webContents\b/g)) {
        const receiver = receiverBefore(line, match.index);
        if (own.has(receiver)) { used[receiver] = (used[receiver] ?? 0) + 1; continue; }
        found.push(`${where}: ${receiver}.webContents: use pageOf(win) or placePage()`);
      }
      // A window's loadURL and reload are its page's: the place window's go to its place page.
      for (const match of line.matchAll(/\.(loadURL|loadFile|reload|reloadIgnoringCache)\(/g)) {
        const receiver = receiverBefore(line, match.index);
        const last = receiver.split(/\??\./).at(-1);
        if (!/^(mainWindow|win|window|owner|parent|sender|target)$/.test(last)) continue;
        if (own.has(receiver)) used[receiver] = (used[receiver] ?? 0) + 1;
        else found.push(`${where}: ${receiver}.${match[1]}: use pageOf(win)`);
      }
  });
  // An allowed name is allowed as many times as the file uses it for its own page, no more: a new use is a new look.
  for (const [receiver, count] of Object.entries(used)) if (count > allowed[receiver]) found.push(`${file}: ${receiver}'s own page is read ${count} times, allowed ${allowed[receiver]}: a new use of that name must not be the place's page`);
  return found;
}
const findings = () => SOURCES.flatMap((file) => findingsIn(file, readFileSync(join(here, file), "utf8")));

test("nothing outside place-page.mjs reaches the place's page, the window of a sender or the focused page directly", () => {
  assert.ok(SOURCES.includes("main.mjs") && SOURCES.includes("home-window.mjs") && SOURCES.length > 100, "the guard reads main's sources");
  assert.deepEqual(findings(), []);
});

test("the guard catches each way in it names", () => {
  const caught = (source) => {
    const line = code(source)[0];
    return [...line.matchAll(/\.webContents\b/g)].map((match) => receiverBefore(line, match.index));
  };
  assert.deepEqual(caught("if (mainWindow && event.sender === mainWindow.webContents) x();"), ["mainWindow"]);
  assert.deepEqual(caught("const page = window()?.webContents;"), ["window"]);
  assert.deepEqual(caught("entry.view.webContents.close(); (popup ?? view).webContents.on();"), ["entry.view", "(popup ?? view)"]);
  assert.deepEqual(code("  // win.webContents in a comment\n  * mainWindow.webContents"), ["", ""]);
  const found = (source, file = "some.mjs", allowed = undefined) => findingsIn(file, source, allowed).map((line) => line.split(": ")[1]);
  assert.deepEqual(found("const page = mainWindow.webContents;"), ["mainWindow.webContents"]);
  assert.deepEqual(found("if (sender === mainWindow?.webContents) go();"), ["mainWindow.webContents"]);
  assert.deepEqual(found("window().webContents.send('x');"), ["window.webContents"]);
  assert.deepEqual(found("const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;"), ["BrowserWindow.fromWebContents"]);
  assert.deepEqual(found("void win.loadURL(url); mainWindow.reload();"), ["win.loadURL", "mainWindow.reload"]);
  assert.deepEqual(found('submenu: [role(t, "toggleDevTools", "native.role.toggleDevTools")]'), ["a role that acts on the focused page"]);
  assert.deepEqual(found("{ role: \"zoomIn\" }"), ["a role that acts on the focused page"]);
  assert.deepEqual(found("const page = webContents.getFocusedWebContents();"), ["the focused page"]);
  assert.deepEqual(found("view.webContents.focus(); entry.view.webContents.close(); pageOf(win).send('x');", "desktop-workspace.cjs", { view: 1, "entry.view": 1 }), []);
  assert.deepEqual(found("view.webContents.focus(); pageOf(win).send('x');"), ["view.webContents"], "a view's page is allowed only where the view is not the place's page");
  assert.deepEqual(found("void route.win.loadURL(url);"), ["route.win.loadURL"]);
  assert.deepEqual(found("const win = windowOf(event.sender) ?? mainWindow;"), ["a sender with no window falls back to the main window"]);
  assert.deepEqual(found("const [width, height] = win.getContentSize();"), ["the window's content area"]);
  assert.deepEqual(found("const [width, height] = win.getContentSize();", "chrome-rail.mjs"), []);
  assert.deepEqual(found("const { webContents } = mainWindow;"), ["webContents read another way"]);
  assert.deepEqual(found("({ webContents: page } = win);"), ["webContents read another way"]);
  assert.deepEqual(found('const page = mainWindow["webContents"];'), ["webContents read another way"]);
  assert.deepEqual(found("const win = event.sender.getOwnerBrowserWindow();"), ["a window or page by id or owner"]);
  assert.deepEqual(found("const win = BrowserWindow.fromId(id);"), ["a window or page by id or owner"]);
  assert.deepEqual(found("const page = webContents.fromId(id);"), ["a window or page by id or owner"]);
  assert.deepEqual(found("contextMenuTemplate(params, { webContents: pageOf(win), clipboard });"), [], "an object handed on is no read");
  // An allowed own-window name is allowed only as often as counted: one more use of it fails.
  assert.deepEqual(found("win.webContents.on(); win.webContents.send();", "launch-record.mjs", { win: 1 }), ["win's own page is read 2 times, allowed 1"]);
  assert.deepEqual(found("viewer.webContents.focus();", "main.mjs"), []);
  assert.deepEqual(found("viewer.webContents.focus();"), ["viewer.webContents"]);
});

const fakePage = (url = "http://127.0.0.1:9/") => {
  const page = { mainFrame: { url }, getURL: () => url, destroyed: false, isDestroyed: () => page.destroyed };
  return page;
};
const fakeWindow = (page = fakePage()) => {
  const win = { destroyed: false, isDestroyed: () => win.destroyed, getContentSize: () => [900, 700] };
  win.webContents = page;
  return win;
};

test("without a page view the place's page is the place window's own page, and nothing once that window is gone", () => {
  const win = fakeWindow();
  let current = null;
  installPlacePage({ window: () => current });
  assert.equal(placeWindow(), null);
  assert.equal(placePage(), null);
  assert.equal(isPlacePage(win.webContents), false);
  assert.equal(isPlacePage(null), false);
  current = win;
  assert.equal(placeWindow(), win);
  assert.equal(placePage(), win.webContents);
  assert.equal(isPlacePage(win.webContents), true);
  assert.equal(isPlacePage(fakePage()), false);
  assert.equal(pageOf(win), win.webContents);
  assert.equal(pageOf(null), null);
  win.destroyed = true;
  assert.equal(placeWindow(), null);
  assert.equal(placePage(), null);
  assert.equal(isPlacePage(win.webContents), false);
});

test("a sender with no window maps to none: checks built on it refuse, never the main window", () => {
  const win = fakeWindow(), stray = fakePage();
  installPlacePage({ window: () => win });
  assert.equal(windowOf(win.webContents), null, "no BrowserWindow installed: nothing maps");
  installPlacePage({ window: () => win, BrowserWindow: { fromWebContents: (contents) => (contents === win.webContents ? win : null) } });
  assert.equal(windowOf(win.webContents), win);
  assert.equal(windowOf(stray), null);
  assert.equal(windowOf(null), null);
  assert.equal(windowOf(undefined), null);
});

test("a page's top frame only: not another page, not a frame inside it, not a closed window", () => {
  const win = fakeWindow();
  const page = win.webContents;
  assert.equal(fromPageOf({ sender: page, senderFrame: page.mainFrame }, win), true);
  assert.equal(fromPageOf({ sender: page, senderFrame: { url: page.mainFrame.url } }, win), false);
  assert.equal(fromPageOf({ sender: page, senderFrame: null }, win), false);
  assert.equal(fromPageOf({ sender: fakePage(), senderFrame: page.mainFrame }, win), false);
  assert.equal(fromPageOf({ sender: page, senderFrame: page.mainFrame }, null), false);
  win.destroyed = true;
  assert.equal(fromPageOf({ sender: page, senderFrame: page.mainFrame }, win), false);
});

test("whether the place's page shows this computer's server, closed when there is no page", () => {
  const local = fakeWindow(fakePage("http://127.0.0.1:8799/chat"));
  let current = local;
  installPlacePage({ window: () => current });
  localOrigin.setLocalOrigin("http://127.0.0.1:8799");
  try {
    assert.equal(placePageIsLocal(), true);
    current = fakeWindow(fakePage("https://cloud.example.test/"));
    assert.equal(placePageIsLocal(), false);
    current = null;
    assert.equal(placePageIsLocal(), false);
  } finally {
    localOrigin.setLocalOrigin(null);
  }
});

test("without a page view the page fills the window's content area: its size and its coordinates are the window's", () => {
  const win = fakeWindow();
  assert.deepEqual(pageSize(win), [900, 700]);
  const bounds = { x: 10, y: 40, width: 300, height: 200 };
  assert.deepEqual(pageToWindow(win, bounds), bounds);
  assert.notEqual(pageToWindow(win, bounds), bounds);
});

test("a View menu command acts on the focused page, or on the page a focused DevTools inspects, as Electron's roles do", () => {
  const page = fakePage(), devTools = fakePage(), other = fakePage();
  page.devToolsWebContents = devTools;
  let focused = null;
  installPlacePage({ window: () => null, webContents: { getFocusedWebContents: () => focused, getAllWebContents: () => [other, page, devTools] } });
  assert.equal(menuPage(), null);
  focused = other;
  assert.equal(menuPage(), other);
  focused = devTools;
  assert.equal(menuPage(), page);
  assert.equal(menuPage(false), devTools, "zoom acts on the focused DevTools itself");
  installPlacePage({ window: () => null });
  assert.equal(menuPage(), null);
});

test("main's window controls and skin act on the sender's own window, and on none for a sender with no window", () => {
  const main = readFileSync(join(here, "main.mjs"), "utf8").replace(/\r\n/g, "\n");
  const start = main.indexOf('ipcMain.handle("desktop:skin"'), end = main.indexOf("// Links resolved after Chromium's click gesture");
  assert.ok(start > 0 && end > start);
  const handlers = new Map(), acts = [];
  const fakeWin = (name) => ({ isDestroyed: () => false, isMaximized: () => name === "main", minimize: () => acts.push(["minimize", name]),
    maximize: () => acts.push(["maximize", name]), unmaximize: () => acts.push(["unmaximize", name]), close: () => acts.push(["close", name]),
    setBackgroundColor: (color) => acts.push(["background", name, color]) });
  const main_ = fakeWin("main"), other = fakeWin("other"), page = fakePage(), otherPage = fakePage(), stray = fakePage();
  main_.webContents = page; other.webContents = otherPage;
  const context = vm.createContext({ ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, isKnownSkin: () => true,
    chromeRail: { owns: () => false, wearSkin: (skin) => acts.push(["rail-skin", skin]) }, talk: { skin: () => {} }, chatBubble: { skin: () => {} }, skinChrome: () => ({ color: "#123456" }),
    mainWindow: main_ });
  installPlacePage({ window: () => main_, BrowserWindow: { fromWebContents: (contents) => (contents === page ? main_ : contents === otherPage ? other : null) } });
  Object.assign(context, { windowOf, isPlacePage });
  vm.runInContext(main.slice(start, end), context);
  const call = (channel, sender, ...args) => handlers.get(channel)({ sender }, ...args);
  assert.equal(call("window:minimize", stray), false);
  assert.equal(call("window:toggle-maximize", stray), false);
  assert.equal(call("window:close", stray), false);
  assert.equal(call("window:state", stray).maximized, false);
  assert.equal(call("desktop:skin", stray, "x"), true);
  assert.deepEqual(acts, [], "a sender with no window moves none, and never the main window");
  assert.equal(call("window:minimize", otherPage), true);
  assert.equal(call("window:state", page).maximized, true);
  call("desktop:skin", page, "x");
  call("desktop:skin", otherPage, "y");
  assert.deepEqual(acts, [["minimize", "other"], ["background", "main", "#123456"], ["rail-skin", "x"], ["background", "other", "#123456"]]);
  installPlacePage({ window: () => null });
});

// Behind the internal switch the place's page is a child view's that fills the window; the window's own page is blank.
const PAGE_PREFERENCES = Object.freeze({ contextIsolation: true, preload: "/app/electron/preload.cjs", additionalArguments: ["--omb-app-version=1.0.0"] });
const eventPage = (url = "http://127.0.0.1:9/") => {
  const page = Object.assign(new EventEmitter(), { mainFrame: { url }, getURL: () => url, destroyed: false, focuses: 0, closes: [] });
  page.isDestroyed = () => page.destroyed;
  page.focus = () => { page.focuses += 1; };
  page.close = (options) => { page.closes.push(options); };
  return page;
};
const viewWindow = () => {
  const win = Object.assign(new EventEmitter(), { destroyed: false, size: [900, 700], children: [] });
  win.isDestroyed = () => win.destroyed;
  win.getContentSize = () => [...win.size];
  win.webContents = eventPage("about:blank");
  win.contentView = { children: win.children, addChildView: (view, index) => win.children.splice(index ?? win.children.length, 0, view) };
  return win;
};
const viewMaker = () => {
  const made = [];
  const createView = (options) => {
    const view = { options, webContents: eventPage(), bounds: null, background: null };
    view.setBounds = (bounds) => { view.bounds = bounds; };
    view.setBackgroundColor = (color) => { view.background = color; };
    made.push(view);
    return view;
  };
  return { made, createView };
};

test("the switch is read from the launch's command line only, and is off without it", () => {
  assert.equal(PAGE_VIEW_SWITCH, "omb-place-page-view");
  assert.equal(pageViewWanted({ hasSwitch: (name) => name === "omb-place-page-view" }), true);
  assert.equal(pageViewWanted({ hasSwitch: () => false }), false);
  assert.equal(pageViewWanted(undefined), false);
  assert.equal(pageViewWanted({}), false);
});

test("with the switch off the window is made exactly as before and no view is made", () => {
  const win = viewWindow();
  installPlacePage({ window: () => win });
  assert.equal(placeWindowPreferences(PAGE_PREFERENCES), PAGE_PREFERENCES, "the very same preferences object");
  assert.equal(placePageIn(win, PAGE_PREFERENCES), null);
  assert.deepEqual(win.children, []);
  assert.equal(win.listenerCount("resize") + win.listenerCount("focus") + win.listenerCount("closed"), 0);
  assert.equal(win.webContents.listenerCount("will-navigate"), 0);
  assert.equal(pageOf(win), win.webContents);
  assert.equal(placePage(), win.webContents);
  installPlacePage({ window: () => null });
});

test("with the switch on the place's page is a view's that fills the window, under every other view; the window's page is blank", () => {
  const win = viewWindow(), rail = { rail: true };
  win.children.push(rail);
  const { made, createView } = viewMaker();
  installPlacePage({ window: () => win, createView, BrowserWindow: { fromWebContents: (contents) => (contents === made[0]?.webContents || contents === win.webContents ? win : null) } });
  assert.deepEqual(placeWindowPreferences(PAGE_PREFERENCES), BLANK_PAGE_PREFERENCES);
  assert.equal(BLANK_PAGE_PREFERENCES.preload, undefined, "the window's own page has no preload");
  const page = placePageIn(win, PAGE_PREFERENCES);
  assert.equal(made.length, 1);
  const [view] = made;
  assert.equal(page, view.webContents);
  assert.deepEqual(view.options, { webPreferences: PAGE_PREFERENCES }, "the page keeps the preload and arguments the window's page had");
  assert.deepEqual(win.children, [view, rail], "lowest of the window's views");
  assert.equal(view.background, "#00000000");
  assert.deepEqual(view.bounds, { x: 0, y: 0, width: 900, height: 700 });
  assert.equal(pageOf(win), page);
  assert.equal(placePage(), page);
  assert.equal(isPlacePage(page), true);
  assert.equal(isPlacePage(win.webContents), false);
  assert.equal(windowOf(page), win);
  assert.equal(fromPageOf({ sender: page, senderFrame: page.mainFrame }, win), true);
  assert.equal(fromPageOf({ sender: win.webContents, senderFrame: win.webContents.mainFrame }, win), false, "the blank page is not the place's");
  assert.deepEqual(pageSize(win), [900, 700]);
  assert.deepEqual(pageToWindow(win, { x: 10, y: 40, width: 300, height: 200 }), { x: 10, y: 40, width: 300, height: 200 });
  installPlacePage({ window: () => null });
});

test("main lays the page view out again as the window resizes, maximises, restores or goes full screen", () => {
  const win = viewWindow();
  const { made, createView } = viewMaker();
  installPlacePage({ window: () => win, createView });
  placePageIn(win, PAGE_PREFERENCES);
  const [view] = made;
  const sizes = { resize: [840, 620], maximize: [1440, 875], unmaximize: [1000, 760], restore: [1001, 761], "enter-full-screen": [1512, 982], "leave-full-screen": [1000, 700], "enter-html-full-screen": [1512, 982], "leave-html-full-screen": [990, 690] };
  for (const [event, size] of Object.entries(sizes)) {
    win.size = size;
    win.emit(event);
    assert.deepEqual(view.bounds, { x: 0, y: 0, width: size[0], height: size[1] }, event);
    assert.deepEqual(pageSize(win), size, event);
  }
  win.destroyed = true;
  win.size = [1, 1];
  win.emit("resize");
  assert.deepEqual(view.bounds, { x: 0, y: 0, width: 990, height: 690 }, "a destroyed window lays out nothing");
  installPlacePage({ window: () => null });
});

test("the page view takes the keyboard when the window gains focus and no other view of it has it", () => {
  const win = viewWindow(), other = eventPage();
  let focused = null;
  const { createView } = viewMaker();
  installPlacePage({ window: () => win, createView, webContents: { getFocusedWebContents: () => focused, getAllWebContents: () => [] } });
  const page = placePageIn(win, PAGE_PREFERENCES);
  win.emit("focus");
  assert.equal(page.focuses, 1, "nothing focused");
  focused = win.webContents;
  win.emit("focus");
  assert.equal(page.focuses, 2, "Electron gave it to the window's own blank page");
  focused = other;
  win.emit("focus");
  assert.equal(page.focuses, 2, "the rail's sheet or a pane keeps it");
  focused = page;
  win.emit("focus");
  assert.equal(page.focuses, 2);
  focused = null;
  page.destroyed = true;
  win.emit("focus");
  assert.equal(page.focuses, 2);
  installPlacePage({ window: () => null });
});

test("a View menu command from the window's blank page acts on the place's page", () => {
  const win = viewWindow(), stray = eventPage();
  let focused = null;
  const { createView } = viewMaker();
  installPlacePage({ window: () => win, createView, BrowserWindow: { fromWebContents: (contents) => (contents === stray ? null : win) },
    webContents: { getFocusedWebContents: () => focused, getAllWebContents: () => [] } });
  const page = placePageIn(win, PAGE_PREFERENCES);
  focused = win.webContents;
  assert.equal(menuPage(), page);
  assert.equal(menuPage(false), page);
  focused = page;
  assert.equal(menuPage(), page);
  focused = stray;
  assert.equal(menuPage(), stray);
  installPlacePage({ window: () => null });
});

test("nothing loads in the window's own page", () => {
  const win = viewWindow();
  const { createView } = viewMaker();
  installPlacePage({ window: () => win, createView });
  placePageIn(win, PAGE_PREFERENCES);
  let prevented = false;
  win.webContents.emit("will-navigate", { preventDefault: () => { prevented = true; } }, "https://example.test/");
  assert.equal(prevented, true);
  installPlacePage({ window: () => null });
});

const closeEvent = () => {
  const event = { defaultPrevented: false };
  event.preventDefault = () => { event.defaultPrevented = true; };
  return event;
};
const tick = () => new Promise((resolve) => process.nextTick(resolve));

test("a window that would close first unloads its page view, waits for it to go, then closes", async () => {
  const win = viewWindow();
  let closes = 0;
  win.close = () => { closes += 1; win.emit("close", closeEvent()); };
  const { createView } = viewMaker();
  installPlacePage({ window: () => win, createView, quitting: () => false, quit: () => assert.fail("not quitting") });
  const page = placePageIn(win, PAGE_PREFERENCES);
  await tick();
  const first = closeEvent();
  win.emit("close", first);
  assert.equal(first.defaultPrevented, true, "the window waits");
  assert.deepEqual(page.closes, [{ waitForBeforeUnload: true }]);
  let kept = true;
  page.emit("will-prevent-unload", { preventDefault: () => { kept = false; } });
  assert.equal(kept, false, "a page that would stay is unloaded anyway");
  const again = closeEvent();
  win.emit("close", again);
  assert.equal(again.defaultPrevented, true, "a second close while it unloads waits too");
  assert.equal(page.closes.length, 1);
  assert.equal(closes, 0);
  page.destroyed = true;
  page.emit("destroyed");
  assert.equal(closes, 1, "closed again once the page is gone");
  page.emit("destroyed");
  assert.equal(closes, 1);
  const last = closeEvent();
  win.emit("close", last);
  assert.equal(last.defaultPrevented, false, "and that close goes through");
  win.emit("closed");
  assert.equal(page.closes.length, 1);
  installPlacePage({ window: () => null });
});

test("a quit that would close the window waits for the page view to unload, then quits again", async () => {
  const win = viewWindow();
  let quits = 0;
  win.close = () => assert.fail("a quit closes the window itself");
  const { createView } = viewMaker();
  installPlacePage({ window: () => win, createView, quitting: () => true, quit: () => { quits += 1; } });
  const page = placePageIn(win, PAGE_PREFERENCES);
  await tick();
  const event = closeEvent();
  win.emit("close", event);
  assert.equal(event.defaultPrevented, true);
  page.destroyed = true;
  page.emit("destroyed");
  assert.equal(quits, 1);
  installPlacePage({ window: () => null });
});

test("a close another listener keeps from happening (the tray) leaves the page as it is", async () => {
  const win = viewWindow();
  const { createView } = viewMaker();
  installPlacePage({ window: () => win, createView });
  const page = placePageIn(win, PAGE_PREFERENCES);
  // Main adds its own close listener as it makes the window, after placePageIn: it runs first.
  win.on("close", (event) => event.preventDefault());
  await tick();
  win.emit("close", closeEvent());
  assert.deepEqual(page.closes, []);
  installPlacePage({ window: () => null });
});

test("a page view that never finishes unloading holds the window PAGE_UNLOAD_MS at most, then goes with it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const win = viewWindow();
  let closes = 0;
  win.close = () => { closes += 1; };
  const { createView } = viewMaker();
  installPlacePage({ window: () => win, createView });
  const page = placePageIn(win, PAGE_PREFERENCES);
  await tick();
  win.emit("close", closeEvent());
  t.mock.timers.tick(PAGE_UNLOAD_MS - 1);
  assert.equal(closes, 0);
  t.mock.timers.tick(1);
  assert.equal(closes, 1);
  const last = closeEvent();
  win.emit("close", last);
  assert.equal(last.defaultPrevented, false);
  win.emit("closed");
  assert.deepEqual(page.closes, [{ waitForBeforeUnload: true }, undefined], "closed outright with the window");
  installPlacePage({ window: () => null });
});

test("a window closed with its page view already gone, or destroyed without a close, needs no wait", async () => {
  const win = viewWindow();
  const { createView } = viewMaker();
  installPlacePage({ window: () => win, createView });
  const page = placePageIn(win, PAGE_PREFERENCES);
  await tick();
  page.destroyed = true;
  const event = closeEvent();
  win.emit("close", event);
  assert.equal(event.defaultPrevented, false);
  win.emit("closed");
  assert.deepEqual(page.closes, []);
  const other = viewWindow();
  const otherPage = placePageIn(other, PAGE_PREFERENCES);
  other.emit("closed");
  assert.deepEqual(otherPage.closes, [undefined]);
  installPlacePage({ window: () => null });
});

test("whether the page is in a view of its own, as the smoke tests ask", () => {
  const win = viewWindow();
  installPlacePage({ window: () => win });
  placePageIn(win, PAGE_PREFERENCES);
  assert.equal(pageInView(win), false);
  assert.equal(pageInView(null), false);
  const { createView } = viewMaker();
  installPlacePage({ window: () => win, createView });
  const inView = viewWindow();
  placePageIn(inView, PAGE_PREFERENCES);
  assert.equal(pageInView(inView), true);
  inView.destroyed = true;
  assert.equal(pageInView(inView), false);
  installPlacePage({ window: () => null });
});

test("main makes the place window through place-page.mjs: the switch, the preferences, the view before the rail, the quit", () => {
  const main = readFileSync(join(here, "main.mjs"), "utf8").replace(/\r\n/g, "\n");
  assert.match(main, /installPlacePage\(\{ window: \(\) => mainWindow, BrowserWindow, webContents: electronWebContents, createView: pageViewWanted\(app\.commandLine\) \? \(options\) => new WebContentsView\(options\) : null, quitting: \(\) => desktopShutdownStarted, quit: \(\) => app\.quit\(\), placed: \(win, page\) => launchRecord\.watchPage\(win, page\) \}\)/);
  const start = main.indexOf("function createWindow("), body = main.slice(start, main.indexOf("\n}\n", start));
  assert.ok(start > 0);
  assert.match(body, /const pagePreferences = \{ contextIsolation: true, preload: path\.join\(__dirname, "preload\.cjs"\),\n {4}additionalArguments: \[/);
  assert.match(body, /webPreferences: placeWindowPreferences\(pagePreferences\),/);
  assert.doesNotMatch(body, /preload:[^\n]*\n[^]*new BrowserWindow\([^]*preload:/, "the preload is given once, through pagePreferences");
  const at = (text) => { const index = body.indexOf(text); assert.ok(index > 0, text); return index; };
  assert.ok(at("new BrowserWindow(") < at("const pageInView = placePageIn(win, pagePreferences);"));
  assert.ok(at("const pageInView = placePageIn(win, pagePreferences);") < at("chromeRail.attach(win)"), "the view is in before the rail hooks onto the page");
  assert.ok(at("chromeRail.attach(win)") < at("const page = pageOf(win);"));
  // Launch timing is told of the view's page from inside placePageIn (the `placed` hook above), so before the rail too.
  assert.ok(at("const pageInView = placePageIn(win, pagePreferences);") < at("const page = pageOf(win);"));
  assert.doesNotMatch(body, /launchRecord\.watchPage/, "launch timing is told once, through the hook");
});

test("the placed hook is told of the view's page once, last thing as it is placed, and never with the switch off", () => {
  const win = viewWindow(), told = [];
  const { made, createView } = viewMaker();
  const placed = (...args) => told.push({ args, children: [...win.children], bounds: made[0]?.bounds, closed: win.listenerCount("closed"), focus: win.listenerCount("focus") });
  installPlacePage({ window: () => win, createView, placed });
  const page = placePageIn(win, PAGE_PREFERENCES);
  assert.equal(told.length, 1);
  assert.deepEqual(told[0].args, [win, page], "the window and its view's page, as main's launch timing takes them");
  assert.deepEqual(told[0].children, [made[0]], "the view is in the window by then");
  assert.deepEqual(told[0].bounds, { x: 0, y: 0, width: 900, height: 700 });
  assert.ok(told[0].closed === 1 && told[0].focus === 1, "after the module's own listeners are on");
  const off = viewWindow();
  installPlacePage({ window: () => off, placed });
  assert.equal(placePageIn(off, PAGE_PREFERENCES), null);
  assert.equal(told.length, 1, "switch off: nothing is told");
  installPlacePage({ window: () => off, createView });
  assert.notEqual(placePageIn(off, PAGE_PREFERENCES), null, "without a hook the page is placed all the same");
  installPlacePage({ window: () => null });
});

test("main's title handler gives the window a view page's title where the window would have taken its own page's", () => {
  const main = readFileSync(join(here, "main.mjs"), "utf8").replace(/\r\n/g, "\n");
  const start = main.indexOf('  page.on("page-title-updated"'), end = main.indexOf("\n  });\n", start) + 6;
  assert.ok(start > 0 && end > start);
  const run = ({ pageInView, remote }) => {
    const page = new EventEmitter(), titles = [];
    const context = vm.createContext({ page, pageInView, desktopRemoteAccess: false, environmentsState: {}, activeEnvironment: () => (remote ? { id: "x" } : null),
      win: { setTitle: (title) => titles.push(title) }, mainWindowTitle: () => "OpenMausBot - Server" });
    vm.runInContext(main.slice(start, end), context);
    const event = closeEvent();
    page.emit("page-title-updated", event, "Chats");
    return { titles, prevented: event.defaultPrevented };
  };
  assert.deepEqual(run({ pageInView: null, remote: false }), { titles: [], prevented: false }, "switch off: Electron gives the window its own page's title");
  assert.deepEqual(run({ pageInView: {}, remote: false }), { titles: ["Chats"], prevented: false });
  assert.deepEqual(run({ pageInView: null, remote: true }), { titles: ["OpenMausBot - Server"], prevented: true });
  assert.deepEqual(run({ pageInView: {}, remote: true }), { titles: ["OpenMausBot - Server"], prevented: true });
});
