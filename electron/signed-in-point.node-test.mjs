import { createPlaceSwitch } from "./place-switch.mjs";
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import test from "node:test";
import { signedInPoint } from "./signed-in-point.mjs";

const origin = "https://team.example.invalid";
const cookie = { name: "omb_session_443_team", domain: "team.example.invalid", value: "first" };
function fixture() {
  const cookies = Object.assign(new EventEmitter(), { get: async () => [cookie] });
  const calls = [];
  const session = { cookies, fetch: async (url, init) => {
    calls.push({ url, init });
    return Response.json({ ok: true }, { status: 202 });
  } };
  const page = Object.assign(new EventEmitter(), { session, mainFrame: { url: origin + "/" }, getURL() { return this.mainFrame.url; }, isDestroyed: () => false });
  const owner = new AbortController();
  return { calls, cookies, owner, options: { page, origin, selected: () => true, signal: owner.signal } };
}

test("only the main app page can open a signed-in capture", async () => {
  const { options, cookies } = fixture();
  options.page.mainFrame.url = origin + "/point";
  assert.equal(await signedInPoint(options), null);
  assert.equal(cookies.listenerCount("changed"), 0);
});

test("replacing the main frame during sign-in invalidates the capture", async () => {
  const { options, cookies } = fixture();
  const opening = signedInPoint(options);
  options.page.mainFrame = { ...options.page.mainFrame };
  assert.equal(await opening, null);
  assert.equal(cookies.listenerCount("changed"), 0);
});

test("changing server prevents the next capture request", async () => {
  const { options, calls, cookies, owner } = fixture();
  let active = true;
  const target = await signedInPoint({ ...options, selected: () => active });
  assert.equal(target.page, options.page);
  await target.submit({ botId: "ada" });
  assert.equal(calls[0].url, origin + "/api/bots/ada/point-destination");
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(calls[0].init.credentials, "include");
  active = false;
  await assert.rejects(target.upload(new Uint8Array([1]), {}), /destination changed/);
  active = true;
  await assert.rejects(target.submit({ botId: "ada" }), /destination changed/);
  assert.equal(calls.length, 1);
  assert.ok(target.signal.aborted);
  assert.equal(cookies.listenerCount("changed"), 0);
  owner.abort();
  assert.equal(cookies.listenerCount("changed"), 0);
});

test("replacing a sign-in cancels an outstanding capture even if fetch resolves", async () => {
  const { options, cookies, calls } = fixture();
  const target = await signedInPoint(options);
  const pending = target.submit({ botId: "ada" });
  cookies.emit("changed", {}, { ...cookie, value: "second" }, "explicit", false);
  await assert.rejects(pending);
  assert.ok(calls[0].init.signal.aborted);
  assert.equal(cookies.listenerCount("changed"), 0);
});

test("sign-out while reading the initial session leaves no live capture", async () => {
  const { options, cookies } = fixture();
  const opening = signedInPoint(options);
  cookies.emit("changed", {}, cookie, "explicit", true);
  assert.equal(await opening, null);
  assert.equal(cookies.listenerCount("changed"), 0);
});

test("navigation cancels a pending capture even when the page returns to the same URL", async () => {
  const { options, calls, cookies } = fixture();
  const target = await signedInPoint(options);
  const pending = target.submit({ botId: "ada" });
  options.page.emit("did-start-navigation");
  await assert.rejects(pending);
  assert.ok(calls[0].init.signal.aborted);
  await assert.rejects(target.submit({ botId: "ada" }));
  assert.equal(calls.length, 1);
  assert.equal(cookies.listenerCount("changed"), 0);
  for (const event of ["did-start-navigation", "destroyed", "render-process-gone"]) {
    assert.equal(options.page.listenerCount(event), 0);
  }
});

test("returning to the same server never revives a capture from before a switch", async () => {
  const { options, calls, cookies } = fixture();
  const places = createPlaceSwitch();
  const target = await signedInPoint({ ...options, signal: places.selectionSignal() });
  const pending = target.submit({ botId: "ada" });
  const away = places.ask("other", () => {});
  assert.equal(places.selectionSignal(), null);
  const back = places.ask("original", () => {});
  assert.ok(calls[0].init.signal.aborted);
  await assert.rejects(pending);
  await Promise.all([away, back]);
  await assert.rejects(target.submit({ botId: "ada" }), /destination changed/);
  assert.equal(calls.length, 1);
  assert.equal(cookies.listenerCount("changed"), 0);
  const fresh = await signedInPoint({ ...options, signal: places.selectionSignal() });
  await fresh.submit({ botId: "ada" });
  assert.equal(calls.length, 2);
  await places.ask("local", () => {});
  assert.ok(fresh.signal.aborted);
});

test("a detached frame during sign-in releases the capture without sending", async () => {
  const { options, calls, cookies } = fixture();
  const opening = signedInPoint(options);
  Object.defineProperty(options.page, "mainFrame", { get() { throw new Error("frame detached"); } });
  assert.equal(await opening, null);
  assert.equal(calls.length, 0);
  assert.equal(cookies.listenerCount("changed"), 0);
});

test("an invalid selected address cannot start a signed-in capture", async () => {
  const { options, cookies } = fixture();
  assert.equal(await signedInPoint({ ...options, origin: "invalid" }), null);
  assert.equal(cookies.listenerCount("changed"), 0);
});
