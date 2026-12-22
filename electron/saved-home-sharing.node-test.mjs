// A saved home that stops being its one owner's alone: automatic lending ends with its own reason, the home and its
// finished move stay, and the same verified server may be given fresh, explicit screen-only consent and have it revoked.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createComputerSharing } from "./computer-sharing.mjs";
import { createLendingTarget } from "./lending-target.mjs";
import { indicatorText } from "./lending-indicator.mjs";
import { installServerLending } from "./server-lending.mjs";
import { NOT_SOLE_OWNER, ownServerProblem, savedHomeIdentityError, savedHomeOwnershipProblem, stoppedForOwnership } from "./saved-home-sharing.mjs";
import nativeText from "./native-text.cjs";

const GARAGE = "https://garage.example.test";
const garage = { id: "garage", name: "Garage server", origin: GARAGE, kind: "remote" };

/** Waits on the event that proves the behaviour, never on a clock. */
const until = async (check, what, turns = 5000) => {
  for (let turn = 0; turn < turns; turn++) { if (await check()) return; await new Promise(resolve => setImmediate(resolve)); }
  assert.fail(`timed out waiting for ${what}`);
};

async function scratch(t) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omb-saved-home-sharing-")));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  return dir;
}

/** The saved home as its own routes answer this desktop's sign-in: `own` is the server's word that nobody else signs in. */
function savedHomeServer({ own = true } = {}) {
  const json = (value, status = 200) => ({ ok: status < 400, status, headers: { get: () => null }, body: (async function* () { yield Buffer.from(JSON.stringify(value)); })() });
  const state = { own, environmentId: randomUUID(), sessionId: randomUUID(), connects: [], disconnects: [], polls: 0 };
  state.fetch = async (url, init) => {
    const route = new URL(url).pathname;
    const body = init?.body ? JSON.parse(init.body) : {};
    if (route === "/api/auth/session") return json({ kind: "session", id: state.sessionId, scopes: ["admin", "client"], ...(state.own ? { own: true, lending: { sharedComputers: true } } : {}) });
    if (route === "/.well-known/openmausbot/environment") return json({ environmentId: state.environmentId, capabilities: { sharedComputers: true } });
    if (route === "/api/shared-computers/connect") { state.connects.push(body); return json({ ok: true }); }
    if (route.endsWith("/poll")) {
      state.polls++;
      await delay(50, undefined, { signal: init?.signal }).catch(() => {});
      init?.signal?.throwIfAborted();
      return json({ job: null });
    }
    if (route.endsWith("/disconnect")) { state.disconnects.push(body); return json({ ok: true }); }
    return json({ ok: true });
  };
  return state;
}

/** This computer with the saved home chosen and its move done; `owns` is the home's fresh answer for that environment. */
async function savedHome(t, server, { allowed = () => false, owns = () => true } = {}) {
  const dir = await scratch(t);
  const file = path.join(dir, "profile", "computer-sharing.json");
  const chosen = { id: garage.id, origin: GARAGE, name: garage.name, environmentId: server.environmentId };
  const account = { state: () => ({ status: "signed-out", account: null, machine: null, clouds: [] }) };
  const target = createLendingTarget({ account: () => account, environments: () => [garage], ownHome: () => chosen, owns: () => owns(), refresh: () => {} });
  const summaries = [];
  const make = () => createComputerSharing({
    file, environments: () => [garage], enabled: async () => allowed(), home: path.join(dir, "home"),
    fetch: (url, init) => server.fetch(url, init), cloud: target.cloud, myCloud: target.environment, ownClouds: target.places,
    screen: () => ({ ready: true, lent: true, reason: null, fix: null }), cuaConnection: async () => null,
    onChange: summary => summaries.push(summary),
  });
  let sharing = make();
  t.after(() => sharing.close());
  return { dir, file, chosen, summaries, get sharing() { return sharing; }, restart: () => { sharing.close(); sharing = make(); sharing.start({ maintainer: false }); return sharing; } };
}

