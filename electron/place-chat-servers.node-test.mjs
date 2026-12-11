// A bot on a server of the person's own opened in place: main's session at that server (place-chat-main.mjs), and the
// channels a page asks through (places-together.mjs), against stand-in servers.
import assert from "node:assert/strict";
import test from "node:test";

import { createNewBotThere } from "./new-bot-there.mjs";
import { ownPlaceKey, PLACES_EVERY_MS } from "./own-places.mjs";
import { createPlaceChatMain, PLACE_CHAT_LABEL } from "./place-chat-main.mjs";
import { createPlacesTogether, installPlacesTogether } from "./places-together.mjs";

const CLOUD = "https://mine.cloud.test";
const SELF = "00000000-0000-4000-8000-000000000000";
const ID_A = "a3f1c2d4-0000-4000-8000-000000000001", ID_B = "a3f1c2d4-0000-4000-8000-000000000002";
const KEY_A = ownPlaceKey(ID_A), KEY_B = ownPlaceKey(ID_B);
const A = "https://box.example.test", B = "https://other.example.test", TUNNEL = "http://127.0.0.1:47001";
const settle = async () => { for (let turn = 0; turn < 8; turn += 1) await new Promise((done) => setImmediate(done)); };
const response = (status, body) => ({ ok: status < 400, status, text: async () => (body === undefined ? "" : JSON.stringify(body)), json: async () => body, headers: { get: () => null }, body: { cancel: async () => {} } });
const bot = (id, name) => ({ id, threadId: `t-${id}`, name, title: "", color: "blue", mascotBody: "classic" });

/** Stand-in servers by address: each says who it is, whether this window's sign-in is its owner's, and mints sessions. */
function world(servers) {
  const w = { servers, asked: [], minted: 0 };
  w.fetch = async (url, init = {}) => {
    const at = new URL(url), server = w.servers[at.origin], route = `${init.method ?? "GET"} ${at.pathname}`;
    w.asked.push({ origin: at.origin, route, credentials: init.credentials, authorization: init.headers?.authorization ?? null, body: init.body ? JSON.parse(init.body) : null });
    if (!server || server.down) throw new Error("unreachable");
    if (route === "GET /.well-known/openmausbot/environment") return response(200, { environmentId: server.environmentId, capabilities: {} });
    if (route === "GET /api/auth/session") return server.signedOut ? response(401, { error: "unauthorized" }) : response(200, { kind: "session", environmentId: server.environmentId, ...(server.own === false ? {} : { own: true }) });
    if (route === "GET /api/bots") return response(200, { bots: server.bots ?? [bot("ada", "Ada")], sections: [], together: { newBot: true } });
    if (route === "POST /api/auth/pairing") return init.credentials === "include" && !server.signedOut ? response(200, { id: "p1", code: `CODE-${w.minted + 1}` }) : response(401, {});
    if (route === "POST /api/auth/pair") {
      if (server.pair) return server.pair();
      w.minted += 1;
      return response(200, { token: `omb_sess_minted-token-${w.minted}`, session: { id: `device-${w.minted}` }, environment: { environmentId: server.pairedAs ?? server.environmentId } });
    }
    if ((init.method ?? "GET") === "DELETE" && at.pathname.startsWith("/api/auth/sessions/")) return init.credentials === "include" && !server.signedOut ? response(server.gone?.includes(at.pathname) ? 404 : 200, { ok: true }) : response(401, {});
    if (route === "POST /api/auth/logout") return response(200, { ok: true });
    return response(404, {});
  };
  w.of = (origin, route) => w.asked.filter((one) => one.origin === origin && (!route || one.route === route));
  w.tokensSentTo = (origin) => w.of(origin).map((one) => one.authorization).filter(Boolean);
  return w;
}

