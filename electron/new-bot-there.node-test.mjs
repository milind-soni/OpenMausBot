import assert from "node:assert/strict";
import test from "node:test";
import { createNewBotThere, installNewBotThere, makesThere, NEW_BOT_CHANNEL, NEW_BOT_THERE_WAIT_MS } from "./new-bot-there.mjs";

const OWN = "http://127.0.0.1:4000";
const MINI = { id: "mini", kind: "remote", name: "Mac mini", origin: "https://mini.example" };
const CLOUD = { id: "cloud", kind: "remote", name: "My Cloud", origin: "https://sam.cloud.example", home: true };

function fixture() {
  const f = { opened: [], sent: [], url: `${OWN}/`, timers: [] };
  // The switch leaves the window on its page while that page still loads (`url` null), unless `f.stays`.
  f.there = createNewBotThere({
    open: async (id) => { f.opened.push(id); if (!f.stays) f.url = null; },
    shown: () => f.url,
    send: (channel) => f.sent.push(channel),
    later: (run, ms) => { const timer = { run, ms, off: false }; f.timers.push(timer); return timer; },
    cancel: (timer) => { if (timer) timer.off = true; },
  });
  return f;
}

test("a server saved by hand and My Cloud may take a new bot this way; This computer and a team's Cloud may not", () => {
  assert.equal(makesThere(MINI, null), true);
  assert.equal(makesThere(CLOUD, null), true);
  assert.equal(makesThere({ id: "c2", kind: "remote", origin: "https://own.example" }, "https://own.example"), true);
  assert.equal(makesThere({ id: "local", kind: "local", name: "This computer" }, null), false);
  assert.equal(makesThere({ id: "t", kind: "remote", origin: "https://team.example", team: { id: "t1" } }, null), false);
  assert.equal(makesThere({ id: "o", kind: "remote", origin: "https://other.example", cloud: { id: "c", role: "owner" } }, null), false);
});

test("the place opens, and its page is told to make the bot once it has loaded there", async () => {
  const f = fixture();
  await f.there.ask(MINI);
  assert.deepEqual(f.opened, ["mini"]);
  f.url = `${OWN}/`;
  f.there.arrived();
  assert.deepEqual(f.sent, [], "this computer's own page is not that place");
  f.url = `${MINI.origin}/`;
  f.there.arrived();
  assert.deepEqual(f.sent, [NEW_BOT_CHANNEL]);
  f.there.arrived();
  assert.deepEqual(f.sent, [NEW_BOT_CHANNEL], "told once");
});

test("the screen My Cloud wakes behind does not end the wait; another place does", async () => {
  const f = fixture();
  await f.there.ask(CLOUD);
  f.there.navigated(`${OWN}/home-screen`, OWN);
  assert.equal(f.there.pending(), CLOUD.origin);
  f.there.navigated(`${MINI.origin}/`, OWN);
  assert.equal(f.there.pending(), null);
  f.url = `${CLOUD.origin}/`;
  f.there.arrived();
  assert.deepEqual(f.sent, []);
});

test("the wait runs out, and a later visit makes nothing", async () => {
  const f = fixture();
  await f.there.ask(MINI);
  assert.equal(f.timers[0].ms, NEW_BOT_THERE_WAIT_MS);
  f.timers[0].run();
  f.url = `${MINI.origin}/`;
  f.there.arrived();
  assert.deepEqual(f.sent, []);
});

test("a switch the window never made ends the wait, so a later visit makes nothing", async () => {
  const f = fixture();
  f.stays = true;
  await f.there.ask(MINI);
  assert.equal(f.there.pending(), null, "still on this computer's page once the switch is over");
  f.url = `${MINI.origin}/`;
  f.there.arrived();
  assert.deepEqual(f.sent, []);
});

test("My Cloud waking, or a page still loading, keeps the wait", async () => {
  for (const url of [`${OWN}/home-screen`, null]) {
    const sent = [];
    const there = createNewBotThere({ open: async () => {}, shown: () => url, send: (channel) => sent.push(channel), waking: (at) => at.endsWith("/home-screen"), later: () => null, cancel: () => {} });
    await there.ask(CLOUD);
    assert.equal(there.pending(), CLOUD.origin);
  }
});

test("a switch that fails ends the wait", async () => {
  const f = fixture();
  const failing = createNewBotThere({ open: async () => { throw new Error("no"); }, shown: () => `${MINI.origin}/`, send: (channel) => f.sent.push(channel), later: () => null, cancel: () => {} });
  await assert.rejects(failing.ask(MINI), /no/);
  failing.arrived();
  assert.deepEqual(f.sent, []);
});

test("the channel opens only a place main saved and allows", async () => {
  const handlers = new Map();
  const asked = [];
  installNewBotThere({ ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, guard: (_channel, handler) => handler,
    saved: () => [{ id: "local", kind: "local", name: "This computer" }, MINI], cloudOrigin: () => null,
    there: { ask: async (entry) => { asked.push(entry.id); return true; } }, t: (key) => key });
  const handler = handlers.get("environments:new-bot-there");
  assert.equal(await handler({}, "mini"), true);
  await assert.rejects(async () => handler({}, "local"), /native.places.noLongerHere/);
  await assert.rejects(async () => handler({}, { id: "mini" }), /native.places.noLongerHere/);
  assert.deepEqual(asked, ["mini"]);
});

test("a saved server the one list makes the bot on in place answers so, and the window stays; one it does not goes there as before", async () => {
  const handlers = new Map();
  const asked = [], checked = [];
  let here = { place: "s2813ad03" };
  installNewBotThere({ ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, guard: (_channel, handler) => handler,
    saved: () => [MINI, CLOUD], cloudOrigin: () => CLOUD.origin,
    there: { ask: async (entry) => { asked.push(entry.id); return true; } }, t: (key) => key,
    inPlace: async (entry) => { checked.push(entry.id); if (here instanceof Error) throw here; return here; } });
  const handler = handlers.get("environments:new-bot-there");
  assert.deepEqual(await handler({}, "mini"), { place: "s2813ad03" });
  assert.deepEqual(asked, []);
  // My Cloud is never one: it makes its own bots on its own page.
  assert.equal(await handler({}, "cloud"), true);
  assert.deepEqual(checked, ["mini"]);
  here = null;
  assert.equal(await handler({}, "mini"), true);
  here = new Error("no session");
  assert.equal(await handler({}, "mini"), true);
  assert.deepEqual(asked, ["cloud", "mini", "mini"]);
});
