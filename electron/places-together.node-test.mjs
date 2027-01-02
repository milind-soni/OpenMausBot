import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { AVATAR_PICTURE_MAX_BYTES, botRow, botRows, PREVIEW_MAX, previewOf, CLOUD_EVERY_MS, createPlacesTogether, FRESH_MS, installPlacesTogether, LOOK_EVERY_MS, OPEN_WAIT_MS, makesNewBots, NEW_BOT_ACK_MS, NEW_BOT_WAIT_MS, otherHome, readyAis } from "./places-together.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLOUD = "https://mine.cloud.test";
const answer = (status, body, headers = {}) => ({ ok: status < 400, status, headers: { get: (name) => headers[name] ?? null }, json: async () => body, body: { cancel: async () => {} } });
const bot = (id, name, over = {}) => ({ id, threadId: `t-${id}`, name, title: "", color: "blue", mascotBody: "classic", ...over });
const ai = (displayName, snapshot = {}) => ({ instanceId: displayName.toLowerCase(), driverKind: "claude", displayName, snapshot: { state: "available", ...snapshot } });
const settle = () => new Promise((done) => setImmediate(done));

function setup(over = {}) {
  const f = {
    saved: "saved" in over ? over.saved : { v: 1, on: true }, asked: [], sent: [], opened: [], changes: 0, tick: null, cleared: 0, clock: 1_000,
    cloud: { origin: CLOUD, account: "acct-a", asleep: false }, computer: true, shown: "computer", focused: true, napped: 0, checks: 0, admin: true, timeouts: [], opening: new Promise(() => {}),
    bots: { computer: [bot("scout", "Scout")], cloud: [bot("scout", "Scout"), bot("nova", "Nova", { unread: true })] },
    reply: { computer: null, cloud: null },
    instances: { computer: [ai("Claude"), ai("Codex")], cloud: [ai("Claude"), ai("Included AI")] }, makes: { computer: true, cloud: true },
  };
  f.together = createPlacesTogether({
    pref: { read: () => f.saved, write: (value) => { f.saved = value; } },
    cloud: () => f.cloud, computer: () => f.computer,
    powerChecked: async () => { f.checks += 1; f.asked.push(["admin"]); return typeof f.admin === "function" ? f.admin() : f.admin; },
    local: async (route, init) => { f.asked.push(["computer", route, init]); return f.reply.computer ?? answer(200, route === "/api/instances" ? { instances: f.instances.computer } : { bots: f.bots.computer, ...(f.makes.computer ? { together: { newBot: true } } : {}) }); },
    cloudFetch: async (url, init) => { f.asked.push(["cloud", url, init]); return typeof f.reply.cloud === "function" ? f.reply.cloud() : f.reply.cloud ?? answer(200, url.endsWith("/api/instances") ? { instances: f.instances.cloud } : { bots: f.bots.cloud, ...(f.makes.cloud ? { together: { newBot: true } } : {}) }); },
    napped: () => { f.napped += 1; },
    shown: () => f.shown, focused: () => f.focused, openPlace: (home) => { f.opened.push(home); return f.opening; },
    send: (channel, value) => { f.sent.push([channel, value]); },
    changed: () => { f.changes += 1; },
    now: () => f.clock,
    setTimer: (run, ms) => { f.tick = { run, ms }; return {}; }, clearTimer: () => { f.cleared += 1; },
    later: (run, ms) => { const timer = { run, ms, cancelled: false }; f.timeouts.push(timer); return timer; }, cancelLater: (timer) => { if (timer) timer.cancelled = true; },
    startQuietMs: 0,
    ...over.deps,
  });
  /** The next read of My Cloud is due: a minute has passed. */
  f.later = () => { f.clock += CLOUD_EVERY_MS; };
  f.cloudAsked = (route = "") => f.asked.filter(([side, url]) => side === "cloud" && url.endsWith(route)).length;
  return f;
}

test("the switch starts off, and off reads nothing, keeps nothing and starts no timer", async () => {
  const f = setup({ saved: null });
  f.together.linkChanged();
  assert.deepEqual(f.together.state("computer"), { v: 1, available: true, on: false, here: "computer", other: null, notice: true, commands: false }, "never chosen: off until its notice is shown");
  await f.together.refresh("cloud");
  assert.equal(f.together.open("computer", "nova"), false);
  f.together.arrived();
  await settle();
  assert.deepEqual([f.asked, f.sent, f.opened, f.tick, f.changes], [[], [], [], null, 0]);
  assert.equal(f.together.on(), false);
});

test("turning the switch on from this computer's page lets My Cloud run commands here, once; already on, off, a never-linked install or My Cloud's page never do", () => {
  let lent = 0;
  const never = setup({ saved: null, deps: { turnedOn: () => { lent += 1; } } });
  never.together.state("computer");
  never.together.linkChanged();
  assert.equal(lent, 0, "a never-linked install is left as it is");
  never.together.set("computer", false);
  assert.equal(lent, 0);
  never.together.set("computer", true);
  assert.equal(lent, 1, "the person's own turn on grants it");
  never.together.set("computer", true);
  assert.equal(lent, 1, "already on: nothing again");
  const linked = setup({ deps: { turnedOn: () => { lent += 1; } } });
  linked.together.state("computer");
  linked.together.set("computer", true);
  assert.equal(lent, 1, "a link already on from before is not changed without the person turning it on");
  linked.together.set("cloud", false);
  linked.together.set("cloud", true);
  assert.equal(lent, 1, "My Cloud's page never grants it");
  const failing = setup({ saved: null, deps: { turnedOn: () => { throw new Error("not signed in"); } } });
  assert.equal(failing.together.set("computer", true).on, true, "the switch still turns on");
});

test("on: this computer's page lists My Cloud's bots, asked as background work with the person's own session", async () => {
  const f = setup();
  assert.equal(f.together.state("computer").other.state, "loading");
  await f.together.refresh("cloud");
  const state = f.together.state("computer");
  assert.deepEqual(state.other, { home: "cloud", state: "ready", bots: [
    { home: "cloud", id: "scout", threadId: "t-scout", name: "Scout", color: "blue", mascotBody: "classic" },
    { home: "cloud", id: "nova", threadId: "t-nova", name: "Nova", color: "blue", mascotBody: "classic", unread: true },
  ], newBot: true });
  assert.deepEqual(f.asked.map(([side]) => side), ["admin", "cloud"], "the Admin is asked whether it sleeps first, then My Cloud, once");
  const [, url, init] = f.asked[1];
  assert.deepEqual([url, init.headers["x-omb-background"], init.credentials, init.redirect], [`${CLOUD}/api/bots?messages=3`, "1", "include", "error"]);
  assert.equal(f.changes, 1);
});