function chat(over = {}) {
  const w = world(over.servers ?? { [A]: { environmentId: ID_A } });
  const f = { w, told: [], grants: 0, made: over.made ?? { value: null }, signInChanged: null, timers: [], places: over.places ?? { [KEY_A]: { id: "a", origin: A, name: "Mac mini", environmentId: ID_A, state: "ready" } }, tunnels: over.tunnels ?? {} };
  f.chat = createPlaceChatMain({
    cloud: () => ({ origin: CLOUD, account: "acct-a", asleep: false }),
    grant: async () => { f.grants += 1; return { origin: CLOUD, code: "cloud-code" }; },
    wake: async () => {},
    server: () => ({ postMessage: (message) => f.told.push(message) }),
    fetch: w.fetch,
    servers: { place: (key) => f.places[key] ?? null, tunnel: (id) => (id in f.tunnels ? f.tunnels[id] : null) },
    made: { read: () => f.made.value, write: (value) => { f.made.value = JSON.parse(JSON.stringify(value)); } },
    signIns: (changed) => { f.signInChanged = changed; },
    later: (run) => { f.timers.push(run); return {}; }, cancelLater: () => {},
    delay: async () => {},
  });
  return f;
}

test("a server's session is minted on the click with this window's sign-in there, kept in memory and told to this computer's server by its key", async () => {
  const f = chat();
  await settle();
  assert.deepEqual([f.w.asked, f.told], [[], []], "nothing at start");
  assert.deepEqual(await f.chat.ensure({ place: KEY_A }), { ok: true });
  assert.deepEqual(f.w.asked.map((one) => one.route).sort(), ["GET /.well-known/openmausbot/environment", "GET /.well-known/openmausbot/environment", "GET /api/auth/session", "POST /api/auth/pair", "POST /api/auth/pairing"]);
  assert.deepEqual([f.w.asked[0].route, f.w.asked[0].credentials], ["GET /.well-known/openmausbot/environment", "omit"], "who it is, asked first and without any sign-in");
  const [pairing] = f.w.of(A, "POST /api/auth/pairing"), [pair] = f.w.of(A, "POST /api/auth/pair");
  assert.equal(pairing.credentials, "include", "the code is made as the window's own sign-in");
  assert.deepEqual(pairing.body, { label: PLACE_CHAT_LABEL }, "the owner's own scopes: no narrower, no access token");
  assert.equal(pair.credentials, "omit");
  assert.deepEqual(pair.body, { code: "CODE-1", label: PLACE_CHAT_LABEL });
  assert.ok(f.w.asked.findIndex((one) => one.route === "GET /api/auth/session") < f.w.asked.findIndex((one) => one.route === "POST /api/auth/pairing"), "who it is, asked before the code is made");
  assert.deepEqual(f.told, [{ type: "openmausbot:place-session", place: KEY_A, origin: A, token: "omb_sess_minted-token-1", name: "Mac mini" }]);
  assert.equal(f.chat.open(KEY_A), true);
  assert.equal(f.chat.open(), false, "My Cloud's session is its own");
  assert.equal(f.grants, 0, "the Admin is never asked for a server");
  // The next click reuses it, and tells the server again (it may have restarted since).
  f.w.asked.length = 0;
  assert.deepEqual(await f.chat.ensure({ place: KEY_A }), { ok: true });
  assert.deepEqual(f.w.asked, []);
  assert.equal(f.told.length, 2);
});

test("only a server main lists under that key: any other key asks nothing of anyone", async () => {
  const f = chat();
  for (const place of [KEY_B, "computer", "s123", "sZZZZZZZZ", `${KEY_A}x`, A]) assert.deepEqual(await f.chat.ensure({ place }), { ok: false }, place);
  assert.deepEqual([f.w.asked, f.told], [[], []]);
});

test("a server that is not this person's own right now, or not the one listed, is never asked for a code", async () => {
  for (const server of [{ environmentId: ID_A, own: false }, { environmentId: ID_B }, { environmentId: ID_A, signedOut: true }]) {
    const f = chat({ servers: { [A]: server } });
    assert.deepEqual(await f.chat.ensure({ place: KEY_A }), { ok: false });
    assert.deepEqual(f.w.of(A, "POST /api/auth/pairing"), []);
    assert.deepEqual(f.w.of(A, "POST /api/auth/pair"), []);
    assert.deepEqual(f.told, []);
  }
});

