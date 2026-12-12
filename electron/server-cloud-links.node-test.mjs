import assert from "node:assert/strict";
import test from "node:test";

import { MESH_OUTDATED_MS, createServerCloudLinks } from "./server-cloud-links.mjs";

const CLOUD = "https://omb-u-1.fly.dev";
const CLOUD_ID = "c10d0000-0000-4000-8000-000000000001";
const SERVER = "https://box.example.test";
const SERVER_ID = "a3f1c2d4-0000-4000-8000-000000000001";
const IDENTITY = "/.well-known/openmausbot/environment";

const answer = (status, value) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

/** Fakes of My Cloud and one server, at their addresses, as this window's requests reach them. */
function harness({ cloudInvites = true, serverDials = true, serverAnswersAs = SERVER_ID, dialAnswer = null, kept = null } = {}) {
  const the = { dial: { on: false }, record: kept, clock: 1_000_000, dialStatus: 200, serverReachable: true };
  const asked = [];
  const fetchImpl = async (url, init = {}) => {
    const at = new URL(String(url)), method = init.method ?? "GET", body = init.body ? JSON.parse(String(init.body)) : undefined;
    asked.push({ origin: at.origin, method, path: at.pathname, query: at.search, signedIn: init.credentials !== "omit", body });
    if (at.origin === SERVER) {
      if (!the.serverReachable) throw new TypeError("fetch failed");
      if (at.pathname === IDENTITY) return answer(200, { environmentId: serverAnswersAs, capabilities: { botLink: 3, ...(serverDials ? { botLinkDial: 1 } : {}) } });
      if (at.pathname === "/api/bot-link/dial" && method === "GET") return answer(200, the.dial);
      if (at.pathname === "/api/bot-link/dial" && method === "PUT") {
        if (dialAnswer) return answer(dialAnswer.status, dialAnswer.body);
        if (body.on === true) the.dial = { on: true, origin: body.origin, place: body.cloud, online: true, asleep: false, needsPairing: false };
        else if (body.on === false) the.dial = { on: false };
        else if (body.cloud) the.dial = { ...the.dial, asleep: body.cloud === "asleep" };
        return answer(the.dialStatus, the.dial);
      }
    }
    if (at.origin === CLOUD) {
      if (at.pathname === IDENTITY) return answer(200, { environmentId: CLOUD_ID, capabilities: { botLink: 3, ...(cloudInvites ? { botLinkInvite: 1 } : {}) } });
      if (at.pathname === "/api/bot-link/pair" && method === "POST") return answer(200, { invite: "omb_sess_one-time", place: { id: CLOUD_ID, name: "My Cloud" }, expiresInMs: 600_000 });
      if (at.pathname === "/api/bot-link/pair" && method === "DELETE") return answer(200, { ok: true });
    }
    return answer(404, { error: "not found" });
  };
  const file = { read: () => the.record, write: (value) => { the.record = JSON.parse(JSON.stringify(value)); } };
  const make = () => createServerCloudLinks({ fetch: fetchImpl, file, now: () => the.clock });
  const server = { key: "s12345678", environmentId: SERVER_ID, origin: SERVER, name: "Box", up: () => true };
  const mine = { origin: CLOUD, account: "acct-1", asleep: false, signedOut: false };
  const look = (links, more = {}) => links.reconcile({ on: true, servers: [server], mine, cloudName: "My Cloud", heardAt: null, awake: async () => the.clock, ...more });
  return { the, asked, make, server, mine, look };
}

test("with the switch off, or not known yet, and nothing brokered, nothing is asked anywhere", async () => {
  const { asked, make, look } = harness();
  const links = make();
  await look(links, { on: false });
  await look(links, { on: null });
  assert.deepEqual(asked, []);
});

test("brokers the pairing: the server gets a one-time pairing and nothing of the person's sign-ins, and is checked first with none", async () => {
  const { the, asked, make, look } = harness();
  await look(make());
  assert.deepEqual(asked.map(({ origin, method, path, signedIn }) => [origin, method, path, signedIn]), [
    [SERVER, "GET", IDENTITY, false],
    [SERVER, "GET", "/api/bot-link/dial", true],
    [SERVER, "GET", IDENTITY, false],
    [CLOUD, "GET", IDENTITY, false],
    [CLOUD, "POST", "/api/bot-link/pair", true],
    [SERVER, "PUT", "/api/bot-link/dial", true],
  ]);
  // My Cloud is asked for a pairing for that server, as a server.
  assert.deepEqual(asked[4].body, { computer: { id: SERVER_ID, name: "Box" }, name: "My Cloud", kind: "server", invite: true });
  // The server is told where, as whom, and the one-time pairing: no sign-in of the person's.
  assert.deepEqual(asked[5].body, { on: true, origin: CLOUD, invite: "omb_sess_one-time", name: "Box", cloud: { id: CLOUD_ID, name: "My Cloud" }, account: "acct-1" });
  assert.deepEqual(Object.keys(the.record.servers), [SERVER_ID]);
  assert.equal(the.record.servers[SERVER_ID].cloud, CLOUD);
});

