// A sleeping Cloud gets nothing from this app's background work: the guard on main's session (cloud-quiet-fetch.mjs), and
// each of the app's own background loops run over hours with the app open and idle, its window seen and hidden. The Cloud
// here is the costly case: the Admin put it to sleep after this app's last read of the session, so the word this app
// holds still says awake. Any request reaching it would wake it (Fly's proxy starts a sleeping machine for any request).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { CONFIRM_FRESH_MS, WAKING_SIGNED_IN_MS, createCloudPowerGate } from "./cloud-power.mjs";
import { createQuietCloudFetch, markedBackground } from "./cloud-quiet-fetch.mjs";
import { createCloudFilesService } from "./cloud-sync.mjs";
import { createHomeWindow } from "./home-window.mjs";
import { ACME, CLOUD as WORLD_CLOUD, TEAM, connected, world } from "./fixtures/home-window-world.mjs";
import { createPlaceInboxWatch } from "./place-inbox-watch.mjs";
import { accountCloudOrigins, createServerStatus } from "./server-status.mjs";

const AT = 1_792_355_000_000;
const CLOUD = "https://omb-t-1.fly.dev";
const OWN = "https://omb-c-a.fly.dev";
const LOCAL = "http://127.0.0.1:8799";
const HOURS = 6 * 3_600_000;
const BACKGROUND = { "x-omb-background": "1" };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const settle = async (turns = 4) => { for (let i = 0; i < turns; i++) await new Promise(resolve => setImmediate(resolve)); };

/**
 * A manual clock and timer queue, shared by everything under test: `set`/`clear` (one-shot), `every` (repeating), and
 * `advance(ms)`, which runs what falls due in steps, letting promises settle between them.
 */
function clock() {
  const c = { now: AT, queue: [] };
  c.set = (work, ms) => { const timer = { work, at: c.now + Math.max(0, ms) }; c.queue.push(timer); return timer; };
  c.every = (work, ms) => { const timer = { work, at: c.now + ms, every: ms }; c.queue.push(timer); return timer; };
  c.clear = timer => { c.queue = c.queue.filter(entry => entry !== timer); };
  c.advance = async (ms, step = 5_000) => {
    const end = c.now + ms;
    while (c.now < end) {
      c.now = Math.min(end, c.now + step);
      for (const timer of c.queue.filter(entry => entry.at <= c.now)) {
        if (timer.every) timer.at += timer.every; else c.clear(timer);
        timer.work();
      }
      await settle();
    }
  };
  return c;
}

/**
 * My Cloud on a plan that sleeps, the Admin's session as this app reads it, and the network. `admin`: what the Admin
 * says now (asleep from the start here); `word`: what this app last read (awake, a while ago). `sent`: every request that
 * reached My Cloud (each would have woken it). `own`: another Cloud of the person's own, asleep too.
 */
function sleepingCloud(c) {
  const s = { word: { state: "awake", since: AT - 600_000, sleeps: true }, admin: { state: "asleep", since: AT - 30_000, sleeps: true },
    verifiedAt: AT - 60_000, reads: 0, sent: [], ownWord: { state: "awake", since: AT - 600_000, sleeps: true }, ownAdmin: { state: "asleep", since: AT - 30_000, sleeps: true } };
  s.read = { verifiedAt: () => s.verifiedAt, refresh: async () => { s.reads++; s.word = s.admin; s.ownWord = s.ownAdmin; s.verifiedAt = c.now; } };
  s.gate = createCloudPowerGate({ power: () => s.word, read: s.read, now: () => c.now, setTimer: c.set, clearTimer: c.clear });
  s.network = async (url, init) => {
    const origin = new URL(String(url)).origin;
    if (origin === CLOUD || origin === OWN) s.sent.push([String(url), markedBackground(url, init)]);
    return json({ count: 4, version: "0.1.200", kind: "session" });
  };
  s.quiet = createQuietCloudFetch({ fetch: s.network, mine: () => CLOUD, gate: s.gate, wordOf: origin => (origin === OWN ? s.ownWord : null), now: () => c.now });
  return s;
}