test("another server answering at a listed address is never sent this window's sign-in: it is asked who it is first, with none", async () => {
  const f = chat({ servers: { [A]: { environmentId: ID_B } } });
  assert.deepEqual(await f.chat.ensure({ place: KEY_A }), { ok: false });
  assert.deepEqual(f.w.of(A).map((one) => [one.route, one.credentials, one.authorization]), [["GET /.well-known/openmausbot/environment", "omit", null]]);
  // The same holds for a look at a held session after the address changed hands.
  const g = chat();
  await g.chat.ensure({ place: KEY_A });
  g.w.servers[A] = { environmentId: ID_B };
  g.w.asked.length = 0;
  await g.chat.recheck(KEY_A);
  assert.deepEqual(g.w.of(A).map((one) => [one.route, one.credentials, one.authorization]), [["GET /.well-known/openmausbot/environment", "omit", null]]);
});

test("a mint keeps the session's id, never its token, and the next one removes what this computer left there before", async () => {
  const made = { value: null };
  const f = chat({ made });
  await f.chat.ensure({ place: KEY_A });
  assert.deepEqual(made.value, { v: 1, made: { [KEY_A]: ["device-1"] } });
  assert.equal(JSON.stringify(made.value).includes("omb_sess_"), false);
  // The app is killed: nothing signs the session out. The next run's first click removes it before making its own.
  const next = chat({ made });
  next.w.minted = 1;
  assert.deepEqual(await next.chat.ensure({ place: KEY_A }), { ok: true });
  const routes = next.w.of(A).map((one) => one.route);
  assert.ok(routes.indexOf("DELETE /api/auth/sessions/device-1") > routes.indexOf("GET /api/auth/session"), "only once the server proved it is the person's own");
  assert.ok(routes.indexOf("DELETE /api/auth/sessions/device-1") < routes.indexOf("POST /api/auth/pairing"));
  assert.equal(next.w.of(A, "DELETE /api/auth/sessions/device-1")[0].credentials, "include");
  assert.deepEqual(next.w.of(A, "POST /api/auth/pairing")[0].body, { label: PLACE_CHAT_LABEL }, "an ordinary device of the owner's: no access-token term");
  assert.deepEqual(made.value, { v: 1, made: { [KEY_A]: ["device-2"] } });
  // With no click at all, the next look at the places removes it too, once per run.
  const idle = chat({ made });
  await idle.chat.reconcile();
  assert.deepEqual(idle.w.of(A).filter((one) => one.route.startsWith("DELETE")).map((one) => one.route), ["DELETE /api/auth/sessions/device-2"]);
  assert.deepEqual(made.value, { v: 1, made: {} });
  assert.deepEqual(idle.told, []);
  idle.w.asked.length = 0;
  await idle.chat.reconcile();
  assert.deepEqual(idle.w.asked, []);
});

test("the window signing out at a server, wherever it does, takes the session for that server's bots with it", async () => {
  const f = chat({ servers: { [A]: { environmentId: ID_A }, [B]: { environmentId: ID_B } },
    places: { [KEY_A]: { id: "a", origin: A, name: "Mac mini", environmentId: ID_A, state: "ready" }, [KEY_B]: { id: "b", origin: B, name: "VPS", environmentId: ID_B, state: "ready" } } });
  assert.equal(f.signInChanged, null, "nothing is watched before a session is made");
  await f.chat.ensure({ place: KEY_A });
  await f.chat.ensure({ place: KEY_B });
  // A cookie of some other site goes: nothing is asked of anyone.
  f.w.asked.length = 0;
  f.signInChanged("elsewhere.example.test");
  assert.deepEqual([f.timers.length, f.w.asked.length], [0, 0]);
  // The person signs out on the first server's own page: its cookie is removed.
  f.w.servers[A].signedOut = true;
  f.signInChanged(new URL(A).hostname);
  f.signInChanged(`.${new URL(A).hostname}`);
  assert.equal(f.timers.length, 1, "several cookie changes are one look");
  f.timers.shift()();
  await settle();
  assert.deepEqual([f.chat.open(KEY_A), f.chat.open(KEY_B)], [false, true]);
  assert.deepEqual(f.told.at(-1), { type: "openmausbot:place-session", place: KEY_A, token: null });
  assert.deepEqual(f.w.of(A, "POST /api/auth/logout").map((one) => one.authorization), ["Bearer omb_sess_minted-token-1"], "and it is signed out there");
  assert.deepEqual(f.w.of(B), [], "the other server is not asked");
});

