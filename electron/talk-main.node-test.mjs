import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import nativeText from "./native-text.cjs";
import { createDesktopPrefs } from "./desktop-prefs.mjs";
import { installPlacePage } from "./place-page.mjs";
import { installTalk, isTalkPanel } from "./talk-main.mjs";
import { TALK_LABELS } from "./talk-panel.mjs";
import { TALK_SHORTCUT_UNAVAILABLE } from "./talk-shortcut.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const main = readFileSync(join(here, "main.mjs"), "utf8").replace(/\r\n/g, "\n");
const preload = readFileSync(join(here, "preload.cjs"), "utf8");
const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve)); };
const json = body => Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
const names = windows => windows.map(win => win?.name ?? null);
const englishLabels = { labels: TALK_LABELS, dismiss: "Dismiss", release: "Let go to send" };

function harness({ userData, packaged = true, appleSpeech = true, windowsSpeech = false, remote = false, register, serve = () => undefined, language } = {}) {
  const h = { notices: [], handlers: new Map(), guards: new Map(), started: [], stopped: [], finished: [], requests: [], links: [], reveals: 0, log: [],
    registered: new Map(), windows: [], busy: false, fail: {}, away: false, starting: false };
  const owners = new Map();
  class FakeBrowserWindow {
    static fromWebContents(contents) { return owners.get(contents) ?? null; }
    constructor(options = {}) {
      Object.assign(this, { options, name: options.name, destroyed: false, events: new EventEmitter() });
      this.webContents = Object.assign(new EventEmitter(), { sent: [], scripts: [], setWindowOpenHandler() {} });
      this.webContents.executeJavaScript = async script => { this.webContents.scripts.push(script); return 56; };
      this.webContents.send = (...message) => { this.webContents.sent.push(message); };
      owners.set(this.webContents, this);
      h.windows.push(this);
    }
    on(...args) { this.events.on(...args); }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds() {}
    getBounds() { return { x: 0, y: 0, width: 0, height: 0 }; }
    showInactive() {}
    loadURL() { return Promise.resolve(); }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
  }
  const failing = (name, run) => (...args) => {
    if (h.fail[name]) throw new Error(h.fail[name]);
    return run(...args);
  };
  const answer = route => serve(route) ?? new Promise(() => {});
  const guard = kind => (channel, handler) => { h.guards.set(channel, kind); return handler; };
  // The window a sender belongs to comes from place-page.mjs, as main installs it.
  installPlacePage({ window: () => null, BrowserWindow: FakeBrowserWindow });
  h.talk = installTalk({
    roomSpeech: userData ? undefined : { get enrolledMac() { return h.enrolledMac; }, parent: () => ({}), placeTurn: () => 1 },
    dialog: { showMessageBox: (...args) => h.confirm(...args), showErrorBox: (_title, message) => h.notices.push(message) },
    ipcMain: { handle: (channel, handler) => h.handlers.set(channel, handler) },
    localOnly: guard("localOnly"), localOrHome: guard("localOrHome"), BrowserWindow: FakeBrowserWindow, appleSpeech, windowsSpeech, language, platform: userData ? "darwin" : "linux", userData, systemVersion: () => "13.6", resourcesPath: here,
    speech: {
      start: (target, options) => { h.started.push([target, options]); },
      stop: failing("stop", owner => { h.stopped.push(owner); }),
      finish: owner => { h.finished.push(owner); },
      busy: failing("busy", () => h.busy),
    },
    packaged, devUrl: "http://127.0.0.1:5199", iconPath: join(here, "resources", "app-icon.png"),
    nativeImage: { createFromPath: () => ({ isEmpty: () => false, resize: () => ({ toPNG: () => Buffer.from("png") }) }) },
    openLink: link => { h.links.push(link); }, reveal: failing("reveal", () => { h.reveals += 1; }), log: line => { h.log.push(line); },
    fetch: url => { h.requests.push(["dev", String(url)]); return answer(`${url.pathname}${url.search}`); },
  });
  const globalShortcut = {
    register: register ?? ((accelerator, press) => { h.registered.set(accelerator, press); return true; }),
    unregister: accelerator => { h.registered.delete(accelerator); },
  };
  const screen = { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } }) };
  h.start = () => h.talk.start({ pointPlace: () => h.place ?? ({ active: h.active }), globalShortcut, screen, prefs: createDesktopPrefs({ read: () => null, write: record => h.onSave?.(record) }), remote: () => remote,
    away: failing("away", () => h.away), starting: () => h.starting,
    localRequest: route => { h.requests.push(["local", route]); return answer(route); }, dataDir: () => "/Users/a/.openmausbot" });
  h.handle = (channel, event, ...args) => h.handlers.get(channel)(event, ...args);
  h.press = () => h.registered.get("Control+Alt+Space")();
  h.page = name => new FakeBrowserWindow({ name });
  h.box = () => h.windows.findLast(win => isTalkPanel(win));
  h.click = what => h.box().webContents.emit("ipc-message", {}, `talk-panel:${what}`);
  h.painted = async () => { h.box().webContents.emit("did-finish-load"); await settle(); return h.box().webContents.scripts.filter(script => script.startsWith("render(")).map(script => JSON.parse(script.slice(7, -1))); };
  return h;
}

