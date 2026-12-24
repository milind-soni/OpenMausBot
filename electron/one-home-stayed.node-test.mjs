import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { profileDir } from "./clean-workspace.mjs";
import { createOneHome, QUIET_MS } from "./one-home.mjs";

const HOUR = 60 * 60_000;
import { heldInProfile, holdsMovedBots, movedBotsProfile, stayedProfile } from "./one-home-stayed.mjs";

const CLOUD = "https://omb-t-1.fly.dev";
const DAY = 24 * 60 * 60_000;
/** How long after the move an older app deleted this computer's copy. */
const KEPT_MS = 30 * DAY;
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
async function start(w, { running = "default", remembered = null, cloud = {}, gone = null, failOff = false, keepOn = false, copy = () => ({ kept: "/support/My Cloud copies/My Cloud.ombbackup" }) } = {}) {
  const did = { lent: [], moves: [], forgot: 0, unfrozen: 0, staged: 0, brought: 0, off: [], restarts: 0, copies: [], timers: [], logs: [] };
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
    keepHome: { stage: async () => { did.staged++; return { staged: true, switches: {} }; }, bring: async () => { did.brought++; return { restored: "r" }; },
      keep: async (origin) => { did.copies.push(`going on ${origin}`); return copy(); } },
    again: { bring: async () => { did.brought++; return { restored: "r", switches: {} }; }, keep: async (origin) => { did.copies.push(`ended ${origin}`); return copy(); } },
    gone: async () => gone,
    stays: () => movedBotsProfile({ dataDir: w.own, running, remembered }),
    heldInProfile: () => heldInProfile({ dataDir: w.own }),
    lend: async (projects) => { did.lent.push(projects); },
    reportKept: async () => true,
    restart: () => { did.restarts++; },
    ownCopy: () => running === null,
    version: "0.1.200",
    now: () => clock,
    log: (line) => did.logs.push(line),
    timers: { set: (_work, ms) => { did.timers.push(ms); return {}; }, clear: () => {} },
  });
  await (keepOn ? home.keep(true) : home.kick());
  home.close();
  return did;
}

