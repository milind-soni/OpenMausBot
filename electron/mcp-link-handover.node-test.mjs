import assert from "node:assert/strict";
import test from "node:test";

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ASLEEP_MS, createLinkHandover, LINK_ROUTE, RECHECK_MS, RETRY_MS } from "./mcp-link-handover.mjs";

const ORIGIN = "https://omb-u-1.fly.dev", SECRET = "k".repeat(43), URL = "https://mcp.test/mcp/move/abc";
const ENDED = { status: 410, body: { code: "ended" } };

/** This computer's link, its move, its own copy and My Cloud, driven by hand: `answers` are My Cloud's, one per request,
 * in order. `here`: the link on this computer's own copy. `wakes`: My Cloud boots for the request and, keeping the
 * secret, takes the address back, so this computer's copy is put aside (`elsewhere`). `deletes`: this computer's copy
 * turns its link off when asked. */
function harness({ phase = "done", extra = {}, answers = [], ended = false, asleep = false, key = SECRET, here = null, wakes = false, deletes = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-link-handover-"));
  const keyFile = join(dir, "grok-connector-key");
  if (key) writeFileSync(keyFile, `${key}\n`);
  const world = { journal: { v: 1, phase, cloud: { origin: ORIGIN, account: "acct-1" }, ...extra }, handed: null, ended, asleep, here, clock: 1_000, opened: 0, closed: 0, sent: [], local: [], timers: [], logs: [] };
  const handover = createLinkHandover({
    journal: () => world.journal, ended: () => world.ended, keyFile: () => keyFile, asleep: () => world.asleep, now: () => world.clock,
    handed: { read: () => world.handed, write: (value) => { world.handed = value; } },
    open: async (origin) => {
      assert.equal(origin, ORIGIN, "only ever the Cloud this computer moved to");
      const next = answers.shift();
      if (next instanceof Error) throw next;
      world.opened += 1;
      if (wakes && world.here) world.here = { ...world.here, reach: "elsewhere" };
      return {
        call: async (method, route, body) => {
          assert.deepEqual([method, route], ["POST", LINK_ROUTE]);
          world.sent.push(body);
          const answer = next ?? { status: 200, body: body.adopt ? { link: { url: URL } } : { released: true } };
          return { ok: answer.status < 300, status: answer.status, body: answer.body ?? {} };
        },
        close: async () => { world.closed += 1; },
      };
    },
    local: async (method, route, body) => {
      assert.equal(route, LINK_ROUTE);
      world.local.push(body === undefined ? method : `${method} ${JSON.stringify(body)}`);
      if (method === "GET") return { ok: true, status: 200, body: world.here ? { link: world.here } : {} };
      if (method === "POST") {
        if (world.here) world.here = { ...world.here, reach: "connected" };
        return { ok: true, status: 200, body: {} };
      }
      if (!deletes) return { ok: false, status: 409, body: {} };
      world.here = null;
      rmSync(keyFile, { force: true });
      return { ok: true, status: 200, body: {} };
    },
    timers: { set: (run, ms) => { const timer = { run, ms }; world.timers.push(timer); return timer; }, clear: (timer) => { world.timers = world.timers.filter((one) => one !== timer); } },
    log: (line) => world.logs.push(line),
  });
  return { world, handover, keyFile, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("bots on My Cloud: the link's secret goes to it once, and again a day later in case it lost it, even in an app that keeps running", async () => {
  const { world, handover, done } = harness();
  try {
    await handover.run();
    assert.deepEqual(world.sent, [{ adopt: SECRET }]);
    assert.deepEqual(world.handed, { v: 1, origin: ORIGIN, url: URL, at: 1_000 });
    assert.equal(world.closed, 1, "the one-off session is signed out");
    assert.equal(handover.handedTo(), ORIGIN);
    await handover.run();
    assert.equal(world.sent.length, 1, "asked once a day");
    assert.deepEqual(world.timers.map((timer) => timer.ms), [RECHECK_MS]);
    world.clock += RECHECK_MS;
    await world.timers.shift().run();
    assert.deepEqual(world.sent, [{ adopt: SECRET }, { adopt: SECRET }], "a day on, handed again: a Cloud rebuilt from a backup lost it");
    assert.deepEqual(world.timers.map((timer) => timer.ms), [RECHECK_MS]);
  } finally { done(); }

  const next = harness();
  try {
    next.world.handed = { v: 1, origin: ORIGIN, url: URL, at: 1_000 };
    next.world.clock = 1_000 + RECHECK_MS - 1;
    await next.handover.run();
    assert.deepEqual(next.world.sent, [], "a launch within the day leaves it");
    assert.deepEqual(next.world.timers.map((timer) => timer.ms), [1], "and looks again once the day is up");
  } finally { next.done(); }
});

test("a try that never reached My Cloud goes again by itself, backing off; one My Cloud answered waits a day", async () => {
  const { world, handover, done } = harness({ answers: [new Error("My Cloud is not ready."), new Error("fetch failed"), { status: 502 }] });
  try {
    await handover.run();
    assert.equal(world.handed, null);
    assert.deepEqual(world.timers.map((timer) => timer.ms), [RETRY_MS[0]]);
    await handover.run();
    assert.equal(world.sent.length, 0, "a kick inside the wait leaves it to the timer");
    world.clock += RETRY_MS[0];
    await world.timers.shift().run();
    assert.deepEqual(world.timers.map((timer) => timer.ms), [RETRY_MS[1]]);
    world.clock += RETRY_MS[1];
    await world.timers.shift().run();
    assert.equal(world.opened, 1, "a 5xx is no answer either");
    assert.deepEqual(world.timers.map((timer) => timer.ms), [RETRY_MS[2]]);
    world.clock += RETRY_MS[2];
    await world.timers.shift().run();
    assert.deepEqual(world.handed, { v: 1, origin: ORIGIN, url: URL, at: world.clock });
    assert.equal(world.closed, 2, "every session opened is signed out");
    assert.deepEqual(world.timers.map((timer) => timer.ms), [RECHECK_MS]);
  } finally { done(); }

  for (const answer of [{ status: 409, body: { code: "kept" } }, { status: 403 }, { status: 409, body: { code: "moved" } }, { status: 503, body: { code: "unavailable" } }]) {
    const refused = harness({ answers: [answer] });
    await refused.handover.run();
    await refused.handover.run();
    assert.equal(refused.world.sent.length, 1, `${answer.status}: asked once a day`);
    assert.equal(refused.world.handed, null, `${answer.status}: never recorded as handed`);
    assert.deepEqual(refused.world.timers.map((timer) => timer.ms), [RECHECK_MS], `${answer.status}: no retry costing a pairing code`);
    assert.equal(existsSync(refused.keyFile), true);
    refused.done();
  }
});

test("a Cloud asleep is not woken: it looks again by itself and hands the link over once My Cloud is awake", async () => {
  const { world, handover, done } = harness({ asleep: true });
  try {
    await handover.run();
    assert.equal(world.opened, 0);
    assert.deepEqual(world.timers.map((timer) => timer.ms), [ASLEEP_MS]);
    world.clock += ASLEEP_MS;
    await world.timers.shift().run();
    assert.deepEqual(world.timers.map((timer) => timer.ms), [ASLEEP_MS], "still asleep: it looks again later");
    world.asleep = false;
    world.clock += ASLEEP_MS;
    await world.timers.shift().run();
    assert.deepEqual(world.sent, [{ adopt: SECRET }]);
    assert.deepEqual(world.timers.map((timer) => timer.ms), [RECHECK_MS]);
  } finally { done(); }

  const handed = harness({ asleep: true });
  try {
    handed.world.handed = { v: 1, origin: ORIGIN, url: URL, at: 1_000 };
    await handed.handover.run();
    assert.deepEqual(handed.world.timers.map((timer) => timer.ms), [RECHECK_MS], "already handed: it waits the day, not every few minutes");
  } finally { handed.done(); }
});

test("only My Cloud's word that the link was turned off makes this computer forget it", async () => {
  const away = harness({ answers: [ENDED] });
  await away.handover.run();
  assert.equal(existsSync(away.keyFile), false);
  assert.equal(away.world.handed, null);
  away.done();

  const proxy = harness({ answers: [{ status: 410, body: { error: "gone" } }] });
  await proxy.handover.run();
  assert.equal(existsSync(proxy.keyFile), true, "a 410 from anything else in front of My Cloud leaves the secret");
  assert.equal(proxy.world.handed, null);
  proxy.done();

  const homeProxy = harness({ phase: "back", extra: { kept: true }, answers: [{ status: 410 }], here: { url: URL, reach: "connected" } });
  homeProxy.world.handed = { v: 1, origin: ORIGIN, url: URL, at: 1 };
  await homeProxy.handover.run();
  assert.deepEqual(homeProxy.world.local, [], "nor turns it off here");
  assert.equal(existsSync(homeProxy.keyFile), true);
  homeProxy.done();
});

test("turned off on My Cloud while the bots come home: this computer's copy, open again, turns it off too", async () => {
  const home = harness({ phase: "back", extra: { kept: true }, answers: [ENDED], here: { url: URL, reach: "connected" } });
  try {
    home.world.handed = { v: 1, origin: ORIGIN, url: URL, at: 1 };
    await home.handover.run();
    assert.deepEqual(home.world.sent, [{ release: URL }]);
    assert.deepEqual(home.world.local, ["DELETE"], "its own turn-off, which ends the address at the service too");
    assert.equal(home.world.here, null);
    assert.equal(existsSync(home.keyFile), false);
    assert.equal(home.world.handed, null);
  } finally { home.done(); }

  const refusing = harness({ phase: "back", extra: { kept: true }, answers: [ENDED], here: { url: URL, reach: "connected" }, deletes: false });
  try {
    refusing.world.handed = { v: 1, origin: ORIGIN, url: URL, at: 1 };
    await refusing.handover.run();
    assert.deepEqual(refusing.world.local, ["DELETE"]);
    assert.equal(existsSync(refusing.keyFile), false, "a copy that can't is at least never given it again");
  } finally { refusing.done(); }
});

test("bots home while My Cloud goes on: My Cloud lets go once this computer is open again, never before", async () => {
  const { world, handover, keyFile, done } = harness({ phase: "keeping", extra: { offThere: true }, here: { url: URL, reach: "connected" } });
  try {
    world.handed = { v: 1, origin: ORIGIN, url: URL, at: 1 };
    world.asleep = true;
    await handover.run();
    assert.deepEqual(world.sent, [], "still frozen here: My Cloud keeps the link, in case the person switches back");
    world.journal = { ...world.journal, thawed: true };
    await handover.run();
    assert.deepEqual(world.sent, [{ release: URL }], "asked even while My Cloud sleeps: it would take the link back as it wakes");
    assert.deepEqual(world.local, ["GET"], "this computer's copy holds it: nothing to open again");
    assert.equal(world.handed, null);
    assert.equal(existsSync(keyFile), true, "this computer holds the link again");
    world.journal = { ...world.journal, phase: "back", kept: true };
    await handover.run();
    assert.equal(world.sent.length, 1);
  } finally { done(); }
});

test("My Cloud woken to let go takes the address back as it boots: this computer's copy, put aside, opens it again", async () => {
  const woke = harness({ phase: "back", extra: { kept: true }, here: { url: URL, reach: "connected" }, wakes: true });
  try {
    woke.world.handed = { v: 1, origin: ORIGIN, url: URL, at: 1 };
    await woke.handover.run();
    assert.deepEqual(woke.world.sent, [{ release: URL }]);
    assert.deepEqual(woke.world.local, ["GET", "POST {}"]);
    assert.deepEqual(woke.world.here, { url: URL, reach: "connected" }, "the same address, served from here again");
  } finally { woke.done(); }

  const none = harness({ phase: "back", extra: { kept: true }, wakes: true });
  try {
    none.world.handed = { v: 1, origin: ORIGIN, url: URL, at: 1 };
    await none.handover.run();
    assert.deepEqual(none.world.local, ["GET"], "no link on here: never a new address");
  } finally { none.done(); }
});

test("never while a move is under way, a Cloud has ended, it sleeps or there is no link here", async () => {
  for (const [what, options] of [
    ["a move under way", { phase: "copy" }],
    ["frozen before the switch", { phase: "check" }],
    ["no link here", { key: null }],
    ["a secret of the wrong shape", { key: "short" }],
    ["My Cloud asleep", { asleep: true }],
    ["My Cloud ended", { ended: true }],
    ["home again after My Cloud ended", { phase: "home-again" }],
    ["bots kept home, and My Cloud ended since", { phase: "back", extra: { kept: true }, ended: true }],
    ["back after My Cloud ended", { phase: "back" }],
  ]) {
    const { world, handover, done } = harness(options);
    world.handed = what.includes("ended") ? { v: 1, origin: ORIGIN, url: URL, at: 1 } : null;
    await handover.run();
    assert.deepEqual(world.sent, [], what);
    assert.equal(world.handed, null, what);
    done();
  }
});

test("a record it can't write is logged, and the next change tries again", async () => {
  const { world, done } = harness({ phase: "back" });
  try {
    world.handed = { v: 1, origin: ORIGIN, url: URL, at: 1 };
    let fails = true;
    const write = (value) => { if (fails) throw new Error("disk full"); world.handed = value; };
    const broken = createLinkHandover({ journal: () => world.journal, ended: () => false, keyFile: () => null, handed: { read: () => world.handed, write }, open: async () => assert.fail("nothing to ask"), now: () => world.clock,
      timers: { set: () => null, clear: () => {} }, log: (line) => world.logs.push(line) });
    await broken.run();
    assert.match(world.logs.at(-1), /disk full/);
    fails = false;
    world.clock += RETRY_MS[0];
    await broken.run();
    assert.equal(world.handed, null);
  } finally { done(); }
});