test("a row carries the address the link gives its bot, worked out as it is handed over; with no link the list is as whole and has none", async () => {
  let linked = true;
  const f = setup({ deps: { address: (home, id) => (linked ? `link-0a1b2c3d-${home}-${id}` : null) } });
  await f.together.refresh("cloud");
  assert.deepEqual(f.together.state("computer").other.bots.map((row) => [row.home, row.id, row.address]), [["cloud", "scout", "link-0a1b2c3d-cloud-scout"], ["cloud", "nova", "link-0a1b2c3d-cloud-nova"]]);
  const asked = f.asked.length;
  linked = false;
  const rows = f.together.state("computer").other.bots;
  assert.deepEqual(rows.map((row) => [row.id, "address" in row]), [["scout", false], ["nova", false]], "the link went: the same rows, no address");
  assert.equal(f.asked.length, asked, "an address asks no place anything");
  assert.equal(f.together.open("computer", "nova"), true, "a row opens by its own id, linked or not");
  const told = f.changes;
  f.together.linkChanged();
  assert.equal(f.changes, told + 1, "the page is told to ask again when the link changes");
});

test("an address that cannot be worked out leaves the row as it is", async () => {
  const f = setup({ deps: { address: () => { throw new Error("no"); } } });
  await f.together.refresh("cloud");
  assert.deepEqual(f.together.state("computer").other.bots.map((row) => row.id), ["scout", "nova"]);
});

test("My Cloud's page lists this computer's bots the same way", async () => {
  const f = setup();
  f.shown = "cloud";
  f.together.state("cloud");
  await f.together.refresh("computer");
  assert.deepEqual(f.together.state("cloud").other.bots.map((row) => [row.home, row.id]), [["computer", "scout"]]);
  assert.deepEqual(f.asked.map(([side, route]) => [side, route]), [["computer", "/api/bots?messages=3"]]);
  assert.equal(otherHome("cloud"), "computer");
  assert.equal(otherHome("local"), "cloud");
});

test("two bots with one id, one in each place, stay two: each list keeps its own and a click opens its own place", async () => {
  const f = setup();
  f.bots.computer = [bot("scout", "Scout here")];
  f.bots.cloud = [bot("scout", "Scout there")];
  await Promise.all([f.together.refresh("cloud"), f.together.refresh("computer")]);
  assert.equal(f.together.state("computer").other.bots[0].name, "Scout there");
  assert.equal(f.together.state("cloud").other.bots[0].name, "Scout here");
  assert.equal(f.together.open("computer", "scout"), true);
  await settle();
  assert.deepEqual(f.opened, ["cloud"]);
  f.shown = "cloud";
  f.together.arrived();
  assert.deepEqual(f.sent, [["desktop-notifications:open", { botId: "scout", threadId: "t-scout" }]]);
  assert.equal(f.together.open("cloud", "scout"), true);
  await settle();
  assert.deepEqual(f.opened, ["cloud", "computer"]);
});

test("a bot of this computer, clicked on My Cloud's page, opens in a window of its own and that page stays; with no window to open, the window switches as before", async () => {
  const windows = [];
  let has = true;
  const f = setup({ deps: { openChat: (botId, threadId) => { if (!has) return false; windows.push([botId, threadId]); return true; } } });
  await f.together.refresh("computer");
  assert.equal(f.together.open("cloud", "ghost"), false, "only a bot main listed itself opens");
  assert.equal(f.together.open("cloud", "scout"), true);
  await settle();
  assert.deepEqual([windows, f.opened, f.timeouts.filter((timer) => !timer.cancelled).length], [[["scout", "t-scout"]], [], 0], "a window of its own: no switch, and no click waiting for a page");
  has = false;
  assert.equal(f.together.open("cloud", "scout"), true);
  await settle();
  assert.deepEqual(f.opened, ["computer"], "nothing to open a window: the window switches, as it did before");
  await f.together.refresh("cloud");
  has = true;
  assert.equal(f.together.open("computer", "nova"), true);
  await settle();
  assert.deepEqual([windows.length, f.opened], [1, ["computer", "cloud"]], "a bot of My Cloud on this computer's page opens My Cloud's page as ever");
});

test("a click opens only a bot main listed, and lands once that place's page has loaded", async () => {
  const f = setup();
  await f.together.refresh("cloud");
  assert.equal(f.together.open("computer", "ghost"), false);
  assert.equal(f.together.open("computer", "nova"), true);
  await settle();
  f.shown = null;
  f.together.arrived();
  f.shown = "computer";
  f.together.arrived();
  assert.deepEqual(f.sent, [], "nothing lands while the window still shows the old place or loads");
  f.shown = "cloud";
  f.together.arrived();
  f.together.arrived();
  assert.deepEqual(f.sent, [["desktop-notifications:open", { botId: "nova", threadId: "t-nova" }]]);
});

test("a click that waited too long for its place is dropped", async () => {
  const f = setup();
  await f.together.refresh("cloud");
  f.together.open("computer", "nova");
  f.timeouts.at(-1).run();
  f.shown = "cloud";
  f.together.arrived();
  assert.deepEqual(f.sent, []);
});

test("a sleeping Cloud is never asked; its bots stay listed and a click wakes it by opening it", async () => {
  const f = setup();
  await f.together.refresh("cloud");
  f.cloud = { ...f.cloud, asleep: true };
  f.asked.length = 0;
  f.later();
  await f.together.refresh("cloud");
  assert.equal(f.asked.length, 0);
  let other = f.together.state("computer").other;
  assert.deepEqual([other.state, other.bots.length], ["asleep", 2]);
  assert.equal(f.together.open("computer", "nova"), true);
  await settle();
  other = f.together.state("computer").other;
  assert.deepEqual([other.state, other.bots.length, f.opened], ["waking", 2, ["cloud"]]);
  assert.equal(f.cloudAsked(), 0, "main's own switch wakes it, as opening My Cloud always does");
});

test("a Cloud that answers it is going to sleep is held like a sleeping one", async () => {
  const f = setup();
  await f.together.refresh("cloud");
  f.reply.cloud = answer(503, { error: "asleep" }, { "x-omb-cloud-power": "asleep" });
  f.later();
  await f.together.refresh("cloud");
  assert.equal(f.napped, 1);
  assert.deepEqual([f.together.state("computer").other.state, f.together.state("computer").other.bots.length], ["asleep", 2]);
});

