import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

import {
  installDesktopNotifications, parseNotificationState, readWindowsNotificationsOff, refusedBySystem, SETTINGS_URL, systemNotificationState,
} from "./desktop-notifications.mjs";

const CLOUD = "https://studio.example.com", COMPUTER = "http://127.0.0.1:8799";
const NOTE = { title: "Scout resumed", body: "Results in", tag: "openmausbot:scout", botId: "scout", threadId: "work-thread" };

function world({ shown = CLOUD, supported = true, mayNotify = true, picture = async () => null, platform = "darwin", saved = null, windowsOff = async () => null, answer = "show", error = "refused" } = {}) {
  const banners = [], log = [];
  class Banner extends EventEmitter {
    closed = false;
    constructor(options) { super(); this.options = options; banners.push(this); }
    show() { log.push("show"); if (this.options.title === "Test" && answer) this.emit(answer, ...(answer === "failed" ? [{}, error] : [])); }
    close() { this.closed = true; this.emit("close"); }
    static isSupported() { return supported; }
  }
  const at = { shown, now: 1_000, closed: false };
  const mainFrame = { url: `${shown}/` };
  const webContents = {
    mainFrame, isLoadingMainFrame: () => at.shown === null, getURL: () => `${at.shown}/somewhere`,
    send: (channel, target) => {
      if (channel === "desktop-notifications:deny") return log.push(["deny", target]);
      assert.equal(channel, "desktop-notifications:open");
      log.push(`open ${target.botId}/${target.threadId}`);
    },
  };
  const handlers = new Map();
  const asked = [], opened = [], files = new Map(saved === null ? [] : [["state.json", saved]]);
  const installed = installDesktopNotifications({
    ipcMain: { handle: (channel, run) => { handlers.set(channel, run); } },
    Notification: Banner,
    nativeImage: { createFromBuffer: (buffer) => ({ isEmpty: () => buffer.length === 0, bytes: buffer.length }) },
    fetch: async (url) => { asked.push(url); const body = await picture(url); return { ok: body !== null, arrayBuffer: async () => new TextEncoder().encode(body ?? "").buffer }; },
    window: () => (at.closed ? null : { isDestroyed: () => false, webContents }), mayNotify: () => mayNotify,
    reveal: () => log.push("reveal"), openPlace: (origin) => log.push(`place ${origin}`), now: () => at.now,
    platform, windowsOff, openExternal: (url) => opened.push(url), stateFile: () => "state.json",
    fs: { readFileSync: (file) => { if (!files.has(file)) throw new Error("ENOENT"); return files.get(file); }, writeFileSync: (file, text) => files.set(file, text) },
  });
  const fromPage = { sender: webContents, senderFrame: mainFrame };
  const call = (channel, ...args) => handlers.get(`desktop-notifications:${channel}`)(...args);
  return {
    ...installed, at, banners, log, asked, opened, files, fromPage, webContents,
    show: (note = NOTE, event = fromPage) => call("show", event, note),
    choose: (choices, event = fromPage) => call("choices", event, choices),
    status: (event = fromPage) => call("status", event),
    test: (event = fromPage) => call("test", event, { title: "Test", body: "It works" }),
    openSettings: (event = fromPage) => call("open-settings", event),
  };
}

const CARD = { threadId: NOTE.threadId, requestId: "tool:1", messageId: "card-1" };
const APPROVAL = { ...NOTE, denial: { ...CARD, label: "Decline" } };

test("the only button denies once without opening the thread", async () => {
  for (const platform of ["darwin", "win32"]) {
    const w = world({ platform });
    await w.show(APPROVAL);
    const banner = w.banners[0];
    assert.deepEqual(banner.options.actions, [{ type: "button", text: "Decline" }]);
    banner.emit("action", { actionIndex: 1 }, 0);
    assert.deepEqual(w.log, ["show"]);
    banner.emit("action", platform === "darwin" ? { actionIndex: 0 } : {}, 0);
    banner.emit("action", { actionIndex: 0 });
    assert.deepEqual(w.log, ["show", ["deny", CARD]]);
  }
});

