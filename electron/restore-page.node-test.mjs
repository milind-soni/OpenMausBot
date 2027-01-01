import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";

import nativeText from "./native-text.cjs";
import { createRestoringPage, pageWaitsOnLocal, RESTORE_LINK_HOST, restoreLinkPlace, restoringPageUrl } from "./restore-page.mjs";

const t = nativeText.englishText.t;
const LOCAL = "http://127.0.0.1:8799";
const html = (url) => decodeURIComponent(url.slice("data:text/html;charset=utf-8,".length));

/** A window's page as main sees it: what it loads, and the events Electron sends. */
function fakePage(url = "") {
  const page = new EventEmitter();
  page.url = url;
  page.loads = [];
  page.getURL = () => page.url;
  page.loadURL = async (next) => { page.loads.push(next); page.url = next; page.emit("did-navigate", {}, next); };
  return page;
}
const navigate = (page, url) => { let stopped = false; page.emit("will-navigate", { preventDefault: () => { stopped = true; } }, url); return stopped; };

function harness({ line = "This can take up to 30 minutes. Keep OpenMausBot open." } = {}) {
  const opened = [], waiting = new Set(), logged = [];
  let saying = line;
  const restoring = createRestoringPage({ t, line: () => saying, localOrigin: () => LOCAL, others: () => [{ id: "cloud", name: "My Cloud" }, { id: "profile:work", name: "Work <b>" }],
    open: (id) => opened.push(id), waiting, log: (entry) => logged.push(entry) });
  return { restoring, opened, waiting, logged, stop: () => { saying = null; } };
}

test("the page says what happens, for how long, and lists the other places, every name escaped", () => {
  const page = html(restoringPageUrl({ title: "Restoring your backup…", line: "Keep it open.", othersLabel: "Meanwhile:", others: [{ id: "a b", name: "<script>x</script>" }], token: "tok" }));
  assert.match(page, /Restoring your backup…/);
  assert.match(page, /Keep it open\./);
  assert.match(page, new RegExp(`href="https://${RESTORE_LINK_HOST}/tok/a%20b"`));
  assert.doesNotMatch(page, /<script>/);
  assert.doesNotMatch(html(restoringPageUrl({ title: "T", line: "L", othersLabel: "Meanwhile:", others: [], token: "tok" })), /Meanwhile:/, "no list without places");
});

test("a link opens a place only with this page's own token", () => {
  assert.equal(restoreLinkPlace(`https://${RESTORE_LINK_HOST}/tok/cloud`, "tok"), "cloud");
  assert.equal(restoreLinkPlace(`https://${RESTORE_LINK_HOST}/other/cloud`, "tok"), null);
  assert.equal(restoreLinkPlace(`https://${RESTORE_LINK_HOST}/tok/cloud/more`, "tok"), null);
  assert.equal(restoreLinkPlace("https://example.invalid/tok/cloud", "tok"), null);
  assert.equal(restoreLinkPlace(`https://${RESTORE_LINK_HOST}/tok/cloud`, undefined), null);
});

test("only a page with nothing to show without this computer's server is covered; another place's page is left alone", () => {
  assert.equal(pageWaitsOnLocal("", LOCAL), true, "a window with nothing loaded yet");
  assert.equal(pageWaitsOnLocal("about:blank", LOCAL), true);
  assert.equal(pageWaitsOnLocal(`${LOCAL}/home-screen`, LOCAL), true, "this computer's own page, served by the server that is restoring");
  assert.equal(pageWaitsOnLocal("https://cloud.example", LOCAL), false);
  const { restoring } = harness();
  const blank = fakePage(""), cloud = fakePage("https://cloud.example");
  assert.equal(restoring.coverIfWaiting({}, blank), true);
  assert.equal(restoring.shows(blank), true);
  assert.equal(restoring.coverIfWaiting({}, cloud), false);
  assert.deepEqual(cloud.loads, []);
});

test("a blank window made while a restore installs shows the restoring page, and nothing once no restore installs", () => {
  const { restoring, stop, waiting } = harness();
  const win = {}, page = fakePage("");
  restoring.coverIfWaiting(win, page);
  assert.match(html(page.loads[0]), /Restoring your backup…[\s\S]*This can take up to 30 minutes/);
  assert.ok(waiting.has(win), "it loads this computer's page once the server answers");
  stop();
  const later = fakePage("");
  assert.equal(restoring.coverIfWaiting({}, later), false);
});

