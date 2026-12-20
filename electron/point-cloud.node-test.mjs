import { preload } from "./fixtures/home-preload.mjs";
import { CLOUD, LOCAL } from "./fixtures/home-window-world.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createPlaceSwitch } from "./place-switch.mjs";
import { createPointPlaces } from "./point-places.mjs";

const origin = "https://mine.example.test";
const other = "https://elsewhere.example.test";
const session = { kind: "session", cloudHome: true, scopes: ["admin"] };

function setup() {
  const page = Object.assign(new EventEmitter(), { mainFrame: { url: origin + "/" } });
  const h = { page, remote: false, away: true, active: { origin }, verified: origin, accountId: "me", session,
    flag: true, menus: 0, calls: [], made: [], local: [], cookies: new EventEmitter(), links: [], notices: 0 };
  const account = { homeTarget: () => ({ origin: h.verified }), state: () => ({ account: { id: h.accountId } }) };
  h.cookie = { name: "omb_session_123_test", domain: "mine.example.test", value: "test-session" };
  h.cookies.get = async () => [h.cookie];
  h.event = { sender: page, senderFrame: page.mainFrame };
  page.mainFrame.send = (...args) => h.links.push(args);
  h.places = createPointPlaces({
    here: () => ({ account, active: h.active, page: h.page, paired: h.paired, selection: h.rail?.selectionSignal() }),
    remote: () => h.remote, away: () => h.away,
    origin: () => "http://localhost:8799", request: (...args) => h.local.push(args),
    cookies: h.cookies,
    cloudFetch: async (url, init) => {
      h.calls.push([url, init]);
      if (url.endsWith("/session")) return Response.json(h.session);
      if (init.method === "PATCH") h.flag = JSON.parse(init.body).features.pointAndAsk;
      return Response.json({ features: { pointAndAsk: h.flag } });
    },
    reveal() {}, openLink() {}, unavailable: () => h.notices++, changed: () => h.menus++,
    make: options => {
      const point = { ...options, closed: false, start(flag) { this.initial = flag; }, close() { this.closed = true; }, running: () => !point.closed, pointAt() { point.pointed = true; },
        state: () => ({ available: true, enabled: h.flag }),
        set: async enabled => { await options.request("/api/config", { method: "PATCH", body: JSON.stringify({ features: { pointAndAsk: enabled } }) }); return point.state(); } };
      h.made.push(point);
      return point;
    },
  });
  return h;
}

test("switching places retires capture even when the same cloud page stays open", async () => {
  const h = setup();
  h.rail = createPlaceSwitch({ changed: () => { void h.places.sync(); } });
  await h.places.sync();
  const old = h.made[0];
  const click = h.places.menuAction();
  assert.equal(typeof click, "function");
  await h.rail.ask("computer", async () => {
    assert.equal(old.available(), false);
    assert.equal(old.closed, true);
    assert.equal(h.places.allows(h.event), false);
    assert.equal(h.places.menuAction(), null);
  });
  await h.places.sync();
  click();
  assert.equal(old.pointed, undefined);
  assert.equal(h.made[1].available(), true);
  h.places.close();
});

test("only the owner's active primary My Cloud gets the pointer and the signed-in feature switch", async () => {
  const h = setup();
  await h.places.sync();
  const point = h.made[0];
  assert.equal(point.origin(), origin);
  assert.equal(h.places.allows(h.event), true);
  assert.equal(h.places.allows({ ...h.event, senderFrame: { ...h.page.mainFrame } }), false);
  assert.equal(h.places.allows({ ...h.event, sender: {} }), false);
  assert.equal((await h.places.set(false)).enabled, false);
  assert.equal(h.local.length, 0);
  assert.ok(h.calls.some(([url, init]) => url === origin + "/api/config" && init.method === "PATCH"));
  for (const [url, init] of h.calls) {
    assert.equal(new URL(url).origin, origin);
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "include");
    assert.equal(init.headers.origin, origin);
  }
  point.openLink("openmausbot://thread/t?bot=b");
  assert.deepEqual(h.links, [["chat:open", "openmausbot://thread/t?bot=b"]]);
  h.active.origin = other;
  assert.equal(point.available(), false);
  point.openLink("openmausbot://thread/t?bot=b");
  assert.equal(h.links.length, 1);
  await h.places.sync();
  assert.equal(point.closed, true);
  assert.equal(h.made.length, 1);
  h.places.close();
});