test("the guard: a background call reaches a sleeping-plan Cloud only on a fresh awake; anything else goes as before", async () => {
  const c = clock();
  const s = sleepingCloud(c);
  const answer = await s.quiet.fetch(`${CLOUD}/api/inbox/count`, { headers: BACKGROUND });
  assert.equal(answer.status, 503);
  assert.equal(answer.headers.get("x-omb-cloud-power"), "asleep");
  assert.deepEqual(s.sent, [], "the Admin's word was read again first, and it says asleep");
  assert.equal(s.reads, 1);
  assert.equal(s.gate.asleep(), true, "My Cloud's gate holds the answer, as for the Cloud's own");
  await s.quiet.fetch(`${CLOUD}/api/inbox/count`, { headers: new Headers(BACKGROUND) });
  await s.quiet.fetch(new Request(`${CLOUD}/api/sync/changes`, { headers: BACKGROUND }));
  assert.equal(s.reads, 1, "asleep and held: nothing more to read");
  assert.equal((await s.quiet.fetch(`${OWN}/api/inbox/count`, { headers: [["X-OMB-Background", "1"]] })).status, 503, "another Cloud of the person's own, by the Clouds list's word");
  assert.deepEqual(s.sent, []);

  // Someone's own request (no background mark) goes, and wakes it: the person asked.
  await s.quiet.fetch(`${CLOUD}/api/auth/session`, { credentials: "include" });
  // Neither a Cloud whose plan doesn't sleep, nor another server, is held back.
  await s.quiet.fetch("https://omb-u-acme.fly.dev/api/inbox/count", { headers: BACKGROUND });
  assert.deepEqual(s.sent, [[`${CLOUD}/api/auth/session`, false]]);

  // Awake again on a fresh word: background calls go, and each answer vouches for the next few seconds without a read.
  s.admin = { state: "awake", since: c.now, sleeps: true };
  s.word = s.admin;
  s.verifiedAt = c.now;
  s.gate.woke();
  c.now += CONFIRM_FRESH_MS - 1;
  assert.equal((await s.quiet.fetch(`${CLOUD}/api/inbox/count`, { headers: BACKGROUND })).status, 200);
  c.now += CONFIRM_FRESH_MS - 1;
  assert.equal((await s.quiet.fetch(`${CLOUD}/api/inbox/count`, { headers: BACKGROUND })).status, 200);
  assert.equal(s.reads, 1, "My Cloud answered a moment ago");
  c.now += CONFIRM_FRESH_MS;
  await s.quiet.fetch(`${CLOUD}/api/inbox/count`, { headers: BACKGROUND });
  assert.equal(s.reads, 2);
  assert.equal(s.sent.length, 4);
});

test("the guard wraps the session once, so every caller of session.fetch goes through it", async () => {
  const c = clock();
  const s = sleepingCloud(c);
  const session = { calls: 0, async fetch(url, init) { this.calls++; return s.network(url, init); } };
  s.quiet.install(session);
  s.quiet.install(session);
  assert.equal((await session.fetch(`${CLOUD}/.well-known/openmausbot/environment`, { headers: BACKGROUND })).status, 503);
  assert.equal(session.calls, 0);
  await session.fetch(`${CLOUD}/api/auth/session`, {});
  assert.equal(session.calls, 1, "bound to the session it wraps");
});

test("rail inbox counts: hours with the app open and idle send a sleeping Cloud nothing, seen or hidden, and its last number stays", async () => {
  for (const seen of [true, false]) {
    const c = clock();
    const s = sleepingCloud(c);
    // Before it slept: a fresh word, and the count it gave then.
    s.word = { state: "awake", since: AT - 600_000, sleeps: true };
    s.verifiedAt = c.now;
    const awake = { ...s.admin };
    s.admin = s.word;
    let shown = true;
    const watch = createPlaceInboxWatch({
      places: () => [{ id: "local", local: true }, { id: "cloud", origin: CLOUD }], activeId: () => "local",
      local: async () => json({ count: 0 }), cloudFetch: s.quiet.fetch, asleep: () => s.gate.asleep(), shown: () => shown, changed: () => {},
      setTimer: c.every,
    });
    watch.waiting("cloud");
    await settle();
    assert.equal(watch.waiting("cloud"), true);
    assert.equal(s.sent.length, 1);
    // The Admin puts it to sleep; this app's word still says awake.
    s.admin = awake;
    s.sent.length = 0;
    shown = seen;
    await c.advance(HOURS);
    assert.deepEqual(s.sent, [], seen ? "window seen" : "window hidden");
    assert.equal(watch.waiting("cloud"), true, "it keeps the last number it gave");
    assert.ok(s.reads <= 2, `the session read once when the word got old, and once when the hold ran out (${s.reads})`);
  }
});