test("Windows Action Center keeps only the current, undismissed toast actionable after timeout", async () => {
  const w = world({ platform: "win32" });
  for (const reason of ["userCanceled", "applicationHidden", "replaced", "active"]) {
    await w.show(APPROVAL);
    const toast = w.banners.at(-1);
    toast.emit("close", { reason: "timedOut" });
    if (reason === "replaced") await w.show(APPROVAL);
    else if (reason !== "active") toast.emit("close", { reason });
    toast.emit("action", { actionIndex: 0 });
    assert.equal(w.log.filter(Array.isArray).length, reason === "active" ? 1 : 0);
  }
  assert.deepEqual(w.log.at(-1), ["deny", CARD]);
});

test("Linux, ordinary banners and malformed targets only open the thread", async () => {
  for (const [platform, note] of [["linux", APPROVAL], ["darwin", NOTE], ...[{ requestId: "" }, { label: " " }, { threadId: "other" }, { messageId: null }]
    .map((change) => ["darwin", { ...APPROVAL, denial: { ...APPROVAL.denial, ...change } }])]) {
    const w = world({ platform });
    await w.show(note);
    assert.equal(w.banners[0].options.actions, undefined);
    w.banners[0].emit("click");
    assert.deepEqual(w.log, ["show", "reveal", "open scout/work-thread"]);
  }
});

test("replaced and dismissed banners cannot deny, and a switched place only opens the original thread", async () => {
  const w = world();
  await w.show(APPROVAL);
  await w.show(APPROVAL);
  w.banners[0].emit("action", { actionIndex: 0 });
  w.banners[1].close();
  w.banners[1].emit("action", { actionIndex: 0 });
  await w.show(APPROVAL);
  w.at.shown = COMPUTER;
  w.banners[2].emit("action", { actionIndex: 0 });
  assert.deepEqual(w.log, ["show", "show", "show", "reveal", `place ${CLOUD}`]);
});

test("a click with the place on screen raises the window and opens the thread", async () => {
  const w = world();
  assert.equal(await w.show(), true);
  w.banners[0].emit("click");
  assert.deepEqual(w.log, ["show", "reveal", "open scout/work-thread"]);
});

test("a click after the page reloaded still lands: main holds the banner, not the page that asked", async () => {
  const w = world();
  await w.show();
  w.at.shown = null;
  w.banners[0].emit("click");
  assert.deepEqual(w.log, ["show", "reveal"], "still loading: nothing is sent to a page on its way out, and the load is left alone");
  w.at.shown = CLOUD;
  w.arrived();
  assert.deepEqual(w.log, ["show", "reveal", "open scout/work-thread"]);
});

test("a click while another place loads asks for the banner's place once that page is up", async () => {
  const w = world();
  await w.show();
  w.at.shown = null;
  w.banners[0].emit("click");
  w.at.shown = COMPUTER;
  w.arrived();
  w.arrived();
  assert.deepEqual(w.log, ["show", "reveal", `place ${CLOUD}`]);
  w.at.shown = CLOUD;
  w.arrived();
  assert.equal(w.log.at(-1), "open scout/work-thread");
});

test("a click with another place on screen opens that place, then the thread there, and never tells the other page", async () => {
  const w = world();
  await w.show();
  w.at.shown = COMPUTER;
  w.banners[0].emit("click");
  assert.deepEqual(w.log, ["show", "reveal", `place ${CLOUD}`]);
  w.arrived();
  assert.equal(w.log.includes("open scout/work-thread"), false, "this computer's page has no such thread");
  w.at.shown = CLOUD;
  w.arrived();
  assert.equal(w.log.at(-1), "open scout/work-thread");
  w.arrived();
  assert.equal(w.log.filter((line) => line === "open scout/work-thread").length, 1, "once");
});

test("a place that took too long does not jump to an old banner's thread when opened later", async () => {
  const w = world();
  await w.show();
  w.at.shown = COMPUTER;
  w.banners[0].emit("click");
  w.at.now += 2 * 60_000 + 1;
  w.at.shown = CLOUD;
  w.arrived();
  assert.equal(w.log.some((line) => line.startsWith("open ")), false);
});