test("a reload of this computer's page while its server restores shows the restoring page, never a blank one", () => {
  const { restoring, stop } = harness();
  const page = fakePage(LOCAL);
  restoring.watch({}, page);
  page.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", `${LOCAL}/`, true);
  assert.equal(page.loads.length, 1);
  assert.equal(restoring.shows(page), true);
  page.emit("did-fail-load", {}, -3, "ERR_ABORTED", `${LOCAL}/`, true);
  page.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", "https://cloud.example/", true);
  page.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", `${LOCAL}/frame`, false);
  assert.equal(page.loads.length, 1, "an aborted load, another place's page and a frame are left alone");
  stop();
  page.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", `${LOCAL}/`, true);
  assert.equal(page.loads.length, 1, "with no restore installing, a failed load is as before");
});

test("the page's links open another place, as the Server menu does; a link from any other page is refused", () => {
  const { restoring, opened, waiting, logged } = harness();
  const win = {}, page = fakePage("");
  restoring.cover(win, page, "Keep it open.");
  const token = /\/([0-9a-f]{32})\/cloud/.exec(html(page.loads[0]))[1];
  assert.equal(navigate(page, `https://${RESTORE_LINK_HOST}/${token}/cloud`), true);
  return Promise.resolve().then(() => {
    assert.deepEqual(opened, ["cloud"]);
    assert.equal(waiting.has(win), true, "until the window really goes elsewhere, it still waits for this computer's page");
    page.emit("did-navigate", {}, "https://cloud.example/");
    assert.equal(waiting.has(win), false, "the window went to another place: the restore finishing does not take it back");
    const other = fakePage("https://cloud.example");
    restoring.watch({}, other);
    assert.equal(navigate(other, `https://${RESTORE_LINK_HOST}/${token}/cloud`), true, "stopped");
    assert.equal(opened.length, 1);
    assert.match(logged.at(-1), /refused/);
  });
});

test("with no restore installing, a window that goes to another place still waits for this computer's page, as before", () => {
  const { restoring, waiting, stop } = harness();
  stop();
  const win = {}, page = fakePage("");
  waiting.add(win);
  restoring.watch(win, page);
  page.emit("did-navigate", {}, "https://cloud.example/");
  assert.equal(waiting.has(win), true);
  page.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", `${LOCAL}/`, true);
  assert.deepEqual(page.loads, [], "nothing is loaded in its place");
});

test("main shows this page wherever a window would wait blank on a restore", () => {
  const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const create = source.slice(source.indexOf("function createWindow("), source.indexOf("\n}\n", source.indexOf("function createWindow(")));
  assert.match(create, /restorePage\.watch\(win, page\); if \(deferNavigation\) \{ restorePage\.coverIfWaiting\(win, page\); return win; \} if \(!serverReady && !remote && !desktopRemoteAccess && restorePage\.coverIfWaiting\(win, page\)\) return win;/);
  assert.match(source, /installing: line => \{ startupScreen\?\.status\(`\$\{nativeT\("native\.restore\.title"\)\} \$\{line\}`\); if \(mainWindow && !mainWindow\.isDestroyed\(\)\) restorePage\.coverIfWaiting\(mainWindow, pageOf\(mainWindow\)\); else if \(startupScreen && !hiddenStart\) createWindow\(\{ deferNavigation: true \}\); \}/, "at launch the window comes at once, with the way to other places, rather than a splash for half an hour");
  // Only places that don't need this computer's one server: a workspace of its own would wait for the restore.
  assert.match(source, /others: \(\) => railList\(\)\.filter\(place => place\.opens && !place\.restoring && !place\.account && place\.kind !== "computer"\)/);
  assert.match(source, /open: id => rail\.open\(id\), waiting: serverUnavailableWindows, frameless: \(\) => isLinuxCsdEnabled\(\)/);
  assert.doesNotMatch(source, /createRestoringPage\([^)]*frameless:\s*isLinuxCsdEnabled\b/, "must defer isLinuxCsdEnabled past its const TDZ at module load");
});

test("in frameless Linux CSD mode the restoring page adds a top drag bar and a close button", () => {
  const plain = html(restoringPageUrl({ title: "T", line: "L", othersLabel: "O", token: "tok" }));
  const frameless = html(restoringPageUrl({ title: "T", line: "L", othersLabel: "O", token: "tok", frameless: true, closeLabel: "Close" }));
  assert.ok(!plain.includes("-webkit-app-region:drag"));
  assert.ok(frameless.includes("-webkit-app-region:drag"));
  assert.ok(frameless.includes("-webkit-app-region:no-drag"));
  assert.ok(frameless.includes('aria-label="Close"'));
  assert.ok(frameless.includes("window.ogb?.windowControls?.close?.()||window.close()"));

  const page = fakePage("");
  const restoring = createRestoringPage({ t, line: () => "Keep it open.", localOrigin: () => LOCAL, others: () => [], open: () => {}, frameless: () => true });
  restoring.cover({}, page, "Keep it open.");
  const loaded = html(page.loads[0]);
  assert.ok(loaded.includes("-webkit-app-region:drag"));
  assert.ok(loaded.includes('aria-label="Close"'));
});