test("a fresh answer is the only word on who owns the saved home: another address, another pairing, or other people", () => {
  const owner = { kind: "session", id: randomUUID(), scopes: ["admin", "client"], own: true };
  const id = randomUUID();
  assert.equal(savedHomeOwnershipProblem(owner, id, id), null);
  assert.equal(savedHomeOwnershipProblem({ ...owner, own: undefined }, id, id), NOT_SOLE_OWNER);
  assert.equal(savedHomeOwnershipProblem({ ...owner, scopes: ["client"] }, id, id), "not-own");
  assert.equal(savedHomeOwnershipProblem({ ...owner, kind: "loopback" }, id, id), "not-own");
  assert.equal(savedHomeOwnershipProblem(owner, randomUUID(), id), "machine-changed", "another server behind the address");
  assert.equal(savedHomeOwnershipProblem({ ...owner, own: false }, randomUUID(), id), "machine-changed", "identity is checked before ownership");
  assert.equal(ownServerProblem(owner), null);
  assert.equal(ownServerProblem({ ...owner, own: undefined }), NOT_SOLE_OWNER);
  assert.equal(ownServerProblem({ ...owner, scopes: ["client"] }), "not-own");
  assert.equal(ownServerProblem({ ...owner, team: { id: "t" } }), "not-own");
  const error = savedHomeIdentityError({ ...owner, own: undefined }, id, id, nativeText.englishText.t);
  assert.equal(error.problem, NOT_SOLE_OWNER);
  assert.match(error.message, /not only yours/u);
  assert.equal(savedHomeIdentityError({ ...owner }, randomUUID(), id, nativeText.englishText.t).problem, "machine-changed");
  assert.equal(savedHomeIdentityError(owner, id, id, nativeText.englishText.t), null);
});

test("an ended automatic grant leaves nothing lendable behind, and keeps the server's binding", () => {
  const record = { id: randomUUID(), secret: "a".repeat(64), enabled: true, folders: [{ id: randomUUID(), path: "/tmp/x", name: "x", write: true }], terminal: true, computer: true, internet: true, chrome: true, cloud: { accountId: `own:${randomUUID()}`, origin: GARAGE } };
  const stopped = stoppedForOwnership(record, 42);
  assert.equal(stopped.enabled, false);
  assert.deepEqual(stopped.stopped, { reason: NOT_SOLE_OWNER, at: 42 });
  assert.deepEqual(stopped.folders, []);
  assert.deepEqual({ terminal: stopped.terminal, computer: stopped.computer, internet: stopped.internet, chrome: stopped.chrome }, { terminal: false, computer: false, internet: false, chrome: false });
  assert.deepEqual(stopped.cloud, record.cloud, "the same server is still named, so a different one is refused");
});

test("a saved home that stops being single-owner stops automatic screen access, says why, and never retries by itself", async t => {
  const server = savedHomeServer();
  let owns = true;
  const mac = await savedHome(t, server, { owns: () => owns });
  mac.sharing.start();
  await until(() => server.connects.length === 1 && mac.sharing.state(garage.id).connected, "automatic lending to start");
  assert.equal(server.connects[0].computer, true, "apps and screen were lent automatically while the server was theirs alone");
  assert.equal(server.connects[0].terminal, false);

  server.own = false;
  owns = false;
  mac.sharing.cloudChanged();
  await until(() => mac.sharing.state(garage.id).problem === NOT_SOLE_OWNER && mac.sharing.state(garage.id).enabled === false, "automatic lending to end");
  const connects = server.connects.length;
  await mac.sharing.goodbyesDone();
  await until(() => mac.summaries.at(-1)?.problems?.length === 1, "the distinct reason to show");
  assert.match(mac.summaries.at(-1).problems[0].why, /other people can sign in to it now/u);
  assert.equal(indicatorText(mac.summaries.at(-1), "Mac").line, "Garage server can't use this Mac: other people can sign in to it now. Approve screen sharing again under Your computers in Settings.");

  mac.sharing.cloudChanged();
  await mac.sharing.goodbyesDone();
  await mac.sharing.screenChanged();
  assert.equal(server.connects.length, connects, "nothing is lent again while the server has other people");

  const record = JSON.parse(await readFile(mac.file, "utf8")).records.garage;
  assert.equal(record.enabled, false);
  assert.deepEqual(record.stopped.reason, NOT_SOLE_OWNER);
  assert.deepEqual(record.folders, []);
  assert.deepEqual({ terminal: record.terminal, computer: record.computer, internet: record.internet, chrome: record.chrome }, { terminal: false, computer: false, internet: false, chrome: false });
  assert.equal(record.cloud.accountId, `own:${mac.chosen.environmentId}`, "the home stays bound to its own server");

  mac.restart();
  await mac.sharing.goodbyesDone();
  assert.equal(server.connects.length, connects, "restarting never brings the old automatic permission back");
  assert.equal(mac.sharing.state(garage.id).problem, NOT_SOLE_OWNER);
});

