import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { peerKey } from "../server/bot-link/protocol.ts";
import { isPlaceKey } from "../shared/place-ids.ts";
import { ownPlaceKey, parseSeen, PLACES_EVERY_MS, placesSeenFile, RECONNECTING_MS } from "./own-places.mjs";
import { createPlacesTogether, installPlacesTogether, PREVIEW_MAX } from "./places-together.mjs";

const CLOUD = "https://mine.cloud.test";
const SELF = "00000000-0000-4000-8000-000000000000";
const ID_A = "a3f1c2d4-0000-4000-8000-000000000001", ID_B = "a3f1c2d4-0000-4000-8000-000000000002", ID_C = "a3f1c2d4-0000-4000-8000-000000000003";
const KEY_A = "s2813ad03", KEY_B = "s2265ed27";
const A = "https://box.example.test", B = "https://other.example.test", TUNNEL = "http://127.0.0.1:47001";
const bot = (id, name, over = {}) => ({ id, threadId: `t-${id}`, name, title: "", color: "blue", mascotBody: "classic", ...over });
const said = (text) => [{ kind: "text", role: "bot", text }];
const settle = () => new Promise((done) => setImmediate(done));
const own = (environmentId, more = {}) => ({ environmentId, session: { status: 200, body: { kind: "session", own: true, environmentId } }, bots: [bot("ada", "Ada", { section: "Ops", messages: said("x".repeat(400)) })], ...more });
const saved = (id, origin, more = {}) => ({ id, kind: "remote", name: `Server ${id}`, origin, ...more });

function setup(over = {}) {
  const f = {
    switch: "switch" in over ? over.switch : { v: 1, on: true }, seen: over.seen ?? null, seenWrites: 0, seenReads: 0,
    environments: over.environments ?? [saved("a", A)], servers: over.servers ?? { [A]: own(ID_A) }, tunnels: over.tunnels ?? null, home: null,
    asked: [], local: [], cloudAsked: 0, changes: 0, clock: 1_000_000, focused: true, tick: null, computer: "computer" in over ? over.computer : "computer:/data",
  };
  const response = (status, body) => ({ ok: status < 400, status, text: async () => (body === undefined ? "" : JSON.stringify(body)), json: async () => body, headers: { get: () => null }, body: { cancel: async () => {} } });
  f.together = createPlacesTogether({
    pref: { read: () => f.switch, write: (value) => { f.switch = value; } },
    cloud: () => ({ origin: CLOUD, account: "acct-a", asleep: false }), computer: () => f.computer, powerChecked: async () => true,
    local: async (route) => {
      f.local.push(route);
      if (route === "/.well-known/openmausbot/environment") return response(200, { environmentId: SELF });
      return response(200, { bots: [bot("here", "Here")] });
    },
    cloudFetch: async () => { f.cloudAsked += 1; return response(200, { bots: [bot("nova", "Nova")], sections: ["Lab"], together: { newBot: true } }); },
    shown: () => "computer", focused: () => f.focused, openPlace: () => new Promise(() => {}), send: () => {}, changed: () => { f.changes += 1; },
    now: () => f.clock, setTimer: (run) => { f.tick = run; return {}; }, clearTimer: () => {}, later: () => ({}), cancelLater: () => {}, startQuietMs: 0,
    ...(over.links ? { links: over.links } : {}),
    ...(over.own === false ? {} : { own: {
      environments: () => f.environments, tunnels: () => f.tunnels, mine: () => CLOUD, home: () => f.home,
      seen: { read: () => { f.seenReads += 1; return f.seen; }, write: (value) => { f.seenWrites += 1; f.seen = JSON.parse(JSON.stringify(value)); } },
      fetch: async (url, init) => {
        const at = new URL(url), server = f.servers[at.origin];
        f.asked.push([at.origin, at.pathname, init]);
        if (!server || server.down) throw new Error("unreachable");
        if (at.pathname === "/.well-known/openmausbot/environment") return response(200, { environmentId: server.environmentId, capabilities: server.desktop ? { selfUpdate: "desktop-managed" } : { selfUpdate: "operator" } });
        if (at.pathname === "/api/auth/session") return response(server.session.status, server.session.body);
        if (at.pathname === "/api/bots") return response(server.botsStatus ?? 200, server.botsBody ?? { bots: server.bots, sections: ["Ops"], together: { newBot: true } });
        return response(404, {});
      },
    } }),
  });
  /** One look by this computer's page, with every read it starts finished; what the page is given after. */
  f.look = async () => {
    f.together.state("computer");
    for (let turn = 0; turn < 6; turn += 1) { await f.together.ownPlaces()?.settled(); await settle(); }
    return f.together.state("computer");
  };
  /** A minute on: every place is due again. */
  f.later = (ms = PLACES_EVERY_MS) => { f.clock += ms; };
  f.servers_ = (state) => (state.places ?? []).filter((place) => place.key.startsWith("s"));
  f.askedOf = (origin) => f.asked.filter(([at]) => at === origin).length;
  return f;
}