test("a place that can't be reached keeps its last list, and nothing is thrown at the page", async () => {
  const f = setup();
  await f.together.refresh("cloud");
  f.reply.cloud = answer(502, {});
  f.later();
  await f.together.refresh("cloud");
  assert.deepEqual([f.together.state("computer").other.state, f.together.state("computer").other.bots.length], ["offline", 2]);
  const g = setup({ deps: { cloudFetch: async () => { throw new Error("offline"); } } });
  await g.together.refresh("cloud");
  assert.deepEqual(g.together.state("computer").other, { home: "cloud", state: "offline", bots: [] });
});

test("this computer's bots are read again on the timer while the window shows one of the two places and is in use", async () => {
  const f = setup();
  f.shown = "cloud";
  f.together.state("cloud");
  await settle();
  assert.equal(f.tick.ms, LOOK_EVERY_MS);
  f.asked.length = 0;
  f.clock += LOOK_EVERY_MS;
  f.shown = null;
  f.tick.run();
  f.shown = "cloud";
  f.focused = false;
  f.tick.run();
  await settle();
  assert.equal(f.asked.length, 0);
  f.focused = true;
  f.tick.run();
  await settle();
  assert.deepEqual(f.asked.map(([side]) => side), ["computer"]);
  f.clock += FRESH_MS - 1;
  f.together.state("cloud");
  await settle();
  assert.equal(f.asked.length, 1, "a page that asks again at once gets the list just read");
});

test("My Cloud is asked at most once a minute however often a page or the timer asks", async () => {
  const f = setup();
  f.together.state("computer");
  await settle();
  assert.equal(f.cloudAsked(), 1);
  for (let i = 0; i < 5; i += 1) { f.clock += 9_000; f.together.state("computer"); f.tick.run(); await settle(); }
  assert.equal(f.cloudAsked(), 1);
  assert.equal(f.checks, 1, "nor is the Admin asked more often for it");
  f.clock += CLOUD_EVERY_MS;
  f.tick.run();
  await settle();
  assert.equal(f.cloudAsked(), 2);
});

test("My Cloud is never asked while the person is not using the window: behind other apps, or with the screen locked", async () => {
  const f = setup();
  f.focused = false;
  f.together.state("computer");
  f.tick.run();
  f.later();
  await f.together.refresh("cloud");
  await settle();
  assert.deepEqual(f.asked, []);
  assert.equal(f.together.state("computer").other.state, "loading");
  f.focused = true;
  f.together.state("computer");
  await settle();
  assert.equal(f.cloudAsked(), 1, "back in front, it is read at once");
});

test("My Cloud is asked only right after the Admin said it is awake: a Cloud that fell asleep since the last word is left asleep", async () => {
  const f = setup();
  await f.together.refresh("cloud");
  f.asked.length = 0;
  f.later();
  f.admin = () => { f.cloud = { ...f.cloud, asleep: true }; return true; };
  await f.together.refresh("cloud");
  assert.deepEqual(f.asked, [["admin"]], "the Admin's fresh word stopped the read");
  assert.deepEqual([f.together.state("computer").other.state, f.together.state("computer").other.bots.length], ["asleep", 2]);
});

test("when the Admin can't say whether My Cloud sleeps, My Cloud is not asked", async () => {
  const f = setup();
  f.admin = false;
  await f.together.refresh("cloud");
  assert.equal(f.cloudAsked(), 0);
  assert.equal(f.together.state("computer").other.state, "offline");
  const g = setup({ deps: { powerChecked: async () => { throw new Error("offline"); } } });
  await g.together.refresh("cloud");
  assert.equal(g.cloudAsked(), 0);
});

test("another account's Cloud never shows the last account's bots: asleep, it lists none and opens none", async () => {
  const f = setup();
  await f.together.refresh("cloud");
  assert.equal(f.together.state("computer").other.bots.length, 2);
  f.cloud = { origin: "https://other.cloud.test", account: "acct-b", asleep: true };
  f.together.scopeChanged();
  const other = f.together.state("computer").other;
  assert.deepEqual([other.state, other.bots], ["asleep", []]);
  assert.equal(f.together.open("computer", "nova"), false);
  await settle();
  assert.deepEqual(f.opened, []);
});

test("the same holds without being told: the same address under another account, and a sign-out, drop the list on the next ask", async () => {
  const f = setup();
  await f.together.refresh("cloud");
  f.cloud = { origin: CLOUD, account: "acct-b", asleep: true };
  assert.equal(f.together.open("computer", "nova"), false);
  assert.deepEqual(f.together.state("computer").other.bots, []);
  const g = setup();
  await g.together.refresh("cloud");
  g.together.open("computer", "nova");
  g.cloud = { origin: null, account: null, asleep: false };
  g.together.scopeChanged();
  assert.deepEqual(g.together.state("computer"), { v: 1, available: false, on: true, here: "computer", other: null });
  g.cloud = { origin: CLOUD, account: "acct-a", asleep: true };
  assert.deepEqual(g.together.state("computer").other.bots, [], "signed in again, nothing from before comes back");
  g.shown = "cloud";
  g.together.arrived();
  assert.deepEqual(g.sent, [], "the click from before the sign-out opens nothing");
});

test("a read still under way when the account changes is thrown away", async () => {
  let release;
  const f = setup();
  f.reply.cloud = () => new Promise((done) => { release = () => done(answer(200, { bots: [bot("old", "Old account's bot")] })); });
  const reading = f.together.refresh("cloud");
  await settle();
  f.cloud = { origin: "https://other.cloud.test", account: "acct-b", asleep: false };
  f.together.scopeChanged();
  release();
  await reading;
  f.reply.cloud = () => new Promise(() => {});
  assert.deepEqual(f.together.state("computer").other.bots, []);
  assert.equal(f.together.open("computer", "old"), false);
});

