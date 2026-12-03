import assert from "node:assert/strict";
import test from "node:test";

import { placeReach } from "./place-reach.mjs";

const cantReach = (cause) => ({ state: "cantReach", cause });
const LAN = "http://192.168.1.40:8799";
const TAILNET = "http://studio-mini.tail4c2e.ts.net:8799";

test("a computer that answered with nothing listening is not running; a gateway answering for it is the same", () => {
  assert.equal(placeReach({ origin: LAN, status: cantReach("refused") }), "not-running");
  assert.equal(placeReach({ origin: "https://maus.example.com", status: cantReach("proxy") }), "not-running");
});

test("a sign-in it no longer takes is access removed; an older release, once connected, needs an update", () => {
  assert.equal(placeReach({ origin: LAN, status: { state: "signedOut" } }), "access-removed");
  assert.equal(placeReach({ origin: LAN, status: { state: "connected", behind: true } }), "needs-update");
  assert.equal(placeReach({ origin: LAN, status: { state: "connected", behind: false } }), null);
});

test("an address on another private network, or with Tailscale off here, says so", () => {
  assert.equal(placeReach({ origin: TAILNET, status: cantReach("timeout"), otherTailnet: true }), "other-network");
  assert.equal(placeReach({ origin: TAILNET, status: null, otherTailnet: true }), "other-network");
  assert.equal(placeReach({ origin: TAILNET, status: cantReach("dns"), onTailnet: true }), "other-network");
  assert.equal(placeReach({ origin: TAILNET, status: cantReach("dns"), onTailnet: false }), "tailscale-off");
  assert.equal(placeReach({ origin: TAILNET, status: cantReach("timeout"), onTailnet: false }), "tailscale-off");
});

test("127.0.0.1 and localhost only work on the machine they name", () => {
  for (const origin of ["http://127.0.0.1:8799", "http://localhost:8799", "http://[::1]:8799"]) {
    assert.equal(placeReach({ origin, status: cantReach("refused") }), "this-machine-only");
  }
});

test("asleep only when the private network lists it offline; otherwise it just isn't answering", () => {
  assert.equal(placeReach({ origin: TAILNET, status: cantReach("timeout"), peerOnline: false }), "asleep");
  assert.equal(placeReach({ origin: TAILNET, status: cantReach("noRoute") }), "not-answering");
  assert.equal(placeReach({ origin: TAILNET, status: cantReach("timeout"), peerOnline: true }), "not-answering");
  assert.equal(placeReach({ origin: LAN, status: cantReach("timeout"), peerOnline: false }), "not-answering", "a home network address isn't Tailscale's to judge");
});

test("the rest by what the check saw, and the plain word when it saw nothing more", () => {
  assert.equal(placeReach({ origin: "https://maus.example.com", status: cantReach("dns") }), "address-unknown");
  assert.equal(placeReach({ origin: "https://maus.example.com", status: cantReach("certificate") }), "certificate");
  assert.equal(placeReach({ origin: LAN, status: cantReach("notMausBot") }), "something-else");
  assert.equal(placeReach({ origin: LAN, status: cantReach(undefined) }), "unreachable");
  assert.equal(placeReach({ origin: "http://203.0.113.9:8799", status: { state: "insecure" } }), "insecure");
});

test("a passing problem isn't named until it lasts", () => {
  assert.equal(placeReach({ origin: LAN, status: { state: "reconnecting", cause: "refused" } }), null);
  assert.equal(placeReach({ origin: LAN, status: { state: "checking" } }), null);
});