test("an own grant to the saved home ends too when its fresh answer gains other people", async t => {
  const server = savedHomeServer();
  let owns = true;
  const mac = await savedHome(t, server, { owns: () => owns });
  await mac.sharing.lendOwn(garage, { folders: [], terminal: false, computer: true });
  await until(() => server.connects.length === 1 && mac.sharing.state(garage.id).connected, "the own grant to connect");
  const connects = server.connects.length;

  server.own = false;
  owns = false;
  mac.sharing.cloudChanged();
  await until(() => mac.sharing.state(garage.id).problem === NOT_SOLE_OWNER, "the own grant to end");
  await mac.sharing.goodbyesDone();
  assert.equal(server.connects.length, connects, "nothing is lent again");
  const record = JSON.parse(await readFile(mac.file, "utf8")).records.garage;
  assert.equal(record.enabled, false);
  assert.deepEqual(record.stopped.reason, NOT_SOLE_OWNER);
  assert.deepEqual({ folders: record.folders, terminal: record.terminal, computer: record.computer }, { folders: [], terminal: false, computer: false });

  mac.restart();
  await mac.sharing.goodbyesDone();
  assert.equal(server.connects.length, connects, "and it stays ended after a restart");
});

test("the same verified saved home may grant fresh screen-only consent, which automatic lending never widens", async t => {
  const server = savedHomeServer();
  let allowed = false, owns = true;
  const mac = await savedHome(t, server, { allowed: () => allowed, owns: () => owns });
  mac.sharing.start();
  await until(() => server.connects.length === 1 && mac.sharing.state(garage.id).connected, "automatic lending to start");
  server.own = false;
  owns = false;
  mac.sharing.cloudChanged();
  await until(() => mac.sharing.state(garage.id).problem === NOT_SOLE_OWNER, "automatic lending to end");

  allowed = true;
  const info = await mac.sharing.identity(garage);
  assert.equal(info.environmentId, mac.chosen.environmentId, "the same environment answers");
  const grant = await mac.sharing.save(garage, { folders: [], terminal: false, computer: true }, info, { explicit: true });
  assert.equal(grant.enabled, true);
  assert.equal(grant.computer, true);
  await until(() => server.connects.length === 2 && mac.sharing.state(garage.id).connected, "the fresh consent to connect");
  const fresh = server.connects[1];
  assert.deepEqual({ folders: fresh.folders, terminal: fresh.terminal, computer: fresh.computer, internet: "internet" in fresh, chrome: "chrome" in fresh },
    { folders: [], terminal: false, computer: true, internet: false, chrome: false }, "folders, terminal and Chrome start off");

  const kept = JSON.parse(await readFile(mac.file, "utf8")).records.garage;
  assert.equal(kept.explicit, true);
  assert.equal("cloud" in kept, false);
  assert.equal("own" in kept, false);

  server.own = true;
  owns = true;
  mac.sharing.cloudChanged();
  await mac.sharing.goodbyesDone();
  assert.equal(JSON.parse(await readFile(mac.file, "utf8")).records.garage.explicit, true, "the automatic pass never replaces the person's fresh grant");
  assert.equal(server.connects.length, 2);

  const stopped = mac.sharing.revoke(garage);
  assert.equal(stopped.enabled, false);
  mac.sharing.cloudChanged();
  await mac.sharing.goodbyesDone();
  mac.restart();
  await mac.sharing.goodbyesDone();
  const after = JSON.parse(await readFile(mac.file, "utf8")).records.garage;
  assert.equal(after.enabled, false, "Stop stays stopped across restarts");
  assert.equal(after.explicit, true);
  assert.equal(server.connects.length, 2, "revoking never recreates the old automatic permission");
});