test("a token another server answered with is not kept, told or sent anywhere", async () => {
  const f = chat({ servers: { [A]: { environmentId: ID_A, pairedAs: ID_B } } });
  assert.deepEqual(await f.chat.ensure({ place: KEY_A }), { ok: false });
  await settle();
  assert.deepEqual(f.told, []);
  assert.equal(f.chat.open(KEY_A), false);
  // The server at that address still says it is the listed one, so the token made there is signed out there.
  assert.deepEqual(f.w.tokensSentTo(A), ["Bearer omb_sess_minted-token-1"]);
  assert.equal(f.w.of(A, "POST /api/auth/logout").length, 1);
});

test("a server set up over ssh is used only while its tunnel is up, and loses its session the moment it is not", async () => {
  const f = chat({ servers: { [TUNNEL]: { environmentId: ID_A } }, places: { [KEY_A]: { id: "a", origin: TUNNEL, name: "Box", environmentId: ID_A, state: "ready" } }, tunnels: { a: "connecting" } });
  for (const state of ["connecting", "down", "noServer"]) {
    f.tunnels.a = state;
    assert.deepEqual(await f.chat.ensure({ place: KEY_A }), { ok: false }, state);
  }
  assert.deepEqual(f.w.asked, [], "nothing is sent to a port whose tunnel is not up");
  f.tunnels.a = "up";
  assert.deepEqual(await f.chat.ensure({ place: KEY_A }), { ok: true });
  // The tunnel drops: anything may listen on that port now.
  f.tunnels.a = "down";
  f.w.asked.length = 0;
  await f.chat.reconcile();
  assert.deepEqual(f.told.at(-1), { type: "openmausbot:place-session", place: KEY_A, token: null });
  assert.equal(f.chat.open(KEY_A), false);
  assert.deepEqual(f.w.asked, [], "no sign-out, and no token, is sent to the port");
  // It is back, and still that server: the sign-out it was owed is sent now.
  f.tunnels.a = "up";
  await f.chat.reconcile();
  assert.deepEqual(f.w.of(TUNNEL).map((one) => [one.route, one.authorization]), [["GET /.well-known/openmausbot/environment", null], ["POST /api/auth/logout", "Bearer omb_sess_minted-token-1"]]);
  f.w.asked.length = 0;
  await f.chat.reconcile();
  assert.deepEqual(f.w.asked, [], "and only once");
});

test("a place main no longer lists loses its session: signed out at the server it was made at, never at another one behind its address", async () => {
  const f = chat();
  await f.chat.ensure({ place: KEY_A });
  f.w.asked.length = 0;
  delete f.places[KEY_A];
  await f.chat.reconcile();
  assert.deepEqual(f.told.at(-1), { type: "openmausbot:place-session", place: KEY_A, token: null });
  assert.deepEqual(f.w.of(A).map((one) => [one.route, one.authorization]), [["GET /.well-known/openmausbot/environment", null], ["POST /api/auth/logout", "Bearer omb_sess_minted-token-1"]]);

  // Another server answers at the address now: main drops the place, and that server never sees the token.
  const g = chat();
  await g.chat.ensure({ place: KEY_A });
  g.w.asked.length = 0;
  g.w.servers[A] = { environmentId: ID_B };
  delete g.places[KEY_A];
  await g.chat.reconcile();
  await g.chat.reconcile();
  assert.deepEqual(g.told.at(-1), { type: "openmausbot:place-session", place: KEY_A, token: null });
  assert.deepEqual(g.w.tokensSentTo(A), [], "no token, in a sign-out or anything else");
  assert.deepEqual(g.w.of(A, "POST /api/auth/logout"), []);
  // The pinned identity under the same key at another address is another server to the session too.
  const h = chat({ servers: { [A]: { environmentId: ID_A }, [B]: { environmentId: ID_A } } });
  await h.chat.ensure({ place: KEY_A });
  h.places[KEY_A] = { ...h.places[KEY_A], id: "b", origin: B };
  await h.chat.reconcile();
  assert.equal(h.chat.open(KEY_A), false);
  assert.deepEqual(h.w.tokensSentTo(B), []);
});

