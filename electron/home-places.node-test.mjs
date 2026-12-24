import assert from "node:assert/strict";
import test from "node:test";

import { createCloudLook } from "./cloud-buy.mjs";
import { parseCloudList } from "./cloud-list.mjs";
import environments from "./environments.cjs";
import { createHomePlaces } from "./home-places.mjs";

const HOME = "https://omb-t-1.fly.dev", TEAM = "https://omb-u-acme.fly.dev", OTHER = "https://omb-u-beta.fly.dev";
const acme = { id: "team-acme", name: "Acme", role: "admin", machine: { status: "ready", origin: TEAM } };
const beta = { id: "team-beta", name: "Beta", role: "member", machine: { status: "ready", origin: OTHER } };
const connected = (teams) => ({ status: "connected", account: { id: "acct-1" }, teams });

function world({ saved = null, state = { environments: [{ id: "c", kind: "remote", name: "My Cloud", origin: HOME, home: true }], activeId: "c" }, homeName } = {}) {
  const w = { saved, state, persisted: [], ids: 0, log: [] };
  w.places = createHomePlaces({
    store: { read: () => { if (w.saved === null) throw new Error("ENOENT"); return w.saved; }, write: (value) => { if (w.failWrite) throw new Error("disk full"); w.saved = value; } },
    environments: () => w.state, persist: (next) => { w.persisted.push(next); w.state = next; }, makeId: () => `id-${++w.ids}`, homeOrigin: () => HOME, log: (line) => w.log.push(line),
    ...(homeName ? { homeName } : {}),
  });
  return w;
}

test("a connected session's teams become saved places; the remembered team is kept with its name and address, and forgotten once the session drops it, with one line for the next page", () => {
  const w = world();
  assert.equal(w.places.remembered(), null);
  w.places.sync({ status: "unavailable", account: { id: "acct-1" } });
  assert.deepEqual(w.persisted, [], "a check that failed changes nothing");
  w.places.sync(connected([acme, beta]));
  assert.deepEqual(w.state.environments.map((entry) => [entry.name, entry.team?.id ?? null]), [["My Cloud", null], ["Acme", "team-acme"], ["Beta", "team-beta"]]);
  w.places.remember({ team: "team-acme" });
  assert.deepEqual(w.places.remembered(), { team: "team-acme", name: "Acme", origin: TEAM });
  assert.deepEqual(w.saved, { team: "team-acme" });
  w.places.remember({ team: "team-acme" });
  w.places.sync(connected([acme, beta]));
  assert.equal(w.persisted.length, 1, "the same teams again: nothing written");
  assert.equal(w.places.line(), null, "nothing to say");
  // Shown Acme, then dropped from it: Acme is gone from the places, My Cloud is active, the line waits once.
  w.state = { ...w.state, activeId: "id-1" };
  w.places.sync(connected([beta]));
  assert.deepEqual(w.state.environments.map((entry) => entry.name), ["My Cloud", "Beta"]);
  assert.equal(w.state.activeId, "c");
  assert.equal(w.places.remembered(), null, "next launch opens My Cloud");
  assert.deepEqual(w.places.line(), { kind: "left", name: "Acme" });
  assert.equal(w.places.line(), null, "said once");
  w.places.sync(connected([beta]));
  assert.equal(w.places.line(), null, "and not again on the next check");
});

test("the Admin refusing a team's pairing drops it at once: gone from the switcher, My Cloud active, remembered no more, the line once; the next session check says nothing more", () => {
  const w = world();
  w.places.sync(connected([acme, beta]));
  w.places.remember({ team: "team-acme" });
  w.state = { ...w.state, activeId: "id-1" };
  w.places.drop({ id: "team-acme", name: "Acme" });
  assert.deepEqual(w.state.environments.map((entry) => entry.name), ["My Cloud", "Beta"]);
  assert.equal(w.state.activeId, "c");
  assert.equal(w.places.remembered(), null);
  assert.deepEqual(w.places.line(), { kind: "left", name: "Acme" });
  assert.equal(w.places.line(), null);
  w.places.sync(connected([beta]));
  assert.equal(w.places.line(), null, "the session catching up says it no second time");
  w.places.drop({ id: "team-beta", name: "Beta" });
  assert.equal(w.state.activeId, "c", "a team not on screen leaves the active place alone");
  assert.deepEqual(w.places.line(), { kind: "left", name: "Beta" });
  const alone = world({ state: { environments: [{ id: "t", kind: "remote", name: "Acme", origin: TEAM, team: { id: "team-acme", role: "member" } }], activeId: "t" } });
  alone.places.drop({ id: "team-acme", name: "Acme" });
  assert.equal(alone.state.activeId, "local", "no My Cloud: this computer");
});

test("a remembered team whose place is gone from the file is still remembered by id; a bad file is an empty one; a write that fails is logged, never thrown", () => {
  const w = world({ saved: { team: "team-acme" } });
  assert.deepEqual(w.places.remembered(), { team: "team-acme" }, "no entry yet: the id alone");
  const bad = world({ saved: "garbage" });
  assert.equal(bad.places.remembered(), null);
  bad.failWrite = true;
  bad.places.remember({ team: "team-acme" });
  assert.equal(bad.log.length, 1);
  assert.deepEqual(bad.places.remembered(), { team: "team-acme" }, "kept in memory for this run");
  assert.equal(environments.reconcileTeams({ environments: [], activeId: "local" }, [], () => "x", HOME).state.activeId, "local");
});