test("every list of the app's windows leaves the talk box, the chat bubble, an app's window and a chat's own window out", () => {
  assert.equal(main.match(/BrowserWindow\.getAllWindows\(\)/g).length, 1);
  assert.match(main, /function appWindows\(\) \{\s*return BrowserWindow\.getAllWindows\(\)\.filter\(\(win\) => !isTalkPanel\(win\) && !isChatBubble\(win\) && !isLocalAppWindow\(win\) && !isChatPopoutWindow\(win\)\);/);
  assert.match(main, /if \(appWindows\(\)\.length === 0\) openWindowForLink\(\);/);
  assert.match(main, /allWindows: \(\) => appWindows\(\)/);
});

test("main hands the talk wiring its speech sinks, this computer's own server and window, and closes it first on quit", () => {
  assert.match(main, /const talk = installTalk\(\{ ipcMain, localOnly, localOrHome, BrowserWindow, appleSpeech: nativeActions\.appleSpeech,\s*windowsSpeech: nativeActions\.windowsSpeech,\s*speech: \{ start: startSpeech, stop: stopSpeech, finish: finishSpeech, turn: speechTurn, busy: speechBusy, micStatus: speechMicStatus \}, userData: app\.getPath\("userData"\),/);
  assert.match(main, /packaged: app\.isPackaged, devUrl: DEV_URL, nativeImage, iconPath: APP_ICON, openLink: queueChatLink, reveal: revealForLink, log: slog, t: nativeT, privacySettings, openExternal: url => void shell\.openExternal\(url\), systemPreferences \}\);/);
  assert.match(main, /talk\.start\(\{ pointPlace: \(\) => \(\{ selection: placeSwitch\.selectionSignal\(\), account: cloudAccount, active: activeRemote\(environmentsState\), page: placePage\(\), paired: desktopRemoteAccess && !desktopShutdownStarted \? desktopCompanionRelay\?\.speech : null \}\),\s*cookies: session\.defaultSession\.cookies, cloudFetch: [^\n]+\n\s*unavailable: [^\n]+\n\s*globalShortcut, screen, prefs: desktopPrefs, remote: \(\) => Boolean\(desktopRemoteAccess\), away: \(\) => homeWindow\.current\(\)\.kind !== "computer" && !homeWindow\.profile\(\), starting: \(\) => !serverReady, localRequest: localServerRequest, dataDir: \(\) => runningDataDir, origin: rendererOrigin, menuChanged: refreshApplicationMenu \}\);/);
  assert.match(main, /onOpenSettings: \(\) => \{ placePage\(\)\?\.send\("app:open-settings"\); \}, pointAt: pointAtMenu\(\),/, "the app's menu asks for Point at something each time it is built");
  assert.match(main, /app\.on\("before-quit", \(e\) => \{\s*talk\.close\(\);/);
  assert.doesNotMatch(main, /ipcMain\.handle\("(?:speech|talk-shortcut|call):/);
});

test("main tells the talk wiring when home changes and which skin the app painted, and counts a talk ask as busy for a quiet update", () => {
  assert.match(main, /const homeWindow = createHomeWindow\(\{[^]*?rehomed: \(\) => talk\.homeChanged\(\),[^]*?\}\);\ninstallHomeWindowIpc/);
  assert.match(main, /ipcMain\.handle\("desktop:skin", \(event, skin\) => \{\s*if \(!isKnownSkin\(skin\)\) return false;\s*if \(chromeRail\.owns\(event\)\) return true;\s*try \{\s*talk\.skin\(skin\);/);
  assert.match(main, /busy: \(\) => \(\(oneHome\.oneHome\.busy\(\) \|\| ownHome\?\.busy\(\)\) && "move"\) \|\| \(computerSharing\?\.busy\(\) && "lending"\) \|\| \(talk\.busy\(\) && "talk"\) \|\|/);
});

test("the talk bridge keys stay off other servers' pages; a call can be reported from My Cloud's page", () => {
  const list = name => preload.match(new RegExp(`const ${name} = (?:new Set\\()?\\[([^\\]]*)\\]`))[1];
  assert.doesNotMatch(list("REMOTE_SAFE"), /talkShortcut|callActive/);
  assert.match(list("HOME_PAGE"), /"callActive"/);
  assert.doesNotMatch(list("HOME_PAGE"), /talkShortcut/);
});

test("every microphone channel answers only this computer's page; a call can be reported from My Cloud's page too", () => {
  const { guards, handlers } = harness();
  assert.deepEqual(Object.fromEntries(guards), {
    "speech:input": "localOnly", "speech:start": "localOnly", "speech:stop": "localOnly", "speech:finish": "localOnly", "speech:turn": "localOnly",
    "talk-shortcut:state": "localOnly", "talk-shortcut:set": "localOnly", "point-and-ask:state": "localOnly", "point-and-ask:set": "localOnly", "local-voice": "localOnly", "call:active": "localOrHome",
  });
  assert.deepEqual([...handlers.keys()], [...guards.keys()]);
});

test("dictation listens in the app's own language setting, never one a page names", () => {
  const chosen = harness({ windowsSpeech: true, appleSpeech: false, language: () => "es" });
  chosen.handle("speech:start", { sender: chosen.page("page").webContents }, { endpointMs: 900, language: "de" });
  chosen.handle("speech:start", { sender: chosen.page("plain").webContents });
  assert.deepEqual(chosen.started.map(([, options]) => options), [{ endpointMs: 900, language: "es" }, { language: "es" }]);

  const system = harness({ windowsSpeech: true, appleSpeech: false, language: () => "" });
  system.handle("speech:start", { sender: system.page("page").webContents }, { language: "de" });
  assert.deepEqual(system.started.map(([, options]) => options), [{}]);
});

test("a page's speech stop and finish name that page's own window, so they touch only the session it started", () => {
  const h = harness();
  const page = h.page("page"), other = h.page("other");
  h.handle("speech:start", { sender: page.webContents }, { endpointMs: 900 });
  h.handle("speech:start", { sender: {} });
  h.handle("speech:stop", { sender: other.webContents });
  h.handle("speech:finish", { sender: page.webContents });
  h.handle("speech:stop", { sender: page.webContents });
  h.handle("speech:stop", { sender: {} });
  assert.deepEqual(h.started.map(([win, options]) => [win.name, options]), [["page", { endpointMs: 900 }]]);
  assert.deepEqual(names(h.stopped), ["other", "page", null]);
  assert.deepEqual(names(h.finished), ["page"]);

  const elsewhere = harness({ appleSpeech: false });
  const win = elsewhere.page("page");
  elsewhere.handle("speech:start", { sender: win.webContents });
  elsewhere.handle("speech:stop", { sender: win.webContents });
  elsewhere.handle("speech:finish", { sender: win.webContents });
  assert.deepEqual(win.webContents.sent, [["speech:end", { code: 2, reason: "unsupported-platform" }]]);
  assert.deepEqual([elsewhere.started, elsewhere.stopped, elsewhere.finished], [[], [], []]);

  const windows = harness({ appleSpeech: false, windowsSpeech: true });
  const typing = windows.page("page");
  windows.handle("speech:start", { sender: typing.webContents });
  windows.handle("speech:finish", { sender: typing.webContents });
  windows.handle("speech:stop", { sender: typing.webContents });
  assert.deepEqual(typing.webContents.sent, []);
  assert.deepEqual([windows.started.length, names(windows.stopped), names(windows.finished)], [1, ["page"], ["page"]]);
});

test("the shortcut is offered only with Apple speech, on a desktop that is not a remote client of another computer", () => {
  for (const options of [{ appleSpeech: false }, { appleSpeech: false, windowsSpeech: true }, { remote: true }]) {
    const h = harness(options);
    h.start();
    assert.equal(h.handle("talk-shortcut:state", {}).available, false);
    assert.deepEqual([...h.registered.keys()], []);
  }
  const h = harness();
  h.start();
  assert.equal(h.handle("talk-shortcut:state", {}).available, true);
  assert.deepEqual([...h.registered.keys()], ["Control+Alt+Space"]);
});

test("before the shortcut is set up its setting says unavailable; afterwards a change passes on only what it understands", () => {
  const h = harness();
  assert.equal(h.handle("talk-shortcut:state", {}), TALK_SHORTCUT_UNAVAILABLE);
  assert.equal(h.handle("talk-shortcut:set", {}, { enabled: false }), TALK_SHORTCUT_UNAVAILABLE);
  h.start();
  const shown = state => ({ enabled: state.enabled, key: state.key, taken: state.taken });
  assert.deepEqual(shown(h.handle("talk-shortcut:set", {}, { enabled: "no", key: 7, extra: 1 })), { enabled: true, key: "ctrl-opt-space", taken: false });
  assert.deepEqual(shown(h.handle("talk-shortcut:set", {}, { enabled: false })), { enabled: false, key: "ctrl-opt-space", taken: false });
  assert.deepEqual([...h.registered.keys()], []);
  h.handle("talk-shortcut:set", {}, { enabled: true, key: "ctrl-shift-space" });
  assert.deepEqual([...h.registered.keys()], ["Control+Shift+Space"]);
  h.talk.close();
  assert.deepEqual([...h.registered.keys()], [], "quitting lets the key go");
});

test("a press listens until the key's modifiers are let go, and asks this computer's own server; in development, the dev server's proxy", () => {
  const built = harness();
  built.start();
  built.press();
  assert.equal(typeof built.started[0][0].transcript, "function", "the box's own speech sink, not a window");
  assert.deepEqual(built.started.map(([, options]) => options), [{ finishOnRelease: ["control", "option"] }]);
  assert.deepEqual(built.requests, [["local", "/api/bots?messages=0"]]);
  built.talk.close();

  const dev = harness({ packaged: false });
  dev.start();
  dev.press();
  assert.deepEqual(dev.requests, [["dev", "http://127.0.0.1:5199/api/bots?messages=0"]]);
  dev.talk.close();
});

test("a call or composer dictation holding the microphone keeps a press from listening", () => {
  const h = harness();
  h.start();
  const page = new EventEmitter();
  h.handle("call:active", { sender: page }, true);
  h.press();
  assert.equal(h.started.length, 0);
  h.handle("call:active", { sender: page }, "yes");
  h.press();
  assert.equal(h.started.length, 1);
  h.talk.close();

  const dictating = harness();
  dictating.busy = true;
  dictating.start();
  dictating.press();
  assert.equal(dictating.started.length, 0);
  dictating.talk.close();
});

test("a talk shortcut that cannot be set up is logged, says unavailable, and startup goes on", () => {
  const h = harness({ register: () => { throw new Error("no hotkeys"); } });
  assert.doesNotThrow(() => h.start());
  assert.deepEqual(h.log, ["talk shortcut unavailable: no hotkeys"]);
  assert.equal(h.handle("talk-shortcut:state", {}), TALK_SHORTCUT_UNAVAILABLE);
  assert.doesNotThrow(() => h.talk.close());
});

test("a press, an open or a dismiss that throws is logged, never thrown at Electron", () => {
  const h = harness();
  h.start();
  h.fail.busy = "busy broke";
  h.press();
  h.fail.busy = null;
  h.press();
  h.fail.reveal = "reveal broke";
  h.click("open");
  h.fail.reveal = null;
  h.press();
  h.fail.stop = "stop broke";
  h.click("dismiss");
  h.fail.stop = null;
  assert.deepEqual(h.log, ["talk press failed: busy broke", "talk open failed: reveal broke", "talk dismiss failed: stop broke"]);
  h.talk.close();
});

test("clicking the box opens its chat by a link with both ids escaped, or else just shows MausBot", async () => {
  const h = harness({ serve: route => {
    if (route === "/api/bots?messages=0") return json({ bots: [{ id: "b?1&x", defaultBot: {}, tasks: [] }] });
    if (route === "/api/bots/b%3F1%26x/tasks") return json({ task: { threadId: "t 1/x" } });
    return undefined;
  } });
  h.start();
  h.press();
  h.click("open");
  assert.equal(h.reveals, 1);
  assert.deepEqual(h.links, []);
  h.press();
  await settle();
  const [sink] = h.started.at(-1);
  sink.transcript({ text: "what's on today" });
  sink.end({ code: 0, reason: "completed" });
  h.click("open");
  assert.deepEqual(h.links, ["openmausbot://thread/t%201%2Fx?bot=b%3F1%26x"]);
  h.talk.close();
});

test("while home is My Cloud or this computer's copy is frozen the shortcut is unavailable and the key free; home here again takes it back", () => {
  const h = harness();
  h.away = true;
  h.start();
  assert.equal(h.handle("talk-shortcut:state", {}).available, false);
  assert.deepEqual([...h.registered.keys()], []);
  assert.equal(h.handle("talk-shortcut:set", {}, { enabled: false }).available, false, "a change does nothing meanwhile");
  h.away = false;
  h.talk.homeChanged();
  assert.equal(h.handle("talk-shortcut:state", {}).available, true);
  assert.deepEqual([...h.registered.keys()], ["Control+Alt+Space"]);
  h.away = true;
  h.talk.homeChanged();
  assert.deepEqual([...h.registered.keys()], []);
  h.fail.away = "home unknown";
  assert.doesNotThrow(() => h.talk.homeChanged());
  assert.deepEqual(h.log, ["talk home change failed: home unknown"]);
  const early = harness();
  assert.doesNotThrow(() => early.talk.homeChanged(), "before start");
  h.talk.close();
});

test("a press while this computer's server is still starting says so", async () => {
  const h = harness({ serve: route => (route === "/api/bots?messages=0" ? Promise.reject(new Error("not running")) : undefined) });
  h.starting = true;
  h.start();
  h.press();
  await settle();
  assert.deepEqual((await h.painted()).at(-1), { state: "error", text: "MausBot is still starting. Try again in a moment.", ...englishLabels });
  h.talk.close();
});

test("the box takes the light or dark of the skin the app painted last, before or after it opens", async () => {
  const h = harness();
  h.talk.skin("meadow");
  h.start();
  h.press();
  assert.deepEqual((await h.painted()).at(-1), { state: "listening", text: "", theme: "light", ...englishLabels });
  h.talk.skin("midnight");
  await settle();
  assert.deepEqual((await h.painted()).at(-1), { state: "listening", text: "", theme: "dark", ...englishLabels });
  h.talk.skin("no-such-skin");
  h.talk.skin(undefined);
  await settle();
  assert.equal((await h.painted()).at(-1).theme, "dark");
  h.talk.close();
});

test("busy while a talk ask is under way, never before the shortcut is set up", () => {
  const h = harness();
  assert.equal(h.talk.busy(), false);
  h.start();
  assert.equal(h.talk.busy(), false);
  h.press();
  assert.equal(h.talk.busy(), true);
  h.click("dismiss");
  assert.equal(h.talk.busy(), false);
  h.talk.close();
});

test("quitting while listening logs a failure to stop speech and still lets the key go", () => {
  const h = harness();
  h.start();
  h.press();
  h.fail.stop = "stop broke";
  assert.doesNotThrow(() => h.talk.close());
  assert.deepEqual(h.log, ["talk close failed: stop broke"]);
  assert.equal(h.talk.busy(), false);
  assert.deepEqual([...h.registered.keys()], []);
});

test("a Mac without the model helper respects a newer profile and exempts only the calling page", t => {
  const userData = mkdtempSync(join(tmpdir(), "voice-rollback-"));
  t.after(() => rmSync(userData, { recursive: true, force: true }));
  mkdirSync(join(userData, "models"));
  writeFileSync(join(userData, "models", "voice.json"), JSON.stringify({ external: { engine: "whisper", folder: "fixture" } }));
  const h = harness({ userData });
  t.after(() => h.talk.close());
  h.start();
  const call = { sender: h.page("call").webContents };
  const page = { sender: h.page("composer").webContents };
  h.handle("call:active", call, true);
  h.handle("speech:start", page, { endpointMs: 900, inCall: true });
  assert.equal(h.started.length, 0);
  assert.deepEqual(page.sender.sent.at(-1), ["speech:end", { code: 2, reason: "missing-local-model" }]);
  assert.deepEqual(h.notices, [nativeText.englishText.t("native.voice.missing")]);
  h.away = true;
  h.handle("speech:start", page);
  assert.deepEqual(page.sender.sent.at(-1), ["speech:end", { code: 1, reason: "desktop-unavailable" }]);
  assert.equal(h.notices.length, 1);
  h.away = false;
  h.handle("speech:start", call);
  h.handle("speech:start", call, { endpointMs: 800 });
  assert.deepEqual(names(h.started.map(([win]) => win)), ["call", "call"]);
  assert.equal(h.notices.length, 1);
  call.sender.emit("did-navigate");
  h.handle("speech:start", call, { endpointMs: 800 });
  assert.equal(h.started.length, 2);
});

test("a selected server never sends Quick asks to this computer", () => {
  const h = harness();
  h.active = { origin: "https://team.example.invalid" };
  h.start();
  try {
    h.press();
    assert.deepEqual(h.requests, []);
    assert.deepEqual(h.started, []);
  } finally { h.talk.close(); }
});

test("switching away cancels listening and discards a late local bot list", async () => {
  let answer;
  const h = harness({ serve: () => new Promise(resolve => { answer = resolve; }) });
  h.start();
  try {
    h.press();
    const [sink] = h.started[0];
    h.active = { origin: "https://team.example.invalid" };
    h.talk.placeChanged();
    h.active = null;
    h.talk.placeChanged();
    sink.transcript({ text: "late" });
    sink.end({ code: 0, reason: "completed" });
    answer(await json({ bots: [{ id: "local", defaultBot: true, tasks: [] }] }));
    await settle();
    assert.deepEqual(h.requests, [["local", "/api/bots?messages=0"]]);
    assert.deepEqual(h.stopped, [sink]);
  } finally { h.talk.close(); }
});

test("a late Quick asks task body cannot overwrite the chat saved after returning home", { timeout: 5000 }, async () => {
  const body = Promise.withResolvers();
  const reading = Promise.withResolvers();
  const saved = Promise.withResolvers();
  const writes = [];
  let tasks = 0;
  const h = harness({ serve: route => {
    if (route === "/api/bots?messages=0") return json({ bots: [{ id: "local", defaultBot: {}, tasks: [] }] });
    if (route !== "/api/bots/local/tasks") return undefined;
    if (++tasks > 1) return json({ task: { threadId: "new" } });
    return Promise.resolve({ ok: true, json() { reading.resolve(); return body.promise; } });
  } });
  h.onSave = record => {
    const chat = record.quickAsks?.["/Users/a/.openmausbot"];
    if (chat) {
      writes.push(chat.threadId);
      saved.resolve();
    }
  };
  h.start();
  try {
    h.press();
    await reading.promise;
    h.active = { origin: "https://team.example.invalid" };
    h.talk.placeChanged();
    h.active = null;
    h.talk.placeChanged();
    h.press();
    await saved.promise;
    body.resolve({ task: { threadId: "old" } });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(writes, ["new"]);
  } finally { h.talk.close(); }
});

for (const paired of [true, false]) for (const outcome of ["send", "cancel", "switch", ...(paired ? ["unsupported"] : ["sign out", "revoked", "team revoked", "personal", "guest"])]) {
  test((paired ? "paired" : "signed in") + " Quick asks waits for review after release: " + outcome, async () => {
    const h = harness({ remote: paired });
    const origin = paired ? "http://127.0.0.1:4567" : "https://team.example.invalid";
    const cookie = { name: "omb_session_test", value: "fixture" };
    const cookies = Object.assign(new EventEmitter(), { get: async () => [cookie] });
    const selection = new AbortController();
    const sent = [], prompts = [], checks = [];
    const revoked = outcome.endsWith("revoked");
    if (revoked || outcome === "guest" || outcome === "personal") h.enrolledMac = async (server, call, request) => {
      await request(server + "/api/speech/devices/status", { method: "POST", signal: call.signal });
      throw new Error("Device revoked");
    };
    const judgment = Promise.withResolvers();
    h.confirm = (_win, box) => { prompts.push(box); return judgment.promise; };
    const speech = async (url, init) => {
      assert.equal(url, origin + "/api/bots/ada/speech");
      const payload = JSON.parse(init.body);
      if (payload.text) {
        sent.push(payload.text);
        if (paired) assert.equal(payload.grant, "approved");
        return Response.json({ unconfirmed: false }, { status: 202 });
      }
      return json({ ...(paired && { paired }), botId: "ada", threadId: "one", title: "Quick asks", name: "Ada", people: [], audience: "a".repeat(64) });
    };
    const page = Object.assign(new EventEmitter(), {
      mainFrame: { url: origin + "/" }, getURL: () => origin + "/", isDestroyed: () => false,
      session: { cookies, fetch: async (url, init) => {
        if (!paired && url === origin + "/api/auth/session") {
          if (outcome === "personal") return json({ kind: "session", cloudHome: true });
          if (outcome === "team revoked" || outcome === "guest") return json({
            kind: "session", cloudHome: true, cloudGuest: outcome === "guest",
            team: { id: "one", role: "member" }, email: "one@example.invalid", id: "signed",
          });
          return json({ kind: "session" });
        }
        if (url === origin + "/api/speech/devices/status") {
          assert.equal(init.headers.Origin, origin);
          assert.equal(init.credentials, "include");
          checks.push(init.method);
          return json({ active: false });
        }
        if (!paired && url.endsWith("/speech")) return speech(url, init);
        if (url === origin + "/api/bots?messages=0") return json({ bots: [{ id: "ada", defaultBot: {} }] });
        if (url === origin + "/api/bots/ada/tasks") return json({ task: { threadId: "one" } });
        if (url === origin + "/api/events?screens=off") return new Response(new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode('data: {"kind":"hello"}\n\n')); },
        }));
        throw new Error("Unexpected route");
      } },
    });
    h.place = { page, selection: selection.signal, active: paired ? null : { kind: "remote", id: "team", origin }, paired: paired ? {
      origin, server: "Office", pointScope: "device", signal: new AbortController().signal,
      fetch: speech, approveSpeech: outcome === "unsupported" ? undefined : async () => "approved",
    } : undefined };
    h.start();
    try {
      if (outcome === "unsupported") {
        assert.equal(h.handle("talk-shortcut:state", {}).available, false);
        assert.equal(h.registered.has("Control+Alt+Space"), false);
        assert.deepEqual(h.started, []);
        return;
      }
      h.press();
      const [[sink]] = h.started;
      sink.transcript({ text: "Check my calendar" });
      await settle();
      assert.equal(prompts.length, 0);
      sink.end({ code: 0 });
      await settle();
      if (outcome === "personal" || outcome === "guest") {
        assert.deepEqual(prompts, []);
        assert.deepEqual(sent, []);
        return;
      }
      assert.equal(prompts.length, 1);
      assert.match(prompts[0].detail, /Check my calendar/);
      assert.deepEqual(sent, []);
      if (outcome === "switch") selection.abort();
      if (outcome === "sign out") cookies.emit("changed", {}, cookie, "explicit", true);
      judgment.resolve({ response: outcome === "cancel" ? 0 : 1 });
      await settle();
      assert.deepEqual(checks, revoked ? ["POST"] : []);
      assert.deepEqual(sent, outcome === "send" ? ["Check my calendar"] : []);
      assert.deepEqual(h.requests, []);
    } finally { h.talk.close(); }
  });
}

test("the talk shortcut cannot fall back to default when the selected input's page is gone", () => {
  const h = harness();
  h.start();
  try {
    h.handle("speech:input", {}, "usb");
    h.press();
    const [, options] = h.started[0];
    assert.deepEqual(options.finishOnRelease, ["control", "option"]);
    assert.throws(() => options.input(), /Microphone page unavailable/);
  } finally { h.talk.close(); }
});