test("a server's key is the 8 hex the bot link knows it by, and one the place ids accept", () => {
  for (const id of [ID_A, ID_B, SELF, "anything at all"]) assert.equal(ownPlaceKey(id), `s${peerKey(id)}`);
  assert.equal(ownPlaceKey(ID_A), KEY_A);
  assert.equal(ownPlaceKey(ID_B), KEY_B);
  assert.equal(isPlaceKey(ownPlaceKey(ID_A)), true);
});

test("a server that says this sign-in is its one owner's is listed with its bots; one that does not, or was never signed in to, is not", async () => {
  const f = setup({ environments: [saved("a", A), saved("b", B), saved("c", "https://locked.example.test")],
    servers: { [A]: own(ID_A), [B]: { ...own(ID_B), session: { status: 200, body: { kind: "session", environmentId: ID_B } } }, "https://locked.example.test": { ...own(ID_C), session: { status: 401, body: { error: "sign in" } } } } });
  const state = await f.look();
  assert.deepEqual(state.places.map((place) => place.key), ["computer", "cloud", KEY_A]);
  assert.deepEqual(state.places[0], { key: "computer", kind: "this-computer", name: null, environmentId: null, state: "ready", lastSeenAt: null, bots: [], sections: [], newBot: true, here: true, home: true });
  assert.deepEqual(state.places[1].bots, state.other.bots, "My Cloud's entry is the list `other` has, read once");
  assert.equal(state.places[1].state, "ready");
  const place = state.places[2];
  assert.deepEqual({ ...place, bots: null }, { key: KEY_A, kind: "own-server", name: "Server a", environmentId: ID_A, state: "ready", lastSeenAt: f.clock, bots: null, sections: ["Ops"], newBot: true });
  assert.deepEqual(place.bots, [{ home: KEY_A, id: "ada", threadId: "t-ada", name: "Ada", section: "Ops", color: "blue", mascotBody: "classic", preview: "x".repeat(PREVIEW_MAX) }]);
  assert.equal(JSON.stringify(state).includes("example.test"), false, "no address reaches a page");
  assert.equal(f.asked.some(([origin, path]) => origin !== A && path === "/api/bots"), false, "bots are read only where ownership was proved");
  assert.deepEqual(f.seen.pins, { a: ID_A }, "only the proved server's identity is kept");
  for (const [, path, init] of f.asked) assert.deepEqual([init.credentials, init.redirect], [path === "/.well-known/openmausbot/environment" ? "omit" : "include", "error"], "who answers is asked with no sign-in; then this window's own, never followed elsewhere");
  for (const origin of [A, B]) assert.equal(f.asked.find(([at]) => at === origin)[1], "/.well-known/openmausbot/environment", "who answers is asked before this window's sign-in goes there");
  assert.equal(f.together.state("cloud").places, undefined, "My Cloud's page is told nothing of another server");
  assert.deepEqual(f.together.ownPlaces().place(KEY_A), { id: "a", origin: A, name: "Server a", environmentId: ID_A, state: "ready" });
  assert.equal(f.together.ownPlaces().row(KEY_A, "ada").id, "ada");
  assert.equal(f.together.ownPlaces().row(KEY_A, "nova"), null, "a page may only name a bot main listed for that place");
  assert.equal(f.together.ownPlaces().row(KEY_B, "ada"), null);
});

test("a team's Cloud, another Cloud of the account's, the home Cloud and My Cloud itself are never asked", async () => {
  const f = setup({ environments: [saved("t", "https://team.cloud.test", { team: { id: "t1", name: "Team" } }), saved("o", "https://second.cloud.test", { cloud: { id: "c2" } }),
    saved("h", "https://home.cloud.test", { home: true }), saved("m", CLOUD), { id: "p", kind: "local", name: "Work", dataDir: "/data/work" }],
    servers: { "https://team.cloud.test": own(ID_A), "https://second.cloud.test": own(ID_B), "https://home.cloud.test": own(ID_C), [CLOUD]: own(ID_C) } });
  const state = await f.look();
  assert.deepEqual(state.places.map((place) => place.key), ["computer", "cloud"]);
  assert.deepEqual(f.asked, []);
  assert.equal(f.seenWrites, 0);
});

test("this computer's own server saved by hand is not another place", async () => {
  const f = setup({ servers: { [A]: own(SELF) } });
  assert.deepEqual(f.servers_(await f.look()), []);
  assert.equal(f.asked.some(([, path]) => path === "/api/bots"), false);
  assert.deepEqual(f.seen?.pins ?? {}, {});
});

