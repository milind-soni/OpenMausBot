// Run with: node scripts/smoke-place-page-view.mjs
// Linux CI needs xvfb-run.
//
// The place's page in a child view of its own (place-page.mjs, behind the internal --omb-place-page-view switch), in real
// Electron with windows that are never shown.
// - The checks run: the window's own page is blank with no preload; the view fills the window and follows its size; the
//   app's own preload runs in the view's page, and its calls map to the window; the navigation guard, context menu, zoom,
//   DevTools, can't-reach work on the view's page; closing the window unloads the page first.
// - Quitting with the window open, as Quit in the menu, the tray or an update's restart does: the page's leaving save
//   (pagehide) arrives with the page in a view as it does with the page as the window's own; a page that would keep
//   itself, or never finishes unloading, does not keep the app from quitting.
// Dragging the window, clicks, focus and full screen need a shown window and native input, and are not checked here.
// The Node parent owns the temporary folders and the test server for the quits, which must outlive the Electron child.
import electron from "electron";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BLANK_PAGE_PREFERENCES, PAGE_UNLOAD_MS, fromPageOf, installPlacePage, isPlacePage, menuPage, pageInView, pageOf, pageSize, pageViewWanted, placePage, placePageIn, placeWindowPreferences, windowOf } from "../electron/place-page.mjs";
import { windowChromeOptions } from "../electron/window-chrome.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SELF = fileURLToPath(import.meta.url);
const LEAVING = `addEventListener("pagehide", () => navigator.sendBeacon("/left", "bye"));`;
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Place page</title>
<style>body{margin:0;background:#123456}header{height:40px;-webkit-app-region:drag;background:#654321}header button{-webkit-app-region:no-drag}</style></head>
<body><header><button>tab</button></header><main><p>content</p></main>
<script>${LEAVING}</script></body></html>`;
/** Pages for the quits, by name: one that leaves, one that asks to stay, one whose beforeunload never ends. */
const QUIT_PAGES = {
  leaves: `<!doctype html><script>${LEAVING}</script><p>leaves</p>`,
  stays: `<!doctype html><script>${LEAVING} addEventListener("beforeunload", (event) => { event.preventDefault(); event.returnValue = ""; });</script><p>stays</p>`,
  hangs: `<!doctype html><script>addEventListener("beforeunload", () => { const end = Date.now() + 20000; while (Date.now() < end); });</script><p>hangs</p>`,
};
/** A test server that counts the leaving saves it gets. */
function leavingServer(pages) {
  const server = createServer((request, response) => {
    if (request.url === "/left") { server.left += 1; response.end(); return; }
    response.setHeader("content-type", "text/html");
    response.end(pages[request.url.slice(1)] ?? pages[""]);
  });
  server.left = 0;
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (!process.versions.electron) {
  const data = mkdtempSync(join(tmpdir(), "omb-place-page-view-smoke-"));
  let failed = false;
  const child = (args, ms) => new Promise((resolve) => {
    const started = Date.now();
    const proc = spawn(electron, [SELF, data, ...args], { stdio: ["ignore", "inherit", "inherit"] });
    const kill = setTimeout(() => proc.kill("SIGKILL"), ms);
    proc.on("exit", (code, signal) => { clearTimeout(kill); resolve({ code, signal, ms: Date.now() - started }); });
  });
  try {
    const checks = await child(["checks"], 120_000);
    if (checks.code !== 0) { failed = true; console.error(`[place-page-view] checks failed (${checks.code ?? checks.signal})`); }
    const server = await leavingServer(QUIT_PAGES);
    const origin = `http://127.0.0.1:${server.address().port}`;
    const lanes = [["own", "leaves"], ["view", "leaves"], ["view", "stays"], ["view", "hangs"]];
    for (const [layout, page] of lanes) {
      for (let run = 0; run < (page === "leaves" ? 3 : 1); run += 1) {
        const before = server.left;
        const quit = await child(["quit", layout, `${origin}/${page}`], 30_000);
        await delay(500);
        const saved = server.left - before;
        const problems = [];
        if (quit.code !== 0) problems.push(`exited ${quit.code ?? quit.signal}`);
        if (page !== "hangs" && saved < 1) problems.push("its leaving save never arrived");
        if (page === "hangs" && quit.ms > PAGE_UNLOAD_MS + 12_000) problems.push(`the quit took ${quit.ms} ms`);
        console.log(`[place-page-view] quit with the page ${layout === "view" ? "in a view" : "as the window's own"}, a page that ${page}: ${problems.length ? problems.join(", ") : `ok (${saved} save, ${quit.ms} ms)`}`);
        if (problems.length) failed = true;
      }
    }
    server.close();
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
  console.log(failed ? "[place-page-view] failed" : "[place-page-view] ok");
  process.exit(failed ? 1 : 0);
}