test("a server this window is signed out of loses its session, and a later click opens a new one once it is signed in again", async () => {
  const f = chat();
  await f.chat.ensure({ place: KEY_A });
  f.places[KEY_A] = { ...f.places[KEY_A], state: "signed-out" };
  f.w.servers[A].signedOut = true;
  await f.chat.reconcile();
  assert.equal(f.chat.open(KEY_A), false);
  assert.deepEqual(f.told.at(-1), { type: "openmausbot:place-session", place: KEY_A, token: null });
  assert.deepEqual(await f.chat.ensure({ place: KEY_A }), { ok: false }, "no session while signed out");
  f.places[KEY_A] = { ...f.places[KEY_A], state: "ready" };
  f.w.servers[A].signedOut = false;
  assert.deepEqual(await f.chat.ensure({ place: KEY_A }), { ok: true });
  assert.equal(f.told.at(-1).token, "omb_sess_minted-token-2");
});

test("a session the server refused is replaced when asked, and one made for a place that changed meanwhile is not kept", async () => {
  const f = chat();
  await f.chat.ensure({ place: KEY_A });
  f.w.asked.length = 0;
  assert.deepEqual(await f.chat.ensure({ place: KEY_A, fresh: true }), { ok: true });
  await settle();
  assert.equal(f.told.at(-1).token, "omb_sess_minted-token-2");
  assert.deepEqual(f.w.of(A, "POST /api/auth/logout").map((one) => one.authorization), ["Bearer omb_sess_minted-token-1"]);

  let release;
  const g = chat();
  g.w.servers[A].pair = () => new Promise((done) => { release = done; });
  const opening = g.chat.ensure({ place: KEY_A });
  await settle();
  delete g.places[KEY_A];
  release(response(200, { token: "omb_sess_late-token-1", environment: { environmentId: ID_A } }));
  assert.deepEqual(await opening, { ok: false });
  await settle();
  assert.deepEqual(g.told, []);
  assert.equal(g.chat.open(KEY_A), false);
  assert.deepEqual(g.w.of(A, "POST /api/auth/logout").map((one) => one.authorization), ["Bearer omb_sess_late-token-1"]);
});

test("letting go of one place leaves the others; letting go of all (the lists dropped, the app quitting) signs out of each", async () => {
  const f = chat({ servers: { [A]: { environmentId: ID_A }, [B]: { environmentId: ID_B }, [CLOUD]: { environmentId: SELF, pair: () => response(200, { token: "omb_sess_cloud-token-1" }) } },
    places: { [KEY_A]: { id: "a", origin: A, name: "Mac mini", environmentId: ID_A, state: "ready" }, [KEY_B]: { id: "b", origin: B, name: "VPS", environmentId: ID_B, state: "ready" } } });
  assert.deepEqual([await f.chat.ensure(), await f.chat.ensure({ place: KEY_A }), await f.chat.ensure({ place: KEY_B })], [{ ok: true }, { ok: true }, { ok: true }]);
  assert.deepEqual(f.told[0], { type: "openmausbot:place-session", place: "cloud", origin: CLOUD, token: "omb_sess_cloud-token-1" }, "My Cloud's message is as it always was");
  const tokenA = f.told[1].token, tokenB = f.told[2].token;
  assert.notEqual(tokenA, tokenB);
  assert.deepEqual(f.w.tokensSentTo(A), [], "no place's token goes to another place");
  await f.chat.close(KEY_A);
  assert.deepEqual([f.chat.open(), f.chat.open(KEY_A), f.chat.open(KEY_B)], [true, false, true]);
  assert.deepEqual(f.w.of(A, "POST /api/auth/logout").map((one) => one.authorization), [`Bearer ${tokenA}`]);
  await f.chat.close();
  assert.deepEqual([f.chat.open(), f.chat.open(KEY_A), f.chat.open(KEY_B)], [false, false, false]);
  assert.deepEqual(f.w.of(B, "POST /api/auth/logout").map((one) => one.authorization), [`Bearer ${tokenB}`]);
  assert.deepEqual(f.w.of(CLOUD, "POST /api/auth/logout").map((one) => one.authorization), ["Bearer omb_sess_cloud-token-1"]);
  assert.deepEqual(new Set(f.w.tokensSentTo(A)), new Set([`Bearer ${tokenA}`]));
  assert.deepEqual(new Set(f.w.tokensSentTo(B)), new Set([`Bearer ${tokenB}`]));
});