test("a workspace of this computer's own or a server saved by hand is remembered as one place: the latest kept, My Cloud forgets it, and a team dropped or synced away leaves it alone", () => {
  const w = world();
  w.places.remember({ profile: "work" });
  assert.deepEqual(w.places.remembered(), { profile: "work" });
  assert.deepEqual(w.saved, { profile: "work" });
  w.places.remember({ server: "env-1" });
  assert.deepEqual([w.places.remembered(), w.saved], [{ server: "env-1" }, { server: "env-1" }], "one place at a time");
  w.places.remember({ profile: "default" });
  w.places.sync(connected([beta]));
  w.places.drop({ id: "team-acme", name: "Acme" });
  assert.deepEqual(w.places.remembered(), { profile: "default" }, "teams coming and going never touch it");
  w.places.remember(null);
  assert.equal(w.places.remembered(), null);
  assert.deepEqual(world({ saved: { profile: "work", team: "team-acme" } }).places.remembered(), { team: "team-acme" }, "a file naming two: the first kind wins");
  assert.equal(world({ saved: { profile: 7 } }).places.remembered(), null, "an id that isn't one: nothing");
});

const listedHome = (name) => parseCloudList([{ id: "c-home", name, color: null, role: "owner", tier: "pro", runsOn: "cloud", status: "ready", origin: HOME, teamId: null, primary: true }]);
const withHome = (name, clouds = listedHome(name)) => ({ ...connected([]), machine: { status: "ready", origin: HOME }, ...(clouds ? { clouds } : {}) });

test("My Cloud renamed in the Admin (Settings → Name and colour) is renamed here on the next session check; nothing else is", () => {
  const w = world({ state: { environments: [{ id: "c", kind: "remote", name: "My Cloud", origin: HOME, home: true }, { id: "s", kind: "remote", name: "Lab", origin: "https://lab.example.com" }], activeId: "c" } });
  w.places.sync(withHome("My Cloud"));
  assert.deepEqual(w.persisted, [], "the same name: nothing written");
  w.places.sync(withHome("Freedom Fox"));
  assert.deepEqual(w.state.environments.map((entry) => [entry.name, entry.home ?? false]), [["Freedom Fox", true], ["Lab", false]]);
  w.places.sync(withHome("Freedom Fox"));
  assert.equal(w.persisted.length, 1, "and once only");
  w.places.sync(withHome("Other", null));
  assert.equal(w.state.environments[0].name, "Freedom Fox", "an Admin without the list leaves the name as it was");
});

test("a listed name never renames a place that isn't home at the machine's address", () => {
  const w = world({ state: { environments: [{ id: "s", kind: "remote", name: "Saved by hand", origin: HOME }], activeId: "s" } });
  w.places.sync(withHome("Freedom Fox"));
  assert.equal(w.state.environments[0].name, "Saved by hand");
});

test("a name nobody chose in the setup sheet never hides the one the Admin lists, as the person's other devices show it", () => {
  let record = null;
  const look = createCloudLook({ store: { read: () => record, write: (value) => { record = value; } }, accountId: () => "acct-1", homeEntry: () => null, saveEntry: () => {} });
  look.save("My Cloud", "blue");
  const w = world({ homeName: (name) => look.homeName(name) });
  w.places.sync(withHome("Freedom Fox"));
  assert.equal(w.state.environments[0].name, "Freedom Fox", "named in the Admin before this app first saw it");
  w.places.sync(withHome("Studio"));
  assert.equal(w.state.environments[0].name, "Studio", "and followed from there");
  record = { accountId: "acct-1", name: "My Cloud", color: "blue", listed: "Freedom Fox" };
  w.places.sync(withHome("Freedom Fox"));
  assert.equal(w.state.environments[0].name, "Freedom Fox", "a computer that already kept My Cloud over it is put right");
});

test("the name chosen while setting up My Cloud stays when the Admin lists it under its own name, until it is renamed there", () => {
  let listed = null, record = null;
  const look = createCloudLook({ store: { read: () => record, write: (value) => { record = value; } }, accountId: () => "acct-1", homeEntry: () => null, saveEntry: () => {}, listedName: () => listed });
  look.save("Juniper Cloud", "teal");
  const w = world({ state: { environments: [{ id: "c", kind: "remote", name: "Juniper Cloud", origin: HOME, home: true }], activeId: "c" }, homeName: (name) => look.homeName(name) });
  w.places.sync(withHome("My Cloud"));
  assert.equal(w.state.environments[0].name, "Juniper Cloud", "the Admin's first name is not a rename");
  w.places.sync(withHome("My Cloud"));
  assert.equal(w.state.environments[0].name, "Juniper Cloud");
  w.places.sync(withHome("Freedom Fox"));
  assert.equal(w.state.environments[0].name, "Freedom Fox", "renamed in the Admin: its name wins");
  w.places.sync(withHome("Freedom Fox"));
  assert.equal(w.state.environments[0].name, "Freedom Fox");
  w.places.sync(withHome("A name longer than twenty-eight letters"));
  w.places.sync(withHome("A name longer than twenty-eight letters"));
  assert.equal(w.state.environments[0].name, "A name longer than twenty-eight letters", "renamed there again: still the Admin's name");
  listed = "Studio"; look.save("Juniper Cloud", "teal");
  w.places.sync(withHome("Studio"));
  assert.equal(w.state.environments[0].name, "Juniper Cloud", "chosen while the Admin listed it: that name is the one to compare");
  record = { accountId: "acct-1", name: "Old choice", color: "teal" };
  w.places.sync(withHome("Lab"));
  assert.equal(w.state.environments[0].name, "Lab", "a choice saved before the Admin name was kept: the Admin's name, as before");
});
