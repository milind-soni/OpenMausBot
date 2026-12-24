import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createCleanWorkspace, DEFAULT_PROFILE, profileDir, profilesDir } from "./clean-workspace.mjs";
import { createLocalProfiles, createProfileRegistry, MAX_PROFILES, PROFILES_FILE, profileName } from "./local-profiles.mjs";

/** This computer's data folder on disk, with the one server the app runs at a time (`running`), the real profile swap
 * (clean-workspace.mjs) over it, the registry beside it and the home window's side of a profile on screen. */
function computer(t, { home = "cloud", frozen = home === "cloud", stayed = null } = {}) {
  const parent = mkdtempSync(join(tmpdir(), "omb-profiles-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const dataDir = join(parent, ".openmausbot");
  mkdirSync(dataDir, { recursive: true });
  if (frozen) writeFileSync(join(dataDir, "moved.json"), JSON.stringify({ v: 1, at: 1, cloud: "https://omb-t-1.fly.dev" }));
  let clock = 1_000;
  const w = { dataDir, running: dataDir, swaps: [], home, stayed, shown: null, onScreen: "cloud", showLocalCount: 0, busy: [], trashed: [], trashFails: false, changes: 0, logs: [], waits: 0, remembered: [] };
  w.now = () => clock;
  w.clean = createCleanWorkspace({ dataDir: () => dataDir, running: () => w.running, log: (line) => w.logs.push(line),
    // The wait for what holds this computer's own copy never passes by itself: a test ends it (`w.holdLimit()`).
    sleep: () => new Promise((resolve) => { w.holdLimit = resolve; }),
    swap: async (dir, how) => { w.swaps.push(dir); await new Promise((resolve) => setImmediate(resolve)); if (w.onSwap) await w.onSwap(dir); w.running = dir; if (!how?.background) w.onScreen = "local"; return { ok: true }; } });
  w.registry = createProfileRegistry({ dataDir: () => dataDir, now: w.now, random: () => "abc123" });
  w.profiles = createLocalProfiles({ registry: w.registry, clean: w.clean, dataDir: () => dataDir, home: () => w.home,
    window: {
      openProfile: async (id) => { if (w.beforeOpen) return w.beforeOpen(); const opened = await w.clean.open(id); if (opened) { w.shown = id; w.onScreen = "local"; } return opened; },
      profile: () => w.shown,
      showCloud: async () => { w.shown = null; w.onScreen = "cloud"; },
    },
    showLocal: () => { w.showLocalCount++; w.onScreen = "local"; }, showServer: async () => { if (w.serverBack === "throw") throw new Error("no window"); if (w.serverBack === false) return false; w.onScreen = "server"; }, onLocal: () => w.onScreen === "local",
    busy: async () => w.busy[0] ?? null,
    trash: async (dir) => { if (w.trashFails) throw new Error("no Trash here"); w.trashed.push(dir); rmSync(dir, { recursive: true, force: true }); },
    reserved: () => "This Mac", remember: (place) => w.remembered.push(place), changed: () => { w.changes++; }, stayed: () => w.stayed, log: (line) => w.logs.push(line), now: w.now,
    sleep: async (ms) => { clock += ms; w.waits++; w.onWait?.(); } });
  w.file = () => join(profilesDir(dataDir), PROFILES_FILE);
  w.saved = () => JSON.parse(readFileSync(w.file(), "utf8"));
  return w;
}

test("a name is one line a person typed: trimmed, no control characters, at most 40 characters", () => {
  assert.equal(profileName("  Work \n stuff  "), "Work stuff");
  assert.equal(profileName("\u0007Bell"), "Bell");
  assert.equal(profileName("   "), null);
  assert.equal(profileName(42), null);
  assert.equal([...profileName("😀".repeat(60))].length, 40, "by characters, never splitting one");
});

test("This Mac is the registry's first entry before anything is written: a computer from before keeps its folder and its data", (t) => {
  const w = computer(t);
  mkdirSync(profileDir(w.dataDir, DEFAULT_PROFILE), { recursive: true });
  writeFileSync(join(profileDir(w.dataDir, DEFAULT_PROFILE), "bots.json"), "[\"made-there\"]");
  assert.deepEqual(w.registry.list().map(({ id, name, color }) => ({ id, name, color })), [{ id: "default", name: null, color: null }]);
  assert.equal(existsSync(w.file()), false, "reading writes nothing");
  const made = w.registry.create({ name: "Work", color: "green" });
  assert.equal(made.ok, true);
  assert.deepEqual(w.saved().profiles.map(({ id, name, color }) => ({ id, name, color })), [{ id: "default", name: null, color: null }, { id: "work", name: "Work", color: "green" }],
    "the first change writes This Mac down first, as it was");
  assert.equal(readFileSync(join(profileDir(w.dataDir, DEFAULT_PROFILE), "bots.json"), "utf8"), "[\"made-there\"]");
});

test("create, rename, colour and remove: names stay unique (This Mac's own name included), ids are folder names that never change", (t) => {
  const w = computer(t);
  const work = w.registry.create({ name: "  Work  ", color: "rose" });
  assert.deepEqual(work, { ok: true, profile: { id: "work", name: "Work", color: "rose", createdAt: 1_000 } });
  assert.deepEqual(w.registry.create({ name: "work" }), { ok: false, error: "taken" });
  assert.deepEqual(w.registry.create({ name: "this mac", reserved: "This Mac" }), { ok: false, error: "taken" }, "This Mac's name is This Mac's");
  assert.deepEqual(w.registry.create({ name: " " }), { ok: false, error: "name" });
  assert.equal(w.registry.create({ name: "Café ☕", color: "not-a-swatch" }).profile.id, "cafe", "a folder name from the name");
  assert.equal(w.registry.create({ name: "工作" }).profile.id, "w-abc123", "a name with no letters a folder can take");
  mkdirSync(profileDir(w.dataDir, "personal"), { recursive: true });
  assert.equal(w.registry.create({ name: "Personal" }).profile.id, "personal-abc123", "a folder already there is never reused");
  assert.equal(w.registry.get("cafe").color, null, "an unknown colour is none");
  assert.deepEqual(w.registry.rename("work", "Office"), { ok: true });
  assert.deepEqual(w.registry.rename("work", "café ☕"), { ok: false, error: "taken" });
  assert.deepEqual(w.registry.rename("work", ""), { ok: false, error: "name" });
  assert.deepEqual(w.registry.rename("gone", "X"), { ok: false, error: "gone" });
  assert.deepEqual(w.registry.rename(DEFAULT_PROFILE, "Home"), { ok: true }, "This Mac may take a name of its own");
  assert.deepEqual(w.registry.recolor("work", "violet"), { ok: true });
  assert.deepEqual(w.registry.recolor("work", null), { ok: true });
  assert.deepEqual(w.registry.get("work"), { id: "work", name: "Office", color: null, createdAt: 1_000 });
  assert.equal(w.registry.remove("work"), true);
  assert.equal(w.registry.remove("work"), false);
  assert.deepEqual(w.registry.list().map((entry) => entry.id), ["default", "cafe", "w-abc123", "personal-abc123"]);
  assert.equal(w.registry.remove(DEFAULT_PROFILE), true);
  assert.deepEqual(w.registry.list().map((entry) => entry.id), ["cafe", "w-abc123", "personal-abc123"], "This Mac removed stays removed");
});

test("a registry someone edited by hand: anything not a folder name is dropped, nothing reaches outside the profiles' folder", (t) => {
  const w = computer(t);
  mkdirSync(profilesDir(w.dataDir), { recursive: true });
  writeFileSync(w.file(), JSON.stringify({ v: 1, profiles: [{ id: "../.openmausbot", name: "Evil" }, { id: "work", name: "Work" }, { id: "work", name: "Again" }, { id: "Work2" }, null] }));
  assert.deepEqual(w.registry.list().map((entry) => entry.id), ["work"]);
  writeFileSync(w.file(), "not json");
  assert.deepEqual(w.registry.list().map((entry) => entry.id), ["default"]);
});

test(`at most ${MAX_PROFILES} workspaces`, (t) => {
  const w = computer(t);
  for (let at = 1; at < MAX_PROFILES; at++) assert.equal(w.registry.create({ name: `W${at}` }).ok, true);
  assert.deepEqual(w.registry.create({ name: "One more" }), { ok: false, error: "full" });
});

test("who sees which: once My Cloud is home every workspace, This Mac first; with no home the named ones only; another home none", (t) => {
  const w = computer(t);
  w.registry.create({ name: "Work", color: "green" });
  assert.deepEqual(w.profiles.places({ activeLocal: false }), [
    { id: "default", name: null, color: null, swatch: null },
    { id: "work", name: "Work", color: "teal", swatch: "green" },
  ]);
  w.home = "local";
  assert.deepEqual(w.profiles.places({ activeLocal: true }).map((row) => row.id), ["work"]);
  assert.equal(w.profiles.creatable(), true);
  w.home = null;
  assert.deepEqual(w.profiles.places({ activeLocal: true }), []);
  assert.equal(w.profiles.creatable(), false);
  assert.deepEqual(w.profiles.create({ name: "Lab" }), { outcome: "failed" });
});

test("once a server of the person's own is home, a new workspace opens here and the frozen copy stays frozen", async (t) => {
  const w = computer(t, { home: "server", frozen: true });
  assert.equal(w.profiles.mode(), "server");
  assert.deepEqual(w.profiles.places({ activeLocal: true }).map((row) => row.id), ["default"]);
  assert.equal(w.profiles.creatable(), true);
  assert.deepEqual(w.profiles.create({ name: "Lab" }), { outcome: "made", id: "lab" });
  assert.equal(await w.profiles.open("lab"), true);
  assert.equal(w.shown, null, "this one does not open through My Cloud's window");
  assert.equal(w.showLocalCount, 1);
  assert.equal(w.onScreen, "local");
  assert.equal(w.swaps.includes(w.dataDir), false);
  assert.equal(w.profiles.places({ activeLocal: true }).find((row) => row.id === "lab")?.active, true);
  assert.equal(JSON.parse(readFileSync(join(w.dataDir, "moved.json"), "utf8")).cloud, "https://omb-t-1.fly.dev");
  assert.deepEqual(await w.profiles.remove("lab"), { outcome: "removed" });
  assert.equal(w.onScreen, "server", "the window goes back to the server, not onto the frozen copy");
  assert.equal(JSON.parse(readFileSync(join(w.dataDir, "moved.json"), "utf8")).cloud, "https://omb-t-1.fly.dev");
});

test("a newer click while that workspace starts does not bring its window forward", async (t) => {
  const w = computer(t, { home: "server", frozen: true });
  w.profiles.create({ name: "Lab" });
  w.onSwap = () => { w.profiles.cancel(); };
  assert.equal(await w.profiles.open("lab"), null);
  assert.equal(w.showLocalCount, 0);
  assert.deepEqual(w.remembered, []);
});

test("switching once My Cloud is home: one runs at a time, the next one starts on its own folder, My Cloud never stops it", async (t) => {
  const w = computer(t);
  const work = w.profiles.create({ name: "Work" });
  assert.deepEqual(work, { outcome: "made", id: "work" });
  assert.equal(await w.profiles.open(DEFAULT_PROFILE), true);
  assert.deepEqual([w.running, w.shown], [profileDir(w.dataDir, DEFAULT_PROFILE), DEFAULT_PROFILE]);
  assert.deepEqual(w.profiles.places({ activeLocal: true }).filter((row) => row.active).map((row) => row.id), [DEFAULT_PROFILE]);
  writeFileSync(join(profileDir(w.dataDir, DEFAULT_PROFILE), "bots.json"), "[\"Scout\"]");
  assert.equal(await w.profiles.open("work"), true);
  assert.deepEqual(w.swaps, [profileDir(w.dataDir, DEFAULT_PROFILE), profileDir(w.dataDir, "work")], "This Mac's server stopped, Work's started");
  assert.equal(readFileSync(join(profileDir(w.dataDir, DEFAULT_PROFILE), "bots.json"), "utf8"), "[\"Scout\"]", "what was made in This Mac stays");
  assert.equal(existsSync(join(profileDir(w.dataDir, "work"), "bots.json")), false, "Work starts fresh");
  assert.equal(await w.profiles.open(DEFAULT_PROFILE), true);
  assert.equal(readFileSync(join(profileDir(w.dataDir, DEFAULT_PROFILE), "bots.json"), "utf8"), "[\"Scout\"]");
  assert.equal(JSON.parse(readFileSync(join(w.dataDir, "moved.json"), "utf8")).cloud, "https://omb-t-1.fly.dev", "the frozen copy stays frozen and never runs");
  assert.equal(w.swaps.includes(w.dataDir), false);
  assert.equal(await w.profiles.open("nope"), false, "only a workspace the registry has");
});

test("a switch waits for the work under way in the workspace it leaves, says so on the circle it opens, then goes", async (t) => {
  const w = computer(t);
  w.profiles.create({ name: "Work" });
  await w.profiles.open(DEFAULT_PROFILE);
  w.busy = [{ name: "Scout", what: "bot" }];
  let seen = null;
  w.onWait = () => { seen ??= w.profiles.places({ activeLocal: true }).find((row) => row.id === "work"); if (w.waits === 3) w.busy = []; };
  assert.equal(await w.profiles.open("work"), true);
  assert.equal(w.waits, 3, "it waited while Scout answered");
  assert.deepEqual(seen, { id: "work", name: "Work", color: null, swatch: null, settling: "Scout" });
  assert.equal(w.profiles.places({ activeLocal: true }).find((row) => row.id === "work").settling, undefined, "and the circle says nothing once it went");
  assert.equal(w.running, profileDir(w.dataDir, "work"));
});

test("a switch waits with no time limit while the work goes on: nothing is cut short", async (t) => {
  const w = computer(t);
  w.profiles.create({ name: "Work" });
  await w.profiles.open(DEFAULT_PROFILE);
  w.busy = [{ name: "Scout", what: "bot" }];
  w.onWait = () => { if (w.waits === 600) w.busy = []; };
  assert.equal(await w.profiles.open("work"), true);
  assert.equal(w.waits, 600, "ten minutes of Scout working, and it still waited");
  assert.equal(w.running, profileDir(w.dataDir, "work"));
  assert.equal(w.logs.some((line) => /still works/.test(line)), false);
});

test("a second click on the place that waits opens it at once: the server stops as a quit stops it, and each cut turn says so there", async (t) => {
  const w = computer(t);
  w.profiles.create({ name: "Work" });
  await w.profiles.open(DEFAULT_PROFILE);
  w.busy = [{ name: "Scout", what: "bot" }];
  let again = null;
  w.onWait = () => { if (w.waits === 2) again = w.profiles.open("work"); };
  assert.equal(await w.profiles.open("work"), null, "the first click's wait ends");
  assert.equal(await again, true);
  assert.equal(w.waits, 2, "no more waiting after the second click");
  assert.equal(w.running, profileDir(w.dataDir, "work"));
  assert.equal(w.profiles.settling(), null);
  assert.match(w.logs.at(-1), /work opens though Scout still works/);

  const local = computer(t, { home: "local" });
  local.onScreen = "local";
  local.profiles.create({ name: "Work" });
  await local.profiles.open("work");
  local.busy = [{ name: "Juno", what: "bot" }];
  local.onWait = () => { if (local.waits === 1) again = local.profiles.computer(); };
  assert.equal(await local.profiles.computer(), null);
  assert.equal(await again, true, "This computer clicked again: back at once");
  assert.equal(local.running, local.dataDir);
  assert.match(local.logs.at(-1), /this computer opens though Juno still works/);
});

test("nothing to wait for when the frozen copy runs: My Cloud's first This Mac opens at once", async (t) => {
  const w = computer(t);
  w.busy = [{ name: "never asked", what: "bot" }];
  assert.equal(await w.profiles.open(DEFAULT_PROFILE), true);
  assert.equal(w.waits, 0);
});

test("a second click takes over: the first switch's wait ends, and only the last place clicked opens", async (t) => {
  const w = computer(t);
  w.profiles.create({ name: "Work" });
  w.profiles.create({ name: "Personal" });
  await w.profiles.open(DEFAULT_PROFILE);
  w.busy = [{ name: "Scout", what: "bot" }];
  let second = null;
  w.onWait = () => { if (w.waits === 2) { w.busy = []; second = w.profiles.open("personal"); } };
  assert.equal(await w.profiles.open("work"), null, "taken over");
  assert.equal(await second, true);
  assert.deepEqual(w.swaps.slice(1), [profileDir(w.dataDir, "personal")], "Work never started");
  w.busy = [{ name: "Scout", what: "bot" }];
  w.waits = 0; w.onWait = () => { if (w.waits === 1) w.profiles.cancel(); };
  assert.equal(await w.profiles.open("work"), null, "My Cloud clicked meanwhile: nothing opens");
  assert.equal(w.running, profileDir(w.dataDir, "personal"));
  assert.equal(w.profiles.settling(), null);
});

test("with no home but this computer: This computer is the data folder as ever, and a workspace's switch stops it, and back", async (t) => {
  const w = computer(t, { home: "local" });
  w.onScreen = "local";
  w.profiles.create({ name: "Work" });
  assert.equal(await w.profiles.open("work"), true);
  assert.equal(w.running, profileDir(w.dataDir, "work"));
  assert.deepEqual(w.profiles.places({ activeLocal: true }), [{ id: "work", name: "Work", color: null, swatch: null, active: true }]);
  w.busy = [{ name: "Juno", what: "bot" }];
  w.onWait = () => { assert.deepEqual(w.profiles.settling(), { id: null, name: "Juno" }); w.busy = []; };
  assert.equal(await w.profiles.computer(), true);
  assert.equal(w.running, w.dataDir, "This computer's own server again");
  w.onScreen = "elsewhere";
  assert.equal(await w.profiles.open("work"), true);
  w.onScreen = "a server";
  assert.equal(await w.profiles.open("work"), true, "already running: the window comes back to it");
  assert.equal(w.onScreen, "local");
  assert.equal(await w.profiles.open(DEFAULT_PROFILE), false, "This Mac's profile isn't one here");
});

test("removing the workspace on screen: the window goes to My Cloud and its server stops first, then its folder goes to the Trash", async (t) => {
  const w = computer(t);
  w.profiles.create({ name: "Work" });
  await w.profiles.open("work");
  writeFileSync(join(profileDir(w.dataDir, "work"), "bots.json"), "[]");
  assert.deepEqual(await w.profiles.remove("work"), { outcome: "removed" });
  assert.equal(w.running, w.dataDir, "stopped before anything was removed");
  assert.equal(w.onScreen, "cloud");
  assert.deepEqual(w.trashed, [profileDir(w.dataDir, "work")]);
  assert.deepEqual(w.registry.list().map((entry) => entry.id), ["default"]);
  assert.deepEqual(await w.profiles.remove("work"), { outcome: "gone" });
});

test("removing the last one leaves My Cloud; one that never opened has no folder to keep; a missing Trash keeps the folder aside", async (t) => {
  const w = computer(t);
  w.profiles.create({ name: "Work" });
  assert.deepEqual(await w.profiles.remove("work"), { outcome: "removed" });
  assert.deepEqual(w.trashed, [], "never opened, nothing on disk");
  await w.profiles.open(DEFAULT_PROFILE);
  w.trashFails = true;
  assert.deepEqual(await w.profiles.remove(DEFAULT_PROFILE), { outcome: "removed" });
  assert.deepEqual([w.onScreen, w.profiles.places({ activeLocal: true })], ["cloud", []], "no workspace of this computer's own left: My Cloud");
  assert.equal(existsSync(profileDir(w.dataDir, DEFAULT_PROFILE)), false);
  assert.ok(readdirSync(profilesDir(w.dataDir)).some((name) => name.startsWith(".removed-default-")), "kept aside, never deleted outright");
});

test("removing the workspace on screen under a server of the person's own: a window that can't go back to it keeps the workspace running", async (t) => {
  const w = computer(t, { home: "server" });
  w.profiles.create({ name: "Work" });
  await w.profiles.open("work");
  writeFileSync(join(profileDir(w.dataDir, "work"), "bots.json"), "[]");
  for (const serverBack of [false, "throw"]) {
    w.serverBack = serverBack;
    assert.deepEqual(await w.profiles.remove("work"), { outcome: "failed" }, `hand-back ${String(serverBack)}`);
    assert.equal(w.running, profileDir(w.dataDir, "work"), "still running: nothing stopped");
    assert.deepEqual(w.trashed, [], "no folder went to the Trash");
    assert.ok(w.registry.get("work"), "the entry stays");
  }
  w.serverBack = undefined;
  assert.deepEqual(await w.profiles.remove("work"), { outcome: "removed" });
  assert.equal(w.running, w.dataDir, "stopped once the window is back on the server");
  assert.equal(w.onScreen, "server");
});

test("removing the workspace on screen with no home: back on This computer, and the rail's rows go with it", async (t) => {
  const w = computer(t, { home: "local" });
  w.profiles.create({ name: "Work" });
  await w.profiles.open("work");
  assert.deepEqual(await w.profiles.remove("work"), { outcome: "removed" });
  assert.deepEqual([w.running, w.onScreen], [w.dataDir, "local"]);
  assert.deepEqual(w.profiles.places({ activeLocal: true }), []);
});

test("renaming and recolouring a workspace the rail lists, and refusing one it doesn't", (t) => {
  const w = computer(t, { home: "local" });
  w.profiles.create({ name: "Work" });
  assert.deepEqual(w.profiles.rename("work", "Office"), { outcome: "saved" });
  assert.deepEqual(w.profiles.recolor("work", "amber"), { outcome: "saved" });
  assert.deepEqual(w.profiles.rename(DEFAULT_PROFILE, "Home"), { outcome: "gone" }, "This Mac isn't on this rail");
  assert.deepEqual(w.profiles.places({ activeLocal: false }), [{ id: "work", name: "Office", color: "yellow", swatch: "amber" }]);
  assert.equal(w.profiles.name("work"), "Office");
  assert.equal(w.profiles.name(DEFAULT_PROFILE), null);
});

test("a switch a newer click took over while its workspace started says so (null), never that it failed: no error over the place the person chose", async (t) => {
  const w = computer(t);
  w.profiles.create({ name: "Work" });
  w.beforeOpen = () => { w.profiles.cancel(); return false; };
  assert.equal(await w.profiles.open("work"), null, "the home window gave way to the newer click");
  w.beforeOpen = () => false;
  assert.equal(await w.profiles.open("work"), false, "with no newer click it didn't open: main says so");
});

test("the workspace that opened is the place the next launch opens; one that didn't, or lost to a newer switch, isn't; This computer again forgets it", async (t) => {
  const w = computer(t);
  w.registry.create({ name: "Work" });
  assert.equal(await w.profiles.open("work"), true);
  assert.equal(await w.profiles.open("gone"), false);
  assert.deepEqual(w.remembered, [{ profile: "work" }]);
  w.busy = [{ name: "Scout" }];
  let newer = null;
  w.onWait = () => { w.onWait = null; w.busy = []; newer = w.profiles.open("work"); };
  assert.equal(await w.profiles.open(DEFAULT_PROFILE), null, "a newer switch took over");
  assert.equal(await newer, true);
  assert.deepEqual(w.remembered, [{ profile: "work" }, { profile: "work" }], "only the switch that won");
  const local = computer(t, { home: "local" });
  local.registry.create({ name: "Work" });
  assert.equal(await local.profiles.open("work"), true);
  assert.equal(await local.profiles.computer(), true);
  assert.deepEqual(local.remembered, [{ profile: "work" }, null]);
});

test("a click while this computer's own copy is held (its freeze being lifted) waits for it, then opens: never a failure for something over in a moment", async (t) => {
  const w = computer(t);
  let lifted;
  const lift = w.clean.holding(() => new Promise((resolve) => { lifted = resolve; }));
  await new Promise((resolve) => setImmediate(resolve));
  let opened = null;
  const click = w.profiles.open(DEFAULT_PROFILE).then((value) => { opened = value; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(opened, null, "still waiting");
  assert.deepEqual(w.swaps, []);
  lifted(); await lift; await click;
  assert.equal(opened, true);
  assert.equal(w.running, profileDir(w.dataDir, DEFAULT_PROFILE));
  assert.deepEqual(w.logs, []);
});

test("a hold that outlasts the wait: the click fails as before, and the log says what held it; a newer click meanwhile is no failure", async (t) => {
  const w = computer(t);
  let lifted;
  const lift = w.clean.holding(() => new Promise((resolve) => { lifted = resolve; }));
  await new Promise((resolve) => setImmediate(resolve));
  const click = w.profiles.open(DEFAULT_PROFILE);
  await new Promise((resolve) => setImmediate(resolve));
  w.holdLimit();
  assert.equal(await click, false);
  assert.deepEqual(w.swaps, []);
  assert.match(w.logs[0], /"default" asked for while this computer's own copy is still held/);
  assert.match(w.logs[1], /profile default: not opened \(this computer's own copy is held/);
  assert.match(w.logs[2], /default did not open \(home: cloud\)/);
  const waiting = w.profiles.open(DEFAULT_PROFILE);
  await new Promise((resolve) => setImmediate(resolve));
  w.profiles.cancel();
  w.holdLimit();
  assert.equal(await waiting, null, "another place was chosen while it waited");
  lifted(); await lift;
});

test("a click that can't open says why in the log: a workspace that is gone, one not offered here, an app that can't sign in", async (t) => {
  const w = computer(t, { home: "local" });
  assert.equal(await w.profiles.open("gone"), false);
  assert.equal(await w.profiles.open(DEFAULT_PROFILE), false);
  w.home = null;
  assert.equal(await w.profiles.open(DEFAULT_PROFILE), false);
  assert.deepEqual(w.logs, ["local profiles: \"gone\" not opened (no such workspace)", "local profiles: \"default\" not opened (not offered while home is local)",
    "local profiles: \"default\" not opened (not offered while home is a move under way, or a frozen copy with no home)"]);
  const off = createLocalProfiles({ registry: w.registry, clean: w.clean, dataDir: () => w.dataDir, home: () => "cloud", window: {}, showLocal: () => {}, onLocal: () => false, busy: async () => null, trash: async () => {},
    allowed: () => false, log: (line) => w.logs.push(line) });
  assert.equal(await off.open(DEFAULT_PROFILE), false);
  assert.equal(w.logs.at(-1), "local profiles: \"default\" not opened (this app can't sign in here)");
  assert.deepEqual(w.swaps, []);
});

test("a click the person left for another place while it waited for the hold neither opens nor fails: no workspace over their choice, no error", async (t) => {
  const w = computer(t);
  let lifted, left = false;
  const lift = w.clean.holding(() => new Promise((resolve) => { lifted = resolve; }));
  await new Promise((resolve) => setImmediate(resolve));
  const click = w.profiles.open(DEFAULT_PROFILE, () => left);
  await new Promise((resolve) => setImmediate(resolve));
  left = true;
  lifted(); await lift;
  assert.equal(await click, null);
  assert.deepEqual(w.swaps, []);
  assert.deepEqual(w.remembered, []);
  assert.deepEqual(w.logs, []);
  w.beforeOpen = () => { left = true; return false; };
  left = false;
  assert.equal(await w.profiles.open(DEFAULT_PROFILE, () => left), null, "left while it opened: not a failure either");
  assert.equal(await w.profiles.open("../../x\n" + "y".repeat(200)), false);
  assert.ok(w.logs.at(-1).length < 160 && !w.logs.at(-1).includes("\n"), "a name that is no workspace's is logged short and quoted");
});

test("bots taken as home in This Mac's profile (one-home-stayed.mjs): This computer opens that profile, which has no row of its own and can't be removed", async (t) => {
  const w = computer(t, { home: "local", frozen: true, stayed: DEFAULT_PROFILE });
  mkdirSync(profileDir(w.dataDir, DEFAULT_PROFILE), { recursive: true });
  w.profiles.create({ name: "Work" });
  assert.equal(await w.profiles.open(DEFAULT_PROFILE), true, "a launch reopens it");
  assert.equal(w.running, profileDir(w.dataDir, DEFAULT_PROFILE));
  assert.deepEqual(w.profiles.places({ activeLocal: true }).map((row) => row.id), ["work"], "This computer's own row stands for it");
  assert.equal(await w.profiles.open("work"), true);
  assert.equal(await w.profiles.computer(), true);
  assert.equal(w.running, profileDir(w.dataDir, DEFAULT_PROFILE), "This computer is the profile, never the frozen copy");
  assert.ok(!w.swaps.includes(w.dataDir), "the frozen copy's server is never started for it");
  assert.deepEqual(await w.profiles.remove(DEFAULT_PROFILE), { outcome: "gone" });
  assert.equal(w.profiles.stayed(), DEFAULT_PROFILE);
});

test("that profile's folder deleted outside this app is never set up again empty: the frozen copy is shown, and the log says why", async (t) => {
  const w = computer(t, { home: "local", frozen: true, stayed: DEFAULT_PROFILE });
  assert.equal(await w.profiles.open(DEFAULT_PROFILE), false);
  assert.equal(existsSync(profileDir(w.dataDir, DEFAULT_PROFILE)), false, "no empty folder in its place");
  assert.match(w.logs.join("\n"), /no folder any more/);
  assert.equal(await w.profiles.computer(), true, "This computer falls back to the frozen copy's page");
  assert.equal(w.running, w.dataDir);
});