test("a fresh consent is what restart restores, screen only, with the ordinary sharing flag on", async t => {
  const server = savedHomeServer({ own: false });
  const mac = await savedHome(t, server, { allowed: () => true, owns: () => false });
  const info = await mac.sharing.identity(garage);
  await mac.sharing.save(garage, { folders: [], terminal: false, computer: true }, info, { explicit: true });
  await until(() => server.connects.length === 1, "the fresh consent to connect");

  mac.restart();
  mac.sharing.start({ maintainer: true });
  await until(() => server.connects.length === 2 && mac.sharing.state(garage.id).connected, "the saved consent to resume");
  assert.deepEqual({ folders: server.connects[1].folders, terminal: server.connects[1].terminal, computer: server.connects[1].computer }, { folders: [], terminal: false, computer: true });
});

test("another server at the saved home's address ends lending as an identity change, not as an ownership change", async t => {
  const server = savedHomeServer();
  let owns = true;
  const mac = await savedHome(t, server, { owns: () => owns });
  mac.sharing.start();
  await until(() => server.connects.length === 1 && mac.sharing.state(garage.id).connected, "automatic lending to start");

  server.environmentId = randomUUID();
  owns = false;
  mac.sharing.cloudChanged();
  await until(() => mac.sharing.state(garage.id).problem === "machine-changed", "lending to end");
  const record = JSON.parse(await readFile(mac.file, "utf8")).records.garage;
  assert.equal(record.enabled, false);
  assert.equal(record.stopped.reason, "machine-changed");
  await until(() => mac.summaries.at(-1)?.problems?.length === 1, "the reason to show");
  assert.match(mac.summaries.at(-1).problems[0].why, /address changed/u);
  assert.doesNotMatch(mac.summaries.at(-1).problems[0].why, /other people/u);
});

/** main's lending channels, with the saved home's fresh consent and the shared controller stood in for. */
function lendingChannel({ response = 0, flag = true, identityEnvironment, chosenEnvironment = identityEnvironment, state = {} } = {}) {
  const handlers = new Map(), calls = { saved: [], revoked: [], ownServer: 0, confirm: [] };
  const info = { sessionId: randomUUID(), environmentId: identityEnvironment ?? randomUUID() };
  const fail = () => { throw new Error("not expected"); };
  const controller = {
    state: id => state[id] ?? { enabled: false, folders: [], terminal: false, computer: false },
    ownServer: async () => { calls.ownServer++; return null; },
    ownRefusal: async () => "shared",
    ownOffer: async () => false,
    lendOwn: fail, declineOwn: () => {},
    identity: async () => info,
    save: async (env, grant, seen, options) => { calls.saved.push([env, grant, seen, options]); return { enabled: true, ...grant }; },
    revoke: env => { calls.revoked.push(env.id); return { enabled: false }; },
  };
  installServerLending({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, guard: (_channel, handler) => handler, sharing: () => controller,
    dialogs: { chooseFolder: async () => null, confirmServerAccess: async (env, grant) => { calls.confirm.push([env, grant]); return response === 0; } },
    validate: async folders => folders ?? [], dialog: { showMessageBox: async () => ({ response }) }, window: () => ({ isDestroyed: () => false }),
    saved: id => { if (id !== garage.id) throw new Error("unknown server"); return garage; },
    candidate: env => !env.home, flag: async () => flag, environments: () => [garage], active: () => garage, openSettings: () => {},
    home: () => ({ id: garage.id, origin: GARAGE, name: garage.name, environmentId: chosenEnvironment }), now: () => 1_000, local: () => true,
  });
  return { handlers, calls, info, controller };
}

