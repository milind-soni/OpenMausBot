import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { profileDir } from "./clean-workspace.mjs";
import { createOneHome, KEPT_MS, QUIET_MS } from "./one-home.mjs";
import { heldInProfile, holdsMovedBots, stayedProfile } from "./one-home-stayed.mjs";

const CLOUD = "https://omb-t-1.fly.dev";
const DAY = 24 * 60 * 60_000;
const BOTS = ["b1", "b2", "b3", "b4"];

/**
 * A computer whose bots moved to My Cloud (`done`, keep switch off, the frozen copy with its marker), that then went on in
 * its This Mac profile with those same bots, restored there from a backup, changed since. Options make the cases it must
 * not be taken for; one with those bots restored but home still My Cloud leaves the same files.
 */
function stuck(t, { phase = "done", journal = {}, profileBots = BOTS, changedAfter = true, marker = true, routinesOn = true } = {}) {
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
    logs: [],
  };
  w.files = { journal: { read: () => structuredClone(w.journal), write: (value) => { w.journal = structuredClone(value); } },
    keep: { read: () => structuredClone(w.keep), write: (value) => { w.keep = structuredClone(value); } },
  };
  /** Every file of both folders, by content and time: adopting the profile writes none of them. */
  w.fingerprint = () => {
    const hash = createHash("sha256");
    const walk = (dir) => { for (const name of readdirSync(dir).sort()) { const file = join(dir, name), info = statSync(file);
      if (info.isDirectory()) walk(file); else hash.update(`${file}\0${info.mtimeMs}\0`).update(readFileSync(file)); } };
    walk(parent);
    return hash.digest("hex");
  };
  return w;
}


test("a profile holds the moved bots only when restored from them and changed since the move", (t) => {
  assert.equal(holdsMovedBots({ dataDir: stuck(t).own, id: "default" }), true);
  assert.equal(heldInProfile({ dataDir: stuck(t).own }), true);
  const cases = {
    "not frozen": { marker: false },
    "a fresh profile with bots of its own": { profileBots: ["n1", "n2"] },
    "only one of the moved bots": { profileBots: ["b1", "n1"] },
    "not changed since the move": { changedAfter: false },
  };
  for (const [name, options] of Object.entries(cases)) {
    const w = stuck(t, options);
    assert.equal(holdsMovedBots({ dataDir: w.own, id: "default" }), false, name);
    assert.equal(heldInProfile({ dataDir: w.own }), false, name);
  }
  assert.equal(holdsMovedBots({ dataDir: stuck(t).own, id: "../x" }), false, "never a path");
});

/** One app run's one-home on these files: My Cloud ready and paid for (unless `cloud` says otherwise), a newer app than
 * the move's, the clock a day past the 30 days, and `running` the profile whose server runs (null: the frozen copy). */
async function start(w, { running = "default", cloud = {}, gone = null, failOff = false } = {}) {
  const did = { lent: [], moves: [], forgot: 0, unfrozen: 0, staged: 0, brought: 0, off: [], restarts: 0 };
  const clock = w.journal.doneAt + KEPT_MS + DAY + QUIET_MS;
  const home = createOneHome({
    journal: w.files.journal, keep: w.files.keep,
    cloud: () => ({ origin: CLOUD, account: "acct-1", machine: CLOUD, ready: true, moves: true, ended: false, paid: true, signIn: "sign-in-1", verified: true, ...cloud }),
    send: { move: async (options) => { did.moves.push(options ?? {}); }, check: async () => ({ ok: true }), switches: () => ({ "routine:r1": true, "app-event:e1": true }), snapshot: () => ({ running: null }) },
    local: {
      freeze: async () => ({ frozen: true }), unfreeze: async () => { did.unfrozen++; }, frozen: async () => true, marker: async () => ({ frozen: true, cloud: CLOUD }),
      json: async () => ({ bots: [{ id: "b1", cwd: "/Users/p/code" }] }), call: async () => ({ ok: true, status: 200, body: {} }),
      forget: async () => { did.forgot++; },
    },
    session: async () => ({ call: async (method, route, body) => { did.off.push(body.keys); return failOff ? { ok: false, status: 500, body: {} } : { ok: true, status: 200, body: { v: 1, off: [] } }; }, close: async () => {} }),
    keepHome: { stage: async () => { did.staged++; return { staged: true, switches: {} }; }, bring: async () => { did.brought++; return { restored: "r" }; } },
    again: { bring: async () => { did.brought++; return { restored: "r", switches: {} }; } },
    gone: async () => gone,
    stays: () => (running && holdsMovedBots({ dataDir: w.own, id: running }) ? running : null),
    heldInProfile: () => heldInProfile({ dataDir: w.own }),
    lend: async (projects) => { did.lent.push(projects); },
    reportKept: async () => true,
    restart: () => { did.restarts++; },
    ownCopy: () => running === null,
    version: "0.1.200",
    now: () => clock,
    timers: { set: () => ({}), clear: () => {} },
  });
  await home.kick();
  home.close();
  return did;
}