test("a Cloud this window is not signed in to says so once, lists nothing, and is not asked again until it has been opened", async () => {
  const f = setup();
  await f.together.refresh("cloud");
  f.reply.cloud = answer(401, { error: "unauthorized" });
  f.later();
  await f.together.refresh("cloud");
  assert.deepEqual(f.together.state("computer").other, { home: "cloud", state: "signin", bots: [] });
  const asked = f.cloudAsked();
  for (let i = 0; i < 3; i += 1) { f.later(); f.tick.run(); f.together.state("computer"); await settle(); }
  assert.equal(f.cloudAsked(), asked);
  f.reply.cloud = null;
  f.shown = "cloud";
  f.together.arrived();
  f.shown = "computer";
  await f.together.refresh("cloud");
  assert.equal(f.together.state("computer").other.state, "ready");
});

test("a wake that never comes stops saying it is waking: the wait ends on its own, and when the switch ends on the page it left", async () => {
  const f = setup();
  await f.together.refresh("cloud");
  f.cloud = { ...f.cloud, asleep: true };
  f.together.open("computer", "nova");
  assert.equal(f.together.state("computer").other.state, "waking");
  assert.equal(f.timeouts.at(-1).ms, OPEN_WAIT_MS);
  f.timeouts.at(-1).run();
  assert.equal(f.together.state("computer").other.state, "asleep");
  f.shown = "cloud";
  f.together.arrived();
  assert.deepEqual(f.sent, []);

  const g = setup();
  await g.together.refresh("cloud");
  g.cloud = { ...g.cloud, asleep: true };
  g.opening = Promise.resolve();
  g.together.open("computer", "nova");
  await settle();
  assert.equal(g.together.state("computer").other.state, "asleep", "main's switch ended and the window still shows this computer");
  assert.equal(g.timeouts.at(-1).cancelled, true);
});

test("going back to the page the click left ends the wait, so My Cloud opened later by another route opens as it is", async () => {
  const f = setup();
  await f.together.refresh("cloud");
  f.shown = null;
  f.together.open("computer", "nova");
  await settle();
  f.together.navigated(null);
  assert.equal(f.timeouts.at(-1).cancelled, false, "another screen on the way, such as the one shown while it wakes, changes nothing");
  f.together.navigated("computer");
  assert.equal(f.timeouts.at(-1).cancelled, true);
  f.shown = "cloud";
  f.together.navigated("cloud");
  f.together.arrived();
  assert.deepEqual(f.sent, []);
});

test("turning it off forgets every list and stops the timer; the choice is kept", async () => {
  const f = setup();
  f.together.state("computer");
  await f.together.refresh("cloud");
  f.together.open("computer", "nova");
  const off = f.together.set("computer", false);
  assert.deepEqual([off.on, off.other, f.saved, f.cleared], [false, null, { v: 1, on: false, choices: { "acct-a": false } }, 1]);
  f.shown = "cloud";
  f.together.arrived();
  assert.deepEqual(f.sent, []);
  assert.equal(f.together.open("computer", "nova"), false);
  const on = f.together.set("computer", true);
  assert.deepEqual([on.on, on.other.bots, f.saved], [true, [], { v: 1, on: true, choices: { "acct-a": true } }]);
});

test("a choice is the account's own: another account signed in on this computer has not chosen, and a file from before choices counts for everyone until the first choice", () => {
  const f = setup({ saved: { v: 1, on: true } });
  assert.equal(f.together.chosen(), true, "a file from before per-account choices: its one choice stands");
  f.together.set("computer", false);
  assert.deepEqual(f.saved, { v: 1, on: false, choices: { "acct-a": false } }, "`on` stays written, the last choice, for an older app");
  f.cloud = { ...f.cloud, account: "acct-b" };
  assert.equal(f.together.chosen(), null, "acct-b never chose: the default and its notice are theirs to see");
  assert.equal(f.together.state("computer").notice, true);
  f.together.set("computer", true);
  f.cloud = { ...f.cloud, account: "acct-a" };
  assert.equal(f.together.chosen(), false, "acct-a's off is kept");
  assert.equal(f.together.on(), false);
});

test("without a My Cloud, or once this computer's bots moved away, there is nothing to join", async () => {
  const f = setup();
  f.cloud = { origin: null, account: null, asleep: false };
  assert.deepEqual(f.together.state("computer"), { v: 1, available: false, on: true, here: "computer", other: null });
  f.cloud = { origin: CLOUD, account: "acct-a", asleep: false };
  f.computer = false;
  assert.equal(f.together.state("cloud").available, false);
  assert.equal(f.together.on(), false);
  await f.together.refresh("cloud");
  assert.equal(f.asked.length, 0);
});

test("a row is a name, a look and a state: no whole message, and no row for an archived bot or a move's pointer", () => {
  const full = bot("scout", " Scout ", { title: "Research", messages: [{ text: "secret" }], soul: "secret", modelSelection: { instanceId: "x" }, chiefOfStaff: true,
    tasks: [{ threadId: "t1", unread: true }, { threadId: "t2", activity: "waiting-on-you" }, { threadId: "t3", busy: true, routineRunId: "r" }] });
  assert.deepEqual(botRow(full, "cloud"), { home: "cloud", id: "scout", threadId: "t-scout", name: "Scout", title: "Research", color: "blue", mascotBody: "classic", chief: true, waiting: true, unread: true });
  assert.deepEqual(botRow(bot("w", "Worker", { busy: true }), "computer").working, true);
  assert.equal(botRow(bot("a", "Archived", { hidden: true }), "cloud"), null);
  assert.equal(botRow(bot("h", "Hidden from the sidebar", { sidebarHidden: true }), "cloud"), null);
  assert.equal(botRow(bot("m", "Moved", { hidden: true, movedTo: { state: "moved" } }), "computer"), null);
  assert.equal(botRow(bot("bad id", "X"), "cloud"), null);
  assert.equal(botRow(bot("x", "X", { color: "url(javascript:1)<" }), "cloud").color, undefined);
  assert.deepEqual(botRows({ bots: "no" }, "cloud"), []);
  assert.deepEqual(botRows(null, "cloud"), []);
});