/** The window onto My Cloud (home-window.mjs) over `s`, with a window whose sight and focus the test sets. */
function homeWindow(c, s, { down = false } = {}) {
  const w = { url: "", seen: true, minimized: false, focused: false, wakes: 0, down, went: [] };
  const machine = () => ({ status: "ready", origin: CLOUD, power: s.word });
  const account = {
    state: () => ({ status: "connected", account: { id: "acct-1" }, machine: machine(), verifiedAt: s.verifiedAt }),
    refresh: () => s.read.refresh(), freshen: () => null, failingUntil: () => 0, lastAttemptAt: () => 0,
    power: () => s.word, powerOf: origin => (origin === CLOUD ? s.word : null),
    async wakeHome() { w.wakes++; s.admin = { state: "awake", since: c.now, sleeps: true }; s.word = s.admin; s.verifiedAt = c.now; return "awake"; },
    setWaking: () => {}, pairHome: async () => ({ origin: CLOUD, code: "AAAA-BBBB-CCCC", expiresAt: c.now + 60_000 }),
  };
  const fetchCloud = async (url, init) => {
    if (w.down && s.admin.state !== "asleep") throw new TypeError("fetch failed");
    if (s.admin.state === "asleep") { s.sent.push([String(url), markedBackground(url, init)]); return json({}, 404); }
    return s.network(url, init);
  };
  s.quiet = createQuietCloudFetch({ fetch: fetchCloud, mine: () => CLOUD, gate: s.gate, now: () => c.now });
  const win = { isDestroyed: () => false, isVisible: () => w.seen, isMinimized: () => w.minimized, isFocused: () => w.focused, webContents: { id: 7, getURL: () => w.url, reload: () => {} } };
  w.home = createHomeWindow({
    journal: () => ({ v: 1, phase: "done", cloud: { origin: CLOUD, account: "acct-1", machine: CLOUD }, doneAt: 1 }), frozen: async () => null,
    account: () => account, window: () => win, ensureWindow: () => {}, localOrigin: () => LOCAL, cookieFetch: s.quiet.fetch, power: s.gate,
    go: async (url, origin) => { w.went.push(origin); w.url = url; }, showLocal: () => {}, now: () => c.now, timers: c,
  });
  return w;
}

test("the window's own looks: its version check sends a sleeping My Cloud nothing for hours, seen or hidden", async () => {
  for (const seen of [true, false]) {
    const c = clock();
    const s = sleepingCloud(c);
    s.admin = { state: "awake", since: AT - 600_000, sleeps: true };
    s.word = s.admin;
    s.verifiedAt = c.now;
    const w = homeWindow(c, s);
    w.focused = true;
    await w.home.show();
    await settle();
    assert.equal(w.went.at(-1), CLOUD, "opened while awake");
    // The Admin puts it to sleep a minute later; this app's word still says awake. The person has gone.
    s.admin = { state: "asleep", since: c.now + 60_000, sleeps: true };
    s.sent.length = 0;
    w.focused = false;
    w.seen = seen;
    await c.advance(HOURS);
    assert.deepEqual(s.sent, [], seen ? "window seen" : "window hidden");
    assert.equal(w.wakes, 0);
  }
});