test("before the person does anything, nothing changes, and a day past the 30 days the frozen copy is not deleted", async (t) => {
  const control = stuck(t, { profileBots: ["n1"] });
  assert.equal((await start(control, { running: null })).forgot, 0, "with no profile holding the moved bots, the copy is not deleted either");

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
  const ended = { running: null, cloud: { ended: true, ready: false, origin: null, machine: null }, gone: "ended" };
  const waiting = await start(w, ended);
  assert.deepEqual([waiting.unfrozen, waiting.brought, waiting.off], [0, 0, []], "waiting out its retry, nothing opens the frozen copy");
  assert.equal(w.journal.profile, "default");
  delete w.journal.retryAt;
  const did = await start(w, ended);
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

test("keep turned on while My Cloud sleeps chooses the profile then: a relaunch on the frozen copy never brings My Cloud over it", async (t) => {
  const w = stuck(t);
  const before = w.fingerprint();
  const asleep = { ready: false, machine: null, origin: CLOUD };
  const clicked = await start(w, { running: "default", cloud: asleep, keepOn: true });
  assert.equal(w.journal.phase, "keeping");
  assert.equal(w.journal.profile, "default", "chosen as the switch turned on");
  assert.deepEqual([clicked.off, clicked.copies, clicked.staged], [[], [], 0], "nothing asked of a sleeping Cloud");
  // Relaunched: the frozen copy's server runs first (or all along, on a hidden start).
  const relaunched = await start(w, { running: null, cloud: asleep });
  assert.deepEqual([relaunched.staged, relaunched.unfrozen, relaunched.brought], [0, 0, 0]);
  const woke = await start(w, { running: null });
  assert.deepEqual([woke.staged, woke.unfrozen, woke.brought, woke.restarts], [0, 0, 0, 0], "no stage, thaw or restore onto the frozen copy");
  assert.deepEqual(woke.off, [["routine:r1", "app-event:e1"]]);
  assert.equal(stayedProfile(w.journal), "default");
  assert.equal(w.fingerprint(), before, "the frozen copy and the profile are as they were");
});

/** Another profile beside "default": with the moved bots restored (`moved`), changed `ago` before now. */
function another(w, id, { moved = true, ago = 0 } = {}) {
  const dir = profileDir(w.own, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "bots.json"), JSON.stringify((moved ? BOTS : ["n1"]).map((bot) => ({ id: bot, name: bot }))));
  const at = (Date.now() - ago) / 1000;
  utimesSync(join(dir, "bots.json"), at, at);
}

test("keep turned on from the frozen copy's page takes the profile opened last, when it holds the moved bots", async (t) => {
  const w = stuck(t);
  const did = await start(w, { running: null, remembered: "default", keepOn: true });
  assert.deepEqual([did.staged, did.unfrozen, did.brought], [0, 0, 0]);
  assert.equal(stayedProfile(w.journal), "default");
});

test("of two profiles that hold the moved bots, the one opened last is home, not the one changed last", async (t) => {
  const w = stuck(t);
  another(w, "work", { moved: false });
  another(w, "old-look", { ago: 0 });
  await start(w, { running: "work", remembered: "default", keepOn: true });
  assert.equal(stayedProfile(w.journal), "default");
});

test("keep turned on while neither the profile open nor the one opened last holds the moved bots: nothing runs, and the log says why", async (t) => {
  const w = stuck(t);
  another(w, "work", { moved: false });
  const before = w.fingerprint();
  for (const options of [{ running: null }, { running: "work", remembered: "work" }]) {
    const did = await start(w, { ...options, keepOn: true });
    assert.deepEqual([did.staged, did.unfrozen, did.brought, did.copies, did.off], [0, 0, 0, [], []], JSON.stringify(options));
    assert.equal(w.journal.profile, undefined);
    assert.match(did.logs.join("\n"), /not the one open or opened last/);
  }
  assert.equal(w.fingerprint(), before, "My Cloud never comes over the frozen copy");
  // The person opens the profile they use, and the next run takes it.
  await start(w, { running: "default" });
  assert.equal(stayedProfile(w.journal), "default");
});

test("too little room on the disk for My Cloud's copy stops the bring-home, with the reason, before anything changes", async (t) => {
  const w = stuck(t);
  w.keep = { v: 1, on: true, at: 2 };
  await start(w, { copy: () => ({ short: { need: 60 * 1024 ** 3, free: 10 * 1024 ** 3 } }) });
  assert.equal(w.journal.phase, "keeping");
  assert.equal(w.journal.failure?.code, "stopped");
  assert.match(w.journal.error, /10\.0 GB free.*60\.0 GB/);
  const again = await start(w);
  assert.deepEqual([again.copies, again.off], [[], []], "nothing more until keep is turned off and on again");
});

test("My Cloud's data is kept first as a backup file to import, and its path logged; nothing changes until it is", async (t) => {
  const w = stuck(t);
  w.keep = { v: 1, on: true, at: 2 };
  const busy = await start(w, { copy: () => ({ later: 5 * 60_000 }) });
  assert.deepEqual([busy.copies, busy.off], [[`going on ${CLOUD}`], []], "My Cloud too busy to back itself up: nothing switched off yet");
  assert.equal(w.journal.phase, "keeping");
  delete w.journal.retryAt;
  const failed = await start(w, { copy: () => { throw new Error("My Cloud's backup could not be downloaded."); } });
  assert.deepEqual(failed.off, []);
  assert.equal(w.journal.phase, "keeping");
  delete w.journal.retryAt;
  const did = await start(w);
  assert.deepEqual(did.copies, [`going on ${CLOUD}`]);
  assert.equal(w.journal.cloudCopy, "/support/My Cloud copies/My Cloud.ombbackup", "where it is stays in the journal");
  assert.match(did.logs.join("\n"), /My Cloud's data as it was is kept at \/support\/My Cloud copies\/My Cloud\.ombbackup/);
  assert.deepEqual(did.off, [["routine:r1", "app-event:e1"]]);
  assert.equal(stayedProfile(w.journal), "default");
  const again = await start(w);
  assert.deepEqual(again.copies, [], "taken once");
});

test("a Cloud that ended before the profile came home gives its copy by the Admin's export code", async (t) => {
  const w = stuck(t);
  w.journal = { ...w.journal, phase: "keeping", keptFrom: "done", keptAt: w.journal.doneAt + KEPT_MS + DAY, profile: "default" };
  w.keep = { v: 1, on: true, at: 2 };
  const did = await start(w, { running: null, cloud: { ended: true, ready: false, origin: null, machine: null }, gone: "ended" });
  assert.deepEqual([did.copies, did.off, did.unfrozen, did.brought], [[`ended ${CLOUD}`], [], 0, 0]);
  assert.equal(stayedProfile(w.journal), "default");
});

test("past the 30 days, with a profile holding the bots or none, nothing is deleted and nothing looks again in a loop", async (t) => {
  for (const w of [stuck(t), stuck(t, { profileBots: ["n1"] })]) {
    const first = await start(w, { running: null });
    const second = await start(w, { running: null });
    assert.equal(first.forgot + second.forgot, 0);
    assert.ok(first.timers.every((ms) => ms >= HOUR), `waits: ${first.timers}`);
    assert.equal(w.journal.phase, "done");
    assert.equal(w.journal.forgot, undefined);
  }
});