test("refuses other pages, paired clients and an unverified or non-HTTPS home before any request", async () => {
  for (const change of [
    h => h.remote = true, h => h.active.origin = other, h => h.verified = null, h => h.accountId = null,
    h => h.page.mainFrame.url = origin + ".other.test/", h => h.page.mainFrame.url = origin + "/point",
    h => { h.active.origin = h.verified = "http://plain.example.test"; h.page.mainFrame.url = h.verified + "/"; },
  ]) {
    const h = setup();
    change(h);
    await h.places.sync();
    assert.equal(h.places.allows(h.event), false);
    assert.equal(h.made.length + h.calls.length + h.local.length, 0);
    h.places.close();
  }
});

test("a guest, a team session and a server without Show and tell never start the helper", async () => {
  for (const patch of [{ cloudGuest: true }, { team: {} }, { teamSignIn: "team" }, { scopes: ["read"] }, { cloudHome: false }, { kind: "loopback" }, { old: true }]) {
    const h = setup();
    h.session = { ...session, ...patch };
    if (patch.old) h.flag = undefined;
    await h.places.sync();
    assert.equal(h.made.length, 0);
    assert.equal(h.local.length, 0);
    await h.places.set(true);
    assert.equal(h.notices, 1);
    assert.ok(!h.calls.some(([, init]) => init.method === "PATCH"));
    h.places.close();
  }
});

test("a late Cloud answer cannot replace the local helper or send a capture after an account switch", async () => {
  const h = setup();
  const old = h.places.sync();
  h.active = null;
  h.away = false;
  h.page.mainFrame.url = "http://localhost:8799/";
  await h.places.sync();
  await old;
  assert.deepEqual(h.made.map(p => p.origin()), ["http://localhost:8799"]);
  assert.equal(h.places.allows(h.event), false);
  h.active = { origin };
  h.page.mainFrame.url = origin + "/";
  await h.places.sync();
  assert.ok(h.made[0].closed);
  const point = h.made[1];
  h.accountId = "someone else";
  assert.equal(point.available(), false);
  await h.places.sync();
  assert.ok(point.closed);
  h.cookies.emit("changed", {}, h.cookie, "explicit", true);
  assert.ok(h.made[2].closed);
  h.places.close();
  assert.equal(h.cookies.listenerCount("changed"), 0);
});

test("sliding cookie renewal keeps the helper, but a different sign-in drops it immediately", async () => {
  const h = setup();
  await h.places.sync();
  const point = h.made[0];
  const count = h.calls.length;
  h.cookies.emit("changed", {}, h.cookie, "overwrite", true);
  h.cookies.emit("changed", {}, { ...h.cookie, expirationDate: 123 }, "explicit", false);
  h.cookies.emit("changed", {}, { ...h.cookie, domain: "example.test", hostOnly: true }, "explicit", true);
  assert.equal(h.calls.length, count);
  assert.equal(point.available(), true);
  h.session = { ...session, cloudGuest: true };
  h.cookies.emit("changed", {}, { ...h.cookie, value: "other-session" }, "explicit", false);
  assert.equal(point.closed, true);
  await h.places.sync();
  assert.equal(h.made.length, 1);
  h.places.close();
});

test("no PATCH after owner access expires and no active helper after navigation", async () => {
  const h = setup();
  await h.places.sync();
  h.session = { ...session, scopes: ["read"] };
  await h.places.set(true);
  assert.equal(h.calls.some(([, init]) => init.method === "PATCH"), false);
  assert.equal(h.made[0].closed, true);
  assert.equal(h.notices, 1);
  h.session = session;
  await h.places.sync();
  h.places.navigating();
  assert.equal(h.made[1].closed, true);
  h.places.close();
});

test("a disabled Cloud stays off until a click saves the switch there", async () => {
  const h = setup();
  h.flag = false;
  await h.places.sync();
  assert.equal(h.made[0].initial, false);
  assert.equal((await h.places.state()).enabled, false);
  assert.equal((await h.places.set(true)).enabled, true);
  assert.equal(h.local.length, 0);
  h.places.close();
});