test("Settings saves fresh consent for the same verified saved home only, after its own native question", async () => {
  const sameEnvironment = randomUUID();
  const matching = lendingChannel({ identityEnvironment: sameEnvironment });
  void matching.handlers.get("sharing:save")({}, garage.id, { folders: [], terminal: false, computer: true }).catch(() => {});
  await until(() => matching.calls.saved.length === 1, "the consent to be saved");
  const [env, grant, info, options] = matching.calls.saved[0];
  assert.equal(env.id, garage.id);
  assert.deepEqual(grant, { folders: [], terminal: false, computer: true });
  assert.equal(info.environmentId, sameEnvironment, "the consent is bound to the verified environment");
  assert.deepEqual(options, { homeEdits: true, explicit: true }, "the fresh grant is the person's own, never an automatic one");
  assert.equal(matching.calls.confirm.length, 1, "one native question names what will be lent");
  assert.deepEqual(matching.calls.confirm[0][1], { folders: [], terminal: false, computer: true });

  const declined = lendingChannel({ identityEnvironment: randomUUID(), response: 1 });
  assert.equal(await declined.handlers.get("sharing:save")({}, garage.id, { folders: [], terminal: false, computer: true }), null);
  assert.deepEqual(declined.calls.saved, [], "Cancel lends nothing");
  assert.equal(declined.calls.confirm.length, 1);

  const moved = lendingChannel({ identityEnvironment: randomUUID(), chosenEnvironment: randomUUID() });
  await assert.rejects(moved.handlers.get("sharing:save")({}, garage.id, { folders: [], terminal: false, computer: true }), /different server answers at this address/u);
  assert.deepEqual(moved.calls.saved, []);
  assert.equal(moved.calls.confirm.length, 0, "a different server is refused before any consent question");

  const off = lendingChannel({ identityEnvironment: sameEnvironment, chosenEnvironment: sameEnvironment, flag: false });
  await assert.rejects(off.handlers.get("sharing:save")({}, garage.id, { folders: [], terminal: false, computer: true }), /turned off on this server/u);
  assert.deepEqual(off.calls.saved, []);
  assert.equal(off.calls.confirm.length, 0, "ordinary sharing is what the flag allows, and it is off");

  const stale = lendingChannel({ identityEnvironment: sameEnvironment, chosenEnvironment: sameEnvironment, state: { garage: { own: true, enabled: false, problem: NOT_SOLE_OWNER, folders: [], terminal: false, computer: false } } });
  const view = await stale.handlers.get("sharing:state")({}, garage.id);
  assert.equal(view.own, undefined, "an old own grant that ended is no longer trusted");
  assert.ok(stale.calls.ownServer > 0, "the server is asked again");

  await matching.handlers.get("sharing:revoke")({}, garage.id);
  assert.deepEqual(matching.calls.revoked, [garage.id], "Stop works without asking the server");
});

test("a different server at the saved address never receives an own grant, even when it calls itself sole-owned", async () => {
  const chosenEnvironment = randomUUID();
  const channel = lendingChannel({ identityEnvironment: randomUUID(), chosenEnvironment });
  channel.controller.ownServer = async () => ({ sessionId: randomUUID(), environmentId: channel.info.environmentId });
  await assert.rejects(channel.handlers.get("sharing:allow")({}, garage.id), /Only your own server/u);
  await assert.rejects(channel.handlers.get("sharing:save")({}, garage.id, { folders: [], terminal: false, computer: true }), /different server answers at this address/u);
  assert.deepEqual(channel.calls.saved, []);
  assert.equal(channel.calls.confirm.length, 0, "no question names the saved home for another machine");
});

test("classifies saved-home ownership loss even when the public descriptor omits sharedComputers", async t => {
  const server = savedHomeServer();
  const baseFetch = server.fetch;
  let publicSharing = false;
  server.fetch = async (url, init) => {
    if (new URL(url).pathname === "/.well-known/openmausbot/environment") {
      const body = { environmentId: server.environmentId, capabilities: publicSharing ? { sharedComputers: true } : {} };
      return { ok: true, status: 200, headers: { get: () => null }, body: (async function* () { yield Buffer.from(JSON.stringify(body)); })() };
    }
    return baseFetch(url, init);
  };
  let owns = true;
  const mac = await savedHome(t, server, { owns: () => owns });
  mac.sharing.start();
  await until(() => server.connects.length === 1 && mac.sharing.state(garage.id).connected, "automatic lending to start");

  server.own = false;
  owns = false;
  mac.sharing.cloudChanged();
  await until(() => mac.sharing.state(garage.id).problem === NOT_SOLE_OWNER && mac.sharing.state(garage.id).enabled === false, "NOT_SOLE_OWNER to persist without public sharedComputers");
  const connects = server.connects.length;

  server.own = true;
  owns = true;
  mac.sharing.cloudChanged();
  await mac.sharing.goodbyesDone();
  assert.equal(server.connects.length, connects, "returning to sole owner never reconnects without fresh consent");
});