const { app, BrowserWindow, ipcMain, WebContentsView, webContents } = electron;
const [data, mode, ...rest] = process.argv.slice(2);
assert.ok(data, "Run this smoke with Node so its parent owns the temporary folders");
app.setPath("userData", join(data, `user-data-${process.pid}`));
if (process.platform === "darwin") app.dock?.hide();

let last = "starting";
const step = (name) => { last = name; console.log(`[place-page-view] ${name}`); };
const until = async (probe, what, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await probe()) return; await delay(50); }
  throw new Error(`timed out waiting for ${what}`);
};
const finish = (code) => app.exit(code);
// A step that never ends fails the run rather than hang it.
setTimeout(() => { console.error(`[place-page-view] failed: timed out after "${last}"`); finish(1); }, 90_000).unref();

async function checks() {
  app.commandLine.appendSwitch("omb-place-page-view");
  await app.whenReady();
  const server = await leavingServer({ "": PAGE });
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.equal(pageViewWanted(app.commandLine), true, "the switch is read from the command line");
  let mainWindow = null;
  installPlacePage({ window: () => mainWindow, BrowserWindow, webContents, createView: (options) => new WebContentsView(options) });

  // As main's createWindow makes it, never shown.
  const pagePreferences = { contextIsolation: true, preload: join(ROOT, "electron", "preload.cjs"), additionalArguments: [`--omb-local-origin=${origin}`, "--omb-app-version=0.0.0"] };
  const win = new BrowserWindow({ show: false, width: 1200, height: 800, minWidth: 840, minHeight: 620, ...windowChromeOptions(process.platform, true), webPreferences: placeWindowPreferences(pagePreferences) });
  let ownNavigated = false;
  win.webContents.on("did-start-navigation", () => { ownNavigated = true; });
  const page = placePageIn(win, pagePreferences);
  mainWindow = win;
  assert.ok(page && page !== win.webContents, "the place's page is a view's");
  assert.equal(win.contentView.children[0].webContents, page, "the page view is the window's lowest view");
  assert.equal(pageOf(win), page);
  assert.equal(placePage(), page);
  assert.equal(isPlacePage(page), true);
  assert.equal(isPlacePage(win.webContents), false);
  assert.equal(BrowserWindow.fromWebContents(page), win, "Electron maps the view's page to its window");
  assert.equal(windowOf(page), win);
  assert.equal(placeWindowPreferences(pagePreferences), BLANK_PAGE_PREFERENCES);
  assert.equal(win.webContents.getLastWebPreferences().preload ?? null, null, "the window's own page has no preload");
  assert.equal(pageInView(win), true);
  step("the place's page is the view's and maps to its window; the window's own page has no preload");

  // On a page not of the app's own origin (the data: page below) the preload asks main, synchronously, whether it is
  // the home's page, the own home's, or offered the updater. Main answers each of those; this smoke has none of main's
  // handlers, and a sync call nobody answers holds the page's renderer, so the page never finished loading. Any sync
  // call without a handler here gets main's answer for a page that is none of those: no.
  page.on("ipc-message-sync", (event, channel) => { if (ipcMain.listenerCount(channel) === 0) event.returnValue = null; });

  // Main's navigation guard and context menu are on the page it is given.
  const blocked = [];
  page.on("will-navigate", (event, url) => { if (!url.startsWith(origin)) { event.preventDefault(); blocked.push(url); } });
  const menus = [];
  page.on("context-menu", (_event, params) => menus.push({ x: params.x, y: params.y }));
  const titles = [];
  page.on("page-title-updated", (_event, title) => titles.push(title));
  await page.loadURL(`${origin}/`);
  await until(() => titles.includes("Place page"), "the page's title");
  assert.equal(await page.executeJavaScript("typeof window.ogb?.windowControls?.state"), "function", "the app's preload runs in the view's page");
  step("the app's preload runs in the view's page, and its title reaches main");

  // The context menu comes from the view's page at the page's own coordinates. (Posted input reaches a page of this
  // server's in a hidden window in neither layout, the window's own page included, so a data: page stands in.)
  await page.loadURL("data:text/html,<p style='height:500px'>menu</p>");
  page.sendInputEvent({ type: "mouseDown", x: 60, y: 120, button: "right", clickCount: 1 });
  page.sendInputEvent({ type: "mouseUp", x: 60, y: 120, button: "right", clickCount: 1 });
  await until(() => menus.length === 1, "the context menu");
  assert.deepEqual(menus, [{ x: 60, y: 120 }]);
  await page.loadURL(`${origin}/`);
  step("context menu");

  // A call from the page's preload is from the place's page, in its window: the sender checks main makes hold.
  const senders = [];
  ipcMain.handle("window:state", (event) => {
    senders.push({ window: windowOf(event.sender) === win, top: fromPageOf(event, win), place: isPlacePage(event.sender) });
    return { maximized: false };
  });
  assert.deepEqual(await page.executeJavaScript("window.ogb.windowControls.state()"), { maximized: false });
  assert.deepEqual(senders, [{ window: true, top: true, place: true }]);
  step("a call from the view's page maps to its window and passes the place-page checks");

  // The view fills the window at every size, down to the smallest the window takes.
  for (const [width, height] of [[840, 620], [1440, 900], [700, 500]]) {
    win.setContentSize(width, height);
    const [cw, ch] = win.getContentSize();
    assert.deepEqual(win.contentView.children[0].getBounds(), { x: 0, y: 0, width: cw, height: ch }, `${width}x${height}`);
    assert.deepEqual(pageSize(win), [cw, ch]);
    assert.ok(cw >= 840 && ch >= 620, `never under 840x620 (${cw}x${ch})`);
  }
  win.setContentSize(840, 620);
  const [cw, ch] = win.getContentSize();
  page.setBackgroundThrottling(false);
  await until(async () => JSON.stringify(await page.executeJavaScript("[innerWidth, innerHeight]")) === JSON.stringify([cw, ch]), `the page laid out at ${cw}x${ch}`, 20_000);
  step("the view follows the window's size (840x620 and larger)");

  // The guard holds on the view's page.
  await page.executeJavaScript(`location.href = "https://blocked.invalid/"; true`);
  await until(() => blocked.length === 1, "the navigation guard");
  assert.equal(page.getURL(), `${origin}/`);
  step("navigation guard on the view's page");

  // The View menu's page: the place's page whichever of the window's pages has the keyboard. A hidden window may have
  // no focused page at all, which says nothing either way.
  page.focus();
  const focused = webContents.getFocusedWebContents();
  if (focused) assert.equal(menuPage(), page);
  page.zoomLevel = 1;
  assert.equal(page.zoomLevel, 1);
  page.zoomLevel = 0;
  page.openDevTools({ mode: "right", activate: false });
  await until(() => page.isDevToolsOpened(), "DevTools docked in the page view");
  page.closeDevTools();
  await until(() => !page.isDevToolsOpened(), "DevTools closed");
  step(`zoom and docked DevTools on the view's page (a focused page seen: ${focused ? "yes" : "no"})`);

  // Can't reach: the failure comes from the view's page, where main listens for it.
  const failed = [];
  page.on("did-fail-load", (_event, errorCode, _description, url, mainFrame) => { if (mainFrame) failed.push({ errorCode, url }); });
  void page.loadURL("http://127.0.0.1:1/").catch(() => {});
  await until(() => failed.length > 0, "did-fail-load");
  assert.equal(failed[0].url, "http://127.0.0.1:1/");
  await page.loadURL(`${origin}/`);
  step("can't-reach reported by the view's page");

  // Closing the window unloads the page view first (its leaving save goes), then the window goes; the window's own page
  // never loaded.
  const order = [];
  page.once("destroyed", () => order.push("page"));
  const closed = new Promise((resolve) => win.once("closed", () => { order.push("window"); resolve(); }));
  win.close();
  await closed;
  assert.deepEqual(order, ["page", "window"]);
  await until(() => server.left >= 1, "the page's leaving save");
  assert.equal(placePage(), null);
  assert.equal(ownNavigated, false, "nothing ever loaded in the window's own page");
  server.close();
  step("closing the window unloads the page view, then the window goes");
}