test("Show and tell is separate from Home and never gives the Cloud local voice controls", async () => {
  const { bridge, invoked } = preload(CLOUD, { point: true });
  assert.equal(typeof bridge.pointCaptures, "function");
  assert.equal(bridge.pointAndAsk.voice, undefined);
  await assert.rejects(bridge.pointAndAsk.set(true));
  assert.deepEqual(invoked, []);
  const clicked = preload(CLOUD, { point: true, activation: true });
  await clicked.bridge.pointAndAsk.set(true);
  assert.equal(clicked.invoked[0][0], "point-and-ask:set");
  for (const options of [{}, { home: true }, { ownHome: true }, { point: true, pairedElsewhere: true }]) {
    const remote = preload(CLOUD, options).bridge;
    assert.equal(remote.pointAndAsk, undefined);
    assert.equal(remote.pointCaptures, undefined);
  }
  assert.equal(typeof preload(LOCAL).bridge.pointAndAsk.voice, "function");
});

test("the app menu's Point at something follows the destination's helper, and leaving it rebuilds the menu", async () => {
  const h = setup();
  assert.equal(h.places.menuAction(), null);
  await h.places.sync();
  assert.equal(typeof h.places.menuAction(), "function");
  h.places.menuAction()();
  assert.equal(h.made[0].pointed, true);
  h.places.navigating();
  assert.equal(h.places.menuAction(), null);
  assert.equal(h.menus, 1);
  h.places.close();
});

test("a stale Point menu action cannot target either side of a destination switch", async () => {
  const h = setup();
  await h.places.sync();
  const click = h.places.menuAction();
  h.active = null;
  h.away = false;
  click();
  await h.places.sync();
  click();
  assert.deepEqual(h.made.map(point => point.pointed), [undefined, undefined]);
  h.places.menuAction()();
  assert.equal(h.made[1].pointed, true);
  h.places.close();
});

test("paired Show and tell starts off, uses the encrypted place, and retires on disconnect", async () => {
  const h = setup();
  const connection = new AbortController();
  h.active = null;
  h.remote = true;
  const origin = "http://127.0.0.1:8798";
  h.page.mainFrame.url = origin + "/";
  h.paired = { origin, pointScope: "a".repeat(64), signal: connection.signal, pointEnabled: async () => true };
  await h.places.sync();
  const point = h.made[0];
  assert.equal(point.initial, false);
  assert.equal(point.origin(), origin);
  assert.equal(h.places.allows(h.event), true);
  assert.equal(h.places.allows({ ...h.event, senderFrame: {} }), false);
  assert.equal((await h.places.state()).paired, true);
  assert.equal((await h.places.state()).pointScope, h.paired.pointScope);
  assert.equal(point.available(), true);
  connection.abort();
  assert.equal(point.closed, true);
  assert.equal(point.available(), false);
  assert.equal(h.places.allows(h.event), false);
  assert.deepEqual(h.local, []);
  assert.deepEqual(h.calls, []);
  h.places.close();
});

test("a paired Mac requires user activation before changing the capture switch", async () => {
  const remote = preload(LOCAL, { pairedElsewhere: true });
  await assert.rejects(remote.bridge.pointAndAsk.set(true));
});

test("late paired permission cannot start capture after a return to the same page", async () => {
  const h = setup();
  h.rail = createPlaceSwitch();
  h.active = null;
  h.remote = true;
  const origin = "http://127.0.0.1:8798";
  h.page.mainFrame.url = origin + "/";
  const permission = Promise.withResolvers();
  let request;
  h.paired = { origin, signal: new AbortController().signal, pointEnabled: signal => { request = signal; return permission.promise; } };
  const pending = h.places.sync();
  assert.equal(request.aborted, false);
  await h.rail.ask("computer", async () => { assert.equal(request.aborted, true); });
  permission.resolve(true);
  await pending;
  assert.equal(h.made.length, 0);
  await h.places.sync();
  assert.equal(h.made.length, 1);
  assert.equal(h.made[0].initial, false);
  h.places.close();
});
