// Main's side of the sidebar's list of every place (places-together.mjs, behind `features.allPlaces`): a server's bot and
// a new bot there are asked for by the place's key, never a saved id or an address; the window's rail stands aside only
// while the list holds every circle it has; and a header's menu reaches a place's circle only for a place the list shows.
import assert from "node:assert/strict";
import { test } from "node:test";

import { installCloudRail } from "./cloud-rail.mjs";
import { createPlacesTogether, installPlacesTogether, parseArrangement } from "./places-together.mjs";

const CLOUD = "https://mine.cloud.test", A = "https://box.example.test";
const SELF = "00000000-0000-4000-8000-000000000000", ID_A = "a3f1c2d4-0000-4000-8000-000000000001", KEY_A = "s2813ad03";
const settle = () => new Promise((done) => setImmediate(done));
const response = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body), json: async () => body, headers: { get: () => null }, body: { cancel: async () => {} } });
const computer = { id: "local", name: "This computer", kind: "computer", opens: true, active: true }, cloud = { id: "home", name: "My Cloud", kind: "cloud", opens: true, cloudId: "c1" };
const server = { id: "a", name: "Server a", kind: "server", opens: true, renames: true, removable: true, forget: true };

function setup(over = {}) {
  const f = { flag: over.flag ?? true, shown: "computer", opened: [], made: [], read: 0, bots: [{ id: "ada", threadId: "t-ada", name: "Ada" }], circles: over.circles ?? [computer, cloud, server], cloudOrigin: "cloud" in over ? over.cloud : CLOUD, switch: { v: 1, on: true } };
  f.together = createPlacesTogether({
    pref: { read: () => f.switch, write: (value) => { f.switch = value; } },
    cloud: () => ({ origin: f.cloudOrigin, account: "acct-a", asleep: false }), computer: () => "computer:/data", powerChecked: async () => true,
    local: async (route) => (route === "/api/config" ? response(200, { features: { allPlaces: f.flag } }) : route === "/.well-known/openmausbot/environment" ? response(200, { environmentId: SELF }) : response(200, { bots: [] })),
    cloudFetch: async () => response(200, { bots: [{ id: "nova", threadId: "t-nova", name: "Nova" }], together: { newBot: true } }),
    shown: () => f.shown, focused: () => true, openPlace: () => new Promise(() => {}), send: () => {}, changed: () => {},
    ...(over.inPlace ? { inPlace: over.inPlace } : {}),
    now: () => f.clock ?? 1_000_000, setTimer: () => ({}), clearTimer: () => {}, later: () => ({}), cancelLater: () => {}, startQuietMs: 0,
    own: {
      environments: () => [{ id: "a", kind: "remote", name: "Server a", origin: A }], mine: () => CLOUD, seen: { read: () => null, write: () => {} },
      fetch: async (url) => {
        const { pathname } = new URL(url);
        if (pathname === "/.well-known/openmausbot/environment") return response(200, { environmentId: ID_A, capabilities: {} });
        if (pathname === "/api/auth/session") return response(200, { kind: "session", own: true, environmentId: ID_A });
        f.read += 1;
        return response(200, { bots: f.bots, together: { newBot: true } });
      },
      openServer: (id) => { f.opened.push(id); }, newBotThere: (id) => { f.made.push(id); return true; }, circles: () => f.circles, cloudCircle: () => "home",
    },
  });
  f.look = async () => {
    f.together.state("computer");
    for (let turn = 0; turn < 6; turn += 1) { await f.together.ownPlaces()?.settled(); await settle(); }
    return f.together.state("computer");
  };
  return f;
}

test("where the person put a server's bot is kept like any other place's", () => {
  const kept = parseArrangement([{ key: `${KEY_A}:ada`, section: "", after: "computer:scout" }, { key: "cloud:nova", section: "Lab", after: `${KEY_A}:ada` },
    { key: "sXYZ:ada", section: "", after: null }, { key: "s2813ad0:ada", section: "", after: null }, { key: "https://box.example.test:ada", section: "", after: null }]);
  assert.deepEqual(kept.map((entry) => entry.key), [`${KEY_A}:ada`, "cloud:nova"]);
});

