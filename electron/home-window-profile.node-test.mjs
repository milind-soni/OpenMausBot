import assert from "node:assert/strict";
import test from "node:test";

import { ACCOUNT, CLOUD, connected, LOCAL, world } from "./fixtures/home-window-world.mjs";

// This Mac on the rail while My Cloud is home (clean-workspace.mjs `open`): the window shows a profile of this computer's own,
// My Cloud is one click away, and a launch still opens My Cloud.
function profiles() {
  const side = { running: "copy", opened: [], enters: 0, leaves: 0, fails: false,
    active: () => side.running !== "copy",
    profile: () => (side.running.startsWith("profile:") ? side.running.slice("profile:".length) : null),
    open: async (id) => { side.opened.push(id); if (side.fails) return false; side.running = `profile:${id}`; return true; },
    enter: async () => { side.enters++; if (side.running === "copy") side.running = "clean"; return true; },
    leave: async () => { side.leaves++; side.running = "copy"; return true; } };
  return side;
}

test("This Mac from the rail: the profile opens on this computer's page, and My Cloud is one click back with the profile still running", async () => {
  const clean = profiles(), w = world({ clean });
  await w.home.show();
  assert.deepEqual(w.went, [[CLOUD, CLOUD]]);
  w.url = `${CLOUD}/`;
  assert.equal(await w.home.openProfile("default"), true);
  assert.deepEqual(clean.opened, ["default"]);
  assert.deepEqual(w.local, [true], "the window leaves My Cloud for this computer's page");
  assert.equal(w.home.profile(), "default");
  assert.equal(w.home.cloudOrigin(), CLOUD, "My Cloud is still home");
  await w.home.show({ place: "cloud" });
  assert.deepEqual(w.went, [[CLOUD, CLOUD], [CLOUD, CLOUD]]);
  assert.equal(w.home.profile(), null);
  assert.equal(clean.leaves, 0, "the profile keeps running, so This Mac is one click again");
  assert.equal(clean.profile(), "default");
  assert.equal(await w.home.openProfile("default"), true);
  assert.deepEqual(w.local, [true, true]);
  assert.deepEqual(clean.opened, ["default", "default"]);
});

test("the default stays My Cloud: a launch after using This Mac opens My Cloud, never the profile", async () => {
  const clean = profiles(), w = world({ clean });
  await w.home.show();
  await w.home.openProfile("default");
  const next = world({ clean });
  await next.home.show();
  assert.deepEqual(next.went, [[CLOUD, CLOUD]]);
  assert.deepEqual(next.local, []);
  assert.equal(next.home.profile(), null);
});

test("it stays on screen through the sign-in's changes and the window's own retries, until the person picks a place", async () => {
  const clean = profiles(), w = world({ clean });
  await w.home.show();
  w.url = `${CLOUD}/`;
  await w.home.openProfile("default");
  for (const again of [() => w.home.changed(), () => w.home.retry(), () => w.home.show()]) await again();
  assert.deepEqual(w.went, [[CLOUD, CLOUD]], "nothing pulls the window back to My Cloud");
  assert.equal(w.local[0], true);
  assert.ok(w.local.length > 1 && w.local.slice(1).every((leaving) => leaving === false), "and nothing reloads the page it is on");
  assert.equal(w.home.profile(), "default");
});

test("only while My Cloud is home: signed out, another account or a computer that never moved never opens it from here", async () => {
  for (const setup of [{ state: { status: "signed-out" } }, { state: { ...connected(), account: { id: "acct-2", email: "b@example.test" } } }, { journal: null }]) {
    const clean = profiles(), w = world({ clean, ...setup });
    await w.home.show();
    assert.equal(await w.home.openProfile("default"), false, JSON.stringify(setup));
    assert.deepEqual(clean.opened, [], JSON.stringify(setup));
  }
  assert.equal(await world({ clean: null }).home.openProfile("default"), false, "an app with no profiles");
});

test("each of those says why in the log, so a click that didn't open can be told apart from a server that didn't start", async () => {
  const said = async (setup) => { const logs = [], w = world({ ...setup, deps: { log: (line) => logs.push(line) } }); await w.home.show(); await w.home.openProfile("default"); return logs.filter((line) => line.includes("profile default")); };
  assert.deepEqual(await said({ clean: profiles(), state: { status: "signed-out" } }), ["home: profile default not opened (My Cloud is not home: computer, clean workspace)"]);
  assert.deepEqual(await said({ clean: profiles(), journal: null }), ["home: profile default not opened (My Cloud is not home: computer)"]);
  assert.deepEqual(await said({ clean: null }), ["home: profile default not opened (this app has no profiles)"]);
});

