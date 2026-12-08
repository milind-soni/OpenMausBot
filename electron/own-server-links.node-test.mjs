import assert from "node:assert/strict";
import test from "node:test";

import { placeKey } from "./bot-link-address.mjs";
import { createBotLinkMain } from "./bot-link-main.mjs";
import { createLinkCommandsFact } from "./link-commands-fact.mjs";
import { SERVER_OUTDATED_MS, SERVER_RETRY_MS } from "./own-server-links.mjs";

const CLOUD = "https://omb-u-1.fly.dev";
const SERVER = "https://box.example.test";
const TUNNEL = "http://127.0.0.1:47011";
const SELF = "11111111-1111-4111-8111-111111111111";
const ID_A = "a3f1c2d4-0000-4000-8000-000000000001", ID_B = "a3f1c2d4-0000-4000-8000-000000000002";
const KEY_A = `s${placeKey(ID_A)}`;
const IDENTITY = "/.well-known/openmausbot/environment";

const answer = (status, value) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Main's link wiring between a fake of this computer's server (its link switch, as server/routes/bot-link.ts answers it)
 * and fakes of the places: My Cloud, and servers of the person's own at their saved addresses. */
function harness({ flag = true, cloud = null, entries = [{ id: "a", kind: "remote", name: "Box", origin: SERVER }], servers = { [SERVER]: { environmentId: ID_A } }, places, tunnels = null, lent = {}, admin = false } = {}) {
  const the = {
    flag, list: true, switch: true, cloud, entries, servers, tunnels, lent, clock: 1_000_000, localFails: false,
    places: places ?? [{ key: KEY_A, kind: "own-server", name: "Box", environmentId: ID_A, state: "ready" }],
    /** The link switch of this computer's server: My Cloud's link, and one per server. */
    cloudLink: null, links: new Map(),
  };
  const asked = [], localCalls = [];
  const status = () => {
    if (!the.cloudLink && !the.links.size) return { on: false };
    const links = [...(the.cloudLink ? [{ key: placeKey(the.cloudLink.peer.id), role: "dialer", kind: "cloud", environmentId: the.cloudLink.peer.id, origin: the.cloudLink.origin }] : []), ...the.links.values()];
    return { on: true, role: "dialer", origin: the.cloudLink?.origin ?? null, account: the.cloudLink?.account ?? null, peer: the.cloudLink?.peer ?? null, asleep: false, needsPairing: false, links };
  };
  const main = createBotLinkMain({
    // The Admin's word that My Cloud is awake, asked just now.
    ...(admin ? { powerChecked: async () => { the.adminAsked = (the.adminAsked ?? 0) + 1; return the.adminAwake !== false; } } : {}),
    wanted: () => the.switch && Boolean(the.cloud) && !the.unseen,
    switchedOff: () => !the.switch,
    chosen: () => the.switch,
    localRequest: async (route, init = {}) => {
      if (route === "/api/config") { localCalls.push({ method: "GET", route }); if (the.flag === null) throw new Error("not answering"); return answer(200, { features: { placesWorkTogether: the.flag, allPlaces: the.list } }); }
      if (route === IDENTITY) return answer(200, { environmentId: SELF, label: "Sam's Mac" });
      const sent = init.body ? JSON.parse(init.body) : undefined;
      localCalls.push({ method: init.method ?? "GET", route, ...(sent ? { body: sent } : {}) });
      if (init.method === "PUT") {
        if (sent.on === true && the.localFails) return answer(500, { error: "disk full" });
        if (sent.on === true && sent.cloud) the.cloudLink = { origin: sent.origin, account: sent.account ?? null, peer: sent.cloud };
        else if (sent.on === true) {
          assert.equal(sent.kind, "server", "a server is always linked as one");
          assert.equal(sent.environmentId, sent.peer.id);
          the.links.set(placeKey(sent.peer.id), { key: placeKey(sent.peer.id), role: "dialer", kind: sent.kind, environmentId: sent.environmentId, origin: sent.origin, name: sent.peer.name, online: true,
            needsPairing: false, asleep: false, ...(sent.via ? { via: sent.via, held: false } : {}), token: sent.token });
        } else if (sent.on === false && sent.peer === undefined) { the.cloudLink = null; the.links.clear(); }
        else if (sent.on === false && sent.peer === "cloud") the.cloudLink = null;
        else if (sent.on === false) the.links.delete(sent.peer.replace(/^s/u, ""));
        else if (sent.tunnel) { const link = the.links.get(sent.peer.replace(/^s/u, "")); if (link?.via === "tunnel") link.held = sent.tunnel === "down"; }
      }
      const { links, ...rest } = status();
      return answer(200, links ? { ...rest, links: links.map(({ token: _token, ...link }) => link) } : rest);
    },
    fetch: async (url, init) => {
      const at = new URL(url);
      asked.push({ origin: at.origin, path: at.pathname, method: init.method ?? "GET", credentials: init.credentials, ...(init.body ? { body: JSON.parse(init.body) } : {}), query: at.search });
      // Which places may run commands on My Cloud and on each server, as each keeps it (server/routes/bot-link.ts COMMANDS_PATH).
      if (at.origin === CLOUD && at.pathname === "/api/bot-link/commands") {
        if (!the.cloudGrants) return answer(404, {});
        const sent = init.body ? JSON.parse(init.body) : null;
        if (sent) the.cloudGrants[sent.peer] = sent.on;
        return answer(200, { places: Object.values(the.servers).filter((one) => one.dial?.on).map((one) => ({ key: placeKey(one.environmentId), kind: "server", id: one.environmentId, name: "Box", on: the.cloudGrants[placeKey(one.environmentId)] === true })) });
      }
      if (at.origin === CLOUD && at.pathname === IDENTITY) return answer(200, { environmentId: "cloud-1", capabilities: { botLink: 3, botLinkInvite: 1 } });
      if (at.origin === CLOUD && init.body && JSON.parse(init.body).invite) return answer(200, { invite: "one-time-pairing-0123456789", place: { id: "cloud-1", name: "My Cloud" } });
      if (at.origin === CLOUD) return init.method === "DELETE" ? answer(200, { ok: true }) : answer(200, { token: "cloud-link-sign-in-0123456789", place: { id: "cloud-1", name: "My Cloud" } });
      const server = the.servers[at.origin];
      if (!server || server.down) throw new Error("unreachable");
      if (at.pathname === IDENTITY) return answer(200, { environmentId: server.environmentId, capabilities: { botLink: server.botLink ?? 3, ...(server.dial ? { botLinkDial: 1 } : {}), ...(server.grants ? { botLinkCommands: 1 } : {}) } });
      if (at.pathname === "/api/bot-link/commands" && server.grants) {
        const sent = init.body ? JSON.parse(init.body) : null;
        if (sent) server.grants[sent.peer] = sent.on;
        return answer(200, { places: server.dial?.on ? [{ key: placeKey("cloud-1"), kind: "cloud", id: "cloud-1", name: "My Cloud", on: server.grants[placeKey("cloud-1")] === true }] : [] });
      }
      // A server that links My Cloud itself, as main brokers it (server-cloud-links.mjs).
      if (at.pathname === "/api/bot-link/dial" && server.dial) {
        const sent = init.body ? JSON.parse(init.body) : null;
        if (sent?.on === true) server.dial = { on: true, origin: sent.origin, account: sent.account, place: sent.cloud, online: true, asleep: false, needsPairing: false };
        else if (sent?.on === false) server.dial = { on: false };
        return answer(200, server.dial);
      }
      if (at.pathname === "/api/bot-link/pair" && init.method === "DELETE") return answer(200, { ok: true });
      if (at.pathname === "/api/bot-link/pair") return server.pairStatus ? answer(server.pairStatus, { error: "no" }) : answer(200, { token: `link-sign-in-${server.environmentId}`, place: { id: server.answersAs ?? server.environmentId, name: "Box" } });
      return answer(404, {});
    },
    cloud: () => ({ origin: the.cloud, account: the.cloud ? "account-1" : null, asleep: the.asleep === true, signedOut: !the.cloud }),
    cloudName: () => "My Cloud",
    watchMs: 3_600_000,
    now: () => the.clock,
    servers: {
      own: () => ({
        places: () => (the.list ? the.places : null),
        place: (key) => { const place = the.places.find((one) => one.key === key && !one.off); const entry = place && the.entries[0]; return place && entry ? { id: entry.id, origin: entry.origin, name: place.name, environmentId: place.environmentId, state: place.state } : null; },
      }),
      environments: () => the.entries,
      tunnels: () => the.tunnels,
      lentAs: (id) => the.lent[id] ?? null,
    },
  });
  const toServers = () => asked.filter((call) => call.origin !== CLOUD);
  return { the, main, asked, toServers, localCalls, status, look: async () => { await main.look(); await settle(); } };
}