test("a later click replaces the one still waiting for its place", async () => {
  const w = world();
  await w.show();
  await w.show({ ...NOTE, tag: "openmausbot:atlas", botId: "atlas", threadId: "atlas-thread" });
  w.at.shown = COMPUTER;
  w.banners[0].emit("click");
  w.banners[1].emit("click");
  w.at.shown = CLOUD;
  w.arrived();
  assert.deepEqual(w.log.filter((line) => line.startsWith("open ")), ["open atlas/atlas-thread"]);
});

test("only the window's own page may ask, in its main frame, and only where it may notify", async () => {
  const w = world();
  assert.equal(await w.show(NOTE, { sender: {}, senderFrame: w.webContents.mainFrame }), false, "the rail or a viewer");
  assert.equal(await w.show(NOTE, { sender: w.webContents, senderFrame: { url: `${CLOUD}/frame` } }), false, "a frame inside the page");
  assert.equal(w.banners.length, 0);
  const refused = world({ mayNotify: false });
  assert.equal(await refused.show(), false, "a place the permission rule refuses");
  assert.equal(refused.banners.length, 0);
});

test("with no system support the page is told, and shows its own", async () => {
  const w = world({ supported: false });
  assert.equal(await w.show(), false);
  assert.equal(w.banners.length, 0);
});

test("refuses a note that names no thread to open", async () => {
  const w = world();
  for (const note of [null, "text", { ...NOTE, threadId: "../../etc" }, { ...NOTE, botId: "" }, { ...NOTE, title: "" }]) assert.equal(await w.show(note), false);
  assert.equal(w.banners.length, 0);
});

test("one banner per tag, as a page's tag does; the one replaced no longer opens anything", async () => {
  const w = world();
  await w.show();
  await w.show({ ...NOTE, threadId: "newer-thread" });
  assert.equal(w.banners[0].closed, true);
  assert.equal(w.banners[1].closed, false);
  w.banners[1].emit("click");
  assert.equal(w.log.at(-1), "open scout/newer-thread");
});

test("the same bot and thread id in two places are two banners, and each click opens its own place", async () => {
  const w = world({ shown: COMPUTER });
  await w.show();
  w.at.shown = CLOUD;
  w.webContents.mainFrame.url = `${CLOUD}/`;
  await w.show();
  assert.deepEqual(w.banners.map((banner) => banner.closed), [false, false], "one place's banner never replaces the other's");
  w.log.length = 0;
  w.banners[0].emit("click");
  assert.deepEqual(w.log, ["reveal", `place ${COMPUTER}`]);
  w.at.shown = COMPUTER;
  w.arrived();
  assert.deepEqual(w.log.slice(2), ["open scout/work-thread"]);
  w.log.length = 0;
  w.banners[1].emit("click");
  assert.deepEqual(w.log, ["reveal", `place ${CLOUD}`]);
});

test("a bot's picture comes only from the page's own origin, and a failed one still shows the banner", async () => {
  const w = world({ picture: async (url) => { if (url.includes("broken")) throw new Error("nope"); return url.includes("missing") ? null : "png-bytes"; } });
  await w.show({ ...NOTE, picture: "/api/attachments/face.png" });
  assert.equal(w.banners[0].options.icon.bytes, "png-bytes".length);
  assert.deepEqual(w.asked, [`${CLOUD}/api/attachments/face.png`]);
  await w.show({ ...NOTE, tag: "a", picture: "https://elsewhere.example.com/track.png" });
  assert.equal(w.asked.length, 1, "never fetches another origin");
  assert.equal(w.banners[1].options.icon, undefined);
  for (const [tag, picture] of [["b", "/broken.png"], ["c", "/missing.png"]]) {
    assert.equal(await w.show({ ...NOTE, tag, picture }), true);
    assert.equal(w.banners.at(-1).options.icon, undefined);
  }
});

