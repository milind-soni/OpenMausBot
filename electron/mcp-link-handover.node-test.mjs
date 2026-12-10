import assert from "node:assert/strict";
import test from "node:test";

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ASLEEP_MS, createLinkHandover, LINK_ROUTE, RECHECK_MS, RETRY_MS } from "./mcp-link-handover.mjs";

const ORIGIN = "https://omb-u-1.fly.dev", SECRET = "k".repeat(43), URL = "https://mcp.test/mcp/move/abc";

/** This computer's link, its move and My Cloud, driven by hand: `answers` are My Cloud's, one per request, in order. */
function harness({ phase = "done", extra = {}, answers = [], ended = false, asleep = false, key = SECRET } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-link-handover-"));
  const keyFile = join(dir, "grok-connector-key");
  if (key) writeFileSync(keyFile, `${key}\n`);
  const world = { journal: { v: 1, phase, cloud: { origin: ORIGIN, account: "acct-1" }, ...extra }, handed: null, ended, asleep, clock: 1_000, opened: 0, closed: 0, sent: [], timers: [], logs: [] };
  const handover = createLinkHandover({
    journal: () => world.journal, ended: () => world.ended, keyFile: () => keyFile, asleep: () => world.asleep, now: () => world.clock,
    handed: { read: () => world.handed, write: (value) => { world.handed = value; } },
    open: async (origin) => {
      assert.equal(origin, ORIGIN, "only ever the Cloud this computer moved to");
      const next = answers.shift();
      if (next instanceof Error) throw next;
      world.opened += 1;
      return {
        call: async (method, route, body) => {
          assert.deepEqual([method, route], ["POST", LINK_ROUTE]);
          world.sent.push(body);
          const answer = next ?? { status: 200, body: { link: { url: URL } } };
          return { ok: answer.status < 300, status: answer.status, body: answer.body ?? {} };
        },
        close: async () => { world.closed += 1; },
      };
    },
    timers: { set: (run, ms) => { const timer = { run, ms }; world.timers.push(timer); return timer; }, clear: (timer) => { world.timers = world.timers.filter((one) => one !== timer); } },
    log: (line) => world.logs.push(line),
  });
  return { world, handover, keyFile, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("bots on My Cloud: the link's secret goes to it once a launch, and again a day later in case it lost it", async () => {
  const { world, handover, done } = harness();
  try {
    await handover.run();
    assert.deepEqual(world.sent, [{ adopt: SECRET }]);
    assert.deepEqual(world.handed, { v: 1, origin: ORIGIN, url: URL, at: 1_000 });
    assert.equal(world.closed, 1, "the one-off session is signed out");
    await handover.run();
    assert.equal(world.sent.length, 1, "asked once per launch");

    const next = harness();
    next.world.handed = { v: 1, origin: ORIGIN, url: URL, at: 1_000 };
    next.world.clock = 1_000 + RECHECK_MS - 1;
    await next.handover.run();
    assert.deepEqual(next.world.sent, [], "a launch within the day leaves it");
    next.world.clock = 1_000 + RECHECK_MS;
    const later = harness();
    later.world.handed = next.world.handed;
    later.world.clock = next.world.clock;
    await later.handover.run();
    assert.deepEqual(later.world.sent, [{ adopt: SECRET }], "a day on, handed again: a Cloud rebuilt from a backup lost it");
    next.done(); later.done();
  } finally { done(); }
});

test("a try that never reached My Cloud goes again by itself, backing off; one My Cloud answered waits for the next launch", async () => {
  const { world, handover, done } = harness({ answers: [new Error("My Cloud is not ready."), new Error("fetch failed"), { status: 503 }] });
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
    assert.deepEqual(world.timers, []);
    assert.equal(world.closed, 2, "every session opened is signed out");
  } finally { done(); }

  for (const answer of [{ status: 409, body: { code: "kept" } }, { status: 403 }, { status: 409, body: { code: "moved" } }]) {
    const refused = harness({ answers: [answer] });
    await refused.handover.run();
    await refused.handover.run();
    assert.equal(refused.world.sent.length, 1, `${answer.status}: asked once this launch`);
    assert.equal(refused.world.handed, null, `${answer.status}: never recorded as handed`);
    assert.deepEqual(refused.world.timers, []);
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
    assert.deepEqual(world.timers, []);
  } finally { done(); }
});

test("a link turned off on My Cloud is forgotten here, so no thaw brings it back", async () => {
  const away = harness({ answers: [{ status: 410, body: { code: "ended" } }] });
  await away.handover.run();
  assert.equal(existsSync(away.keyFile), false);
  assert.equal(away.world.handed, null);
  away.done();

  const home = harness({ phase: "back", extra: { kept: true }, answers: [{ status: 410 }] });
  home.world.handed = { v: 1, origin: ORIGIN, url: URL, at: 1 };
  await home.handover.run();
  assert.deepEqual(home.world.sent, [{ release: URL }]);
  assert.equal(existsSync(home.keyFile), false);
  assert.equal(home.world.handed, null);
  home.done();
});

test("bots home while My Cloud goes on: My Cloud lets go once this computer is open again, never before", async () => {
  const { world, handover, keyFile, done } = harness({ phase: "keeping", extra: { offThere: true } });
  try {
    world.handed = { v: 1, origin: ORIGIN, url: URL, at: 1 };
    world.asleep = true;
    await handover.run();
    assert.deepEqual(world.sent, [], "still frozen here: My Cloud keeps the link, in case the person switches back");
    world.journal = { ...world.journal, thawed: true };
    await handover.run();
    assert.deepEqual(world.sent, [{ release: URL }], "asked even while My Cloud sleeps: it would take the link back as it wakes");
    assert.equal(world.handed, null);
    assert.equal(existsSync(keyFile), true, "this computer holds the link again");
    world.journal = { ...world.journal, phase: "back", kept: true };
    await handover.run();
    assert.equal(world.sent.length, 1);
  } finally { done(); }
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
