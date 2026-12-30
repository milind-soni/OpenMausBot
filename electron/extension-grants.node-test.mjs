import assert from "node:assert/strict";
import test from "node:test";

import { createExtensionLoginMain, createGrantIssuers, createGrantRecord, extensionIds, gatherGrants, grantPlaces, lendingIdFor, MAUSBOT_DEVELOPMENT_ID, MAUSBOT_PRODUCTION_ID, placeKey } from "./extension-grants.mjs";

const MBX = "mbx_" + "A".repeat(22);
const memory = (initial = null) => { let value = initial; return { read: () => value, write: (next) => { value = JSON.parse(JSON.stringify(next)); }, peek: () => value }; };
const saved = [
  { id: "local", kind: "local", name: "This computer" },
  { id: "p2", kind: "local", name: "Work", dataDir: "/x" },
  { id: "mine", kind: "remote", name: "My Cloud", origin: "https://mine.example.test", home: true },
  { id: "team", kind: "remote", name: "Acme", origin: "https://acme.example.test", team: { id: "t1", role: "member" } },
  { id: "box", kind: "remote", name: "Studio", origin: "https://studio.example.test", color: "teal" },
  { id: "ssh", kind: "remote", name: "VPS", origin: "http://127.0.0.1:47001", ssh: { target: "me@vps" } },
];
const places = () => grantPlaces({ environments: saved, mine: "https://mine.example.test", accountId: "acct_1", clouds: [] });
const ids = { "https://mine.example.test": "env-mine", "https://acme.example.test": "env-acme", "https://studio.example.test": "env-studio", "http://127.0.0.1:47001": "env-vps" };
const issuer = (over = {}) => {
  const paired = [];
  return {
    paired,
    identity: async (place) => ids[place.origin],
    asleep: () => false,
    pair: async (place, options) => { paired.push({ origin: place.origin, ...options }); return { code: `code-${place.entryId}`, expiresAt: 5_000 }; },
    ...over,
  };
};

test("an explicit allowlist replaces the defaults, including an empty list to disable pairing", () => {
  const custom = "abcdefghijklmnopabcdefghijklmnop";
  for (const packaged of [false, true]) {
    assert.equal(extensionIds({ OMB_EXTENSION_IDS: custom }, packaged), custom);
    assert.equal(extensionIds({ OMB_EXTENSION_IDS: "" }, packaged), "");
  }
});

test("only a development app trusts the pilot by default", () => {
  assert.match(MAUSBOT_PRODUCTION_ID, /^[a-p]{32}$/);
  assert.notEqual(MAUSBOT_PRODUCTION_ID, MAUSBOT_DEVELOPMENT_ID);
  assert.deepEqual(extensionIds({}, false).split(","), [MAUSBOT_PRODUCTION_ID, MAUSBOT_DEVELOPMENT_ID]);
  assert.equal(extensionIds({}, true), MAUSBOT_PRODUCTION_ID);
});

test("pairs servers now, leaves Clouds for when they open, and sends other workspaces to the app", async () => {
  const issue = issuer();
  const { grants, failed } = await gatherGrants(places(), { installation: MBX, issue });
  assert.deepEqual(grants.map((grant) => [grant.placeKey, grant.kind, grant.exchange.kind, grant.reach]), [
    ["acct_1:env-mine", "cloud", "on-open", "direct"],
    ["acct_1:env-acme", "team", "on-open", "direct"],
    ["none:env-studio", "server", "pair", "direct"],
    ["none:env-vps", "server", "pair", "desktop"],
  ]);
  assert.equal(grants[2].color, "teal");
  assert.deepEqual(failed, [{ placeKey: "none:workspace-here_p2", name: "Work", reason: "needs-app" }]);
  assert.deepEqual(issue.paired.map((call) => [call.origin, call.installation, call.renewal]), [["https://studio.example.test", MBX, false], ["http://127.0.0.1:47001", MBX, false]]);
});