test("a row carries the start of its bot's newest line while that is words said, and nothing of a step, card, file or another bot's note", () => {
  const said = (message) => botRow(bot("scout", "Scout", { messages: [{ id: "m1", role: "bot", kind: "text", text: "old" }, { id: "m2", ...message }] }), "cloud").preview;
  assert.equal(said({ role: "bot", kind: "text", text: "  Filed the **March** invoices.\n" }), "Filed the **March** invoices.");
  assert.equal(said({ role: "user", kind: "text", text: "Can you file them?" }), "Can you file them?");
  assert.equal(said({ role: "bot", kind: "text", text: "x".repeat(PREVIEW_MAX + 50) }).length, PREVIEW_MAX);
  const afterWork = botRow(bot("w", "Worker", { messages: [{ role: "user", kind: "text", text: "Run it" }, { role: "bot", kind: "text", text: "Done: all green." },
    { role: "bot", kind: "activity", tool: { name: "bash", output: "secret" } }, { role: "bot", kind: "digest", text: "[digest] · tools: Bash" }] }), "cloud");
  assert.equal(afterWork.preview, "Done: all green.", "a turn's steps and summary are looked past, as the sidebar's own preview does");
  for (const message of [
    { role: "bot", kind: "options", text: "Pick one", card: { title: "Pick" } },
    { role: "bot", kind: "screen", text: "screenshot" },
    { role: "user", kind: "text", text: "a photo", attachments: [{ kind: "image", path: "/api/attachments/x", mime: "image/png" }] },
    { role: "user", kind: "text", text: "[From @Scout (bot) · message · a1] please check" },
    { role: "user", kind: "text", text: "asked", peerAsk: { name: "Scout" } },
    { role: "bot", kind: "text", text: "Set up a key", setupSuggestion: { kind: "helperKey" } },
    { role: "bot", kind: "text", text: "   " },
    { role: "system", kind: "text", text: "internal" },
  ]) assert.equal(said(message), undefined, JSON.stringify(message));
  assert.equal(previewOf(bot("none", "None")), null);
  assert.equal("preview" in botRow(bot("none", "None", { messages: [] }), "cloud"), false);
});

test("a row carries the title of the conversation its bot has open there, and only that one", () => {
  const row = botRow(bot("scout", "Scout", { title: "Research", tasks: [{ threadId: "t-other", title: "Not this one" }, { threadId: "t-scout", title: " Leeds trip " }] }), "cloud");
  assert.equal(row.chat, "Leeds trip");
  assert.equal("chat" in botRow(bot("none", "None", { tasks: [{ threadId: "t-other", title: "Elsewhere" }] }), "cloud"), false);
});

test("a row carries when its conversations last moved there: their own times, never a word of them and never a routine run's", () => {
  const row = botRow(bot("scout", "Scout", { tasks: [{ threadId: "t1", updatedAt: 3_000 }, { threadId: "t2", updatedAt: 9_000 }, { threadId: "t3", updatedAt: 99_000, routineRunId: "r" },
    { threadId: "t4", updatedAt: 50_000, archivedAt: 1 }, { threadId: "t5", updatedAt: "soon" }] }), "cloud");
  assert.equal(row.lastAt, 9_000);
  assert.equal("lastAt" in botRow(bot("new", "New", { tasks: [] }), "cloud"), false);
  assert.equal("lastAt" in botRow(bot("odd", "Odd", { tasks: [{ threadId: "t1", updatedAt: -5 }] }), "cloud"), false);
});