test("the window's screen looking again by itself never wakes a sleeping My Cloud; the person's own action does, through the Admin", async () => {
  for (const sight of ["seen", "minimized", "hidden"]) {
    const c = clock();
    const s = sleepingCloud(c);
    s.admin = { state: "awake", since: AT - 600_000, sleeps: true };
    s.word = s.admin;
    s.verifiedAt = c.now;
    const w = homeWindow(c, s, { down: true });
    w.focused = true;
    await w.home.show();
    await settle();
    assert.equal(w.home.view().screen, "offline", "it didn't answer when opened");
    // The person goes; the screen keeps looking (the first WAKING_SIGNED_IN_MS of looks are still theirs). Then it goes to
    // sleep while the screen says so; this app's word still says awake.
    w.focused = false;
    await c.advance(WAKING_SIGNED_IN_MS);
    s.admin = { state: "asleep", since: c.now, sleeps: true };
    w.seen = sight !== "hidden";
    w.minimized = sight === "minimized";
    await c.advance(HOURS);
    // The page's own looks: it lands, and the network comes back, with nobody at the window.
    await w.home.retry();
    await settle();
    assert.deepEqual(s.sent, [], sight);
    assert.equal(w.wakes, 0, sight);
    if (sight === "seen") assert.equal(w.home.view().screen, "asleep", "it says My Cloud is asleep, with its wake button");
    assert.ok(s.reads <= 2, `the session read at most twice in ${HOURS / 3_600_000} h (${s.reads})`);

    // The person comes back: the window in front wakes it through the Admin and opens it.
    w.seen = true; w.minimized = false; w.focused = true;
    await w.home.retry({ focus: true });
    await settle(8);
    assert.equal(w.wakes, 1, sight);
    assert.equal(w.went.at(-1), CLOUD);
  }
});

test("the wake button on that screen wakes My Cloud at once, whatever the window's focus", async () => {
  const c = clock();
  const s = sleepingCloud(c);
  const w = homeWindow(c, s);
  await w.home.retry();
  await settle();
  assert.equal(w.home.view().screen, "asleep");
  assert.deepEqual(s.sent, []);
  await w.home.retry({ pressed: true });
  await settle(8);
  assert.equal(w.wakes, 1);
  assert.equal(w.went.at(-1), CLOUD);
});

test("Files: hours with the app open and idle send a sleeping My Cloud nothing; the hold ends only on a fresh word", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omb-files-quiet-")));
  mkdirSync(join(dir, "home"), { recursive: true });
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: AT });
  const c = { now: AT, set: (work, ms) => setTimeout(work, ms), clear: timer => clearTimeout(timer) };
  const s = sleepingCloud(c);
  s.gate = createCloudPowerGate({ power: () => s.word, read: s.read, now: () => Date.now() });
  s.read.refresh = async () => { s.reads++; s.word = s.admin; s.verifiedAt = Date.now(); };
  s.quiet = createQuietCloudFetch({ fetch: s.network, mine: () => CLOUD, gate: s.gate, now: () => Date.now() });
  const service = createCloudFilesService({
    settingsFile: join(dir, "user", "settings.json"), stateFile: join(dir, "user", "state.db"),
    documentsDir: join(dir, "home", "Documents"), localDataDir: join(dir, "home", ".openmausbot"), homeDir: join(dir, "home"),
    platform: process.platform, hostname: "Ash-PC", cloudOrigin: () => CLOUD, fetch: s.quiet.fetch, power: s.gate,
    trashItem: async () => {}, markDownloaded: async () => {}, watch: () => () => {}, freeBytes: () => 100 * 1024 ** 3, now: () => Date.now(),
  });
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); }); // its state file closes first: Windows refuses to remove a folder holding an open file
  service.start();
  for (let at = 0; at < HOURS; at += 5_000) {
    t.mock.timers.tick(5_000);
    await settle();
  }
  assert.deepEqual(s.sent, []);
  assert.equal(service.state().phase, "asleep");
  assert.ok(s.reads <= 3, `the session read a few times at most (${s.reads})`);
});

test("saved servers: a Cloud of the person's own saved by hand is never looked at here, its session check least of all", async () => {
  const c = clock();
  const looked = [];
  const state = { status: "connected", machine: { origin: CLOUD }, clouds: [{ origin: OWN }], teams: [{ machine: { origin: "https://omb-u-acme.fly.dev" } }] };
  assert.deepEqual([...accountCloudOrigins(state)], [CLOUD, OWN, "https://omb-u-acme.fly.dev"]);
  assert.equal(accountCloudOrigins({ status: "signed-out" }).size, 0);
  const status = createServerStatus({
    entries: () => [{ id: "mine", origin: CLOUD }, { id: "box", origin: "https://box.example.test" }],
    cloud: origin => accountCloudOrigins(state).has(origin),
    check: async origin => { looked.push(origin); return { kind: "ok", version: "0.1.200", install: null }; },
    appVersion: "0.1.200", setTimeout: c.set, clearTimeout: c.clear, now: () => c.now,
  });
  status.sync();
  await c.advance(HOURS, 30_000);
  assert.ok(looked.length > 300, `the other server is still looked at each minute (${looked.length})`);
  assert.equal(looked.includes(CLOUD), false);
  assert.deepEqual(status.saved().map(entry => entry.id), ["box"]);
  assert.deepEqual(status.list().map(row => row.id), ["box"]);
});

