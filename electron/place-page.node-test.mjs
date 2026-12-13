import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import localOrigin from "./local-origin.cjs";
import { fromPageOf, installPlacePage, isPlacePage, menuPage, pageOf, pageSize, pageToWindow, placePage, placePageIsLocal, placeWindow, windowOf } from "./place-page.mjs";

const here = dirname(fileURLToPath(import.meta.url));

// Every way into the place's page, the window a page belongs to, or the page a View menu command acts on goes through
// place-page.mjs, so moving the page into a child view of the window changes that one file. This reads main's own
// sources and fails on any other way in.
const SOURCES = readdirSync(here, { recursive: true }).map((file) => file.split("\\").join("/"))
  .filter((file) => /\.(mjs|cjs|js)$/.test(file) && !/(^|\/)(vendor|fixtures|node_modules)\//.test(file))
  .filter((file) => !file.includes(".test.") && !file.includes("node-test") && !file.endsWith("test-fixture.mjs") && file !== "place-page.mjs");

// A page that belongs to a view (WebContentsView, its own page), or `options.webContents` (the page a window.open made).
const VIEW = /(^|\.|\s)(view|options)$|view\)$/i;
// Windows that are not the place window and never hold it: their own page is theirs. Each entry is file -> receivers.
const OWN_WINDOWS = {
  // The desktop viewer: a separate top-level window for a provider's desktop page (VNC token exchange), never a place.
  "main.mjs": ["viewer"],
  // The startup screen's own splash window (a data: page), shown before the place window.
  "startup-screen.mjs": ["splash"],
  // The point-and-ask input: a small panel window with its own page.
  "point-panels.mjs": ["target", "win"],
  "point-main.mjs": ["win"],
  // The talk shortcut's floating panel window.
  "talk-panel.mjs": ["target"],
  // A saved app opened in a window of its own (openmausbot://app/<id>?window=1).
  "local-app-windows.mjs": ["win"],
  // The lending activity window.
  "lending-activity-window.mjs": ["opened", "win"],
  // Launch timing marks every window as it is made, before a page is placed in it, by the first page it loads. When the
  // place page has a view of its own this has to time that view's page too; until then the window's page is that page.
  "launch-record.mjs": ["win"],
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

function findingsIn(file, source) {
  const found = [];
  const own = new Set(OWN_WINDOWS[file] ?? []);
  code(source).forEach((line, index) => {
      const where = `${file}:${index + 1}`;
      if (/\bfromWebContents\s*\(/.test(line)) found.push(`${where}: BrowserWindow.fromWebContents: use windowOf(sender)`);
      if (/\b(getFocusedWebContents|getAllWebContents)\s*\(/.test(line)) found.push(`${where}: the focused page: use menuPage()`);
      // Electron's View menu roles act on the focused page: Reload, Developer Tools and zoom are place-page items.
      if (/role\s*(:|\(t,)\s*"(reload|forcereload|toggledevtools|resetzoom|zoomin|zoomout)"/i.test(line)) found.push(`${where}: a role that acts on the focused page: use menuPage()`);
      for (const match of line.matchAll(/\.webContents\b/g)) {
        const receiver = receiverBefore(line, match.index);
        if (VIEW.test(receiver) || own.has(receiver)) continue;
        found.push(`${where}: ${receiver}.webContents: use pageOf(win) or placePage()`);
      }
      // A window's loadURL and reload are its page's: the place window's go to its place page.
      for (const match of line.matchAll(/\.(loadURL|loadFile|reload|reloadIgnoringCache)\(/g)) {
        const receiver = receiverBefore(line, match.index);
        if (/^(mainWindow|win|window|owner|parent|sender)$/.test(receiver) && !own.has(receiver)) found.push(`${where}: ${receiver}.${match[1]}: use pageOf(win)`);
      }
  });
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
  assert.equal(VIEW.test("entry.view"), true);
  assert.equal(VIEW.test("(popup ?? view)"), true);
  assert.equal(VIEW.test("win"), false);
  assert.equal(VIEW.test("mainWindow"), false);
  assert.deepEqual(code("  // win.webContents in a comment\n  * mainWindow.webContents"), ["", ""]);
  const found = (source, file = "some.mjs") => findingsIn(file, source).map((line) => line.split(": ")[1]);
  assert.deepEqual(found("const page = mainWindow.webContents;"), ["mainWindow.webContents"]);
  assert.deepEqual(found("if (sender === mainWindow?.webContents) go();"), ["mainWindow.webContents"]);
  assert.deepEqual(found("window().webContents.send('x');"), ["window.webContents"]);
  assert.deepEqual(found("const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;"), ["BrowserWindow.fromWebContents"]);
  assert.deepEqual(found("void win.loadURL(url); mainWindow.reload();"), ["win.loadURL", "mainWindow.reload"]);
  assert.deepEqual(found('submenu: [role(t, "toggleDevTools", "native.role.toggleDevTools")]'), ["a role that acts on the focused page"]);
  assert.deepEqual(found("{ role: \"zoomIn\" }"), ["a role that acts on the focused page"]);
  assert.deepEqual(found("const page = webContents.getFocusedWebContents();"), ["the focused page"]);
  assert.deepEqual(found("view.webContents.focus(); entry.view.webContents.close(); pageOf(win).send('x');"), []);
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