test("a server's bot opens that server's page, by the place's key and a bot main listed there", async () => {
  const f = setup();
  const state = await f.look();
  assert.deepEqual(state.places.map((place) => place.key), ["computer", "cloud", KEY_A]);
  assert.equal(JSON.stringify(state).includes(A), false, "no address reaches the page");
  assert.equal(f.together.open("computer", "ada", KEY_A), true);
  await settle();
  assert.deepEqual(f.opened, ["a"]);
  assert.equal(f.together.open("computer", "ghost", KEY_A), false, "a bot main never listed there opens nothing");
  assert.equal(f.together.open("computer", "ada", "s00000000"), false, "nor does a place main does not list");
  assert.equal(f.together.open("cloud", "ada", KEY_A), false, "nor any page but this computer's");
  assert.equal(f.together.open("computer", "", KEY_A), true, "with no bot, the server's own page (to sign in again)");
  await settle();
  assert.deepEqual(f.opened, ["a", "a"]);
});

test("a new bot on a server goes through the place's key, and only while it answers", async () => {
  const f = setup();
  await f.look();
  assert.equal(await f.together.newBot("computer", KEY_A), true);
  assert.deepEqual(f.made, ["a"]);
  assert.equal(f.together.newBot("computer", "s00000000"), false);
  assert.equal(f.together.newBot("cloud", KEY_A), false);
  assert.deepEqual(f.made, ["a"]);
});

test("with a session for the server, a new bot there is the page's to make in place: nothing opens, and the bot it made is read once and opens here", async () => {
  const ensured = [];
  let ok = true;
  const inPlace = { ensure: async (options) => { ensured.push(options); return { ok }; }, close: async () => {}, reconcile: async () => {} };
  const f = setup({ inPlace });
  await f.look();
  assert.deepEqual(await f.together.newBot("computer", KEY_A), { place: KEY_A });
  assert.deepEqual(ensured, [{ place: KEY_A }]);
  assert.deepEqual(f.made, [], "the window goes nowhere");
  // New bot on… names the saved server; main finds its place itself.
  assert.deepEqual(await f.together.newBotInPlace("computer", "a"), { place: KEY_A });
  assert.equal(await f.together.newBotInPlace("computer", "elsewhere"), null);
  assert.equal(await f.together.newBotInPlace("cloud", "a"), null);

  // The page made "nova" there: main reads that place again once, and the bot it now lists opens in place.
  f.bots = [...f.bots, { id: "nova", threadId: "t-nova", name: "Nova" }];
  const before = f.read;
  assert.deepEqual(await f.together.openInPlace("computer", "nova", { place: KEY_A }), { ok: true });
  assert.equal(f.read, before + 1);
  // A bot the place does not list, with no new bot made since: nothing is read again for it.
  assert.deepEqual(await f.together.openInPlace("computer", "ghost", { place: KEY_A }), { ok: false });
  assert.equal(f.read, before + 1);

  // A session that can't be opened: the window goes to that server, as without it.
  ok = false;
  assert.equal(await f.together.newBot("computer", KEY_A), true);
  assert.deepEqual(f.made, ["a"]);
  assert.equal(await f.together.newBotInPlace("computer", "a"), null);
});

test("a new bot made long ago is not looked for again, and with the one list off nothing is made in place", async () => {
  const inPlace = { ensure: async () => ({ ok: true }), close: async () => {}, reconcile: async () => {} };
  const f = setup({ inPlace });
  f.clock = 1_000_000;
  await f.look();
  assert.deepEqual(await f.together.newBot("computer", KEY_A), { place: KEY_A });
  f.clock += 3 * 60_000;
  f.bots = [...f.bots, { id: "late", threadId: "t-late", name: "Late" }];
  const before = f.read;
  assert.deepEqual(await f.together.openInPlace("computer", "late", { place: KEY_A }), { ok: false });
  assert.equal(f.read, before);

  const off = setup({ flag: false, inPlace });
  await off.look();
  assert.equal(off.together.newBot("computer", KEY_A), false);
  assert.equal(await off.together.newBotInPlace("computer", "a"), null);
});

test("the page's channels take a place's key and nothing else for one", async () => {
  const f = setup(), handlers = new Map();
  await f.look();
  installPlacesTogether({ ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, asking: () => "local", together: f.together });
  assert.equal(handlers.get("places-together:open")({}, "ada", KEY_A), true);
  assert.equal(handlers.get("places-together:open")({}, "ada", "https://box.example.test"), false, "anything else names My Cloud, which has no such bot");
  assert.equal(await handlers.get("places-together:new-bot")({}, KEY_A), true);
  assert.equal(handlers.get("places-together:place-on-rail")({}, KEY_A).id, "a");
});