test("a server that answers as another, or can't link this way, is sent nothing signed in", async () => {
  for (const options of [{ serverAnswersAs: "someone-else" }, { serverDials: false }]) {
    const { asked, make, look } = harness(options);
    await look(make());
    assert.deepEqual(asked.filter((one) => one.signedIn), [], JSON.stringify(options));
  }
});

test("a server whose SSH tunnel is not up is sent nothing", async () => {
  const { asked, make, look, server } = harness();
  await look(make(), { servers: [{ ...server, up: () => false }] });
  assert.deepEqual(asked.filter((one) => one.signedIn), []);
});

test("My Cloud is asked nothing while the Admin does not say just now it is awake, and a version without one-time pairings is asked again a day later", async () => {
  const asleep = harness();
  await asleep.look(asleep.make(), { mine: { ...asleep.mine, asleep: true } });
  await asleep.look(asleep.make(), { awake: async () => null });
  assert.deepEqual(asleep.asked.filter((one) => one.origin === CLOUD), []);

  const old = harness({ cloudInvites: false });
  const links = old.make();
  await old.look(links);
  assert.deepEqual(old.asked.filter((one) => one.origin === CLOUD).map(({ method, path }) => [method, path]), [["GET", IDENTITY]]);
  const before = old.asked.length;
  old.the.clock += MESH_OUTDATED_MS - 1;
  await old.look(links);
  assert.equal(old.asked.length, before);
  old.the.clock += 2;
  await old.look(links);
  assert.ok(old.asked.length > before);
});

test("a server that does not take the pairing: My Cloud ends it", async () => {
  const { the, asked, make, look } = harness({ dialAnswer: { status: 502, body: { error: "My Cloud could not be reached from this server." } } });
  await look(make());
  const ended = asked.find((one) => one.origin === CLOUD && one.method === "DELETE");
  assert.equal(ended?.query, `?computer=${SERVER_ID}`);
  assert.deepEqual(the.record.servers, {});
});

test("switched off: the server ends its link and My Cloud forgets it, also after the app starts again and with the server unreachable", async () => {
  const first = harness();
  await first.look(first.make());
  // The app starts again, the server can't be reached, and the switch is off now.
  first.asked.length = 0;
  first.the.serverReachable = false;
  const again = first.make();
  await again.reconcile({ on: false, servers: [], mine: first.mine, cloudName: "My Cloud", heardAt: null, awake: async () => first.the.clock });
  assert.deepEqual(first.asked.map(({ origin, method, path }) => [origin, method, path]), [[CLOUD, "DELETE", "/api/bot-link/pair"]]);
  assert.deepEqual(again.brokered(), []);

  const reachable = harness();
  const links = reachable.make();
  await reachable.look(links);
  reachable.asked.length = 0;
  await reachable.look(links, { on: false });
  assert.deepEqual(reachable.asked.map(({ origin, method, path, signedIn }) => [origin, method, path, signedIn]), [
    [SERVER, "GET", IDENTITY, false], [SERVER, "PUT", "/api/bot-link/dial", true], [CLOUD, "DELETE", "/api/bot-link/pair", true],
  ]);
  assert.deepEqual(reachable.asked[1].body, { on: false });
  assert.deepEqual(links.brokered(), []);
});

test("an end My Cloud can't hear now (asleep, or signed out) is kept to tell it later", async () => {
  const { the, asked, make, look, mine } = harness();
  const links = make();
  await look(links);
  asked.length = 0;
  the.serverReachable = false;
  await links.reconcile({ on: false, servers: [], mine: { ...mine, asleep: true }, cloudName: "My Cloud", heardAt: null, awake: async () => the.clock });
  assert.deepEqual(asked.filter((one) => one.origin === CLOUD), []);
  assert.deepEqual(links.brokered(), [SERVER_ID]);
  await links.reconcile({ on: false, servers: [], mine, cloudName: "My Cloud", heardAt: null, awake: async () => the.clock });
  assert.deepEqual(links.brokered(), []);
});

test("passes the Admin's word on as how long ago main heard it, while the server's link disagrees", async () => {
  const { the, asked, make, look, mine } = harness();
  const links = make();
  await look(links);
  // The Admin says it sleeps; the server's link still asks.
  asked.length = 0;
  await look(links, { mine: { ...mine, asleep: true }, heardAt: the.clock - 2_000 });
  const asleep = asked.find((one) => one.method === "PUT");
  assert.deepEqual(asleep?.body, { cloud: "asleep", origin: CLOUD, heardMsAgo: 2_000 });
  // Awake again, said just now.
  asked.length = 0;
  the.dial = { ...the.dial, asleep: true, parkedMsAgo: 1_000 };
  await look(links, { awake: async () => the.clock - 10 });
  assert.deepEqual(asked.find((one) => one.method === "PUT")?.body, { cloud: "awake", origin: CLOUD, heardMsAgo: 10 });
  // Nothing more while both agree; no pairing again.
  asked.length = 0;
  await look(links);
  assert.deepEqual(asked.filter((one) => one.method !== "GET"), []);
});

test("a server linked to another Cloud or account is told to end it", async () => {
  const { the, asked, make, look } = harness();
  the.dial = { on: true, origin: "https://omb-u-2.fly.dev", account: "acct-2", asleep: false, needsPairing: false };
  await look(make());
  assert.deepEqual(asked.find((one) => one.method === "PUT")?.body, { on: false });
});
