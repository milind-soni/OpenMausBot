import assert from "node:assert/strict";
import test from "node:test";

import { createCloudPowerGate } from "./cloud-power.mjs";
import { ANSWER_GAP_MS, createPagePower } from "./home-page-power.mjs";

const AT = 1_792_355_000_000;

/** My Cloud's word as the session holds it (`word`, read at `verifiedAt`), what the Admin says when read again (`admin`). */
function setup({ mine = true } = {}) {
  const s = { now: AT, word: { state: "asleep", since: AT - 60_000, sleeps: true }, admin: null, verifiedAt: AT - 60_000, reads: 0, mine };
  s.admin = s.word;
  const refresh = async () => { s.reads++; s.word = s.admin; s.verifiedAt = s.now; };
  const gate = createCloudPowerGate({ power: () => s.word, read: { verifiedAt: () => s.verifiedAt, refresh }, now: () => s.now });
  s.sleeping = createPagePower({ now: () => s.now, mine: () => s.mine, power: gate, word: () => s.word, verifiedAt: () => s.verifiedAt, refresh });
  return s;
}

test("only My Cloud on screen is answered: another place hears not asleep, and nothing is read for it", async () => {
  const s = setup({ mine: false });
  assert.equal(await s.sleeping(true), false);
  assert.equal(s.reads, 0);
});

test("an old asleep word is read again only for a page whose person just woke My Cloud from it", async () => {
  const s = setup();
  assert.equal(await s.sleeping(), true, "nobody asked: the word stands");
  assert.equal(s.reads, 0);
  // The person woke it from the page: the home told the Admin at once, but this app's word is a minute old.
  s.admin = { state: "waking", since: AT, sleeps: true };
  s.now += ANSWER_GAP_MS;
  assert.equal(await s.sleeping(true), false, "read again: it is waking, so the page goes on");
  assert.equal(s.reads, 1);
});

test("the Admin is read for the page at most once per 15 s, whatever the page asks", async () => {
  const s = setup();
  s.word = s.admin = { state: "awake", since: AT - 1, sleeps: true };
  for (let i = 0; i < 10; i++) { await s.sleeping(); await s.sleeping(true); s.now += 1_000; }
  assert.equal(s.reads, 1, "ten seconds of questions, one read");
  s.now += ANSWER_GAP_MS;
  await s.sleeping();
  assert.equal(s.reads, 2);
  // An asleep answer given to a question nobody asked is not reused for the person's own.
  s.word = s.admin = { state: "asleep", since: AT, sleeps: true };
  s.verifiedAt = s.now - 10_000;
  s.now += ANSWER_GAP_MS;
  assert.equal(await s.sleeping(), true);
  s.admin = { state: "awake", since: s.now, sleeps: true };
  assert.equal(await s.sleeping(true), false);
  assert.equal(await s.sleeping(true), false, "and that one is reused");
  assert.equal(s.reads, 3);
});