test("Files on a Cloud awake and in use goes on for hours while the Admin doesn't answer: its own answers and open long-poll vouch", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omb-files-quiet-")));
  mkdirSync(join(dir, "home"), { recursive: true });
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: AT });
  const word = { state: "awake", since: AT - 600_000, sleeps: true };
  let reads = 0, changes = 0;
  const read = { verifiedAt: () => AT - 60_000, refresh: async () => { reads++; throw new Error("the Admin is down"); }, failingUntil: () => 0 };
  const gate = createCloudPowerGate({ power: () => word, read, now: () => Date.now() });
  const network = async (url) => {
    const route = new URL(String(url)).pathname;
    if (route === "/api/sync/changes") { changes++; await new Promise(resolve => setTimeout(resolve, 55_000)); return json({ cursor: changes, folderIds: [] }); }
    return json({ folders: [], disk: null });
  };
  const quiet = createQuietCloudFetch({ fetch: network, mine: () => CLOUD, gate, now: () => Date.now() });
  const service = createCloudFilesService({
    settingsFile: join(dir, "user", "settings.json"), stateFile: join(dir, "user", "state.db"),
    documentsDir: join(dir, "home", "Documents"), localDataDir: join(dir, "home", ".openmausbot"), homeDir: join(dir, "home"),
    platform: process.platform, hostname: "Ash-PC", cloudOrigin: () => CLOUD, fetch: quiet.fetch, power: gate,
    trashItem: async () => {}, markDownloaded: async () => {}, watch: () => () => {}, freeBytes: () => 100 * 1024 ** 3, now: () => Date.now(),
  });
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); }); // its state file closes first: Windows refuses to remove a folder holding an open file
  // The Cloud answered a moment ago (the person is using it): Files starts on that proof.
  gate.answered();
  service.start();
  for (let at = 0; at < 2 * 3_600_000; at += 5_000) {
    t.mock.timers.tick(5_000);
    await settle();
  }
  assert.ok(changes > 100, `the long-poll kept going (${changes})`);
  assert.notEqual(service.state().phase, "asleep");
  assert.equal(gate.asleep(), false, "nothing held for an Admin that doesn't answer");
  assert.ok(reads <= 2, `the Admin barely asked (${reads})`);
});

test("opening My Cloud with the Admin slow to answer still opens it: the person's own look isn't held for the Admin", async () => {
  const c = clock();
  const s = sleepingCloud(c);
  s.admin = { state: "awake", since: AT - 600_000, sleeps: true };
  s.word = s.admin;
  s.read.refresh = () => new Promise(() => {});
  const w = homeWindow(c, s);
  w.focused = true;
  await w.home.show();
  await settle(8);
  assert.equal(w.went.at(-1), CLOUD);
  assert.equal(s.reads, 0, "no read of the session in the way");
});

test("a background-marked look a person asked for (`wakes`) goes as it is, and the flag itself is never sent", async () => {
  const c = clock();
  const s = sleepingCloud(c);
  const sent = [];
  const quiet = createQuietCloudFetch({ fetch: async (url, init) => { sent.push(init); return json({}); }, mine: () => CLOUD, gate: s.gate, now: () => c.now });
  assert.equal((await quiet.fetch(`${CLOUD}/api/health`, { headers: BACKGROUND, wakes: true })).status, 200);
  assert.deepEqual(sent, [{ headers: BACKGROUND }]);
  assert.equal(s.reads, 0);
});

/**
 * The window onto My Cloud wired as main wires it: each new word from the Admin (a read of the session, a wake) is published
 * to `changed()` (main.mjs). The Admin's word follows `s.bootAt`: asleep until a wake, "waking" until the Cloud answers, then
 * awake. The Cloud answers nothing before `s.bootAt`. `s.sent`: every request that reached it, with when.
 */