test("same-home not-own stops clear automatic capabilities so fresh consent starts all off", async t => {
  const server = savedHomeServer();
  const baseFetch = server.fetch;
  let clientOnly = false;
  server.fetch = async (url, init) => {
    if (clientOnly && new URL(url).pathname === "/api/auth/session") {
      const body = { kind: "session", id: server.sessionId, scopes: ["client"] };
      return { ok: true, status: 200, headers: { get: () => null }, body: (async function* () { yield Buffer.from(JSON.stringify(body)); })() };
    }
    return baseFetch(url, init);
  };
  let owns = true;
  const mac = await savedHome(t, server, { owns: () => owns });
  mac.sharing.start();
  await until(() => server.connects.length === 1 && mac.sharing.state(garage.id).connected, "automatic lending to start");

  clientOnly = true;
  owns = false;
  mac.sharing.cloudChanged();
  await until(() => mac.sharing.state(garage.id).problem === "not-own" && mac.sharing.state(garage.id).enabled === false, "not-own stop to persist");
  const record = JSON.parse(await readFile(mac.file, "utf8")).records.garage;
  assert.deepEqual(record.folders, []);
  assert.deepEqual({ terminal: record.terminal, computer: record.computer }, { terminal: false, computer: false });

  const connects = server.connects.length;
  clientOnly = false;
  owns = true;
  mac.sharing.cloudChanged();
  await mac.sharing.goodbyesDone();
  assert.equal(server.connects.length, connects, "returning to sole owner after a not-own stop never reconnects without fresh consent");
});

test("identity-change stops clear automatic capabilities while keeping the saved binding and machine-changed reason", async t => {
  const server = savedHomeServer();
  const originalEnvironment = server.environmentId;
  let owns = true;
  const mac = await savedHome(t, server, { owns: () => owns });
  mac.sharing.start();
  await until(() => server.connects.length === 1 && mac.sharing.state(garage.id).connected, "automatic lending to start");

  server.environmentId = randomUUID();
  owns = false;
  mac.sharing.cloudChanged();
  await until(() => mac.sharing.state(garage.id).problem === "machine-changed" && mac.sharing.state(garage.id).enabled === false, "machine-changed stop to persist");
  const record = JSON.parse(await readFile(mac.file, "utf8")).records.garage;
  assert.equal(record.environmentId, originalEnvironment);
  assert.equal(record.stopped?.reason, "machine-changed");
  assert.deepEqual(record.folders, []);
  assert.deepEqual({ terminal: record.terminal, computer: record.computer, internet: record.internet, chrome: record.chrome },
    { terminal: false, computer: false, internet: false, chrome: false });
});

test("decline preserves explicit and NOT_SOLE_OWNER markers, and paused summaries deduplicate explicit saved homes", async t => {
  const server = savedHomeServer();
  let owns = true;
  const mac = await savedHome(t, server, { allowed: () => true, owns: () => owns });
  mac.sharing.start();
  await until(() => server.connects.length === 1 && mac.sharing.state(garage.id).connected, "automatic lending to start");

  server.own = false;
  owns = false;
  mac.sharing.cloudChanged();
  await until(() => mac.sharing.state(garage.id).problem === NOT_SOLE_OWNER, "NOT_SOLE_OWNER stop");
  mac.sharing.decline(garage, { sessionId: randomUUID(), environmentId: server.environmentId });
  const afterDecline = JSON.parse(await readFile(mac.file, "utf8")).records.garage;
  assert.equal(afterDecline.stopped?.reason, NOT_SOLE_OWNER);

  const connects = server.connects.length;
  server.own = true;
  owns = true;
  mac.sharing.cloudChanged();
  await mac.sharing.goodbyesDone();
  assert.equal(server.connects.length, connects, "declining after NOT_SOLE_OWNER never lets automaticPass re-grant");

  const info = await mac.sharing.identity(garage);
  await mac.sharing.save(garage, { folders: [], terminal: false, computer: true }, info, { explicit: true });
  await until(() => mac.sharing.state(garage.id).connected, "explicit consent to connect");
  mac.sharing.pause();
  assert.deepEqual(mac.summaries.at(-1).clouds, ["Garage server"], "paused summary lists the saved home once");
  mac.sharing.decline(garage, { sessionId: randomUUID(), environmentId: server.environmentId });
  assert.equal(JSON.parse(await readFile(mac.file, "utf8")).records.garage.explicit, true);
});