/** Quits with the window open once its page has loaded, as main does: a quit that has begun says so (quitting). */
async function quitWithWindowOpen(layout, url) {
  let quitting = false;
  app.on("before-quit", () => { quitting = true; });
  // As main: with no window left the app quits (macOS included, here).
  app.on("window-all-closed", () => app.quit());
  await app.whenReady();
  let mainWindow = null;
  installPlacePage({ window: () => mainWindow, BrowserWindow, webContents, createView: layout === "view" ? (options) => new WebContentsView(options) : null, quitting: () => quitting, quit: () => app.quit() });
  const pagePreferences = { contextIsolation: true, sandbox: true };
  mainWindow = new BrowserWindow({ show: false, width: 900, height: 700, webPreferences: placeWindowPreferences(pagePreferences) });
  placePageIn(mainWindow, pagePreferences);
  assert.equal(pageInView(mainWindow), layout === "view");
  await pageOf(mainWindow).loadURL(url);
  await delay(300);
  app.quit();
}

// Electron emits ready only once the entry module has finished, top-level awaits included: neither run is awaited.
if (mode === "checks") checks().then(() => { console.log("[place-page-view] checks ok"); finish(0); }, (error) => { console.error(`[place-page-view] failed after "${last}": ${error?.stack ?? error}`); finish(1); });
else if (mode === "quit") quitWithWindowOpen(...rest).catch((error) => { console.error(`[place-page-view] quit failed: ${error?.stack ?? error}`); finish(1); });
else { console.error(`[place-page-view] unknown mode ${mode}`); finish(1); }