test("asks no Cloud or team for a grant unless it binds MausBot's codes to its copy (extension.bind)", async () => {
  const issue = issuer({ identity: async (place) => ({ environmentId: ids[place.origin], binds: place.origin.includes("acme") }) });
  const { grants, failed } = await gatherGrants(places(), { installation: MBX, issue });
  assert.deepEqual(grants.map((grant) => grant.placeKey), ["acct_1:env-acme", "none:env-studio", "none:env-vps"]);
  assert.deepEqual(failed.map((entry) => [entry.placeKey, entry.reason]), [["none:workspace-here_p2", "needs-app"], ["acct_1:env-mine", "needs-update"]]);
  const renewed = await gatherGrants(places(), { installation: MBX, renewal: true, issue });
  assert.ok(!issue.paired.some((call) => call.origin === "https://mine.example.test"), "nor a renewal: no code is made there");
  assert.ok(renewed.failed.some((entry) => entry.placeKey === "acct_1:env-mine" && entry.reason === "needs-update"));
});

test("wakes no sleeping Cloud, and puts a slow or refusing place in failed", async () => {
  const issue = issuer({
    asleep: (place) => place.kind === "cloud",
    identity: async (place) => (place.origin.includes("acme") ? new Promise(() => {}) : ids[place.origin]),
    pair: async (place) => { if (place.entryId === "ssh") throw { reason: "rate-limited" }; return { code: "c", expiresAt: 1 }; },
  });
  const { grants, failed } = await gatherGrants(places(), { installation: MBX, issue, issuerMs: 50, totalMs: 200 });
  assert.deepEqual(grants.map((grant) => grant.placeKey), ["none:env-studio"]);
  assert.deepEqual(failed.map((entry) => [entry.name, entry.reason]), [["Work", "needs-app"], ["My Cloud", "asleep"], ["Acme", "offline"], ["VPS", "rate-limited"]]);
});

