import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import localOrigin from "./local-origin.cjs";
import { fromPageOf, installPlacePage, isPlacePage, menuPage, pageOf, pageSize, pageToWindow, placePage, placePageIsLocal, placeWindow, windowOf } from "./place-page.mjs";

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
  // A saved app opened in a window of its own (openmausbot://app/<id>?window=1).
  "local-app-windows.mjs": { "win": 6 },
  // The lending activity window.
  "lending-activity-window.mjs": { "opened": 2, "win": 1 },
  // Launch timing marks every window as it is made, before a page is placed in it, by the first page it loads. When the
  // place page has a view of its own this has to time that view's page too; until then the window's page is that page.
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

test("today the place's page is the place window's own page, and nothing once that window is gone", () => {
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

test("today the page fills the window's content area: its size and its coordinates are the window's", () => {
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
    chromeRail: { owns: () => false, wearSkin: (skin) => acts.push(["rail-skin", skin]) }, talk: { skin: () => {} }, skinChrome: () => ({ color: "#123456" }),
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