test("a session let go while its server is still listed is signed out there at once, with nothing asked first: a quitting app has no time", async () => {
  const f = chat();
  await f.chat.ensure({ place: KEY_A });
  f.w.asked.length = 0;
  void f.chat.close();
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(f.w.asked.map((one) => [one.route, one.authorization]), [["POST /api/auth/logout", "Bearer omb_sess_minted-token-1"]]);
});

/** Main's own wiring: the places it lists (own-places.mjs), the sessions made at them, and the channels a page uses. */
function app(over = {}) {
  const w = world(over.servers ?? { [A]: { environmentId: ID_A }, [B]: { environmentId: ID_B, bots: [bot("bo", "Bo")] } });
  const f = { w, told: [], opened: [], switch: { v: 1, on: true }, flag: over.flag ?? true, cloud: "cloud" in over ? over.cloud : CLOUD, clock: 1_000_000, tick: null,
    environments: over.environments ?? [{ id: "a", kind: "remote", name: "Mac mini", origin: A }, { id: "b", kind: "remote", name: "VPS", origin: B }], tunnels: {} };
  f.chat = createPlaceChatMain({
    cloud: () => ({ origin: f.cloud, account: "acct-a", asleep: false }), grant: async () => ({ origin: f.cloud, code: "c" }), wake: async () => {},
    server: () => ({ postMessage: (message) => f.told.push(message) }), fetch: w.fetch, delay: async () => {},
    servers: { place: (key) => f.together.ownPlaces()?.place(key) ?? null, tunnel: (id) => (f.environments.find((entry) => entry.id === id)?.ssh ? f.tunnels[id] ?? "down" : null) },
  });
  f.together = createPlacesTogether({
    pref: { read: () => f.switch, write: (value) => { f.switch = value; } },
    cloud: () => ({ origin: f.cloud, account: "acct-a", asleep: false }), computer: () => "computer:/data", powerChecked: async () => true,
    local: async (route) => (route === "/api/config" ? response(200, { features: { allPlaces: f.flag } }) : route === "/.well-known/openmausbot/environment" ? response(200, { environmentId: SELF }) : response(200, { bots: [] })),
    cloudFetch: async () => response(200, { bots: [bot("nova", "Nova")] }),
    shown: () => "computer", focused: () => true, openPlace: () => new Promise(() => {}), send: () => {}, changed: () => {},
    now: () => f.clock, setTimer: (run) => { f.tick = run; return {}; }, clearTimer: () => {}, later: () => ({}), cancelLater: () => {}, startQuietMs: 0,
    inPlace: over.inPlace ?? f.chat,
    own: { openServer: (id, target) => { f.opened.push([id, target]); }, environments: () => f.environments, tunnels: () => Object.fromEntries(Object.entries(f.tunnels).map(([id, state]) => [id, { state }])), mine: () => f.cloud, home: () => null,
      seen: { read: () => f.seen ?? null, write: (value) => { f.seen = JSON.parse(JSON.stringify(value)); } }, fetch: w.fetch },
  });
  f.look = async () => {
    f.together.state("computer");
    for (let turn = 0; turn < 6; turn += 1) { await f.together.ownPlaces()?.settled(); await settle(); }
    return f.together.state("computer");
  };
  f.later = () => { f.clock += PLACES_EVERY_MS; };
  return f;
}