test("with the flag off no server is asked anything and this computer's server is sent nothing new", async (t) => {
  const h = harness({ flag: false });
  t.after(() => h.main.close());
  await h.look();
  h.the.clock += 2 * 60_000;
  await h.look();
  assert.deepEqual(h.toServers(), []);
  assert.deepEqual(h.localCalls.filter((call) => call.method !== "GET"), []);
  assert.equal(h.the.links.size, 0);
});

test("with no server listed the flag is not even read", async (t) => {
  const h = harness({ places: [] });
  t.after(() => h.main.close());
  await h.look();
  assert.deepEqual(h.localCalls.filter((call) => call.route === "/api/config"), []);
  assert.deepEqual(h.toServers(), []);
});

test("a listed server is asked who it is with no sign-in, then paired as a computer's link over this window's, and linked here as a server", async (t) => {
  const h = harness();
  t.after(() => h.main.close());
  await h.look();
  assert.deepEqual(h.toServers().map(({ path, method, credentials }) => [method, path, credentials]), [["GET", IDENTITY, "omit"], ["POST", "/api/bot-link/pair", "include"]]);
  assert.deepEqual(h.toServers()[1].body, { computer: { id: SELF, name: "Sam's Mac" }, name: "Box", kind: "computer" });
  const put = h.localCalls.find((call) => call.method === "PUT");
  assert.deepEqual(put.body, { on: true, kind: "server", origin: SERVER, token: `link-sign-in-${ID_A}`, name: "Sam's Mac", peer: { id: ID_A, name: "Box" }, environmentId: ID_A });
  assert.deepEqual([...h.the.links.keys()], [placeKey(ID_A)]);
  // Linked: looked at again, nothing more is asked there.
  const before = h.asked.length;
  h.the.clock += 60_000;
  await h.look();
  assert.equal(h.asked.length, before);
});