test("a server others now sign in to is dropped at once with what was kept for it, and comes back only when it is one person's again", async () => {
  const f = setup();
  assert.equal(f.servers_(await f.look()).length, 1);
  assert.equal(f.seen.seen["acct-a"][KEY_A].bots.length, 1);
  f.servers[A].session = { status: 200, body: { kind: "session", environmentId: ID_A } };
  f.later();
  const before = f.changes;
  assert.deepEqual(f.servers_(await f.look()), []);
  assert.ok(f.changes > before, "the page is told");
  assert.equal(f.seen.seen["acct-a"], undefined, "its kept rows go from the file");
  assert.equal(f.together.ownPlaces().place(KEY_A), null);
  assert.equal(f.together.ownPlaces().row(KEY_A, "ada"), null);
  const again = setup({ seen: f.seen, servers: f.servers });
  assert.deepEqual(f.servers_(again.together.state("computer")), [], "nothing of it is listed from the file after a restart");
  f.servers[A].session = own(ID_A).session;
  f.later();
  assert.equal(f.servers_(await f.look())[0].state, "ready");
});

test("another server answering at a saved address is dropped and never takes the first one's place", async () => {
  const f = setup();
  await f.look();
  f.servers[A] = own(ID_B);
  f.later();
  assert.deepEqual(f.servers_(await f.look()), []);
  assert.deepEqual(f.seen.pins, { a: ID_A }, "the identity kept is the first one, whatever answers later");
  assert.equal(f.seen.seen["acct-a"], undefined);
  assert.equal(f.asked.filter(([, path]) => path === "/api/bots").length, 1, "the other server's bots are never read");
  const since = f.asked.length;
  f.later();
  assert.deepEqual(f.servers_(await f.look()), [], "still dropped a minute on");
  assert.deepEqual(f.asked.slice(since).map(([, path, init]) => [path, init.credentials]), [["/.well-known/openmausbot/environment", "omit"]], "the other server is never sent this window's sign-in");
  // Signed out too, the changed identity is seen: the descriptor is public.
  f.servers[A].session = { status: 401, body: {} };
  f.later();
  assert.deepEqual(f.servers_(await f.look()), []);
  f.servers[A] = own(ID_A);
  f.later();
  assert.equal(f.servers_(await f.look())[0].key, KEY_A, "the first server, back at its address, is listed again");
});

test("a server that says one identity and signs in as another is never listed", async () => {
  const f = setup({ servers: { [A]: { ...own(ID_A), session: { status: 200, body: { kind: "session", own: true, environmentId: ID_B } } } } });
  assert.deepEqual(f.servers_(await f.look()), []);
  assert.deepEqual(f.seen?.pins ?? {}, {});
});

test("a place that can't be reached keeps the rows it gave last: reconnecting for two minutes, then offline, and through a restart without previews", async () => {
  const f = setup();
  const seenAt = f.clock;
  await f.look();
  f.servers[A].down = true;
  f.later();
  let [place] = f.servers_(await f.look());
  assert.equal(place.state, "reconnecting");
  assert.equal(place.bots[0].preview.length, PREVIEW_MAX, "the rows it gave last stay as they were");
  assert.equal(place.lastSeenAt, seenAt);
  const told = f.changes;
  f.later(RECONNECTING_MS);
  [place] = f.servers_(await f.look());
  assert.deepEqual([place.state, place.bots.length, place.lastSeenAt], ["offline", 1, seenAt]);
  assert.ok(f.changes > told, "the page is told it went offline");
  assert.equal(JSON.stringify(f.seen).includes("xxx"), false, "no preview is kept in the file");
  assert.deepEqual(f.seen.seen["acct-a"][KEY_A], { name: "Server a", kind: "own-server", lastSeenAt: seenAt, bots: [{ id: "ada", threadId: "t-ada", name: "Ada", look: { color: "blue", mascotBody: "classic" }, section: "Ops" }] });

  const restarted = setup({ seen: f.seen, servers: f.servers });
  restarted.focused = false;
  [place] = restarted.servers_(await restarted.look());
  assert.deepEqual(place, { key: KEY_A, kind: "own-server", name: "Server a", environmentId: ID_A, state: "reconnecting", lastSeenAt: seenAt, sections: [], newBot: false,
    bots: [{ home: KEY_A, id: "ada", threadId: "t-ada", name: "Ada", section: "Ops", color: "blue", mascotBody: "classic" }] });
  assert.deepEqual(restarted.asked, [], "and it is not asked while the window is not in use");

  f.servers[A].down = false;
  f.later();
  [place] = f.servers_(await f.look());
  assert.deepEqual([place.state, place.lastSeenAt], ["ready", f.clock]);
});