function wiredWindow(c, { focused = true, freshen = () => null } = {}) {
  const s = { word: { state: "asleep", since: AT - 30_000, sleeps: true }, verifiedAt: AT - 60_000, reads: 0, sent: [], bootAt: null, wokeAt: null, bootMs: 0 };
  const adminWord = () => (s.bootAt === null ? s.word : c.now >= s.bootAt ? { state: "awake", since: s.bootAt, sleeps: true } : { state: "waking", since: s.wokeAt, sleeps: true });
  const w = { url: "", focused, wakes: 0, went: [] };
  const publish = () => { void w.home?.changed(); };
  s.read = { verifiedAt: () => s.verifiedAt, refresh: async () => { s.reads++; s.word = adminWord(); s.verifiedAt = c.now; publish(); } };
  s.wake = () => { s.wokeAt = c.now; s.bootAt = c.now + s.bootMs; };
  s.gate = createCloudPowerGate({ power: () => s.word, read: s.read, now: () => c.now, setTimer: c.set, clearTimer: c.clear });
  const account = {
    state: () => ({ status: "connected", account: { id: "acct-1" }, machine: { status: "ready", origin: CLOUD, power: s.word }, verifiedAt: s.verifiedAt }),
    refresh: () => s.read.refresh(), freshen, failingUntil: () => 0, lastAttemptAt: () => 0,
    power: () => s.word, powerOf: origin => (origin === CLOUD ? s.word : null),
    // As the account's own: the Admin's wake (300 ms; `s.wakeFails`: refused), then the session read again, which publishes.
    async wakeHome() { w.wakes++; await new Promise(resolve => c.set(resolve, 300)); if (!s.wakeFails) s.wake(); await s.read.refresh(); return s.wakeFails ? null : s.word.state; },
    setWaking: () => {}, pairHome: async () => ({ origin: CLOUD, code: "AAAA-BBBB-CCCC", expiresAt: c.now + 60_000 }),
  };
  const network = async (url, init) => {
    s.sent.push([new URL(String(url)).pathname, markedBackground(url, init), c.now - AT]);
    if (s.bootAt === null || c.now < s.bootAt) throw new TypeError("fetch failed");
    return json({ kind: "session", version: "0.1.200" });
  };
  const quiet = createQuietCloudFetch({ fetch: network, mine: () => CLOUD, gate: s.gate, now: () => c.now });
  const win = { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, isFocused: () => w.focused, webContents: { id: 7, getURL: () => w.url, reload: () => {} } };
  w.home = createHomeWindow({
    journal: () => ({ v: 1, phase: "done", cloud: { origin: CLOUD, account: "acct-1", machine: CLOUD }, doneAt: 1 }), frozen: async () => null,
    account: () => account, window: () => win, ensureWindow: () => {}, localOrigin: () => LOCAL, cookieFetch: quiet.fetch, power: s.gate,
    go: async (url, origin) => { if (origin === CLOUD) w.went.push([origin, c.now - AT]); w.url = url; }, showLocal: () => {}, now: () => c.now, timers: c,
  });
  /** Runs the clock in half seconds until My Cloud opens (or `ms` pass), reading the session every `readEvery` as the
   * account does while someone is at the window (REFRESH_MS, a little under for its spread). Returns when it opened. */
  w.until = async (ms, readEvery = 55_000) => {
    let lastRead = c.now;
    for (const end = c.now + ms; c.now < end && !w.went.length;) {
      await c.advance(500, 500);
      if (c.now - lastRead >= readEvery) { lastRead = c.now; await s.read.refresh(); await settle(); }
    }
    return w.went.at(-1)?.[1] ?? null;
  };
  return { s, w };
}

test("a person's wake of a Cloud still starting opens it as soon as it answers, across the Admin's new word and the screen's own looks", async () => {
  for (const [said, bootMs, opensBy] of [["awake", 0, 1_000], ["waking", 1_000, 5_000], ["waking", 20_000, 30_000]]) {
    const c = clock();
    const { s, w } = wiredWindow(c, { focused: false });
    await w.home.retry();
    await settle();
    assert.equal(w.home.view().screen, "asleep");
    assert.deepEqual(s.sent, [], "nothing reached it before the person asked");
    // The person presses Wake it now. The Admin answers `said` and publishes it, which restarts the opening (`changed()`).
    s.bootMs = bootMs;
    w.focused = true;
    const pressedAt = c.now - AT;
    void w.home.retry({ pressed: true });
    const opened = await w.until(120_000);
    assert.equal(said, bootMs ? "waking" : "awake");
    assert.equal(w.wakes, 1, `one wake (${said}, ${bootMs} ms)`);
    assert.ok(opened !== null && opened - pressedAt <= opensBy, `opened ${opened === null ? "never" : `after ${(opened - pressedAt) / 1000} s`}, by ${opensBy / 1000} s (${said}, boots in ${bootMs / 1000} s)`);
    assert.ok(opened - pressedAt >= bootMs, "never before it answers");
    assert.ok(s.reads <= 1, `the session isn't read in a loop while it starts (${s.reads})`);
  }
});

