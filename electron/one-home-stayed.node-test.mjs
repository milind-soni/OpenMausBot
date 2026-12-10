import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { profileDir } from "./clean-workspace.mjs";
import { createOneHome, KEPT_MS, QUIET_MS } from "./one-home.mjs";
import { repairStayed, stayedProfile } from "./one-home-stayed.mjs";

const CLOUD = "https://omb-t-1.fly.dev";
const DAY = 24 * 60 * 60_000;
const BOTS = ["b1", "b2", "b3", "b4"];

/**
 * A computer whose bots moved to My Cloud (`done`, keep switch off, the frozen copy with its marker), that then went on in
 * its This Mac profile with those same bots, restored there from a backup, changed since. Options make the cases it must
 * not be taken for.
 */
function stuck(t, { phase = "done", journal = {}, place = { profile: "default" }, profileBots = BOTS, changedAfter = true, marker = true, routinesOn = true } = {}) {
  const parent = mkdtempSync(join(tmpdir(), "omb-stayed-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const own = join(parent, ".openmausbot"), profile = profileDir(own, "default");
  mkdirSync(own, { recursive: true });
  mkdirSync(profile, { recursive: true });
  const at = (file, ms) => utimesSync(file, ms / 1000, ms / 1000);
  const frozenAt = Date.now() - 3 * DAY;
  writeFileSync(join(own, "bots.json"), JSON.stringify(BOTS.map((id) => ({ id, name: id }))));
  writeFileSync(join(own, "routines.json"), JSON.stringify({ routines: [{ id: "r1", enabled: true }], runs: [] }));
  at(join(own, "bots.json"), frozenAt - 60_000);
  if (marker) { writeFileSync(join(own, "moved.json"), JSON.stringify({ v: 1, at: frozenAt, cloud: CLOUD })); at(join(own, "moved.json"), frozenAt); }
  writeFileSync(join(profile, "bots.json"), JSON.stringify(profileBots.map((id) => ({ id, name: id, cwd: join(profile, "workspaces", id) }))));
  writeFileSync(join(profile, "routines.json"), JSON.stringify({ routines: [{ id: "r1", enabled: routinesOn }], runs: [] }));
  at(join(profile, "bots.json"), changedAfter ? Date.now() - DAY : frozenAt - DAY);
  const w = {
    own, profile,
    journal: phase === null ? null : { v: 1, phase, cloud: { origin: CLOUD, account: "acct-1", machine: CLOUD }, doneAt: frozenAt, phaseAt: frozenAt, version: "0.1.100", lent: true, reported: "sign-in-1",
      switched: { "routine:r1": true, "app-event:e1": true }, ...journal },
    keep: { v: 1, on: false, at: 1 },
    place,
    logs: [],
  };
  w.files = { journal: { read: () => structuredClone(w.journal), write: (value) => { w.journal = structuredClone(value); } },
    keep: { read: () => structuredClone(w.keep), write: (value) => { w.keep = structuredClone(value); } },
    place: { read: () => structuredClone(w.place) } };
  w.repair = () => repairStayed({ ...w.files, dataDir: () => own, log: (line) => w.logs.push(line) });
  /** Every file of both folders, by content and time: the repair writes none of them. */
  w.fingerprint = () => {
    const hash = createHash("sha256");
    const walk = (dir) => { for (const name of readdirSync(dir).sort()) { const file = join(dir, name), info = statSync(file);
      if (info.isDirectory()) walk(file); else hash.update(`${file}\0${info.mtimeMs}\0`).update(readFileSync(file)); } };
    walk(parent);
    return hash.digest("hex");
  };
  return w;
}

test("bots restored into This Mac and used there after the move are taken as home there, as a bring-home leaves them", (t) => {
  const w = stuck(t);
  const before = w.fingerprint();
  assert.equal(w.repair(), true);
  assert.equal(w.journal.phase, "back");
  assert.equal(w.journal.kept, true);
  assert.equal(w.journal.profile, "default");
  assert.equal(w.journal.told, true, "no line: nothing changed that the person did");
  for (const gone of ["lent", "retryAt", "switchBack"]) assert.equal(gone in w.journal, false, `${gone} left out`);
  assert.deepEqual(w.journal.switched, { "routine:r1": true, "app-event:e1": true }, "the move's own record stays");
  assert.deepEqual({ v: w.keep.v, on: w.keep.on }, { v: 1, on: true }, "the switch on, which back needs");
  assert.equal(stayedProfile(w.journal), "default");
  assert.equal(w.fingerprint(), before, "neither the frozen copy nor the profile is touched: no automation switched, nothing moved");
  assert.match(w.logs.join("\n"), /profile default/);
  assert.equal(w.repair(), false, "once is all: a second start finds it home already");
});

test("automations switched back on in the profile, or left off, make no difference", (t) => {
  assert.equal(stuck(t, { routinesOn: true }).repair(), true);
  assert.equal(stuck(t, { routinesOn: false }).repair(), true);
});

test("a bring-home asked for but not under way is taken the same way; one under way, or any other state, is left alone", (t) => {
  assert.equal(stuck(t, { phase: "keeping", journal: { keptFrom: "done", keptAt: 5 } }).repair(), true);
  const cases = {
    "under way": { phase: "keeping", journal: { keptFrom: "done", offThere: true } },
    "copy deleted": { journal: { forgot: true } },
    "a move still going": { phase: "copy" },
    "already home": { phase: "back", journal: { kept: true } },
    "no journal": { phase: null },
    "opened My Cloud last": { place: { cloud: "c1" } },
    "nothing opened last": { place: null },
    "not frozen": { marker: false },
    "a fresh profile with bots of its own": { profileBots: ["n1", "n2"] },
    "only one of the moved bots": { profileBots: ["b1", "n1"] },
    "not changed since the move": { changedAfter: false },
  };
  for (const [name, options] of Object.entries(cases)) {
    const w = stuck(t, options);
    const journal = structuredClone(w.journal), keep = structuredClone(w.keep);
    assert.equal(w.repair(), false, name);
    assert.deepEqual([w.journal, w.keep], [journal, keep], `${name}: nothing written`);
  }
});

/** One app start's one-home on the repaired files, as at launch: this computer's own (frozen) copy is the server, My Cloud
 * ready and paid for, a newer app than the move's, and the clock a day past the 30 days. */
async function start(w, { repaired = true } = {}) {
  if (repaired) w.repair();
  const did = { lent: [], moves: [], forgot: 0, frozenChecks: 0, calls: [] };
  const clock = w.journal.doneAt + KEPT_MS + DAY + QUIET_MS;
  const home = createOneHome({
    journal: w.files.journal, keep: w.files.keep,
    cloud: () => ({ origin: CLOUD, account: "acct-1", machine: CLOUD, ready: true, moves: true, ended: false, paid: true, signIn: "sign-in-1" }),
    send: { move: async (options) => { did.moves.push(options ?? {}); }, check: async () => ({ ok: true }), switches: () => ({}), snapshot: () => ({ running: null }) },
    local: {
      freeze: async () => ({ frozen: true }), unfreeze: async () => {}, frozen: async () => { did.frozenChecks++; return true; },
      json: async () => ({ bots: [{ id: "b1", cwd: "/Users/p/code" }] }), call: async (...args) => { did.calls.push(args); return { ok: true, status: 200, body: {} }; },
      forget: async () => { did.forgot++; },
    },
    lend: async (projects) => { did.lent.push(projects); },
    reportKept: async () => true,
    ownCopy: () => true,
    version: "0.1.200",
    now: () => clock,
    timers: { set: () => ({}), clear: () => {} },
  });
  await home.kick();
  home.close();
  return did;
}

test("after the update's first start, a day past the 30 days: no lend, no top-up, no delete, and the profile stays home", async (t) => {
  const control = stuck(t, { journal: { lent: false } });
  const before = await start(control, { repaired: false });
  assert.equal(before.forgot, 1, "unrepaired, the frozen copy is deleted");
  assert.deepEqual(before.moves, [{ final: true, files: false }], "and My Cloud is topped up from it");
  assert.equal(before.lent.length, 1, "and its folders are lent again");

  const w = stuck(t, { journal: { lent: false } });
  const after = await start(w);
  assert.deepEqual([after.lent, after.moves, after.forgot], [[], [], 0]);
  assert.equal(w.journal.phase, "back");
  assert.equal(w.journal.keptTold, true, "the Admin is told this computer keeps its bots, as after any bring-home");
  assert.equal(stayedProfile(w.journal), "default");
  const again = await start(w);
  assert.deepEqual([again.lent, again.moves, again.forgot], [[], [], 0], "and on every start after");
  assert.equal(stayedProfile(w.journal), "default");
});

test("switched off again later, the keep switch starts no move while the copy is frozen", async (t) => {
  const w = stuck(t);
  w.repair();
  w.keep = { v: 1, on: false, at: 2 };
  const did = await start(w, { repaired: false });
  assert.deepEqual([did.moves, did.forgot], [[], 0]);
  assert.equal(w.journal.phase, "back", "a frozen copy with no move under way is never moved or lifted blindly");
  assert.ok(did.frozenChecks > 0);
});

test("coming home, an automation this computer doesn't have (404) is kept as not on here, never counted as switched back", async () => {
  let journal = { v: 1, phase: "back", kept: true, cloud: { origin: CLOUD, account: "acct-1", machine: CLOUD }, switchBack: { "routine:r1": true, "app-event:e1": true, "routine:r2": false } };
  const calls = [], logs = [];
  const home = createOneHome({
    journal: { read: () => structuredClone(journal), write: (value) => { journal = structuredClone(value); } },
    keep: { read: () => ({ v: 1, on: true }), write: () => {} },
    cloud: () => ({ origin: CLOUD, account: "acct-1", machine: CLOUD, ready: true, moves: true, ended: false, paid: true }),
    send: { move: async () => {}, check: async () => ({ ok: true }), switches: () => ({}), snapshot: () => ({ running: null }) },
    local: { frozen: async () => false, json: async () => ({}), call: async (method, route) => { calls.push(route); return route.startsWith("/api/app-triggers/") ? { ok: false, status: 404, body: {} } : { ok: true, status: 200, body: {} }; } },
    log: (line) => logs.push(line),
    now: () => 10 * DAY,
    timers: { set: () => ({}), clear: () => {} },
  });
  await home.kick();
  home.close();
  assert.deepEqual(calls.slice(0, 2), ["/api/routines/r1", "/api/app-triggers/e1"]);
  assert.equal(journal.switchBack, undefined, "nothing more to try: the run ends as before");
  assert.deepEqual(journal.notOn, ["app-event:e1"]);
  assert.match(logs.join("\n"), /app-event:e1 is not on this computer/);
});
