import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

import {
  answerButtons, behaviorOfAction, installDesktopNotifications, parseNotificationOutcome, readWindowsNotificationsOff, refusedBySystem, SETTINGS_URL, systemNotificationState,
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
  const at = { shown, now: 1_000 };
  const mainFrame = { url: `${shown}/` };
  const webContents = {
    mainFrame, isLoadingMainFrame: () => at.shown === null, getURL: () => `${at.shown}/somewhere`,
    send: (channel, target) => {
      if (channel === "desktop-notifications:answer") return log.push(`answer ${target.behavior} ${target.botId}/${target.threadId}/${target.requestId}`);
      assert.equal(channel, "desktop-notifications:open"); log.push(`open ${target.botId}/${target.threadId}`);
    },
  };
  const handlers = new Map();
  const asked = [], opened = [], files = new Map(saved === null ? [] : [["state.json", saved]]);
  const installed = installDesktopNotifications({
    ipcMain: { handle: (channel, run) => { handlers.set(channel, run); } },
    Notification: Banner,
    nativeImage: { createFromBuffer: (buffer) => ({ isEmpty: () => buffer.length === 0, bytes: buffer.length }) },
    fetch: async (url) => { asked.push(url); const body = await picture(url); return { ok: body !== null, arrayBuffer: async () => new TextEncoder().encode(body ?? "").buffer }; },
    window: () => ({ isDestroyed: () => false, webContents }), mayNotify: () => mayNotify,
    reveal: () => log.push("reveal"), openPlace: (origin) => log.push(`place ${origin}`), now: () => at.now,
    platform, windowsOff, openExternal: (url) => opened.push(url), stateFile: () => "state.json",
    fs: { readFileSync: (file) => { if (!files.has(file)) throw new Error("ENOENT"); return files.get(file); }, writeFileSync: (file, text) => files.set(file, text) },
  });
  const fromPage = { sender: webContents, senderFrame: mainFrame };
  const call = (channel, ...args) => handlers.get(`desktop-notifications:${channel}`)(...args);
  return {
    ...installed, at, banners, log, asked, opened, files, fromPage, webContents,
    show: (note = NOTE, event = fromPage) => call("show", event, note),
    status: (event = fromPage) => call("status", event),
    test: (event = fromPage) => call("test", event, { title: "Test", body: "It works" }),
    openSettings: (event = fromPage) => call("open-settings", event),
    unanswered: (requestId, event = fromPage) => call("unanswered", event, requestId),
  };
}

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
  const heard = [];
  const stop = api.desktopNotifications.onOpen((seen) => heard.push(seen));
  assert.deepEqual(heard, [target]);
  channels.get("desktop-notifications:open")({}, { botId: "atlas", threadId: "next" });
  assert.equal(heard.length, 2);
  const tap = { botId: "scout", threadId: "work-thread", requestId: "toolu_01", behavior: "allow" };
  channels.get("desktop-notifications:answer")({}, tap);
  assert.deepEqual(heard.at(-1), target, "a page that does not answer from banners opens the card instead");
  const answers = [];
  const stopAnswers = api.desktopNotifications.onAnswer((seen) => answers.push(seen));
  channels.get("desktop-notifications:answer")({}, tap);
  assert.deepEqual(answers, [tap]);
  assert.equal(heard.length, 3, "an answered tap opens nothing");
  stopAnswers();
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
  assert.equal(parseNotificationOutcome('{"v":1,"last":"shown"}'), "shown");
  assert.equal(parseNotificationOutcome('{"v":1,"last":"failed"}'), "failed");
  assert.equal(parseNotificationOutcome('{"v":2,"last":"shown"}'), null);
  assert.equal(parseNotificationOutcome('{"v":1,"last":"maybe"}'), null);
  assert.equal(parseNotificationOutcome("not json"), null);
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
  assert.equal(w.files.get("state.json"), '{"v":1,"last":"shown"}');
  assert.deepEqual(await world({ saved: w.files.get("state.json") }).status(), { state: "on", settings: true });
});