test("the link is the one lending's grant is for: its key is the key lending's commands go by, and a server lending knows as another is not linked", async (t) => {
  const h = harness({ lent: { a: ID_A } });
  t.after(() => h.main.close());
  await h.look();
  const linked = [...h.the.links.values()][0];
  const told = [];
  const fact = createLinkCommandsFact({ server: () => ({ postMessage: (message) => told.push(message) }), log: () => {} });
  fact.observe({ terminal: false, serverCommands: [ID_A] });
  assert.deepEqual(Object.keys(told[0].places).filter((key) => key !== "cloud"), [`s${linked.key}`], "the server's commands grant names this link");

  const other = harness({ lent: { a: ID_B } });
  t.after(() => other.main.close());
  await other.look();
  assert.equal(other.the.links.size, 0);
  assert.deepEqual(other.toServers().map(({ path, credentials }) => [path, credentials]), [[IDENTITY, "omit"]], "nothing with this window's sign-in");
});

test("a server that answers as another, or on a version that does not link, is sent nothing with a sign-in, and asked again later", async (t) => {
  const h = harness({ servers: { [SERVER]: { environmentId: ID_B } } });
  t.after(() => h.main.close());
  await h.look();
  assert.deepEqual(h.toServers().map(({ path, credentials }) => [path, credentials]), [[IDENTITY, "omit"]]);
  h.the.clock += 60_000;
  await h.look();
  assert.equal(h.toServers().length, 1, "not asked again before its time");
  h.the.servers[SERVER] = { environmentId: ID_A };
  h.the.clock += SERVER_RETRY_MS;
  await h.look();
  assert.equal(h.the.links.size, 1, "the same server back at its address is linked");

  const old = harness({ servers: { [SERVER]: { environmentId: ID_A, botLink: 0 } } });
  t.after(() => old.main.close());
  await old.look();
  assert.deepEqual(old.toServers().map(({ path }) => path), [IDENTITY]);
  old.the.servers[SERVER].botLink = 3;
  old.the.clock += SERVER_RETRY_MS;
  await old.look();
  assert.equal(old.the.links.size, 0, "an outdated server is asked once a day");
  old.the.clock += SERVER_OUTDATED_MS;
  await old.look();
  assert.equal(old.the.links.size, 1);
});

