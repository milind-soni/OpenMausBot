// What bots watch and follow, as a move of everything takes it along (one-home.mjs): there, back, and when My Cloud ends.
import assert from "node:assert/strict";
import test from "node:test";

import { createOneHome, QUIET_MS, switchOn } from "./one-home.mjs";

const CLOUD = "https://omb-t-1.fly.dev", KEY = "app-watch:b1", ROUTE = "/api/app-watch/b1";
const reply = (status, body = {}) => ({ ok: status < 400, status, body });

/** One computer and its My Cloud. `sent`: what the final pass switched off here and brought there; `there`: what My Cloud
 * has on; `cloudSays`, `hereSays`: answers of one side in place of its own. */
function world({ sent = { [KEY]: true }, there = { [KEY]: true } } = {}) {
  let journal = null, keep = null, clock = 1_000_000;
  const w = { events: [], thaws: [], cloud: { ready: true, ended: false }, cloudSays: () => null, hereSays: () => null, brings: () => ({ restored: "restore-1", switches: {} }), frozen: false,
    get journal() { return journal; }, advance(ms) { clock += ms; } };
  const session = async () => ({ close: async () => {}, async call(method, route, body) {
    w.events.push(`there ${method} ${route}`);
    const said = w.cloudSays(method, route, body);
    return said ?? reply(200, method === "GET" ? { record: { enabled: true, seen: ["told there"] } } : { v: 1 });
  } });
  w.make = () => createOneHome({
    journal: { read: () => structuredClone(journal), write: (value) => { journal = structuredClone(value); } },
    keep: { read: () => keep, write: (value) => { keep = value; } },
    cloud: () => ({ origin: CLOUD, account: "acct-1", machine: CLOUD, moves: true, ...w.cloud }),
    send: { move: async () => {}, check: async () => ({ ok: true }), switches: () => sent, bringsHome: () => ({ [KEY]: false, ...sent }), snapshot: () => ({ running: null }) },
    local: {
      freeze: async () => { w.frozen = true; return { frozen: true }; },
      async unfreeze(options) { w.thaws.push(options ?? null); w.events.push("here opens"); w.frozen = false; },
      frozen: async () => w.frozen,
      json: async (route) => (route === "/api/cloud-send/manifest" ? { items: [], conversations: [], automations: [{ key: "routine:r1", on: true }, { key: KEY, on: true }] } : { bots: [] }),
      async call(method, route, body) { if (method === "PATCH") w.events.push(`here ${method} ${route} ${JSON.stringify(body)}`); return w.hereSays(route, body) ?? reply(200); },
    },
    session, keepHome: { stage: async () => ({ staged: true, switches: { "routine:theirs": true, "app-watch:theirs": true, ...there } }), bring: async () => ({ restored: "restore-1", switches: {} }) },
    again: { bring: async () => w.brings() },
    lastInput: () => 0, restart: () => {}, version: "1", now: () => clock, timers: { set: () => 0, clear: () => {} },
  });
  w.home = w.make();
  w.moved = async () => { w.advance(QUIET_MS + 1); await w.home.kick(); assert.equal(journal.phase, "done"); };
  w.reopened = async () => { w.home.close(); w.home = w.make(); await w.home.kick(); };
  w.patched = (side) => w.events.filter((event) => event.startsWith(`${side} PATCH ${ROUTE}`));
  return w;
}

test("what a bot watches is switched on there last, and only when it was brought: an older My Cloud is asked nothing of it", async () => {
  assert.deepEqual(switchOn(KEY), { method: "PATCH", route: ROUTE, body: { enabled: true } });
  const w = world();
  await w.moved();
  assert.equal(w.patched("there").length, 1);
  const older = world({ sent: {} });
  await older.moved();
  assert.deepEqual([older.patched("there"), older.events.includes("there PATCH /api/routines/r1")], [[], true], "though it is on here");
});

test("on the way home it is off there first, read then, and on here with what was read once this computer has everything", async () => {
  // Brought there with nothing on: the bot began to follow something on My Cloud.
  for (const sent of [{ [KEY]: true }, {}]) {
    const w = world({ sent });
    await w.moved();
    w.events.length = 0;
    await w.home.keep(true);
    assert.deepEqual(w.events, ["there POST /api/cloud-send/automations-off", `there GET /api/cloud-send/kind?key=${encodeURIComponent(KEY)}`, "here opens"]);
    assert.deepEqual([w.journal.phase, w.journal.switchBack], ["back", { [KEY]: true }], "what another computer brought stays on there");
    await w.reopened();
    assert.deepEqual(w.patched("here"), [`here PATCH ${ROUTE} ${JSON.stringify({ enabled: true, record: { enabled: true, seen: ["told there"] } })}`]);
    assert.deepEqual([w.journal.watched, w.journal.switchBack], [undefined, undefined]);
  }
});

test("a read that fails on the way home is tried again before this computer opens; one that has nothing holds up nothing", async () => {
  const w = world();
  await w.moved();
  w.cloudSays = (method) => (method === "GET" ? reply(503) : null);
  await w.home.keep(true);
  assert.deepEqual([w.journal.phase, w.journal.offThere, w.thaws], ["keeping", true, []]);
  w.events.length = 0;
  w.cloudSays = (method) => (method === "GET" ? reply(404) : null);
  w.advance(24 * 60 * 60_000);
  await w.home.kick();
  assert.equal(w.journal.phase, "back");
  assert.ok(!w.events.includes("there POST /api/cloud-send/automations-off"), "off once");
  await w.reopened();
  assert.deepEqual(w.patched("here"), [`here PATCH ${ROUTE} {"enabled":true}`]);
});

test("in place of a record this computer cannot read, what My Cloud's backup brought goes on", async () => {
  const w = world();
  await w.moved();
  await w.home.keep(true);
  w.hereSays = (route, body) => (route === ROUTE && body.record ? reply(400) : null);
  await w.reopened();
  assert.deepEqual([w.patched("here").at(-1), w.journal.switchBack, w.journal.notOn], [`here PATCH ${ROUTE} {"enabled":true}`, undefined, undefined]);
});

test("when My Cloud ends, nothing is heard here until what was told there is here too", async () => {
  const w = world();
  await w.moved();
  w.cloud = { ready: false, ended: true };
  w.brings = () => ({ restored: "restore-1", switches: { [KEY]: true } });
  await w.home.kick();
  assert.deepEqual(w.thaws, [{ watches: "off" }]);
  assert.deepEqual(w.patched("here"), []);
  await w.reopened();
  assert.equal(w.patched("here").length, 1);

  const lost = world();
  await lost.moved();
  lost.cloud = { ready: false, ended: true };
  lost.brings = () => ({ deleted: true });
  await lost.home.kick();
  assert.deepEqual([lost.journal.lost, lost.patched("here").length, lost.journal.switchBack], [true, 1, undefined], "with nothing to bring, it goes on as it was");

  const older = world({ sent: {} });
  await older.moved();
  older.cloud = { ready: false, ended: true };
  await older.home.kick();
  assert.deepEqual(older.thaws, [null], "never on there: as it was at the move");
});
