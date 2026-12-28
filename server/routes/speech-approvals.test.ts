import { DatabaseSync } from "node:sqlite";
import { speechDevices } from "./speech-devices.ts";
import { generateKeyPairSync, sign } from "node:crypto";
import { expect, it } from "vitest";
import { createSpeechApprovals } from "./speech-approvals.ts";

const mac = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519");
const quick = { text: "send this", sendId: "line_123456789012" };

function setup() {
  const life = new AbortController();
  const approvals = createSpeechApprovals();
  let registered = true;
  const begin = () => approvals.challenge("audience", life.signal, () => registered ? { id: "mac", key: mac.publicKey } : undefined, quick);
  return { ...approvals, life, begin, revoke() { registered = false; } };
}

it("only accepts the registered Mac's signature once, for this challenge", () => {
  const f = setup();
  const first = f.begin();
  const proof = sign(null, first.payload, mac.privateKey);
  expect(f.begin().confirm(proof)).toBeUndefined();
  const wrong = f.begin();
  expect(wrong.confirm(sign(null, wrong.payload, other.privateKey))).toBeUndefined();
  expect(first.confirm(proof)).toBeTruthy();
  expect(first.confirm(proof)).toBeUndefined();
});

it("reserves a Quick ask once for the exact audience, reviewed text and send ID", () => {
  const f = setup();
  const c = f.begin();
  const grant = c.confirm(sign(null, c.payload, mac.privateKey));
  expect(f.admit(grant, "other", quick)).toBeUndefined();
  expect(f.admit(grant, "audience")).toBeUndefined();
  expect(f.admit(grant, "audience", { ...quick, text: "changed" })).toBeUndefined();
  expect(f.admit(grant, "audience", { ...quick, sendId: "another" })).toBeUndefined();
  const live = f.admit(grant, "audience", quick);
  expect(live?.()).toBe(true);
  expect(f.admit(grant, "audience", quick)).toBeUndefined();
  f.revoke();
  expect(live?.()).toBe(false);
});

it.each(["stop", "revoke"])("rejects pending and confirmed approvals on %s", action => {
  const f = setup();
  const pending = f.begin();
  const c = f.begin();
  const grant = c.confirm(sign(null, c.payload, mac.privateKey));
  if (action === "stop") f.life.abort();
  else f.revoke();
  expect(pending.confirm(sign(null, pending.payload, mac.privateKey))).toBeUndefined();
  expect(f.admit(grant, "audience", quick)).toBeUndefined();
});

it("never restores old grants or pending requests after registering the same key again", () => {
  const approvals = createSpeechApprovals();
  const life = new AbortController();
  using db = new DatabaseSync(":memory:");
  const devices = speechDevices(db, () => true);
  const old = devices.register("account", "device", mac.publicKey);
  const begin = () => approvals.challenge("audience", life.signal, () => devices.find("account", "device"));
  const c = begin();
  const pending = begin();
  const grant = c.confirm(sign(null, c.payload, mac.privateKey));
  const live = approvals.admit(grant, "audience");
  expect(live?.()).toBe(true);
  expect(devices.revoke("account", "device", old)).toBe(true);
  expect(live?.()).toBe(false);
  devices.register("account", "device", mac.publicKey);
  expect(devices.revoke("account", "device", old)).toBe(false);
  expect(live?.()).toBe(false);
  expect(pending.confirm(sign(null, pending.payload, mac.privateKey))).toBeUndefined();
});