test("a pairing that answers for another place, or that this computer's server does not take, is ended there", async (t) => {
  const h = harness({ servers: { [SERVER]: { environmentId: ID_A, answersAs: ID_B } } });
  t.after(() => h.main.close());
  await h.look();
  assert.equal(h.the.links.size, 0);
  assert.deepEqual(h.toServers().map(({ method, path }) => [method, path]), [["GET", IDENTITY], ["POST", "/api/bot-link/pair"], ["DELETE", "/api/bot-link/pair"]]);
  assert.equal(h.toServers().at(-1).query, `?computer=${SELF}`);

  const full = harness();
  t.after(() => full.main.close());
  full.the.localFails = true;
  await full.look();
  assert.equal(full.toServers().at(-1).method, "DELETE");
  assert.equal(full.the.links.size, 0);
});

test("a server is never paired through the switch's Cloud form, and a server's pairing never waits on My Cloud", async (t) => {
  const h = harness();
  t.after(() => h.main.close());
  await h.look();
  assert.equal(h.localCalls.some((call) => call.body?.cloud), false);
  assert.equal(h.asked.some((call) => call.origin === CLOUD), false);
});

test("server first, then My Cloud: both are linked, and each keeps its own", async (t) => {
  const h = harness();
  t.after(() => h.main.close());
  await h.look();
  assert.equal(h.the.links.size, 1);
  h.the.cloud = CLOUD;
  await h.look();
  assert.equal(h.the.cloudLink?.origin, CLOUD, "a link to a server does not stand in for My Cloud's");
  assert.equal(h.the.links.size, 1);
  // Signing out of My Cloud ends its link alone.
  h.the.cloud = null;
  await h.look();
  assert.equal(h.the.cloudLink, null);
  assert.equal(h.the.links.size, 1);
});

test("My Cloud first, then a server: the server joins beside it", async (t) => {
  const h = harness({ cloud: CLOUD, places: [] });
  t.after(() => h.main.close());
  await h.look();
  assert.equal(h.the.cloudLink?.origin, CLOUD);
  h.the.places = [{ key: KEY_A, kind: "own-server", name: "Box", environmentId: ID_A, state: "ready" }];
  await h.look();
  assert.equal(h.the.links.size, 1);
  assert.equal(h.the.cloudLink?.origin, CLOUD);
});