test("a page opens in place only a bot main listed for that server, only from this computer's page, and names no address", async () => {
  const f = app();
  await f.look();
  for (const [asking, botId, place] of [["computer", "nobody", KEY_A], ["computer", "bo", KEY_A], ["cloud", "ada", KEY_A], ["computer", "ada", "sdeadbeef"], ["computer", "ada", A], ["computer", "ada", "computer"]]) {
    assert.deepEqual(await f.together.openInPlace(asking, botId, { place }), { ok: false }, `${asking} ${botId} ${place}`);
  }
  assert.deepEqual(f.told, []);
  assert.deepEqual(f.w.of(A, "POST /api/auth/pairing"), []);
  assert.deepEqual(await f.together.openInPlace("computer", "ada", { place: KEY_A }), { ok: true });
  assert.deepEqual(await f.together.openInPlace("computer", "bo", { place: KEY_B }), { ok: true });
  // Each session, then the bot opened with it: this computer's server forwards only what is about that bot.
  assert.deepEqual(f.told.map((message) => [message.type, message.place, message.origin ?? message.bot, message.name]), [
    ["openmausbot:place-session", KEY_A, A, "Mac mini"], ["openmausbot:place-bot", KEY_A, "ada", undefined],
    ["openmausbot:place-session", KEY_B, B, "VPS"], ["openmausbot:place-bot", KEY_B, "bo", undefined],
  ]);
  assert.notEqual(f.told[0].token, f.told[2].token);
  assert.equal(JSON.stringify(f.together.state("computer")).includes("omb_sess_"), false, "no token in what a page is given");
  assert.equal(JSON.stringify(f.together.state("computer")).includes(A), false, "and no address");
});

test("a server's bot opens in place with no My Cloud at all, and with the flag off nothing of a server opens", async () => {
  const f = app({ cloud: null });
  await f.look();
  assert.deepEqual(await f.together.openInPlace("computer", "ada", { place: KEY_A }), { ok: true });
  const off = app({ flag: false });
  await off.look();
  assert.deepEqual(await off.together.openInPlace("computer", "ada", { place: KEY_A }), { ok: false });
  assert.equal(off.together.open("computer", "ada", KEY_A), false);
  assert.deepEqual([off.told, off.opened, off.w.of(A)], [[], [], []]);
});

test("a server that stops being the person's own, or answers as another server, loses its session at the next look", async () => {
  for (const change of [(server) => { server.own = false; }, (server) => { server.environmentId = ID_B; }]) {
    const f = app({ servers: { [A]: { environmentId: ID_A } }, environments: [{ id: "a", kind: "remote", name: "Mac mini", origin: A }] });
    await f.look();
    assert.deepEqual(await f.together.openInPlace("computer", "ada", { place: KEY_A }), { ok: true });
    const token = f.told[0].token;
    change(f.w.servers[A]);
    f.later();
    f.w.asked.length = 0;
    const state = await f.look();
    assert.deepEqual(f.told.at(-1), { type: "openmausbot:place-session", place: KEY_A, token: null });
    assert.equal(f.chat.open(KEY_A), false);
    assert.equal(state.places.some((place) => place.key === KEY_A), false);
    assert.deepEqual(await f.together.openInPlace("computer", "ada", { place: KEY_A }), { ok: false });
    // Still that server (others sign in there now): signed out there. Another server at the address: never sent it.
    assert.deepEqual(f.w.tokensSentTo(A), f.w.servers[A].environmentId === ID_A ? [`Bearer ${token}`] : []);
  }
});

test("turning one place off lets its session go and leaves the other's; turning the switch off lets every one go", async () => {
  const f = app();
  await f.look();
  await f.together.openInPlace("computer", "ada", { place: KEY_A });
  await f.together.openInPlace("computer", "bo", { place: KEY_B });
  f.together.setPlace("computer", KEY_A, false);
  await settle();
  assert.deepEqual([f.chat.open(KEY_A), f.chat.open(KEY_B)], [false, true]);
  assert.deepEqual(await f.together.openInPlace("computer", "ada", { place: KEY_A }), { ok: false }, "a place turned off opens nothing");
  f.tick?.();
  await settle();
  assert.equal(f.chat.open(KEY_B), true, "a look at the places leaves a listed one's session alone");
  f.together.set("computer", false);
  await settle();
  assert.equal(f.chat.open(KEY_B), false);
  assert.deepEqual(f.w.of(B, "POST /api/auth/logout").length, 1);
});