test("main opens a thread only from the window's own load, and a page gets the bridge whatever server it comes from", () => {
  const source = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
  assert.match(source("./main.mjs"), /did-stop-loading", \(\) => \{[^}]*desktopNotifications\.arrived\(\)/);
  assert.match(source("./preload.cjs"), /const REMOTE_SAFE = new Set\(\[[^\]]*"desktopNotifications"/);
});

test("the bridge asks main, and holds a click that comes back before the page has listened", async () => {
  const require = createRequire(import.meta.url);
  const channels = new Map(), invoked = [];
  let api = null;
  const electron = require.resolve("electron");
  const held = require.cache[electron];
  require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: {
    ipcRenderer: { on: (channel, run) => channels.set(channel, run), removeListener: () => undefined, invoke: async (...args) => { invoked.push(args); return true; }, send: () => undefined, sendSync: () => undefined },
    contextBridge: { exposeInMainWorld: (_name, exposed) => { api = exposed; } }, webUtils: { getPathForFile: () => "" },
  } };
  const preload = require.resolve("./preload.cjs");
  delete require.cache[preload];
  try { require(preload); } finally { if (held) require.cache[electron] = held; else delete require.cache[electron]; delete require.cache[preload]; }
  assert.equal(await api.desktopNotifications.show(NOTE), true);
  assert.deepEqual(invoked.at(-1), ["desktop-notifications:show", NOTE]);
  const target = { botId: "scout", threadId: "work-thread" };
  channels.get("desktop-notifications:open")({}, target);
  const denied = [];
  const stopDenials = api.desktopNotifications.onDeny((card) => denied.push(card));
  channels.get("desktop-notifications:deny")({}, CARD);
  stopDenials();
  channels.get("desktop-notifications:deny")({}, CARD);
  assert.deepEqual(denied, [CARD]);
  const heard = [];
  const stop = api.desktopNotifications.onOpen((seen) => heard.push(seen));
  assert.deepEqual(heard, [target]);
  channels.get("desktop-notifications:open")({}, { botId: "atlas", threadId: "next" });
  assert.equal(heard.length, 2);
  stop();
});

test("the system's state: only what a banner's show or failed said, and macOS before its question is not yet asked", () => {
  const base = { supported: true, platform: "darwin", last: null, refusedThisRun: false, windowsOff: null };
  assert.equal(systemNotificationState(base), "unasked");
  assert.equal(systemNotificationState({ ...base, refusedThisRun: true }), "asking");
  assert.equal(systemNotificationState({ ...base, last: "shown" }), "on");
  assert.equal(systemNotificationState({ ...base, last: "failed" }), "blocked");
  assert.equal(systemNotificationState({ ...base, supported: false, last: "shown" }), "unsupported");
  assert.equal(systemNotificationState({ ...base, platform: "win32" }), "on", "Windows asks nobody: on unless its settings say off");
  assert.equal(systemNotificationState({ ...base, platform: "win32", windowsOff: true, last: "shown" }), "blocked");
  assert.equal(systemNotificationState({ ...base, platform: "linux" }), "on");
  assert.equal(systemNotificationState({ ...base, platform: "linux", last: "failed" }), "blocked");
});

test("the last answer is read back only in its own shape", () => {
  assert.equal(parseNotificationState('{"v":1,"last":"shown"}').last, "shown");
  assert.equal(parseNotificationState('{"v":1,"last":"failed"}').last, "failed");
  assert.equal(parseNotificationState('{"v":2,"last":"shown"}').last, null);
  assert.equal(parseNotificationState('{"v":1,"last":"maybe"}').last, null);
  assert.equal(parseNotificationState("not json").last, null);
});

test("Windows' switch for all notifications is read from the registry, and anything unreadable is unknown", async () => {
  const reg = (error, stdout) => (command, args, options, done) => {
    assert.equal(command, "reg");
    assert.equal(args.at(-1), "ToastEnabled");
    assert.equal(options.windowsHide, true);
    done(error, stdout);
  };
  assert.equal(await readWindowsNotificationsOff(reg(null, "    ToastEnabled    REG_DWORD    0x0\r\n")), true);
  assert.equal(await readWindowsNotificationsOff(reg(null, "    ToastEnabled    REG_DWORD    0x1\r\n")), false);
  assert.equal(await readWindowsNotificationsOff(reg(new Error("not found"), "")), null);
  assert.equal(await readWindowsNotificationsOff(reg(null, "garbage")), null);
});

test("a test the system showed turns the status on and is kept for the next launch", async () => {
  const w = world();
  assert.deepEqual(await w.status(), { state: "unasked", settings: true });
  assert.deepEqual(await w.test(), { state: "on", settings: true, tested: "shown" });
  assert.equal(JSON.parse(w.files.get("state.json")).last, "shown");
  assert.deepEqual(await world({ saved: w.files.get("state.json") }).status(), { state: "on", settings: true });
});

test("on macOS a first refusal may be its question still open; a second one is blocked, and kept", async () => {
  const w = world({ answer: "failed" });
  assert.deepEqual(await w.test(), { state: "asking", settings: true, tested: "failed", detail: "refused" });
  assert.equal(w.files.has("state.json"), false);
  assert.deepEqual(await w.test(), { state: "blocked", settings: true, tested: "failed", detail: "refused" });
  assert.equal(JSON.parse(w.files.get("state.json")).last, "failed");
  assert.equal((await world({ answer: "failed", saved: '{"v":1,"last":"shown"}' }).test()).state, "blocked", "turned off after it worked");
});

test("a bot's own banner counts as much as a test, either way", async () => {
  const w = world({ saved: '{"v":1,"last":"shown"}' });
  await w.show();
  w.banners[0].emit("failed", {}, "refused");
  assert.equal((await w.status()).state, "blocked");
  await w.show({ ...NOTE, tag: "other" });
  w.banners[1].emit("show");
  assert.equal((await w.status()).state, "on");
});

test("on Windows only a toast its settings refused counts as blocked; another failure is passed on as it is", async () => {
  const SETTINGS = "Notification failed - Settings prevent the notification from being delivered. (HRESULT: -2143420143)";
  assert.equal(refusedBySystem("win32", SETTINGS), true);
  assert.equal(refusedBySystem("win32", "Notification failed -  (HRESULT: -2143420140)"), true);
  assert.equal(refusedBySystem("win32", "XML: Invalid XML, ERROR  (HRESULT: -2147024809)"), false);
  assert.equal(refusedBySystem("darwin", "Notifications are not allowed for this application"), true);
  const refused = world({ platform: "win32", answer: "failed", error: SETTINGS });
  assert.deepEqual(await refused.test(), { state: "blocked", settings: true, tested: "failed", detail: SETTINGS });
  const broken = world({ platform: "win32", answer: "failed", error: "WinAPI: Show failed, ERROR  (HRESULT: -2147024809)" });
  assert.equal((await broken.test()).state, "on");
  assert.equal(broken.files.has("state.json"), false);
});

test("Windows reads its own switch, at most every half minute; a test the system said nothing about leaves the state as it was", async () => {
  let reads = 0;
  const off = world({ platform: "win32", windowsOff: async () => { reads++; return true; } });
  assert.deepEqual(await off.status(), { state: "blocked", settings: true });
  await off.status();
  assert.equal(reads, 1);
  off.at.now += 31_000;
  await off.status();
  assert.equal(reads, 2);
  const quiet = world({ platform: "linux", answer: null });
  quiet.at.now = 0;
  const timers = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (run) => { timers.push(run); return 0; };
  try {
    const pending = quiet.test();
    await Promise.resolve();
    timers.forEach((run) => run());
    assert.deepEqual(await pending, { state: "on", settings: false, tested: "unknown" });
  } finally { globalThis.setTimeout = realSetTimeout; }
});

test("only the window's own page may read the status, send a test or open the system's settings", async () => {
  const w = world();
  const other = { sender: {}, senderFrame: {} };
  assert.equal(await w.status(other), null);
  assert.equal(await w.test(other), null);
  assert.equal(await w.openSettings(other), false);
  assert.equal(w.banners.length, 0);
  assert.equal(await w.openSettings(), true);
  assert.deepEqual(w.opened, [SETTINGS_URL.darwin]);
  assert.equal(await world({ platform: "linux" }).openSettings(), false);
  assert.equal(await world({ supported: false }).test().then((answer) => answer.state), "unsupported");
});

const FINISHED = { kind: "done", botId: "scout", botName: "Scout", threadId: "work-thread", title: "Scout finished", body: "Results in", avatarUrl: "/face.png" };
const ALL_ON = { sounds: true, finished: true, reports: true };

test("with no window open, a finished run shows once and its click opens the window at that chat", async () => {
  const w = world({ shown: COMPUTER, picture: async () => "face" });
  await w.choose(ALL_ON);
  w.at.closed = true;
  assert.equal(await w.notified(COMPUTER, FINISHED), true);
  assert.equal(w.banners.length, 1);
  const { title, body, silent, icon } = w.banners[0].options;
  assert.deepEqual({ title, body, silent, icon: Boolean(icon) }, { title: "Scout finished", body: "Results in", silent: false, icon: true });
  assert.deepEqual(w.asked, [`${COMPUTER}/face.png`]);
  w.banners[0].emit("click");
  assert.deepEqual(w.log, ["show", "reveal"]);
  w.at.closed = false;
  w.arrived();
  assert.deepEqual(w.log, ["show", "reveal", "open scout/work-thread"]);
});

test("with no window open, the switches the place's page last kept still decide, over a restart too", async () => {
  const w = world({ shown: COMPUTER });
  await w.choose({ sounds: false, finished: false, reports: true });
  const again = world({ shown: COMPUTER, saved: w.files.get("state.json") });
  again.at.closed = true;
  assert.equal(await again.notified(COMPUTER, FINISHED), false);
  assert.equal(await again.notified(COMPUTER, { ...FINISHED, routine: true }), true);
  assert.equal(await again.notified(COMPUTER, { ...FINISHED, kind: "approval" }), true);
  assert.deepEqual(again.banners.map((banner) => banner.options.silent), [true, true]);
  assert.equal(await again.notified(CLOUD, { ...FINISHED, routine: true }), false, "another place has its own switches, not reported yet");
});

test("with no window open, a suggestion goes by the finished switch, and an urgent one shows past it and stays", async () => {
  const w = world({ shown: COMPUTER });
  await w.choose({ sounds: true, finished: false, reports: true });
  w.at.closed = true;
  const suggestion = { ...FINISHED, kind: "suggestion" };
  assert.equal(await w.notified(COMPUTER, suggestion), false);
  assert.equal(await w.notified(COMPUTER, { ...suggestion, urgent: "today" }), true);
  assert.equal(await w.notified(COMPUTER, { ...FINISHED, kind: "approval" }), true);
  assert.deepEqual(w.banners.map((banner) => banner.closed), [false, false]);
});

for (const [name, saved] of [
  ["no file, as after an update", null],
  ["no place in the file", '{"v":1,"last":"shown"}'],
  ["a corrupt file", '{"v":1,"last":"shown","choices":{"http://127.0.0.1:87'],
  ["a place with a switch missing", JSON.stringify({ v: 1, last: null, choices: { [COMPUTER]: { sounds: true, finished: true } } })],
  ["a place that is not an object", JSON.stringify({ v: 1, last: null, choices: { [COMPUTER]: null } })],
]) test(`with no window open, nothing shows until the place's page reported its switches: ${name}`, async () => {
  const w = world({ shown: COMPUTER, saved });
  w.at.closed = true;
  for (const frame of [FINISHED, { ...FINISHED, routine: true }, { ...FINISHED, kind: "approval" }]) assert.equal(await w.notified(COMPUTER, frame), false);
  assert.equal(w.banners.length, 0);
  w.at.closed = false;
  await w.choose(ALL_ON);
  w.at.closed = true;
  assert.equal(await w.notified(COMPUTER, FINISHED), true);
  assert.equal(await world({ shown: COMPUTER, saved: w.files.get("state.json") }).notified(COMPUTER, FINISHED), true, "kept for the next launch");
});

test("only the window's own page keeps its place's switches, and they leave the system's last answer alone", async () => {
  const w = world({ shown: COMPUTER, saved: '{"v":1,"last":"shown"}' });
  const off = { sounds: false, finished: false, reports: false };
  await w.choose(off);
  await w.choose(ALL_ON, { sender: {}, senderFrame: { url: `${COMPUTER}/` } });
  await w.choose({ sounds: "no", finished: true });
  assert.deepEqual(JSON.parse(w.files.get("state.json")), { v: 1, last: "shown", choices: { [COMPUTER]: off } });
});