test("a server turned off, no longer listed, or the switch or the flag off: its link ends here, and it is told over this window's sign-in once it said who it is", async (t) => {
  const cases = {
    "turned off": (the) => { the.places = [{ ...the.places[0], off: true }]; },
    "no longer listed": (the) => { the.places = []; },
    "switch off": (the) => { the.switch = false; },
    "flag off": (the) => { the.flag = false; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const h = harness();
    t.after(() => h.main.close());
    await h.look();
    assert.equal(h.the.links.size, 1, name);
    const since = h.asked.length;
    change(h.the);
    h.the.clock += 60_000;
    await h.look();
    assert.equal(h.the.links.size, 0, name);
    assert.deepEqual(h.asked.slice(since).map(({ method, path, credentials }) => [method, path, credentials]), [["GET", IDENTITY, "omit"], ["DELETE", "/api/bot-link/pair", "include"]], name);
    // Nothing more is asked once it ended.
    const ended = h.asked.length;
    h.the.clock += SERVER_RETRY_MS;
    await h.look();
    assert.equal(h.asked.length, ended, name);
  }
});

test("a link that saw another server at its address ends with nothing said there, and is not paired there again", async (t) => {
  const h = harness();
  t.after(() => h.main.close());
  await h.look();
  const since = h.asked.length;
  Object.assign([...h.the.links.values()][0], { changed: true, needsPairing: true });
  h.the.servers[SERVER] = { environmentId: ID_B };
  await h.look();
  assert.equal(h.the.links.size, 0);
  assert.deepEqual(h.asked.slice(since), []);
  h.the.clock += SERVER_RETRY_MS + 1;
  await h.look();
  assert.deepEqual(h.asked.slice(since).map(({ path, credentials }) => [path, credentials]), [[IDENTITY, "omit"]], "asked who it is, and nothing else");
});

test("an ended link is not told while another server answers at its address", async (t) => {
  const h = harness();
  t.after(() => h.main.close());
  await h.look();
  h.the.servers[SERVER] = { environmentId: ID_B };
  h.the.places = [{ ...h.the.places[0], off: true }];
  const since = h.asked.length;
  await h.look();
  assert.equal(h.the.links.size, 0);
  assert.deepEqual(h.asked.slice(since).map(({ path, credentials }) => [path, credentials]), [[IDENTITY, "omit"]]);
});

test("a server set up over ssh: linked only while its tunnel is up, held at once when it drops, and asked again only after it said who it is", async (t) => {
  const tunnelled = [{ id: "a", kind: "remote", name: "Box", origin: TUNNEL, ssh: { target: "box", localPort: 47011, remotePort: 8787 } }];
  const h = harness({ entries: tunnelled, servers: { [TUNNEL]: { environmentId: ID_A } }, tunnels: { a: { state: "connecting" } } });
  t.after(() => h.main.close());
  await h.look();
  assert.deepEqual(h.toServers(), [], "nothing goes to the port before the tunnel is up");
  h.the.tunnels = { a: { state: "up" } };
  await h.look();
  assert.equal(h.localCalls.find((call) => call.body?.on === true).body.via, "tunnel");
  const link = () => [...h.the.links.values()][0];
  assert.equal(link().held, false);

  // The tunnels say it dropped: this computer's server is told at once, before any look.
  const since = h.asked.length;
  h.the.tunnels = { a: { state: "down", problem: "port" } };
  h.main.tunnels(h.the.tunnels);
  await settle();
  assert.equal(link().held, true);
  assert.deepEqual(h.localCalls.at(-1).body, { tunnel: "down", peer: KEY_A });
  await h.look();
  assert.deepEqual(h.asked.slice(since), [], "nothing is asked at that port while it is down");
  assert.equal(h.localCalls.filter((call) => call.body?.tunnel === "down").length, 1, "said once");

  // Up again, but something else answers there: it stays held.
  h.the.servers[TUNNEL] = { environmentId: ID_B };
  h.the.tunnels = { a: { state: "up" } };
  h.main.tunnels(h.the.tunnels);
  await settle(); await settle();
  assert.equal(link().held, true);
  assert.deepEqual(h.asked.slice(since).map(({ path, credentials }) => [path, credentials]), [[IDENTITY, "omit"]]);
  // The server linked answers there again: it is asked again.
  h.the.servers[TUNNEL] = { environmentId: ID_A };
  await h.look();
  assert.equal(link().held, false);
  assert.deepEqual(h.localCalls.at(-1).body, { tunnel: "up", peer: KEY_A });
});

test("a tunnel's link ends when its saved entry goes, without a word to its port", async (t) => {
  const tunnelled = [{ id: "a", kind: "remote", name: "Box", origin: TUNNEL, ssh: { target: "box", localPort: 47011, remotePort: 8787 } }];
  const h = harness({ entries: tunnelled, servers: { [TUNNEL]: { environmentId: ID_A } }, tunnels: { a: { state: "up" } } });
  t.after(() => h.main.close());
  await h.look();
  assert.equal(h.the.links.size, 1);
  h.the.entries = [];
  h.the.tunnels = {};
  h.main.tunnels(h.the.tunnels);
  await settle();
  const since = h.asked.length;
  h.the.places = [];
  await h.look();
  assert.equal(h.the.links.size, 0);
  assert.deepEqual(h.asked.slice(since), []);
});

test("a link to a server that needs pairing again is paired again over this window's sign-in, after it said who it is", async (t) => {
  const h = harness();
  t.after(() => h.main.close());
  await h.look();
  [...h.the.links.values()][0].needsPairing = true;
  const since = h.asked.length;
  await h.look();
  assert.deepEqual(h.asked.slice(since).map(({ method, path }) => [method, path]), [["GET", IDENTITY], ["POST", "/api/bot-link/pair"]]);
  assert.equal([...h.the.links.values()][0].needsPairing, false);
  // A server that refuses now (someone else signs in there) is not asked again for hours.
  [...h.the.links.values()][0].needsPairing = true;
  h.the.servers[SERVER].pairStatus = 403;
  await h.look();
  const refused = h.asked.length;
  h.the.clock += 60_000;
  await h.look();
  assert.equal(h.asked.length, refused);
});

test("the switch off ends a server's link even while the flag cannot be read just now", async (t) => {
  const h = harness();
  t.after(() => h.main.close());
  await h.look();
  assert.equal(h.the.links.size, 1);
  h.the.flag = null;
  h.the.switch = false;
  h.the.clock += 2 * 60_000;
  await h.look();
  assert.equal(h.the.links.size, 0);
});

test("a server whose saved entry went while the app was closed is unlinked at the first look that lists the places", async (t) => {
  const h = harness();
  t.after(() => h.main.close());
  await h.look();
  assert.equal(h.the.links.size, 1);
  // The app again, with that server forgotten: the one list has never listed it in this run.
  const again = harness({ entries: [], places: [] });
  t.after(() => again.main.close());
  await again.look();
  again.the.links = h.the.links;
  await again.look();
  assert.equal(again.the.links.size, 0);
  assert.deepEqual(again.toServers(), [], "with no saved entry nothing is asked there");
});

test("a link that needs pairing again is not paired while its place is not ready", async (t) => {
  const h = harness();
  t.after(() => h.main.close());
  await h.look();
  [...h.the.links.values()][0].needsPairing = true;
  h.the.places = [{ ...h.the.places[0], state: "signed-out" }];
  const since = h.asked.length;
  await h.look();
  assert.deepEqual(h.asked.slice(since), []);
  assert.equal(h.the.links.size, 1);
});

test("the one list's flag turned off ends a server's link: nothing it proved still holds", async (t) => {
  const h = harness();
  t.after(() => h.main.close());
  await h.look();
  assert.equal(h.the.links.size, 1);
  h.the.list = false;
  h.the.clock += 2 * 60_000;
  await h.look();
  assert.equal(h.the.links.size, 0);
  // While the list is only not read yet (its flag on), a link is left as it is.
  const again = harness();
  t.after(() => again.main.close());
  await again.look();
  again.the.places = null;
  again.the.clock += 2 * 60_000;
  await again.look();
  assert.equal(again.the.links.size, 1);
});

test("My Cloud's link is looked after before any server's, whose pairing may be slow", async (t) => {
  const h = harness({ cloud: CLOUD });
  t.after(() => h.main.close());
  await h.look();
  assert.ok(h.the.cloudLink && h.the.links.size === 1);
  h.the.places = [{ ...h.the.places[0], off: true }];
  h.the.cloud = null;
  const before = h.localCalls.length;
  await h.look();
  const puts = h.localCalls.slice(before).filter((call) => call.method === "PUT").map((call) => call.body.peer);
  assert.deepEqual(puts, ["cloud", KEY_A]);
});

test("a server that linked My Cloud as main brokered it is told to end that link when the switch goes off, and My Cloud forgets it", async (t) => {
  const h = harness({ cloud: CLOUD, servers: { [SERVER]: { environmentId: ID_A, dial: { on: false } } } });
  t.after(() => h.main.close());
  await h.look();
  h.the.clock += 60_000;
  await h.look();
  assert.equal(h.the.servers[SERVER].dial.on, true, "the server links My Cloud");
  const invited = h.asked.find((call) => call.origin === CLOUD && call.body?.invite === true);
  assert.deepEqual(invited.body, { computer: { id: ID_A, name: "Box" }, name: "My Cloud", kind: "server", invite: true });
  h.asked.length = 0;
  h.the.switch = false;
  await h.look();
  assert.deepEqual(h.the.servers[SERVER].dial, { on: false });
  assert.ok(h.asked.some((call) => call.origin === SERVER && call.path === "/api/bot-link/dial" && call.method === "PUT" && call.body?.on === false));
  assert.ok(h.asked.some((call) => call.origin === CLOUD && call.method === "DELETE" && call.query === `?computer=${ID_A}`));
});

test("My Cloud not seen for a moment ends nothing a server links; signing out ends it at the server", async (t) => {
  const h = harness({ cloud: CLOUD, servers: { [SERVER]: { environmentId: ID_A, dial: { on: false } } } });
  t.after(() => h.main.close());
  await h.look();
  h.the.clock += 60_000;
  await h.look();
  assert.equal(h.the.servers[SERVER].dial.on, true);
  h.asked.length = 0;
  h.the.unseen = true;
  await h.look();
  assert.equal(h.the.servers[SERVER].dial.on, true);
  assert.deepEqual(h.asked.filter((call) => call.path === "/api/bot-link/dial" && call.method === "PUT"), []);
  // Signed out: the server ends it; My Cloud is not asked over a sign-in the person no longer has.
  h.the.unseen = false;
  h.the.cloud = null;
  await h.look();
  assert.deepEqual(h.the.servers[SERVER].dial, { on: false });
  assert.deepEqual(h.asked.filter((call) => call.origin === CLOUD), []);
});

test("Settings reads how each server's links stand, only while both flags are on, and never an address", async (t) => {
  const h = harness({ cloud: CLOUD, servers: { [SERVER]: { environmentId: ID_A, dial: { on: false } } } });
  t.after(() => h.main.close());
  assert.equal(h.main.placeLink(KEY_A, ID_A), null, "nothing read yet");
  await h.look();
  h.the.clock += 60_000;
  await h.look();
  h.the.clock += 60_000;
  await h.look();
  assert.deepEqual(h.main.placeLink(KEY_A, ID_A), { link: "linked", cloud: "linked" });
  assert.equal(JSON.stringify(h.main.placeLink(KEY_A, ID_A)).includes(SERVER), false);
  h.the.flag = false;
  h.the.clock += 2 * 60_000;
  await h.look();
  assert.equal(h.main.placeLink(KEY_A, ID_A), null);
  assert.equal(h.main.commands(), null);

  // On a version that does not link yet, or one that refuses this computer: said so, until a pairing links it.
  const old = harness({ servers: { [SERVER]: { environmentId: ID_A, botLink: 2 } } });
  t.after(() => old.main.close());
  await old.look();
  assert.deepEqual(old.main.placeLink(KEY_A, ID_A), { link: "outdated" });
  const refusing = harness({ servers: { [SERVER]: { environmentId: ID_A, pairStatus: 403 } } });
  t.after(() => refusing.main.close());
  await refusing.look();
  assert.deepEqual(refusing.main.placeLink(KEY_A, ID_A), { link: "refused" });
  refusing.the.servers[SERVER].pairStatus = 0;
  refusing.the.clock += SERVER_RETRY_MS;
  await refusing.look();
  assert.deepEqual(refusing.main.placeLink(KEY_A, ID_A), { link: "linked" });
  // An ssh server whose tunnel is down: held.
  const tunnel = harness({ entries: [{ id: "a", kind: "remote", name: "Box", origin: TUNNEL, ssh: { target: "box" } }], servers: { [TUNNEL]: { environmentId: ID_A } }, tunnels: { a: { state: "up" } } });
  t.after(() => tunnel.main.close());
  await tunnel.look();
  tunnel.the.tunnels = { a: { state: "down" } };
  tunnel.main.tunnels(tunnel.the.tunnels);
  await settle();
  tunnel.the.clock += 60_000;
  await tunnel.look();
  assert.deepEqual(tunnel.main.placeLink(KEY_A, ID_A), { link: "held" });
});

test("commands between My Cloud and a server: read and set where each is kept, over this window's sign-in, by the keys main proved", async (t) => {
  const h = harness({ cloud: CLOUD, servers: { [SERVER]: { environmentId: ID_A, dial: { on: false }, grants: {} } } });
  h.the.cloudGrants = {};
  t.after(() => h.main.close());
  for (let i = 0; i < 3; i += 1) { await h.look(); h.the.clock += 60_000; }
  const between = h.main.commands();
  assert.ok(between);
  h.asked.length = 0;
  assert.deepEqual(await between.read(), [{ from: "cloud", to: KEY_A, on: false, state: "ready" }, { from: KEY_A, to: "cloud", on: false, state: "ready" }]);
  // The server was asked who it is with no sign-in before its grants were read over this window's.
  const atServer = h.asked.filter((call) => call.origin === SERVER);
  assert.deepEqual(atServer.map(({ path, credentials }) => [path, credentials]), [[IDENTITY, "omit"], ["/api/bot-link/commands", "include"]]);

  // My Cloud's work on the server: kept on the server, under the key the server knows My Cloud by.
  const after = await between.set("cloud", KEY_A, true);
  assert.deepEqual(h.the.servers[SERVER].grants, { [placeKey("cloud-1")]: true });
  assert.deepEqual(after.find((one) => one.to === KEY_A), { from: "cloud", to: KEY_A, on: true, state: "ready" });
  // The server's work on My Cloud: kept on My Cloud, under the server's own identity.
  await between.set(KEY_A, "cloud", true);
  assert.deepEqual(h.the.cloudGrants, { [placeKey(ID_A)]: true });
  await between.set(KEY_A, "cloud", false);
  assert.deepEqual(h.the.cloudGrants, { [placeKey(ID_A)]: false });
  // Never between places main did not link, and never for a key the page made up.
  await assert.rejects(between.set("cloud", "s0badc0de", true), /does not work with My Cloud/);
  await assert.rejects(between.set(KEY_A, KEY_A, true), /does not work with My Cloud/);

  // My Cloud asleep: not asked, and its switches say so.
  h.the.clock += 60_000;
  h.the.asleep = true;
  h.asked.length = 0;
  const asleep = await between.read();
  assert.deepEqual(asleep.find((one) => one.to === "cloud"), { from: KEY_A, to: "cloud", on: false, state: "asleep" });
  assert.deepEqual(h.asked.filter((call) => call.origin === CLOUD), []);
  await assert.rejects(between.set(KEY_A, "cloud", true), /asleep/);
  assert.deepEqual(h.asked.filter((call) => call.origin === CLOUD), []);
  h.the.asleep = false;

  // A server on a version without them: said so, and nothing is sent there with a sign-in.
  delete h.the.servers[SERVER].grants;
  h.the.clock += 60_000;
  h.asked.length = 0;
  assert.deepEqual((await between.read()).find((one) => one.to === KEY_A), { from: "cloud", to: KEY_A, on: false, state: "outdated" });
  assert.deepEqual(h.asked.filter((call) => call.origin === SERVER && call.credentials === "include"), []);
  // Another server answering at its address: not read or set there.
  h.the.servers[SERVER].grants = {};
  h.the.servers[SERVER].environmentId = ID_B;
  h.asked.length = 0;
  await assert.rejects(between.set("cloud", KEY_A, true), /unreached/);
  assert.deepEqual(h.asked.filter((call) => call.origin === SERVER && call.credentials === "include"), []);
});

test("My Cloud's switches are read only once the Admin said just now that it is awake, and what they said is kept a moment", async (t) => {
  const h = harness({ cloud: CLOUD, admin: true, servers: { [SERVER]: { environmentId: ID_A, dial: { on: false }, grants: {} } } });
  h.the.cloudGrants = {};
  t.after(() => h.main.close());
  for (let i = 0; i < 3; i += 1) { await h.look(); h.the.clock += 2 * 60_000; }
  const between = h.main.commands();
  assert.ok(between, JSON.stringify(h.main.placeLink(KEY_A, ID_A)));
  // The Admin's word lags: My Cloud may sleep though the word says awake. Not asked, and its switch says so.
  h.the.adminAwake = false;
  h.asked.length = 0;
  assert.deepEqual((await between.read()).find((one) => one.to === "cloud"), { from: KEY_A, to: "cloud", on: false, state: "asleep" });
  assert.deepEqual(h.asked.filter((call) => call.origin === CLOUD), []);
  await assert.rejects(between.set(KEY_A, "cloud", true), /asleep/);
  assert.deepEqual(h.asked.filter((call) => call.origin === CLOUD), []);
  // Awake: read, and kept for a moment: a page drawn again does not ask again.
  h.the.adminAwake = true;
  h.the.clock += 60_000;
  assert.equal((await between.read()).find((one) => one.to === "cloud").state, "ready");
  const asked = h.asked.length;
  await between.read();
  assert.equal(h.asked.length, asked);
  // A change is read back at once, never from before it.
  await between.set(KEY_A, "cloud", true);
  assert.equal((await between.read()).find((one) => one.to === "cloud").on, true);
});

test("a server that says it links a Cloud other than the My Cloud this computer's link proved has no commands switch, and nothing is set there", async (t) => {
  const h = harness({ cloud: CLOUD, servers: { [SERVER]: { environmentId: ID_A, dial: { on: false }, grants: {} } } });
  h.the.cloudGrants = {};
  t.after(() => h.main.close());
  for (let i = 0; i < 3; i += 1) { await h.look(); h.the.clock += 2 * 60_000; }
  assert.equal((await h.main.commands().read()).length, 2);
  // The server now names another place as its Cloud.
  h.the.servers[SERVER].dial = { ...h.the.servers[SERVER].dial, place: { id: "another-cloud", name: "My Cloud" } };
  await h.look();
  h.the.clock += 2 * 60_000;
  h.asked.length = 0;
  assert.deepEqual(await h.main.commands().read(), []);
  await assert.rejects(h.main.commands().set("cloud", KEY_A, true), /does not work with My Cloud/);
  await assert.rejects(h.main.commands().set(KEY_A, "cloud", true), /does not work with My Cloud/);
  assert.deepEqual(h.asked.filter((call) => call.path === "/api/bot-link/commands"), []);
  assert.deepEqual([h.the.servers[SERVER].grants, h.the.cloudGrants], [{}, {}]);
});