test("a screen saying My Cloud sleeps, seen but not in front, opens on the next read of the session once it was woken elsewhere", async () => {
  const c = clock();
  const { s, w } = wiredWindow(c, { focused: false });
  await w.home.retry();
  await settle();
  assert.equal(w.home.view().screen, "asleep");
  // An hour of ordinary reads while it sleeps: nothing reaches it.
  assert.equal(await w.until(3_600_000), null);
  assert.deepEqual(s.sent, []);
  // Its phone wakes it (through the Admin). The window learns of it at the next ordinary read, and opens without waking it again.
  s.wake();
  const wokeAt = c.now - AT;
  const opened = await w.until(120_000);
  assert.ok(opened !== null && opened - wokeAt <= 60_000, `opened within a read (${opened === null ? "never" : (opened - wokeAt) / 1000} s)`);
  assert.equal(w.wakes, 0);
  assert.ok(s.sent.every(([, , at]) => at >= wokeAt), "nothing sent before it woke");
});

test("a wake that fails is asked once per press: the opening that restarts meanwhile waits for it, and the screen then says asleep", async () => {
  const c = clock();
  const { s, w } = wiredWindow(c, { focused: false });
  await w.home.retry();
  await settle();
  s.wakeFails = true;
  w.focused = true;
  void w.home.retry({ pressed: true });
  // The window still has focus: its looks for the next minute are the person's, and none of them asks the Admin again.
  assert.equal(await w.until(60_000), null);
  assert.equal(w.wakes, 1, "one wake request for one press");
  assert.ok(s.reads <= 2, `a read or two of the session, not one per restart (${s.reads})`);
  assert.equal(w.home.view().screen, "asleep");
  // The next press asks again, once.
  s.wakeFails = false;
  s.bootMs = 1_000;
  void w.home.retry({ pressed: true });
  const opened = await w.until(30_000);
  assert.equal(w.wakes, 2);
  assert.ok(opened !== null, "the second press opened it");
});

test("a person's ask lasts while the Admin says My Cloud is still waking, up to 90 s, and the window's own looks never stretch it", async () => {
  // A 40 s start: past the 30 s every ask has, so only the Admin's "waking" keeps the looks the person's.
  {
    const c = clock();
    const { s, w } = wiredWindow(c, { focused: false });
    await w.home.retry();
    await settle();
    s.bootMs = 40_000;
    void w.home.retry({ pressed: true });
    const pressedAt = c.now - AT;
    const opened = await w.until(120_000, 1e9);
    assert.ok(opened !== null && opened - pressedAt >= 40_000 && opened - pressedAt <= 60_000, `opened after ${opened === null ? "never" : (opened - pressedAt) / 1000} s`);
    assert.equal(w.wakes, 1);
  }
  // Still waking after 90 s: the ask is over, and the window's own looks stop reaching it.
  {
    const c = clock();
    const { s, w } = wiredWindow(c, { focused: false });
    await w.home.retry();
    await settle();
    s.bootMs = 10 * 60_000;
    void w.home.retry({ pressed: true });
    assert.equal(await w.until(95_000, 1e9), null);
    const sent = s.sent.length;
    assert.ok(sent > 0, "the person's looks reached it while it started");
    assert.equal(await w.until(5 * 60_000, 1e9), null);
    assert.equal(s.sent.length, sent, "nothing more once the ask ended");
    assert.equal(w.wakes, 1);
  }
});