test("before the person does anything, nothing changes, and a day past the 30 days the frozen copy is not deleted", async (t) => {
  const control = stuck(t, { profileBots: ["n1"] });
  assert.equal((await start(control, { running: null })).forgot, 1, "with no profile holding the moved bots, the copy is deleted as before");

  const w = stuck(t);
  const before = w.fingerprint(), journal = structuredClone(w.journal);
  for (const running of [null, "default"]) {
    const did = await start(w, { running });
    assert.deepEqual([did.forgot, did.lent, did.unfrozen, did.staged, did.off], [0, [], 0, 0, []]);
    assert.equal(w.journal.phase, "done");
    assert.equal(w.journal.profile, undefined);
  }
  assert.equal(w.journal.forgot, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify({ ...w.journal, version: journal.version })), journal, "the journal is as it was, but for a top-up's version");
  assert.equal(w.fingerprint(), before);
});

test("keep turned on while the profile runs: that profile is home, My Cloud's automations are off, the frozen copy stays as it is", async (t) => {
  const w = stuck(t);
  const before = w.fingerprint();
  w.keep = { v: 1, on: true, at: 2 };
  const did = await start(w);
  assert.deepEqual(did.off, [["routine:r1", "app-event:e1"]], "every automation this computer brought stops on My Cloud");
  assert.deepEqual([did.staged, did.brought, did.unfrozen, did.restarts], [0, 0, 0, 0], "nothing staged, restored or thawed onto the frozen copy");
  assert.equal(w.journal.phase, "back");
  assert.equal(w.journal.kept, true);
  assert.equal(stayedProfile(w.journal), "default");
  assert.equal(w.journal.keptTold, true, "the Admin is told this computer keeps its bots");
  for (const gone of ["keptFrom", "keptAt", "offThere", "switchBack"]) assert.equal(gone in w.journal, false, gone);
  assert.equal(w.fingerprint(), before);

  // Restarted on the frozen copy (before the profile opens), a day past the 30 days: no lend, top-up or delete.
  for (const running of [null, "default"]) {
    const again = await start(w, { running });
    assert.deepEqual([again.lent, again.moves, again.forgot, again.unfrozen, again.off], [[], [], 0, 0, []]);
    assert.equal(stayedProfile(w.journal), "default");
  }
});

test("home in the profile, My Cloud ending (with no address, or gone) never opens the frozen copy nor forgets the profile", async (t) => {
  for (const cloud of [{ ended: true, ready: false, origin: null, machine: null }, { ended: true, ready: false }, { origin: "https://omb-t-2.fly.dev", machine: "https://omb-t-2.fly.dev" }]) {
    const w = stuck(t);
    w.keep = { v: 1, on: true, at: 2 };
    await start(w);
    const did = await start(w, { running: null, cloud, gone: "ended" });
    assert.deepEqual([did.unfrozen, did.brought, did.forgot], [0, 0, 0], JSON.stringify(cloud));
    assert.equal(stayedProfile(w.journal), "default", JSON.stringify(cloud));
  }
});

test("My Cloud ending while the profile is on its way home finishes it in the profile, without opening the frozen copy", async (t) => {
  const w = stuck(t);
  w.keep = { v: 1, on: true, at: 2 };
  await start(w, { failOff: true });
  assert.equal(w.journal.phase, "keeping");
  assert.equal(w.journal.profile, "default");
  const did = await start(w, { running: null, cloud: { ended: true, ready: false, origin: null, machine: null }, gone: "ended" });
  assert.deepEqual([did.unfrozen, did.brought, did.off], [0, 0, []]);
  assert.equal(stayedProfile(w.journal), "default");
});

test("keep turned off before My Cloud stopped anything: home is My Cloud as it was", async (t) => {
  const w = stuck(t);
  w.keep = { v: 1, on: true, at: 2 };
  await start(w, { failOff: true });
  w.keep = { v: 1, on: false };
  await start(w);
  assert.equal(w.journal.phase, "done");
  assert.equal("profile" in w.journal, false);
});

test("a My Cloud user with the moved bots restored in a profile is left alone until they turn keep on", async (t) => {
  const w = stuck(t);
  const journal = structuredClone(w.journal);
  const did = await start(w, { cloud: { paid: false } });
  assert.deepEqual([did.off, did.unfrozen, did.staged], [[], 0, 0]);
  assert.deepEqual(JSON.parse(JSON.stringify({ ...w.journal, version: journal.version })), journal);
  assert.equal(w.keep.on, false);
});

test("keep turned on with no profile holding the moved bots is the bring-home it always was", async (t) => {
  const w = stuck(t, { profileBots: ["n1"] });
  w.keep = { v: 1, on: true, at: 2 };
  const did = await start(w, { running: null });
  assert.deepEqual([did.staged, did.brought, did.unfrozen], [1, 1, 1]);
  assert.equal(w.journal.phase, "back");
  assert.equal(w.journal.profile, undefined);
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