test("a never-proved server that can't be reached, or another account's kept rows, list nothing", async () => {
  const unreachable = setup({ servers: { [A]: { ...own(ID_A), down: true } } });
  assert.deepEqual(unreachable.servers_(await unreachable.look()), []);
  assert.equal(unreachable.seenWrites, 0);
  const other = setup({ servers: { [A]: { ...own(ID_A), down: true } }, seen: { v: 1, pins: { a: ID_A }, seen: { "acct-b": { [KEY_A]: { name: "Server a", kind: "own-server", lastSeenAt: 5, bots: [{ id: "ada", threadId: "t-ada", name: "Ada", look: {} }] } } } } });
  assert.deepEqual(other.servers_(await other.look()), [], "rows are kept by account");
  assert.equal(other.seen.seen["acct-b"][KEY_A].bots.length, 1, "and the other account's stay");
});

test("a sign-in that ended there reads as signed out and keeps the rows; a server that does not list bots this app reads is outdated", async () => {
  const f = setup();
  await f.look();
  f.servers[A].session = { status: 401, body: { error: "Sign in" } };
  f.later();
  let [place] = f.servers_(await f.look());
  assert.deepEqual([place.state, place.bots.length], ["signed-out", 1]);
  assert.equal(f.asked.filter(([, path]) => path === "/api/bots").length, 1, "nothing is read without the sign-in");
  f.servers[A].session = { status: 403, body: {} };
  f.later();
  assert.equal(f.servers_(await f.look())[0].state, "signed-out");
  f.servers[A].session = own(ID_A).session;
  f.servers[A].botsStatus = 404;
  f.later();
  [place] = f.servers_(await f.look());
  assert.deepEqual([place.state, place.bots.length], ["outdated", 1]);
  f.servers[A].botsStatus = 200;
  f.servers[A].botsBody = { ok: true };
  f.later();
  assert.equal(f.servers_(await f.look())[0].state, "outdated");
});

test("with no places of the person's own wired in, no place can be turned off", async () => {
  const plain = setup({ own: false });
  await plain.look();
  assert.throws(() => plain.together.setPlace("computer", "cloud", false));
});

test("with the switch off, or never chosen, nothing is asked at all: not this computer's server, not a server, not the file", async () => {
  for (const kept of [{ v: 1, on: false }, null, { v: 1, choices: { "acct-a": false } }]) {
    const f = setup({ switch: kept, seen: { v: 1, pins: { a: ID_A }, seen: { "acct-a": { [KEY_A]: { name: "Server a", kind: "own-server", lastSeenAt: 5, bots: [] } } } } });
    const state = await f.look();
    f.tick?.();
    await settle();
    assert.equal(state.places, undefined);
    assert.deepEqual([f.asked, f.local, f.seenReads, f.seenWrites, f.cloudAsked], [[], [], 0, 0, 0]);
  }
});

test("turning the switch off forgets every server's rows, here and in the file, and keeps which server each saved place is", async () => {
  const f = setup();
  await f.look();
  const asked = f.asked.length;
  assert.equal(f.together.set("computer", false).places, undefined);
  assert.deepEqual(f.seen, { v: 1, pins: { a: ID_A }, seen: {} });
  f.later();
  await f.look();
  assert.equal(f.asked.length, asked);
});