test("only this computer's page and My Cloud's own page are answered", async () => {
  const handlers = new Map();
  const f = setup();
  installPlacesTogether({ ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, asking: (event) => event.page, together: f.together });
  assert.deepEqual([...handlers.keys()], ["places-together:state", "places-together:set", "places-together:place", "places-together:open", "places-together:place-on-rail", "places-together:cloud-awake", "places-together:open-in-place", "places-together:arrange", "places-together:new-bot-choice", "places-together:new-bot", "places-together:new-bot-heard",
    "places-together:notice-shown", "places-together:notice-done", "places-together:commands", "places-together:commands-between", "places-together:set-commands-between", "places-together:rail-set"]);
  for (const [channel, handler] of handlers) assert.throws(() => handler({ page: null }, "nova"), channel === "places-together:rail-set" ? /Only the window's rail/ : /Only this computer's page and My Cloud's page/);
  assert.equal(handlers.get("places-together:state")({ page: "local" }).here, "computer");
  assert.equal(handlers.get("places-together:state")({ page: "cloud" }).here, "cloud");
  assert.equal(handlers.get("places-together:set")({ page: "local" }, "yes").on, false, "only true turns it on");
  assert.throws(() => handlers.get("places-together:set")({ page: "cloud" }, true), /from this computer's page/);
  assert.equal(f.saved.on, false, "My Cloud's page cannot start the joining");
  assert.equal(handlers.get("places-together:set")({ page: "local" }, true).on, true);
  assert.equal(handlers.get("places-together:set")({ page: "cloud" }, false).on, false, "either page may turn it off");
});

test("main wires it to the one rule for this app's own pages, and the preload offers it to those pages only through main", () => {
  const main = readFileSync(join(HERE, "main.mjs"), "utf8");
  assert.match(main, /installPlacesTogether\(\{ ipcMain, asking: cloudPageAsking, /);
  assert.match(main, /desktopNotifications\.arrived\(\); placesTogether\.arrived\(\);/);
  assert.match(main, /try \{ placesTogether\.scopeChanged\(\); \} catch \{\}/, "an account change or sign-out drops the lists at once");
  assert.match(main, /placesTogether\.navigated\(homeOfUrl\(url\)\)/);
  assert.match(main, /const cloudAwakeNow = async \(\) => \{ const account = cloudAccount; if \(!account\) return false; if \(Date\.now\(\) - \(account\.state\(\)\.verifiedAt \?\? 0\) >= 5_000\) await account\.refresh\(\); return Date\.now\(\) - \(account\.state\(\)\.verifiedAt \?\? 0\) < 5_000; \};/);
  assert.match(main, /awakeNow: async \(\) => \(await cloudAwakeNow\(\)\) && !cloudPower\.asleep\(\)/, "the Bots in two places card reads My Cloud only on a fresh awake");
  assert.match(main, /powerChecked: cloudAwakeNow, computer:/, "the list asks the Admin just before each read of My Cloud");
  assert.match(main, /commands: \{ on: \(\) => sharingController\(\)\.terminalOn\(\), set: on => \(on \? lendingDialogs\.lendTerminal\(true, \(\) => sharingController\(\)\.lendTerminal\(true\)\) : sharingController\(\)\.lendTerminal\(false\)\) \}/,
    "the notice's commands switch reads lending itself and asks the icon menu's own question before turning it on");
  assert.match(main, /linkCommandsFact\.observe\(summary\); try \{ placesTogether\.commandsChanged\(summary\.terminal === true\); \} catch \{\} \}/, "and stays live while the notice is up");
  assert.match(main, /chosen: \(\) => placesTogether\.chosen\(\), powerChecked: cloudAwakeNow, napped: \(\) => cloudPower\.hold\(\), proved: \(\) => cloudPower\.woke\(\), quietMs: START_QUIET_MS,/, "so does the link's first pairing on by default");
  assert.match(main, /computer: \(\) => togetherComputer\(\{ cloudHome: Boolean\(homeWindow\.cloudOrigin\(\)\), ownHome: Boolean\(ownHome\?\.origin\(\)\), frozen: cleanWorkspace\.marker\(\)\.frozen, profile: cleanWorkspace\.profile\(\), running: runningDataDir \}\)/, "the freeze marker counts before the home window knows My Cloud is home");
  assert.match(main, /focused: \(\) => powerMonitor\.getSystemIdleState\(60\) !== "locked" && Boolean\(mainWindow && !mainWindow\.isDestroyed\(\) && mainWindow\.isFocused\(\)\)/);
  assert.equal(main.match(/places-together:/g).length, 1, "main sends only that the list changed, never the list");
  const preload = readFileSync(join(HERE, "preload.cjs"), "utf8");
  assert.match(preload.match(/const REMOTE_SAFE = new Set\(\[([^\]]*)\]\)/)[1], /"placesTogether"/);
  const bridge = preload.slice(preload.indexOf("  placesTogether: "), preload.indexOf("  twoPlaces: {"));
  assert.deepEqual(bridge.match(/"places-together:[a-z-]+"/g), ['"places-together:state"', '"places-together:set"', '"places-together:open"', '"places-together:place-on-rail"', '"places-together:place"', '"places-together:cloud-awake"', '"places-together:open-in-place"', '"places-together:arrange"', '"places-together:changed"',
    '"places-together:notice-shown"', '"places-together:notice-done"', '"places-together:commands"', '"places-together:commands-between"', '"places-together:set-commands-between"', '"places-together:new-bot-choice"', '"places-together:new-bot"']);
});

test("the ＋'s other place: that place opens and is told to make the bot itself, once its page has loaded", async () => {
  const f = setup();
  assert.equal(f.together.newBot("computer"), true);
  await settle();
  assert.deepEqual([f.opened, f.sent], [["cloud"], []]);
  assert.deepEqual(f.asked, [], "main never makes the bot, nor asks either place for anything");
  assert.equal(f.timeouts.at(-1).ms, NEW_BOT_WAIT_MS);
  f.shown = "cloud";
  f.together.arrived();
  assert.deepEqual(f.sent, [["places-together:new-bot", null]]);
  f.sent.length = 0;
  assert.equal(f.together.newBot("cloud"), true);
  await settle();
  f.shown = "computer";
  f.together.arrived();
  assert.deepEqual([f.opened, f.sent], [["cloud", "computer"], [["places-together:new-bot", null]]]);
  const off = setup({ saved: { v: 1, on: false } });
  assert.equal(off.together.newBot("computer"), false);
  assert.equal(await off.together.newBotChoice("computer"), null);
  await settle();
  assert.deepEqual([off.opened, off.asked], [[], []]);
});

test("a new bot is made only as the direct result of the click: a detour to any other place ends it", async () => {
  for (const detour of ["other", "computer"]) {
    const f = setup();
    f.cloud = { ...f.cloud, asleep: true };
    f.together.newBot("computer");
    f.together.navigated("waking");
    assert.equal(f.timeouts.at(-1).cancelled, false, "the screen shown while My Cloud wakes is on the way");
    f.together.navigated(detour);
    assert.equal(f.timeouts.at(-1).cancelled, true);
    f.shown = "cloud";
    f.together.navigated("cloud");
    f.together.arrived();
    assert.deepEqual(f.sent, [], `after ${detour}, My Cloud opened later makes no bot`);
  }
});

test("a new bot asked for is forgotten when main's switch fails, when it ends on another page, and after the time a wake takes", async () => {
  const failed = setup();
  failed.opening = Promise.reject(new Error("could not open"));
  failed.together.newBot("computer");
  await settle();
  failed.shown = "cloud";
  failed.together.arrived();
  assert.deepEqual(failed.sent, []);

  const elsewhere = setup();
  elsewhere.opening = Promise.resolve();
  elsewhere.shown = "other";
  elsewhere.together.newBot("computer");
  await settle();
  elsewhere.shown = "cloud";
  elsewhere.together.arrived();
  assert.deepEqual(elsewhere.sent, []);

  const waking = setup();
  waking.opening = Promise.resolve();
  waking.shown = "waking";
  waking.together.newBot("computer");
  await settle();
  assert.equal(waking.timeouts.at(-1).cancelled, false, "the waking screen keeps the click");
  waking.timeouts.at(-1).run();
  waking.shown = "cloud";
  waking.together.arrived();
  assert.deepEqual(waking.sent, [], "a wake that took longer than a wake takes makes no bot");
});

test("a page that does not say it heard is told to forget the new bot; one that heard is left alone", async () => {
  const f = setup();
  f.together.newBot("computer");
  f.shown = "cloud";
  f.together.arrived();
  const wait = f.timeouts.at(-1);
  assert.equal(wait.ms, NEW_BOT_ACK_MS);
  wait.run();
  assert.deepEqual(f.sent, [["places-together:new-bot", null], ["places-together:new-bot-cancel", null]]);

  const g = setup();
  g.together.newBot("computer");
  g.shown = "cloud";
  g.together.arrived();
  g.together.newBotHeard();
  assert.equal(g.timeouts.at(-1).cancelled, true);
  assert.deepEqual(g.sent, [["places-together:new-bot", null]]);
});

test("a place whose page would not hear it is never asked to make a bot: its list says so, and main refuses", async () => {
  const f = setup();
  f.makes.cloud = false;
  await f.together.refresh("cloud");
  assert.equal(f.together.state("computer").other.newBot, false);
  assert.equal(f.together.newBot("computer"), false);
  await settle();
  assert.deepEqual(f.opened, []);
  f.makes.cloud = true;
  f.later();
  await f.together.refresh("cloud");
  assert.equal(f.together.state("computer").other.newBot, true);
  assert.equal(f.together.newBot("computer"), true);
  assert.equal(makesNewBots({ bots: [] }), false);
  assert.equal(makesNewBots({ together: { newBot: "yes" } }), false);
});

test("a later click replaces the one still waiting: a new bot asked for, then a bot opened, opens only the bot", async () => {
  const f = setup();
  await f.together.refresh("cloud");
  f.together.newBot("computer");
  f.together.open("computer", "nova");
  f.shown = "cloud";
  f.together.arrived();
  assert.deepEqual(f.sent, [["desktop-notifications:open", { botId: "nova", threadId: "t-nova" }]]);
});

test("the ＋ learns which AIs are ready in the other place with the list's own read: once a minute however often it opens", async () => {
  const f = setup();
  const first = await f.together.newBotChoice("computer");
  assert.deepEqual(first, { home: "cloud", state: "ready", ais: [{ name: "Claude", kind: "claude" }, { name: "Included AI", kind: "claude" }] });
  assert.deepEqual(f.asked.map(([side, url]) => (side === "cloud" ? new URL(url).pathname : side)), ["admin", "/api/bots", "/api/instances"]);
  assert.equal(f.asked.at(-1)[2].headers["x-omb-background"], "1");
  for (let i = 0; i < 5; i += 1) { f.clock += 5_000; assert.deepEqual(await f.together.newBotChoice("computer"), first); }
  assert.deepEqual([f.checks, f.cloudAsked("/api/instances"), f.cloudAsked()], [1, 1, 2], "five more opens ask the Admin and My Cloud nothing");
  f.later();
  f.instances.cloud = [ai("Claude")];
  assert.deepEqual((await f.together.newBotChoice("computer")).ais, [{ name: "Claude", kind: "claude" }]);
  assert.deepEqual([f.checks, f.cloudAsked("/api/instances")], [2, 2]);
});

test("a list that nobody opened the ＋ for never reads the AIs", async () => {
  const f = setup();
  for (let i = 0; i < 3; i += 1) { await f.together.refresh("cloud"); f.later(); }
  assert.equal(f.cloudAsked("/api/instances"), 0);
  f.shown = "cloud";
  await f.together.refresh("computer");
  assert.equal(f.asked.some(([side, route]) => side === "computer" && route === "/api/instances"), false);
  assert.deepEqual((await f.together.newBotChoice("cloud")).ais, [{ name: "Claude", kind: "claude" }, { name: "Codex", kind: "claude" }]);
});

test("the ＋ asks My Cloud under the list's own rules: never asleep, never unfocused, only after the Admin's word, and a refusal is the sign-in state", async () => {
  const asleep = setup();
  asleep.admin = () => { asleep.cloud = { ...asleep.cloud, asleep: true }; return true; };
  assert.deepEqual(await asleep.together.newBotChoice("computer"), { home: "cloud", state: "asleep", ais: null });
  assert.equal(asleep.cloudAsked(), 0);

  const away = setup();
  away.focused = false;
  assert.equal((await away.together.newBotChoice("computer")).ais, null);
  assert.deepEqual(away.asked, []);

  const silent = setup();
  silent.admin = false;
  assert.equal((await silent.together.newBotChoice("computer")).ais, null);
  assert.equal(silent.cloudAsked(), 0);

  const refused = setup();
  let calls = 0;
  refused.reply.cloud = () => ((calls += 1) === 1 ? answer(200, { bots: refused.bots.cloud }) : answer(401, { error: "unauthorized" }));
  assert.deepEqual(await refused.together.newBotChoice("computer"), { home: "cloud", state: "signin", ais: null });
  assert.deepEqual(refused.together.state("computer").other.bots, []);
  refused.later();
  await refused.together.newBotChoice("computer");
  assert.equal(refused.cloudAsked(), 2, "and it is not asked again until My Cloud has been opened");
});

test("an AI counts as ready only when it is installed and signed in, never through free no-login models alone", () => {
  assert.deepEqual(readyAis({ instances: [ai("Claude"), ai("Codex", { authenticated: false }), ai("Gemini", { state: "unavailable" }), ai("OpenCode", { freeFallback: true }),
    { ...ai("Cline"), driverKind: "clineAgent" }, { ...ai("Cline 2", { authenticated: true }), driverKind: "clineAgent" }, { ...ai("Own endpoint", { authenticated: false }), access: "custom" }, ai("Claude")] }),
  [{ name: "Claude", kind: "claude" }, { name: "Cline 2", kind: "clineAgent" }, { name: "Own endpoint", kind: "claude" }]);
  assert.deepEqual(readyAis(null), []);
});

function loadPreload() {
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
  process.argv.push("--omb-company-desktop=1");
  try { require(preload); } finally { process.argv.pop(); if (held) require.cache[electron] = held; else delete require.cache[electron]; delete require.cache[preload]; }
  return { api, channels, invoked };
}

test("the preload holds a new bot asked for before the page has listened, and tells main the page heard", async () => {
  const { api, channels, invoked } = loadPreload();
  channels.get("places-together:new-bot")({});
  assert.deepEqual(invoked, [], "nothing heard it yet");
  let made = 0;
  const stop = api.placesTogether.onNewBot(() => { made += 1; });
  assert.equal(made, 1);
  assert.deepEqual(invoked, [["places-together:new-bot-heard"]]);
  channels.get("places-together:new-bot")({});
  assert.equal(made, 2);
  stop();
  assert.equal(await api.placesTogether.newBot(), true);
  assert.deepEqual(invoked.at(-1), ["places-together:new-bot"]);
});

test("the preload forgets a new bot nobody listened for: when main says so, and by itself after ten seconds", async (t) => {
  const told = loadPreload();
  told.channels.get("places-together:new-bot")({});
  told.channels.get("places-together:new-bot-cancel")({});
  let made = 0;
  told.api.placesTogether.onNewBot(() => { made += 1; });
  assert.equal(made, 0);

  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const late = loadPreload();
  late.channels.get("places-together:new-bot")({});
  t.mock.timers.setTime(1_000_000 + 10_001);
  late.api.placesTogether.onNewBot(() => { made += 1; });
  assert.equal(made, 0, "a page that starts listening later, such as after a sign-in, makes no bot");
  assert.deepEqual(late.invoked, []);
});

test("both directions carry bounded raster avatar pictures and framing without leaking attachment paths", async () => {
  const pngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const bytesResponse = (bytes, status = 200, headers = {}) => ({
    ok: status < 400, status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? String(bytes.byteLength) },
    arrayBuffer: async () => bytes,
    body: { cancel: async () => {} },
  });
  let cloudImgHits = 0;
  let computerImgHits = 0;
  const f = setup({
    deps: {
      local: async (route, init) => {
        f.asked.push(["computer", route, init]);
        if (route === "/api/attachments/local-1.png?side=288") { computerImgHits += 1; return bytesResponse(pngBytes); }
        return answer(200, { bots: f.bots.computer });
      },
      cloudFetch: async (url, init) => {
        f.asked.push(["cloud", url, init]);
        if (url.endsWith("/api/attachments/cloud-1.png?side=288")) { cloudImgHits += 1; return bytesResponse(jpegBytes); }
        if (url.endsWith("/api/attachments/cloud-2.png?side=288")) return bytesResponse(jpegBytes);
        if (url.endsWith("/api/attachments/bad.png?side=288")) return bytesResponse(Buffer.from("<svg/>"));
        if (url.endsWith("/api/attachments/huge.png?side=288")) return bytesResponse(Buffer.alloc(AVATAR_PICTURE_MAX_BYTES + 1, 0xff));
        return answer(200, { bots: f.bots.cloud });
      },
    },
  });
  f.bots.computer = [bot("here", "Here", { avatarUrl: "/api/attachments/local-1.png", avatarCrop: "rounded", avatarZoom: 1.5, avatarFocusX: 0.25, avatarFocusY: 0.75 })];
  f.bots.cloud = [
    bot("there", "There", { avatarUrl: "/api/attachments/cloud-1.png", avatarCrop: "circle", avatarZoom: 5, avatarFocusX: -1, avatarFocusY: 2 }),
    bot("bad", "Bad", { avatarUrl: "/api/attachments/bad.png", avatarCrop: "circle" }),
    bot("huge", "Huge", { avatarUrl: "/api/attachments/huge.png", avatarCrop: "square" }),
    bot("mascot", "Mascot", { avatarUrl: "/api/attachments/cloud-1.png", avatarCrop: "mascot" }),
  ];

  // Cloud bots on this computer's page.
  await f.together.refresh("cloud");
  await settle();
  const cloudRows = f.together.state("computer").other.bots;
  assert.deepEqual(cloudRows[0], {
    home: "cloud", id: "there", threadId: "t-there", name: "There", color: "blue", mascotBody: "classic",
    avatarPicture: `data:image/jpeg;base64,${jpegBytes.toString("base64")}`,
    avatarCrop: "circle", avatarZoom: 3, avatarFocusX: 0, avatarFocusY: 1,
  });
  assert.equal(JSON.stringify(cloudRows).includes("/api/attachments/"), false);
  for (const id of ["bad", "huge", "mascot"]) {
    const row = cloudRows.find((entry) => entry.id === id);
    assert.equal("avatarPicture" in row, false, id);
    assert.equal("avatarCrop" in row, false, id);
  }
  const imgCall = f.asked.find(([side, url]) => side === "cloud" && url.endsWith("/api/attachments/cloud-1.png?side=288"));
  assert.deepEqual([imgCall[2].headers["x-omb-background"], imgCall[2].credentials, imgCall[2].redirect], ["1", "include", "error"]);

  // Cache reuse when avatarUrl is unchanged, even if framing changes.
  f.bots.cloud[0].avatarCrop = "square";
  f.later();
  await f.together.refresh("cloud");
  await settle();
  assert.equal(cloudImgHits, 1);
  assert.equal(f.together.state("computer").other.bots[0].avatarCrop, "square");

  // Re-fetch when avatarUrl changes.
  f.bots.cloud[0].avatarUrl = "/api/attachments/cloud-2.png";
  f.later();
  await f.together.refresh("cloud");
  await settle();
  assert.equal(f.together.state("computer").other.bots[0].avatarPicture, `data:image/jpeg;base64,${jpegBytes.toString("base64")}`);

  // This computer's bots on My Cloud's page.
  await f.together.refresh("computer");
  await settle();
  const localRows = f.together.state("cloud").other.bots;
  assert.deepEqual(localRows[0], {
    home: "computer", id: "here", threadId: "t-here", name: "Here", color: "blue", mascotBody: "classic",
    avatarPicture: `data:image/png;base64,${pngBytes.toString("base64")}`,
    avatarCrop: "rounded", avatarZoom: 1.5, avatarFocusX: 0.25, avatarFocusY: 0.75,
  });
  assert.equal(computerImgHits, 1);
  assert.equal(JSON.stringify(localRows).includes("/api/attachments/"), false);
});

test("My Cloud going to sleep while fetching an avatar keeps the last list and reports asleep", async () => {
  const f = setup({
    deps: {
      cloudFetch: async (url) => (url.includes("/api/attachments/")
        ? answer(503, { error: "asleep" }, { "x-omb-cloud-power": "asleep" })
        : answer(200, { bots: f.bots.cloud })),
    },
  });
  await f.together.refresh("cloud");
  f.bots.cloud = [bot("nova", "Nova", { avatarUrl: "/api/attachments/cloud-1.png", avatarCrop: "circle" })];
  f.later();
  await f.together.refresh("cloud");
  await settle();
  assert.equal(f.napped, 1);
  assert.equal(f.together.state("computer").other.state, "asleep");
  assert.deepEqual(f.together.state("computer").other.bots.map(row => row.id), ["nova"]);
});

test("cloud bot rows publish before slow uncached avatars finish, and scope change stops queued fetches without contacting the new origin", async () => {
  const pngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  const release = [];
  const imgUrls = [];
  const f = setup({
    deps: {
      cloudFetch: async (url) => {
        if (url.includes("/api/attachments/")) {
          imgUrls.push(url);
          await new Promise((done) => release.push(done));
          return { ok: true, status: 200, headers: { get: () => String(pngBytes.byteLength) }, arrayBuffer: async () => pngBytes, body: { cancel: async () => {} } };
        }
        return answer(200, { bots: f.bots.cloud });
      },
    },
  });
  f.bots.cloud = Array.from({ length: 6 }, (_, i) => bot(`c${i}`, `C${i}`, { avatarUrl: `/api/attachments/c${i}.png`, avatarCrop: "circle" }));
  await f.together.refresh("cloud");
  assert.equal(f.together.state("computer").other.state, "ready");
  assert.equal(f.together.state("computer").other.bots.length, 6);
  assert.equal(imgUrls.length, 4);

  // Switch Cloud A -> Cloud B before the first four complete; queued items must never hit Cloud B.
  f.cloud = { origin: "https://other.cloud.test", account: "acct-b", asleep: false };
  f.together.scopeChanged();
  while (release.length) release.shift()();
  await settle();
  await settle();
  assert.equal(imgUrls.length, 4);
  assert.equal(imgUrls.every((url) => url.startsWith(CLOUD)), true);
});