// A computer whose home rests on its freeze marker alone (no journal of the move): the marker is read from its server at
// every look, and one read that fails must not read as "not frozen".
test("the freeze marker can't be read at the click: home is worked out from the last one read, so My Cloud stays home and the profile opens", async () => {
  const read = { fails: false }, logs = [], clean = profiles();
  const w = world({ clean, journal: null, marker: { frozen: true, cloud: CLOUD },
    deps: { log: (line) => logs.push(line), frozen: async () => { if (read.fails) throw new Error("OpenMausBot on this computer did not answer."); return w.marker; } } });
  await w.home.show();
  assert.equal(w.home.cloudOrigin(), CLOUD, "home by the marker");
  w.url = `${CLOUD}/`;
  read.fails = true;
  assert.equal(await w.home.openProfile("default"), true);
  assert.deepEqual(clean.opened, ["default"]);
  assert.equal(w.home.cloudOrigin(), CLOUD);
  assert.ok(logs.length > 0 && logs.every((line) => /freeze marker could not be read \(OpenMausBot on this computer did not answer\.\); going by the last one read/.test(line)), logs.join("\n"));
});

test("only the click goes by the last marker read: any other look at home takes a failed read as no marker, as it always did", async () => {
  const read = { fails: false }, logs = [], clean = profiles();
  const w = world({ clean, journal: null, marker: { frozen: true, cloud: CLOUD }, deps: { log: (line) => logs.push(line), frozen: async () => { if (read.fails) throw new Error("no answer"); return w.marker; } } });
  await w.home.show();
  read.fails = true;
  assert.equal((await w.home.refresh()).kind, "computer", "as before: nothing but a click is answered from memory");
  assert.deepEqual(logs, []);
  read.fails = false;
  w.marker = { frozen: false };
  assert.equal((await w.home.refresh()).kind, "computer");
  read.fails = true;
  assert.equal(await w.home.openProfile("default"), false, "the last marker read says the freeze was lifted: My Cloud is not home, and the click says so");
  assert.deepEqual(clean.opened, []);
});

test("a marker never read says nothing: a first read that fails is this computer as before, never a Cloud made up", async () => {
  const w = world({ clean: profiles(), journal: null, deps: { frozen: async () => { throw new Error("no answer"); } } });
  assert.equal((await w.home.refresh()).kind, "computer");
  assert.equal(await w.home.openProfile("default"), false);
});

test("a profile that can't open leaves the window on My Cloud", async () => {
  const logs = [], clean = profiles(), w = world({ clean, deps: { log: (line) => logs.push(line) } });
  clean.fails = true;
  await w.home.show();
  assert.equal(await w.home.openProfile("default"), false);
  assert.deepEqual(logs, ["home: profile default is not the place on screen (it did not start, or another place was asked for meanwhile)"]);
  assert.equal(new URL(w.url).origin, CLOUD);
  assert.deepEqual(w.local, []);
  assert.equal(w.home.profile(), null);
});

test("signing out from the profile ends it as the place on screen: the next sign-in opens My Cloud", async () => {
  const clean = profiles(), w = world({ clean });
  await w.home.show();
  await w.home.openProfile("default");
  w.state = { status: "signed-out" };
  await w.home.changed();
  assert.equal(w.home.profile(), null);
  w.state = { status: "connected", account: ACCOUNT, machine: { status: "ready", origin: CLOUD } };
  await w.home.changed();
  assert.deepEqual(w.went.at(-1), [CLOUD, CLOUD]);
  assert.equal(new URL(w.url).origin === LOCAL, false);
});

test("My Cloud clicked, then a workspace before My Cloud's page arrived: the workspace's page loads over it, so the last click wins", async () => {
  const clean = profiles(), w = world({ clean });
  await w.home.show();
  await w.home.openProfile("default");
  w.url = `${LOCAL}/`;
  w.stall = () => true;
  void w.home.show({ place: "cloud" });
  await new Promise((resolve) => setImmediate(resolve));
  w.url = `${LOCAL}/`;
  w.local.length = 0;
  assert.equal(await w.home.openProfile("default"), true);
  assert.deepEqual(w.local, [true], "a load of its own, never left to the Cloud's page on its way");
  assert.equal(w.home.profile(), "default");
});