test("on macOS a first refusal may be its question still open; a second one is blocked, and kept", async () => {
  const w = world({ answer: "failed" });
  assert.deepEqual(await w.test(), { state: "asking", settings: true, tested: "failed", detail: "refused" });
  assert.equal(w.files.has("state.json"), false);
  assert.deepEqual(await w.test(), { state: "blocked", settings: true, tested: "failed", detail: "refused" });
  assert.equal(w.files.get("state.json"), '{"v":1,"last":"failed"}');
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

const ANSWER = { threadId: "work-thread", requestId: "toolu_01", allow: "Approve", deny: "Decline" };
const APPROVAL = { ...NOTE, title: "Scout needs approval", body: "read notes.md", answer: ANSWER };

test("a low-risk approval on macOS shows Allow and Deny buttons in the card's words", async () => {
  const w = world();
  assert.equal(await w.show(APPROVAL), true);
  assert.deepEqual(w.banners[0].options.actions, [{ type: "button", text: "Approve" }, { type: "button", text: "Decline" }]);
});

test("Windows and Linux banners stay click-to-open, with no buttons", async () => {
  for (const platform of ["win32", "linux"]) {
    const w = world({ platform });
    await w.show(APPROVAL);
    assert.equal("actions" in w.banners[0].options, false, platform);
    assert.equal(w.banners[0].listenerCount("action"), 0, platform);
    w.banners[0].emit("click");
    assert.deepEqual(w.log, ["show", "reveal", "open scout/work-thread"], platform);
  }
});

test("a banner with no answer, or a malformed one, has no buttons", async () => {
  for (const answer of [undefined, null, "yes", { ...ANSWER, requestId: "" }, { ...ANSWER, requestId: "a b" }, { ...ANSWER, threadId: "../x" }, { ...ANSWER, allow: " " }, { ...ANSWER, deny: 3 }]) {
    const w = world();
    await w.show({ ...APPROVAL, answer });
    assert.equal("actions" in w.banners[0].options, false, JSON.stringify(answer));
  }
});

test("a tap on Allow or Deny answers in the page that asked, without raising the window", async () => {
  const w = world();
  await w.show(APPROVAL);
  w.banners[0].emit("action", { actionIndex: 0 }, 0);
  await w.show(APPROVAL);
  w.banners[1].emit("action", { actionIndex: 1 }, 1);
  assert.deepEqual(w.log, ["show", "answer allow scout/work-thread/toolu_01", "show", "answer deny scout/work-thread/toolu_01"]);
});

test("a tap reads the older action index when Electron passes no details", async () => {
  const w = world();
  await w.show(APPROVAL);
  w.banners[0].emit("action", {}, 1);
  assert.equal(w.log.at(-1), "answer deny scout/work-thread/toolu_01");
});

test("a tap with another place on screen answers nothing there and opens the banner's thread in its place", async () => {
  const w = world();
  await w.show(APPROVAL);
  w.at.shown = COMPUTER;
  w.banners[0].emit("action", { actionIndex: 0 });
  assert.deepEqual(w.log, ["show", "reveal", `place ${CLOUD}`]);
  w.at.shown = CLOUD;
  w.arrived();
  assert.equal(w.log.at(-1), "open scout/work-thread");
  assert.equal(w.log.some((line) => line.startsWith("answer ")), false);
});

test("buttons and their answers", () => {
  assert.equal(answerButtons("darwin", ANSWER)?.request.requestId, "toolu_01");
  assert.equal(answerButtons("win32", ANSWER), null);
  assert.equal(answerButtons("darwin", { ...ANSWER, allow: "A".repeat(500) })?.actions[0].text.length, 40);
  assert.deepEqual([0, 1, 2, -1, undefined].map(behaviorOfAction), ["allow", "deny", null, null, null]);
});

test("an answer that did not land raises the window on its card, once, and only for the tap this page was sent", async () => {
  const w = world();
  await w.show(APPROVAL);
  assert.equal(await w.unanswered("toolu_01"), false, "nothing was tapped yet");
  w.banners[0].emit("action", { actionIndex: 0 });
  assert.equal(await w.unanswered("toolu_other"), false);
  assert.equal(await w.unanswered("toolu_01", { sender: {}, senderFrame: {} }), false, "another page may not ask");
  assert.equal(await w.unanswered("toolu_01"), true);
  assert.deepEqual(w.log.slice(-2), ["reveal", "open scout/work-thread"]);
  assert.equal(await w.unanswered("toolu_01"), false, "once");
});

test("a page asking long after the tap raises nothing", async () => {
  const w = world();
  await w.show(APPROVAL);
  w.banners[0].emit("action", { actionIndex: 1 });
  w.at.now += 2 * 60_000 + 1;
  assert.equal(await w.unanswered("toolu_01"), false);
  assert.equal(w.log.includes("reveal"), false);
});