test("own-grant creation checks expected saved-home environmentId even after a cached own() check", async t => {
  const server = savedHomeServer();
  const chosenEnvironment = server.environmentId;
  const mac = await savedHome(t, server, { owns: () => true });
  const handlers = new Map();
  installServerLending({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, guard: (_channel, handler) => handler, sharing: () => mac.sharing,
    dialogs: { chooseFolder: async () => null, confirmServerAccess: async () => true },
    validate: async folders => folders ?? [], dialog: { showMessageBox: async () => ({ response: 0 }) }, window: () => ({ isDestroyed: () => false }),
    saved: id => { if (id !== garage.id) throw new Error("unknown server"); return garage; },
    candidate: env => !env.home, flag: async () => false, environments: () => [garage], active: () => garage, openSettings: () => {},
    home: () => ({ id: garage.id, origin: GARAGE, name: garage.name, environmentId: chosenEnvironment }), now: () => 1_000, local: () => true,
  });

  const firstState = await handlers.get("sharing:state")({}, garage.id);
  assert.equal(firstState.own, true);

  server.environmentId = randomUUID();
  await assert.rejects(handlers.get("sharing:save")({}, garage.id, { folders: [], terminal: false, computer: true }), /different server answers at this address/u);
  await assert.rejects(handlers.get("sharing:allow")({}, garage.id), /different server answers at this address/u);
  await assert.rejects(handlers.get("lend:set")({}, garage.id, true), /different server answers at this address/u);
  assert.equal(mac.sharing.state(garage.id).enabled, false);
  assert.equal(server.connects.length, 0);
});

test("lend:set can turn off an enabled saved-home grant after ownership is lost, and own cache keys on saved environmentId", async () => {
  let chosenEnvironment = randomUUID();
  const channel = lendingChannel({
    identityEnvironment: chosenEnvironment,
    chosenEnvironment,
    state: { garage: { own: true, enabled: true, folders: [], terminal: false, computer: true } },
  });
  await channel.handlers.get("lend:set")({}, garage.id, false);
  assert.deepEqual(channel.calls.revoked, [garage.id], "turning the switch off revokes even after ownership is lost");

  let ownServerEnvironment = chosenEnvironment;
  const handlers = new Map();
  let ownCalls = 0;
  installServerLending({
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, guard: (_name, handler) => handler,
    sharing: () => ({
      state: () => ({ enabled: false, folders: [], terminal: false, computer: false }),
      ownServer: async () => { ownCalls += 1; return { sessionId: randomUUID(), environmentId: ownServerEnvironment }; },
      ownRefusal: async () => "not-sole-owner",
    }),
    dialogs: { chooseFolder: async () => null, confirmServerAccess: async () => true },
    validate: async folders => folders ?? [], dialog: { showMessageBox: async () => ({ response: 0 }) }, window: () => ({ isDestroyed: () => false }),
    saved: () => garage, candidate: () => true, flag: async () => false, environments: () => [garage], active: () => garage, openSettings: () => {},
    home: () => ({ id: garage.id, origin: GARAGE, name: garage.name, environmentId: chosenEnvironment }), now: () => 1_000, local: () => true,
  });
  assert.equal((await handlers.get("lend:state")({}, garage.id)).lendable, true);
  assert.equal(ownCalls, 1);
  chosenEnvironment = randomUUID();
  assert.equal((await handlers.get("lend:state")({}, garage.id)).lendable, false);
  assert.equal(ownCalls, 2, "changing the saved binding invalidates the cached own() check");
});