test("My Cloud's page asks the window whether My Cloud sleeps: a confirmed word, an old awake read again first", async () => {
  const c = clock();
  const { s, w } = wiredWindow(c, { focused: false });
  await w.home.retry();
  await settle();
  assert.equal(await w.home.sleeping(), true);
  // The word says awake, but it is old: read again, and the Admin says asleep.
  const asleep = s.word, read = s.read.refresh;
  s.word = { state: "awake", since: AT - 1, sleeps: true };
  s.verifiedAt = c.now - 60_000;
  s.read.refresh = async () => { s.reads++; s.word = asleep; s.verifiedAt = c.now; };
  const reads = s.reads;
  // The page is answered at most once per 15 s (home-page-power.mjs): each question here comes after that.
  c.now += 15_000;
  s.verifiedAt = c.now - 60_000;
  assert.equal(await w.home.sleeping(), true);
  assert.equal(s.reads, reads + 1);
  assert.deepEqual(s.sent, [], "asking reaches nothing but the Admin");
  // Awake for real.
  s.read.refresh = read;
  s.wake();
  await s.read.refresh();
  c.now += 15_000;
  assert.equal(await w.home.sleeping(), false);
});

test("a press whose session read lands while its wake is still under way shares that wake: one press, one wake", async () => {
  const c = clock();
  let landed;
  const { s, w } = wiredWindow(c, { focused: false, freshen: () => new Promise(resolve => { landed = resolve; }) });
  await w.home.retry();
  await settle();
  s.wakeFails = true;
  w.focused = true;
  void w.home.retry({ pressed: true });
  await settle();
  landed();
  assert.equal(await w.until(60_000), null);
  assert.equal(w.wakes, 1);
});

test("only My Cloud's own page hears that My Cloud sleeps: a team's page on screen is never told so", async () => {
  const w = world({ state: { ...connected(), teams: [ACME] }, remembered: { team: "team-acme", name: "Acme", origin: TEAM } });
  await w.home.show();
  assert.equal(w.home.placeOrigin(), TEAM);
  w.power = { state: "asleep", since: 1 };
  assert.equal(await w.home.sleeping(), false, "the team's Cloud is not My Cloud");
  w.state = connected();
  w.power = null;
  await w.home.changed();
  assert.equal(w.home.placeOrigin(), WORLD_CLOUD);
  w.power = { state: "asleep", since: 2 };
  assert.equal(await w.home.sleeping(), true);
});

test("the home screen's own look as it loads, mid-wake with the window in front, continues that ask: one wake", async () => {
  const c = clock();
  const { s, w } = wiredWindow(c, { focused: false });
  await w.home.retry();
  await settle();
  s.wakeFails = true;
  w.focused = true;
  void w.home.retry({ pressed: true });
  await settle();
  // The window shows this computer's screen while the wake takes long; the screen asks again as it lands, unpressed.
  await c.advance(200, 200);
  void w.home.retry();
  assert.equal(await w.until(60_000), null);
  assert.equal(w.wakes, 1);
});

test("the window coming to the front after a failed wake is a new ask: it asks the Admin once more", async () => {
  const c = clock();
  const { s, w } = wiredWindow(c, { focused: false });
  await w.home.retry();
  await settle();
  s.wakeFails = true;
  w.focused = true;
  void w.home.retry({ pressed: true });
  await w.until(5_000);
  assert.equal(w.wakes, 1);
  assert.equal(w.home.view().screen, "asleep");
  // Within the same 30 s: the screen's own look (unpressed) asks nothing; the window coming to the front asks once more.
  await w.home.retry();
  await settle(8);
  assert.equal(w.wakes, 1);
  s.wakeFails = false;
  s.bootMs = 1_000;
  void w.home.retry({ focus: true });
  assert.ok((await w.until(30_000)) !== null);
  assert.equal(w.wakes, 2);
});

test("after an ask is over, the screen's own looks (as it loads, back online) stay its own: a focused window wakes nothing", async () => {
  const c = clock();
  const { s, w } = wiredWindow(c, { focused: false });
  await w.home.retry();
  await settle();
  s.wakeFails = true;
  w.focused = true;
  void w.home.retry({ pressed: true });
  await w.until(5_000);
  assert.equal(w.wakes, 1);
  await w.until(60_000);
  // Past the ask's 30 s: back online, and the screen looks again, with the window still in front.
  const sent = s.sent.length;
  for (let i = 0; i < 3; i++) { await w.home.retry(); await settle(8); await c.advance(10_000); }
  assert.equal(w.wakes, 1, "no new wake without the person");
  assert.equal(w.home.view().screen, "asleep");
  assert.equal(s.sent.length, sent, "nothing reaches it");
});