test("the rail stands aside only while this computer's page lists every circle it has", async () => {
  const f = setup();
  assert.equal(f.together.railCovered(), false, "nothing is listed before the places are read");
  assert.equal((await f.look()).railAside, true, "and the page is told, so its place switcher goes with it");
  assert.equal(f.together.railCovered(), true);
  f.shown = null;
  assert.equal(f.together.railCovered(), true, "a page loading leaves the rail as it was");
  f.shown = "other";
  assert.equal(f.together.railCovered(), false, "a server's own page gets the rail back, to leave by");
  f.shown = "computer";
  f.circles = [computer, cloud, server, { id: "team", name: "Design Studio", kind: "team", opens: true }];
  assert.equal(f.together.railCovered(), false, "a team's Cloud is on the rail alone");
  assert.equal("railAside" in f.together.state("computer"), false);
  f.circles = [computer, cloud, server, { id: "x", name: "Other", kind: "cloud", opens: true, account: "acct-b" }];
  assert.equal(f.together.railCovered(), false, "so is another account's place");
  f.circles = [computer, cloud, server];
  f.together.setPlace("computer", KEY_A, false);
  assert.equal(f.together.railCovered(), false, "and a place turned off, which the list no longer shows");
});

test("with the flag off, or one place, the rail stays", async () => {
  const off = setup({ flag: false });
  await off.look();
  assert.equal(off.together.railCovered(), false);
  assert.equal(off.together.placeOnRail("computer", "cloud"), null);
  assert.equal(off.together.listsCircle("home"), false);
});

test("a header's menu gets its place's circle, without what only main acts on, and only for a listed place", async () => {
  const f = setup();
  await f.look();
  assert.deepEqual(f.together.placeOnRail("computer", "cloud"), { id: "home", name: "My Cloud", kind: "cloud", opens: true });
  assert.equal(f.together.placeOnRail("computer", "computer").id, "local");
  assert.equal(f.together.placeOnRail("computer", KEY_A).renames, true);
  assert.equal(f.together.placeOnRail("computer", "s00000000"), null);
  assert.equal(f.together.placeOnRail("cloud", KEY_A), null, "My Cloud's page is told nothing of the rail");
  assert.deepEqual([f.together.listsCircle("a"), f.together.listsCircle("home"), f.together.listsCircle("team"), f.together.listsCircle("")], [true, true, false, false]);
});

test("a circle is renamed or removed from the rail's page, and from this computer's page only for a place its list shows", async () => {
  const handlers = new Map(), renamed = [];
  const places = [{ id: "a", name: "Server a", kind: "server", opens: true, renames: true, removable: true, forget: true }, { id: "b", name: "Server b", kind: "server", opens: true, renames: true, removable: true, forget: true }];
  installCloudRail({ ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, guard: (handler) => handler, trusted: () => true, lists: (event) => event.rail === true,
    acts: (event, id) => event.rail === true || (event.local === true && id === "a"), places: () => places, open: () => {}, add: { choices: () => ({}) }, account: () => null, clipboard: {}, openCloud: () => {}, targets: () => [],
    rename: (id, name) => { renamed.push([id, name]); return true; }, forget: async () => true });
  assert.deepEqual(handlers.get("workspaces:rename")({ local: true }, "a", "Mini"), { outcome: "saved" });
  assert.throws(() => handlers.get("workspaces:rename")({ local: true }, "b", "Other"), /only available in this app's window/);
  assert.deepEqual(await handlers.get("workspaces:remove")({ local: true }, "a"), { outcome: "removed" });
  assert.throws(() => handlers.get("workspaces:remove")({ local: true }, "b"), /only available in this app's window/);
  assert.deepEqual(handlers.get("workspaces:rename")({ rail: true }, "b", "Other"), { outcome: "saved" });
  assert.throws(() => handlers.get("workspaces:rename")({}, "a", "Nope"), /only available in this app's window/);
  assert.deepEqual((await handlers.get("workspaces:places")({ local: true })).places, [], "this computer's page still never reads the rail's list");
  assert.deepEqual(renamed, [["a", "Mini"], ["b", "Other"]]);
});