test("a place turned off in `places` is named, never asked and lists no bots; the switch file keeps what it does not know", async () => {
  const pinned = { v: 1, pins: { a: ID_A }, seen: { "acct-a": { [KEY_A]: { name: "Server a", kind: "home-computer", lastSeenAt: 7, bots: [{ id: "ada", threadId: "t-ada", name: "Ada", look: {} }] } } } };
  const f = setup({ switch: { v: 1, on: true, places: { [KEY_A]: false }, later: { kept: true } }, seen: pinned });
  let [place] = f.servers_(await f.look());
  assert.deepEqual(place, { key: KEY_A, kind: "home-computer", name: "Server a", environmentId: ID_A, state: "offline", lastSeenAt: 7, bots: [], sections: [], newBot: false, off: true });
  assert.deepEqual(f.asked, [], "a place turned off is not asked");
  assert.equal(f.together.ownPlaces().place(KEY_A), null);
  assert.equal(f.together.ownPlaces().row(KEY_A, "ada"), null);
  assert.equal(f.seen.seen["acct-a"], undefined, "its kept rows go");

  f.together.setPlace("computer", KEY_A, true);
  assert.deepEqual(f.switch, { v: 1, on: true, places: {}, later: { kept: true } });
  [place] = f.servers_(await f.look());
  assert.deepEqual([place.state, place.off, place.bots.length], ["ready", undefined, 1]);

  f.together.setPlace("computer", KEY_A, false);
  assert.deepEqual(f.switch.places, { [KEY_A]: false });
  const asked = f.asked.length;
  f.later();
  [place] = f.servers_(await f.look());
  assert.deepEqual([place.off, place.bots], [true, []]);
  assert.equal(f.asked.length, asked);

  f.together.setPlace("computer", "cloud", false);
  const cloudOff = await f.look();
  assert.deepEqual([cloudOff.places[1].off, cloudOff.places[1].bots, cloudOff.other.bots.length], [true, [], 1], "My Cloud turned off lists no bots in `places`; `other` stays as it was");
  assert.deepEqual(f.switch.later, { kept: true });
  assert.throws(() => f.together.setPlace("cloud", KEY_A, true), /this computer's page/);
  assert.throws(() => f.together.setPlace("computer", KEY_B, false), /this computer's page/, "only a place main knows");
  assert.throws(() => f.together.setPlace("computer", "https://box.example.test", false));
});

test("only this computer's page turns a place off over the bridge", async () => {
  const f = setup(), handlers = new Map();
  await f.look();
  installPlacesTogether({ ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, asking: (event) => event.page, together: f.together });
  assert.throws(() => handlers.get("places-together:place")({ page: "cloud" }, KEY_A, false));
  assert.throws(() => handlers.get("places-together:place")({ page: null }, KEY_A, false));
  assert.equal(handlers.get("places-together:place")({ page: "local" }, KEY_A, false).places[2].off, true);
});

test("each place is asked at most once a minute, and never while the window is not the one in use", async () => {
  const f = setup();
  await f.look();
  const once = f.asked.length;
  assert.equal(once, 3, "its sign-in, its identity and its bots");
  await f.look();
  f.later(PLACES_EVERY_MS - 1);
  f.tick();
  await f.look();
  assert.equal(f.asked.length, once);
  f.later(1);
  f.focused = false;
  f.tick();
  await f.look();
  assert.equal(f.asked.length, once, "not while the window is elsewhere");
  f.focused = true;
  f.tick();
  await f.look();
  assert.equal(f.asked.length, once * 2);
  assert.equal(f.seenWrites, 1, "a place that gave the same bots a minute later is not written again");
});

test("a server set up over ssh is asked only while its tunnel is up", async () => {
  const f = setup({ environments: [saved("s", TUNNEL, { ssh: { target: "box", remotePort: 3000, localPort: 47001, folder: "~/mausbot" } })], servers: { [TUNNEL]: own(ID_A) }, tunnels: { s: { state: "connecting" } } });
  assert.deepEqual(f.servers_(await f.look()), []);
  assert.deepEqual(f.asked, [], "never while the tunnel is not up: something else may hold that port");
  f.tunnels = {};
  f.later();
  await f.look();
  assert.deepEqual(f.asked, []);
  f.tunnels = { s: { state: "up" } };
  f.later();
  assert.deepEqual(f.servers_(await f.look()).map((place) => [place.key, place.state]), [[KEY_A, "ready"]]);
  const asked = f.asked.length;
  f.tunnels = { s: { state: "connecting" } };
  f.later();
  assert.equal(f.servers_(await f.look())[0].state, "reconnecting");
  f.later(RECONNECTING_MS * 2);
  assert.equal(f.servers_(await f.look())[0].state, "reconnecting", "a tunnel still connecting is still reconnecting");
  f.tunnels = { s: { state: "down", problem: "unreachable" } };
  f.later();
  assert.equal(f.servers_(await f.look())[0].state, "reconnecting");
  f.later(RECONNECTING_MS);
  assert.equal(f.servers_(await f.look())[0].state, "offline");
  assert.equal(f.asked.length, asked);
  // The tunnel answers as the server's own loopback once the window's sign-in is gone: not this window's sign-in.
  f.tunnels = { s: { state: "up" } };
  f.servers[TUNNEL].session = { status: 200, body: { kind: "loopback", scopes: ["admin"], environmentId: ID_A } };
  f.later();
  const [place] = f.servers_(await f.look());
  assert.equal(place.state, "signed-out");
  assert.equal(f.asked.filter(([, path]) => path === "/api/bots").length, 1);
});

test("a computer at home is its own kind, the home server is marked, and two addresses of one server are one place", async () => {
  const f = setup({ environments: [saved("a", A), saved("b", B), saved("again", "https://box-again.example.test")],
    servers: { [A]: own(ID_A), [B]: { ...own(ID_B), desktop: true }, "https://box-again.example.test": own(ID_A) } });
  f.home = { id: "a", origin: A, environmentId: ID_A, name: "Server a" };
  const state = await f.look();
  assert.deepEqual(f.servers_(state).map((place) => [place.key, place.kind, place.home === true]), [[KEY_A, "own-server", true], [KEY_B, "home-computer", false]]);
  assert.equal(state.places[0].home, undefined, "one home at most");
  assert.deepEqual(f.seen.pins, { a: ID_A, b: ID_B });
  f.environments = [saved("again", "https://box-again.example.test"), saved("a", A), saved("b", B)];
  f.later();
  assert.deepEqual(f.servers_(await f.look()).map((place) => place.key), [KEY_A, KEY_B], "still one place for that server, whichever address is saved first");
});

test("with a server of their own as home, this computer's page lists it though this computer joins nothing", async () => {
  const f = setup({ computer: null });
  f.home = { id: "a" };
  const state = await f.look();
  assert.deepEqual([state.other, state.available], [null, false]);
  assert.deepEqual(state.places.map((place) => [place.key, place.home === true]), [["computer", false], [KEY_A, true]]);
  assert.equal(f.cloudAsked, 0);
});

test("a saved place that was forgotten takes its identity and rows with it", async () => {
  const f = setup({ environments: [saved("a", A), saved("b", B)], servers: { [A]: own(ID_A), [B]: own(ID_B) } });
  await f.look();
  f.environments = [saved("b", B)];
  f.later();
  assert.deepEqual(f.servers_(await f.look()).map((place) => place.key), [KEY_B]);
  assert.deepEqual(f.seen.pins, { b: ID_B });
  assert.deepEqual(Object.keys(f.seen.seen["acct-a"]), [KEY_B]);
});

test("main hands it the saved places, each tunnel's state and where the rows are kept, on the line it already had", () => {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  assert.match(main, /createPlacesTogether\(\{ turnedOn: togetherCommands, own: \{ environments: \(\) => environmentsState\.environments, fetch: \(\.\.\.args\) => session\.defaultSession\.fetch\(\.\.\.args\), tunnels: \(\) => \{ try \{ return sshServers\.view\(\); \} catch \{ return null; \} \}, mine: \(\) => myCloud\(\), home: \(\) => ownHome\?\.home\(\) \?\? null, seenFile: path\.join\(app\.getPath\("userData"\), "places-seen\.json"\)/);
  assert.equal(main.includes("own-places.mjs"), false, "wired from places-together alone");
  assert.match(readFileSync(new URL("./server-install-main.mjs", import.meta.url), "utf8"), /view: \(\) => tunnels\.view\(\),/);
});

test("the file is read back strictly, and written for this person only", () => {
  assert.deepEqual(parseSeen({ v: 2, pins: { a: ID_A } }), { v: 1, pins: {}, seen: {} });
  assert.deepEqual(parseSeen({ v: 1, pins: { a: ID_A, b: "not-an-id", c: 5 }, seen: { who: { [KEY_A]: { name: "Box", kind: "own-server", lastSeenAt: "soon",
    bots: [{ id: "ada", threadId: "t", name: " Ada ", look: { color: "blue", mascotBody: "<script>" }, preview: "secret", section: "Ops" }, { id: "no name", threadId: "t", name: "x" }, null] },
    "cloud": { name: "x", kind: "own-server", bots: [] }, [KEY_B]: { name: "x", kind: "team", bots: [] } }, bad: [] } }),
  { v: 1, pins: { a: ID_A }, seen: { who: { [KEY_A]: { name: "Box", kind: "own-server", lastSeenAt: null, bots: [{ id: "ada", threadId: "t", name: "Ada", look: { color: "blue" }, section: "Ops" }] } } } });
  const dir = mkdtempSync(join(tmpdir(), "own-places-"));
  try {
    const store = placesSeenFile(join(dir, "places-seen.json"));
    assert.equal(store.read(), null);
    store.write({ v: 1, pins: { a: ID_A }, seen: {} });
    assert.deepEqual(store.read(), { v: 1, pins: { a: ID_A }, seen: {} });
    if (process.platform !== "win32") assert.equal(statSync(join(dir, "places-seen.json")).mode & 0o777, 0o600);
    assert.equal(readFileSync(join(dir, "places-seen.json"), "utf8").includes("https://"), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("each server says how its links stand, and Settings' commands go only between places listed and on", async () => {
  const sets = [];
  const between = { read: async () => [{ from: "cloud", to: KEY_A, on: false, state: "ready" }], set: async (...args) => { sets.push(args); return []; } };
  const lent = [];
  const f = setup({ links: { place: (key, id) => (key === KEY_A && id === ID_A ? { link: "linked", cloud: "asleep" } : null), commands: () => between, cloudsHere: async (on) => { lent.push(on); } } });
  const state = await f.look();
  assert.deepEqual(state.places.find((place) => place.key === KEY_A).link, { link: "linked", cloud: "asleep" });
  assert.equal(state.places.some((place) => place.key !== KEY_A && "link" in place), false, "only a server says it");
  assert.deepEqual(await f.together.commandsBetween("computer"), [{ from: "cloud", to: KEY_A, on: false, state: "ready" }]);
  assert.deepEqual(await f.together.commandsBetween("cloud"), [], "My Cloud's own page is never given them");
  await f.together.setCommandsBetween("computer", "cloud", KEY_A, true);
  await f.together.setCommandsBetween("computer", KEY_A, "cloud", false);
  assert.deepEqual(sets, [["cloud", KEY_A, true], [KEY_A, "cloud", false]]);
  // The Clouds' own switch for this computer: lending's, turned after its row asked, from this computer's page alone.
  await f.together.setCommandsBetween("computer", "cloud", "computer", true);
  await assert.rejects(f.together.setCommandsBetween("cloud", "cloud", "computer", true), /this computer's page/);
  assert.deepEqual(lent, [true]);
  await assert.rejects(f.together.setCommandsBetween("cloud", "cloud", KEY_A, true), /this computer's page/);
  await assert.rejects(f.together.setCommandsBetween("computer", "cloud", KEY_B, true), /this computer's page/, "only a server main lists");
  await assert.rejects(f.together.setCommandsBetween("computer", KEY_A, KEY_A, true), /this computer's page/);
  // A place turned off has no switches.
  f.together.setPlace("computer", KEY_A, false);
  assert.equal("link" in ((await f.look()).places.find((place) => place.key === KEY_A) ?? {}), false);
  await assert.rejects(f.together.setCommandsBetween("computer", "cloud", KEY_A, true), /this computer's page/);
  f.together.setPlace("computer", KEY_A, true);
  // The person's places apart: no line, and no switch.
  f.together.set("computer", false);
  assert.equal((await f.look()).places, undefined);
  assert.deepEqual(await f.together.commandsBetween("computer"), []);
  await assert.rejects(f.together.setCommandsBetween("computer", "cloud", KEY_A, true), /this computer's page/);
  await assert.rejects(f.together.setCommandsBetween("computer", "cloud", "computer", true), /this computer's page/);
  assert.equal(sets.length, 2);
  assert.deepEqual(lent, [true]);
});

test("a read outside the minute's pacing, after a bot was made at a place, lists it at once; with the switch off it asks nobody", async () => {
  const f = setup();
  await f.look();
  const own = f.together.ownPlaces();
  f.servers[A].bots = [...f.servers[A].bots, bot("nova", "Nova")];
  assert.equal(own.row(KEY_A, "nova"), null);
  const before = f.askedOf(A);
  await own.again();
  assert.equal(own.row(KEY_A, "nova")?.name, "Nova");
  assert.ok(f.askedOf(A) > before);

  const off = setup({ switch: { v: 1, on: false } });
  await off.look();
  await off.together.ownPlaces().again();
  assert.equal(off.asked.length, 0);
});

test("own server rows carry bounded raster avatar pictures without leaking paths or persisting blobs", async () => {
  const pngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  let seen = null;
  let clock = 1_000_000;
  const g = createPlacesTogether({
    pref: { read: () => ({ v: 1, on: true }), write: () => {} },
    cloud: () => ({ origin: CLOUD, account: "acct-a", asleep: false }), computer: () => "computer:/data", powerChecked: async () => true,
    local: async (route) => (route === "/.well-known/openmausbot/environment"
      ? { ok: true, status: 200, json: async () => ({ environmentId: SELF }), headers: { get: () => null }, body: { cancel: async () => {} } }
      : { ok: true, status: 200, json: async () => ({ bots: [] }), headers: { get: () => null }, body: { cancel: async () => {} } }),
    cloudFetch: async () => ({ ok: true, status: 200, json: async () => ({ bots: [] }), headers: { get: () => null }, body: { cancel: async () => {} } }),
    shown: () => "computer", focused: () => true, openPlace: () => new Promise(() => {}), send: () => {}, changed: () => {},
    now: () => clock, setTimer: () => ({}), clearTimer: () => {}, later: () => ({}), cancelLater: () => {}, startQuietMs: 0,
    own: {
      environments: () => [saved("a", A)], tunnels: () => null, mine: () => CLOUD, home: () => null,
      seen: { read: () => seen, write: (value) => { seen = JSON.parse(JSON.stringify(value)); } },
      fetch: async (url) => {
        const at = new URL(url);
        if (at.pathname === "/.well-known/openmausbot/environment") return { ok: true, status: 200, text: async () => JSON.stringify({ environmentId: ID_A, capabilities: { selfUpdate: "operator" } }) };
        if (at.pathname === "/api/auth/session") return { ok: true, status: 200, text: async () => JSON.stringify({ kind: "session", own: true, environmentId: ID_A }) };
        if (at.pathname === "/api/bots") return { ok: true, status: 200, text: async () => JSON.stringify({ bots: [bot("ada", "Ada", { avatarUrl: "/api/attachments/ada.png", avatarCrop: "rounded", avatarZoom: 1.8, avatarFocusX: 0.3, avatarFocusY: 0.7 })] }) };
        if (at.pathname === "/api/attachments/ada.png" && at.search === "?side=288") {
          return { ok: true, status: 200, headers: { get: () => String(pngBytes.byteLength) }, arrayBuffer: async () => pngBytes, body: { cancel: async () => {} } };
        }
        return { ok: false, status: 404, text: async () => "{}", body: { cancel: async () => {} } };
      },
    },
  });
  g.state("computer");
  for (let turn = 0; turn < 6; turn += 1) { await g.ownPlaces()?.settled(); await settle(); }
  const ownRow = g.state("computer").places.find((place) => place.key === KEY_A).bots[0];
  assert.deepEqual(ownRow, {
    home: KEY_A, id: "ada", threadId: "t-ada", name: "Ada", color: "blue", mascotBody: "classic",
    avatarPicture: `data:image/png;base64,${pngBytes.toString("base64")}`,
    avatarCrop: "rounded", avatarZoom: 1.8, avatarFocusX: 0.3, avatarFocusY: 0.7,
  });
  assert.equal(JSON.stringify(ownRow).includes("/api/attachments/"), false);
  assert.equal(JSON.stringify(seen).includes("data:image/"), false);
});

test("own server bot lists publish and again() resolves without waiting for slow uncached avatar downloads, stopping queued fetches when turned off", async () => {
  const pngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  const release = [];
  const imgRequests = [];
  let on = true;
  let clock = 1_000_000;
  const g = createPlacesTogether({
    pref: { read: () => ({ v: 1, on }), write: (v) => { on = v.on; } },
    cloud: () => ({ origin: CLOUD, account: "acct-a", asleep: false }), computer: () => "computer:/data", powerChecked: async () => true,
    local: async (route) => (route === "/.well-known/openmausbot/environment"
      ? { ok: true, status: 200, json: async () => ({ environmentId: SELF }), headers: { get: () => null }, body: { cancel: async () => {} } }
      : { ok: true, status: 200, json: async () => ({ bots: [] }), headers: { get: () => null }, body: { cancel: async () => {} } }),
    cloudFetch: async () => ({ ok: true, status: 200, json: async () => ({ bots: [] }), headers: { get: () => null }, body: { cancel: async () => {} } }),
    shown: () => "computer", focused: () => true, openPlace: () => new Promise(() => {}), send: () => {}, changed: () => {},
    now: () => clock, setTimer: () => ({}), clearTimer: () => {}, later: () => ({}), cancelLater: () => {}, startQuietMs: 0,
    own: {
      environments: () => [saved("a", A), saved("b", B)], tunnels: () => null, mine: () => CLOUD, home: () => null,
      seen: { read: () => null, write: () => {} },
      fetch: async (url) => {
        const at = new URL(url);
        const id = at.origin === A ? ID_A : ID_B;
        if (at.pathname === "/.well-known/openmausbot/environment") return { ok: true, status: 200, text: async () => JSON.stringify({ environmentId: id, capabilities: { selfUpdate: "operator" } }) };
        if (at.pathname === "/api/auth/session") return { ok: true, status: 200, text: async () => JSON.stringify({ kind: "session", own: true, environmentId: id }) };
        if (at.pathname === "/api/bots") {
          const bots = at.origin === A
            ? Array.from({ length: 6 }, (_, i) => bot(`a${i}`, `A${i}`, { avatarUrl: `/api/attachments/a${i}.png`, avatarCrop: "circle" }))
            : [bot("b0", "B0")];
          return { ok: true, status: 200, text: async () => JSON.stringify({ bots }) };
        }
        if (at.pathname.startsWith("/api/attachments/")) {
          imgRequests.push(at.pathname);
          await new Promise((done) => release.push(done));
          return { ok: true, status: 200, headers: { get: () => String(pngBytes.byteLength) }, arrayBuffer: async () => pngBytes, body: { cancel: async () => {} } };
        }
        return { ok: false, status: 404, text: async () => "{}", body: { cancel: async () => {} } };
      },
    },
  });
  g.state("computer");
  for (let turn = 0; turn < 6; turn += 1) { await g.ownPlaces()?.settled(); await settle(); }
  const places = g.state("computer").places;
  assert.equal(places.find((place) => place.key === KEY_A)?.state, "ready");
  assert.equal(places.find((place) => place.key === KEY_A)?.bots.length, 6);
  assert.equal(places.find((place) => place.key === KEY_B)?.state, "ready");
  assert.equal(places.find((place) => place.key === KEY_B)?.bots[0].name, "B0");
  assert.equal(imgRequests.length, 4);

  // again() resolves without waiting for the hanging avatar requests, and turning off stops queued waves.
  await g.ownPlaces().again();
  const afterAgain = imgRequests.length;
  g.ownPlaces().switchedOff();
  on = false;
  while (release.length) release.shift()();
  await settle();
  await settle();
  assert.equal(imgRequests.length, afterAgain);
});