test("renews only places granted before and not removed since: the first code after a typed Connect fresh, then renewal codes; records a place that removed the copy", async () => {
  const store = memory();
  const record = createGrantRecord(store);
  record.granted(MBX, ["none:env-studio", "acct_1:env-mine", "none:env-vps"]);
  record.removed(MBX, "none:env-vps");
  const allowed = [];
  const local = async (route, init = {}) => {
    allowed.push({ route, body: init.body ? JSON.parse(init.body) : null });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const issue = issuer({
    pair: async (place, options) => {
      if (place.entryId === "box") throw { reason: "not-allowed", removed: true };
      issue.paired.push({ origin: place.origin, ...options });
      return { code: "cloud-code", expiresAt: 9 };
    },
  });
  const main = createExtensionLoginMain({ local, places, issue, record });
  assert.equal(main.receive({ type: "something-else" }), false);
  assert.equal(main.receive({ type: "openmausbot:extension-renew", id: "r".repeat(24), installation: MBX, places: ["none:env-studio", "acct_1:env-mine", "none:env-vps", "acct_1:env-acme"], grantChallenge: "g" }), true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(allowed.length, 1);
  assert.equal(allowed[0].route, `/api/auth/extension-login/${"r".repeat(24)}/allow`);
  const { grants, failed } = allowed[0].body;
  assert.deepEqual(grants.map((grant) => [grant.placeKey, grant.exchange.kind]), [["acct_1:env-mine", "pair"]]);
  assert.deepEqual(issue.paired.map((call) => [call.origin, call.renewal]), [["https://mine.example.test", false]], "only what was asked, and granted, is paired: the Connect's fresh code");
  assert.deepEqual(failed.map((entry) => [entry.placeKey, entry.reason]).sort(), [["acct_1:env-acme", "not-allowed"], ["none:env-studio", "not-allowed"], ["none:env-vps", "not-allowed"]]);
  assert.equal(record.renewable(MBX, "none:env-studio"), false, "the place said the copy was removed there");
  assert.equal(createGrantRecord(store).renewable(MBX, "acct_1:env-mine"), true, "kept across a restart");
  main.receive({ type: "openmausbot:extension-renew", id: "s".repeat(24), installation: MBX, places: ["acct_1:env-mine"], grantChallenge: "g" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(issue.paired.map((call) => call.renewal), [false, true], "every later code is a renewal, which a place or account that removed the copy refuses");
});

test("stops asking a Cloud the Admin refused for a removed copy, and passes renewal through the account", async () => {
  const record = createGrantRecord(memory());
  record.granted(MBX, ["acct_1:env-mine"]);
  record.paired(MBX, "acct_1:env-mine");
  const asked = [];
  const account = { pairHome: async (cloudId, installation, options) => { asked.push([cloudId, installation, options]); throw Object.assign(new Error("Cloud request failed."), { status: 403, code: "installation_removed" }); } };
  const issue = createGrantIssuers({ fetch: async (url) => new Response(JSON.stringify({ environmentId: ids[new URL(url).origin], capabilities: { extension: { bind: true } } })), cookieFetch: async () => new Response("{}"), account: () => account });
  const allowed = [];
  const local = async (route, init = {}) => { allowed.push(JSON.parse(init.body ?? "null")); return new Response("{}", { status: 200 }); };
  const main = createExtensionLoginMain({ local, places, issue, record });
  main.receive({ type: "openmausbot:extension-renew", id: "r".repeat(24), installation: MBX, places: ["acct_1:env-mine"], grantChallenge: "g" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(asked, [[null, MBX, { renewal: true }]]);
  assert.deepEqual(allowed[0].failed.map((entry) => [entry.placeKey, entry.reason]), [["acct_1:env-mine", "not-allowed"]]);
  assert.equal(record.renewable(MBX, "acct_1:env-mine"), false, "never asked again");
  main.receive({ type: "openmausbot:extension-renew", id: "s".repeat(24), installation: MBX, places: ["acct_1:env-mine"], grantChallenge: "g" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(asked.length, 1);
});

test("the account's sign-out everywhere signs each copy that reached its places out of This computer too", async () => {
  const record = createGrantRecord(memory());
  record.granted(MBX, ["acct_1:env-mine", "none:env-studio"]);
  record.granted("mbx_" + "Z".repeat(22), ["none:env-studio"]);
  const removed = [];
  const local = async (route, init = {}) => { removed.push([route, JSON.parse(init.body)]); return new Response(JSON.stringify({ ok: true, ended: 1 }), { status: 200 }); };
  const main = createExtensionLoginMain({ local, places, issue: issuer(), record });
  await main.accountEnded("acct_1");
  assert.deepEqual(removed, [["/api/auth/extension-login/remove", { installation: MBX }]]);
  assert.equal(record.renewable(MBX, "acct_1:env-mine"), false);
  assert.equal(record.renewable(MBX, "none:env-studio"), true, "a server of no account stays");
});

test("connects only a waiting request once the server confirmed the typed code, and records what it granted", async () => {
  const record = createGrantRecord(memory());
  const request = { id: "q".repeat(24), installation: MBX, renew: false };
  const calls = [];
  const issue = issuer();
  const local = async (route, init = {}) => {
    calls.push(route);
    if (route === "/api/auth/extension-login") return new Response(JSON.stringify({ requests: [request, { ...request, id: "w".repeat(24), renew: true }] }));
    if (route.endsWith("/confirm")) {
      const right = JSON.parse(init.body).code === "KQ7M-X2PD";
      return new Response(JSON.stringify(right ? { ok: true } : { code: "extension_login_wrong_code", left: 2 }), { status: right ? 200 : 403 });
    }
    return new Response(JSON.stringify({ ok: true, body: JSON.parse(init.body) }), { status: 200 });
  };
  const main = createExtensionLoginMain({ local, places, issue, record, computerId: () => "lend-1" });
  assert.deepEqual(await main.connect("w".repeat(24), "KQ7M-X2PD"), { ok: false, reason: "gone" }, "a renewal is never connected by a click");
  assert.deepEqual(await main.connect("../../etc", "KQ7M-X2PD"), { ok: false, reason: "gone" });
  assert.deepEqual(await main.connect("q".repeat(24), ""), { ok: false, reason: "wrong-code" }, "no blind click");
  assert.deepEqual(await main.connect("q".repeat(24), "AAAA-BBBB"), { ok: false, reason: "wrong-code", left: 2 });
  assert.equal(issue.paired.length, 0, "a wrong code gathers nothing");
  assert.ok(!calls.some((route) => route.endsWith("/allow")));
  assert.deepEqual(await main.connect("q".repeat(24), "KQ7M-X2PD"), { ok: true });
  assert.ok(calls.includes(`/api/auth/extension-login/${"q".repeat(24)}/allow`));
  assert.equal(record.renewable(MBX, placeKey("none", "env-studio")), true);
  assert.equal(record.renewable(MBX, placeKey("acct_1", "env-mine")), true);
  assert.equal(record.renewable(MBX, "none:workspace-here_p2"), false);
});

test("a click while this computer's server is not running answers gone, never a raw error", async () => {
  const local = async () => { throw new Error("not running"); };
  const main = createExtensionLoginMain({ local, places, issue: issuer(), record: createGrantRecord(memory()) });
  assert.deepEqual(await main.connect("q".repeat(24), "KQ7M-X2PD"), { ok: false, reason: "gone" });
});

test("names My Cloud's lending registration as the computer, and nothing while nothing is lent there", async () => {
  const cloud = { id: "env-cloud", origin: "https://mine.example.test" };
  const sharing = { lentToCloud: (env) => (env?.id === "env-cloud" ? { lendingId: "8f2d0c4e-1a2b-4c3d-9e8f-001122334455", folders: [], protectedPaths: [] } : { off: true }) };
  assert.equal(lendingIdFor(cloud, sharing), "8f2d0c4e-1a2b-4c3d-9e8f-001122334455");
  assert.equal(lendingIdFor({ id: "env-other", origin: "https://other.test" }, sharing), null);
  assert.equal(lendingIdFor(null, sharing), null);
  assert.equal(lendingIdFor(cloud, null), null);
  let sent = null;
  const local = async (route, init = {}) => {
    if (route === "/api/auth/extension-login") return new Response(JSON.stringify({ requests: [{ id: "c".repeat(24), installation: MBX, renew: false }] }));
    if (route.endsWith("/confirm")) return new Response("{}", { status: 200 });
    sent = JSON.parse(init.body);
    return new Response("{}", { status: 200 });
  };
  const main = createExtensionLoginMain({ local, places, issue: issuer(), record: createGrantRecord(memory()), computerId: () => lendingIdFor(cloud, sharing) });
  assert.deepEqual(await main.connect("c".repeat(24), "KQ7M-X2PD"), { ok: true });
  assert.equal(sent.computerId, "8f2d0c4e-1a2b-4c3d-9e8f-001122334455");
});

test("asks a server for a bound code at a chat device's access with the window's sign-in, and says why one refused", async () => {
  const seen = [];
  const cookieFetch = async (url, init) => {
    seen.push({ url, init });
    return url.includes("refuses")
      ? new Response(JSON.stringify({ code: "installation_removed" }), { status: 403 })
      : new Response(JSON.stringify({ code: "ABCD-EFGH-JKLM", credential: "omb_pair_x", expiresAt: 42 }), { status: 200 });
  };
  const issue = createGrantIssuers({ fetch: async () => new Response(JSON.stringify({ environmentId: "env-1" })), cookieFetch, account: () => null });
  assert.deepEqual(await issue.identity({ origin: "https://a.test" }), { environmentId: "env-1", binds: false });
  assert.deepEqual(await issue.pair({ kind: "server", origin: "https://a.test" }, { installation: MBX, renewal: true }), { code: "omb_pair_x", expiresAt: 42 });
  assert.equal(seen[0].url, "https://a.test/api/auth/pairing");
  assert.equal(seen[0].init.credentials, "include");
  assert.equal(seen[0].init.headers.origin, "https://a.test");
  assert.deepEqual(JSON.parse(seen[0].init.body), { label: "MausBot (Chrome)", scopes: ["client"], ttlMs: 180_000, installation: MBX, renewal: true });
  await assert.rejects(issue.pair({ kind: "server", origin: "https://refuses.test" }, { installation: MBX }), (error) => error.reason === "not-allowed" && error.removed === true);
  await assert.rejects(issue.pair({ kind: "cloud", origin: "https://c.test" }, { installation: MBX }), (error) => error.reason === "not-allowed");
});