test("the tunnel of an ssh server going down takes its session at once, through main's own word of it", async () => {
  const f = app({ servers: { [TUNNEL]: { environmentId: ID_A } }, environments: [{ id: "a", kind: "remote", name: "Box", origin: TUNNEL, ssh: { target: "box", remotePort: 4010, localPort: 47001 } }] });
  f.tunnels.a = "up";
  await f.look();
  assert.deepEqual(await f.together.openInPlace("computer", "ada", { place: KEY_A }), { ok: true });
  f.tunnels.a = "down";
  f.w.asked.length = 0;
  f.together.reconcile();
  await settle();
  assert.deepEqual(f.told.at(-1), { type: "openmausbot:place-session", place: KEY_A, token: null });
  assert.deepEqual(f.w.asked, []);
  assert.deepEqual(await f.together.openInPlace("computer", "ada", { place: KEY_A }), { ok: false });
});

test("what can't open in place opens that server's own page at the bot: only a listed bot, from this computer's page", async () => {
  const f = app();
  await f.look();
  for (const [asking, botId, key] of [["computer", "nobody", KEY_A], ["cloud", "ada", KEY_A], ["computer", "ada", "sdeadbeef"], ["computer", "ada", A]]) assert.equal(f.together.open(asking, botId, key), false);
  await settle();
  assert.deepEqual(f.opened, []);
  assert.equal(f.together.open("computer", "ada", KEY_A), true);
  await settle();
  assert.deepEqual(f.opened, [["a", { botId: "ada", threadId: "t-ada" }]]);
  // With no bot named, the server's page alone.
  assert.equal(f.together.open("computer", "", KEY_A), true);
  await settle();
  assert.deepEqual(f.opened.at(-1), ["a", null]);
});

test("the page at that server is told which bot to open once it has loaded, and only there", async () => {
  const sent = [];
  let at = "http://127.0.0.1:4010/";
  const there = createNewBotThere({ open: async () => {}, shown: () => at, send: (...args) => sent.push(args), later: () => ({}), cancel: () => {} });
  const asked = there.ask({ id: "a", origin: A }, "desktop-notifications:open", { botId: "ada", threadId: "t-ada" });
  at = null;
  await asked;
  there.arrived();
  assert.deepEqual(sent, [], "not while the page loads");
  at = `${B}/`;
  there.arrived();
  assert.deepEqual(sent, [], "and never to another place's page");
  at = `${A}/`;
  there.arrived();
  assert.deepEqual(sent, [["desktop-notifications:open", { botId: "ada", threadId: "t-ada" }]]);
  there.arrived();
  assert.equal(sent.length, 1);
  await there.ask({ id: "a", origin: A });
  there.arrived();
  assert.deepEqual(sent.at(-1), ["places-together:new-bot"], "a new bot asked for there is told as before");
});

test("the channel takes a place's key in front, and without one means My Cloud, even for a bot called cloud", async () => {
  const calls = [], handlers = new Map();
  installPlacesTogether({ ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, asking: () => "local",
    together: { openInPlace: async (...args) => { calls.push(["openInPlace", ...args]); return { ok: true }; }, open: (...args) => { calls.push(["open", ...args]); return true; } } });
  const inPlace = handlers.get("places-together:open-in-place"), open = handlers.get("places-together:open");
  await inPlace({}, "scout");
  await inPlace({}, "scout", true);
  await inPlace({}, "cloud", true);
  await inPlace({}, KEY_A, "scout");
  await inPlace({}, KEY_A, "cloud", true);
  await inPlace({}, "cloud", "scout", false);
  open({}, "scout");
  open({}, "scout", KEY_A);
  assert.deepEqual(calls, [
    ["openInPlace", "computer", "scout", { fresh: false }],
    ["openInPlace", "computer", "scout", { fresh: true }],
    ["openInPlace", "computer", "cloud", { fresh: true }],
    ["openInPlace", "computer", "scout", { place: KEY_A, fresh: false }],
    ["openInPlace", "computer", "cloud", { place: KEY_A, fresh: true }],
    ["openInPlace", "computer", "scout", { place: "cloud", fresh: false }],
    ["open", "computer", "scout", "cloud"],
    ["open", "computer", "scout", KEY_A],
  ]);
});
