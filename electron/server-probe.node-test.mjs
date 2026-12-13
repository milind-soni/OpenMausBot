import assert from "node:assert/strict";
import test from "node:test";

import { createServerConnect, probeServer } from "./server-probe.mjs";

const descriptor = (environmentId, label = "hetzner-1") => new Response(JSON.stringify({ environmentId, label, version: "0.1.147" }), { headers: { "content-type": "application/json" } });
const refused = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });

function fakeFetch(answers) {
  const asked = [];
  const fetch = async (url) => {
    asked.push(new URL(url).origin);
    const answer = answers[new URL(url).origin];
    if (!answer) throw refused();
    if (answer instanceof Error) throw answer;
    return answer();
  };
  return { fetch, asked };
}

test("a private address over http is found after https fails, and names the server", async () => {
  const { fetch, asked } = fakeFetch({ "http://192.168.1.20:8799": () => descriptor("env-a") });
  const found = await probeServer({ address: "192.168.1.20:8799", code: "abcd-efgh-jklm", fetch });
  assert.deepEqual(asked, ["https://192.168.1.20:8799", "http://192.168.1.20:8799"]);
  assert.deepEqual(found, { outcome: "found", origin: "http://192.168.1.20:8799", label: "hetzner-1", version: "0.1.147", transport: "private-http", code: "ABCD-EFGH-JKLM", credential: null });
});

test("an unnamed server, asked signed out, says no name: it goes by its address, marked unnamed", async () => {
  const { fetch } = fakeFetch({ "https://maus.example.com": () => descriptor("env-a", "") });
  const found = await probeServer({ address: "maus.example.com", fetch });
  assert.deepEqual(found, { outcome: "found", origin: "https://maus.example.com", label: "maus.example.com", unnamed: true, version: "0.1.147", transport: "https", code: null, credential: null });
});

test("failures are sorted into what the person can fix", async () => {
  assert.deepEqual(await probeServer({ address: "http://192.168.1.50:8799", fetch: fakeFetch({}).fetch }), { outcome: "problem", problem: "unreachable", host: "192.168.1.50:8799", reason: "refused" });
  const dns = Object.assign(new Error("net::ERR_NAME_NOT_RESOLVED"));
  assert.equal((await probeServer({ address: "maus.example.com", fetch: fakeFetch({ "https://maus.example.com": dns }).fetch })).problem, "dns");
  const cert = new Error("net::ERR_CERT_AUTHORITY_INVALID");
  assert.equal((await probeServer({ address: "maus.example.com", fetch: fakeFetch({ "https://maus.example.com": cert }).fetch })).problem, "certificate");
  const other = () => new Response("<html>", { status: 200 });
  assert.equal((await probeServer({ address: "maus.example.com", fetch: fakeFetch({ "https://maus.example.com": other }).fetch })).problem, "notMausBot");
  assert.deepEqual(await probeServer({ address: "http://203.0.113.9", fetch: fakeFetch({}).fetch }), { outcome: "problem", problem: "publicHttp", host: "203.0.113.9" });
  assert.deepEqual(await probeServer({ address: "ABCD-EFGH-JKLM", fetch: fakeFetch({}).fetch }), { outcome: "problem", problem: "codeOnly", code: "ABCD-EFGH-JKLM" });
});

test("on a Mac, a local address that never answers names the Local Network permission; elsewhere it stays unreachable", async () => {
  const blocked = () => new Error("net::ERR_ADDRESS_UNREACHABLE");
  const silent = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  const lan = (error) => fakeFetch({ "http://192.168.1.50:8799": error, "https://192.168.1.50:8799": error }).fetch;
  for (const error of [blocked(), silent()]) {
    assert.deepEqual(await probeServer({ address: "http://192.168.1.50:8799", fetch: lan(error), platform: "darwin" }), { outcome: "problem", problem: "localNetwork", host: "192.168.1.50:8799" });
    assert.equal((await probeServer({ address: "http://192.168.1.50:8799", fetch: lan(error), platform: "linux" })).problem, "unreachable");
  }
  // Refused means the network let the request through: nothing listens on that port.
  assert.equal((await probeServer({ address: "http://192.168.1.50:8799", fetch: fakeFetch({}).fetch, platform: "darwin" })).problem, "unreachable");
  // An https address is not a local-network one.
  assert.equal((await probeServer({ address: "maus.example.com", fetch: fakeFetch({ "https://maus.example.com": blocked() }).fetch, platform: "darwin" })).problem, "unreachable");
});

test("a tailnet address that doesn't answer says whose Tailscale to fix", async () => {
  const blocked = () => new Error("net::ERR_ADDRESS_UNREACHABLE");
  const silent = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  const unknownName = () => new Error("net::ERR_NAME_NOT_RESOLVED");
  const link = "http://macmini.tail1234.ts.net:8799/pair#code=ABCD-EFGH-JKLM";
  const at = (error) => fakeFetch({ "http://macmini.tail1234.ts.net:8799": error }).fetch;
  const probe = (fetch, tailnet = true, platform = "darwin") => probeServer({ address: link, fetch, platform, tailnet: () => tailnet });
  const host = "macmini.tail1234.ts.net:8799";
  assert.deepEqual(await probe(at(blocked()), false), { outcome: "problem", problem: "tailscaleOff", host });
  assert.deepEqual(await probe(at(unknownName())), { outcome: "problem", problem: "otherTailnet", host });
  assert.deepEqual(await probe(at(blocked())), { outcome: "problem", problem: "tailnetBlocked", host });
  assert.equal((await probe(at(blocked()), true, "linux")).problem, "tailnetSilent");
  assert.equal((await probe(at(silent()))).problem, "tailnetSilent");
  assert.equal((await probe(fakeFetch({}).fetch)).problem, "tailnetSilent");
  // A bare tailnet address and an https name are tailnet addresses too.
  assert.equal((await probeServer({ address: "http://100.101.102.103:8799", fetch: fakeFetch({ "http://100.101.102.103:8799": blocked() }).fetch, platform: "darwin", tailnet: () => true })).problem, "tailnetBlocked");
  // The phone port of a desktop app on the tailnet: that app can share itself, so say how.
  const phonePort = () => new Response(JSON.stringify({ error: "pair this device from Remote access settings" }), { status: 401, headers: { "content-type": "application/json" } });
  assert.equal((await probeServer({ address: "http://macmini.tail1234.ts.net:8810", fetch: fakeFetch({ "http://macmini.tail1234.ts.net:8810": phonePort }).fetch, tailnet: () => true })).problem, "desktopAppTailnet");
  // Off a tailnet a bare 100.64/10 address is just a private one: carrier NAT or another VPN keeps the Local Network hint.
  const bare = await probeServer({ address: "http://100.101.102.103:8799", fetch: fakeFetch({ "http://100.101.102.103:8799": blocked() }).fetch, platform: "darwin", tailnet: () => false });
  assert.deepEqual(bare, { outcome: "problem", problem: "localNetwork", host: "100.101.102.103:8799" });
  // Typed alone, the name is tried three ways; the one that named a cause is the one shown.
  const typed = fakeFetch({ "https://macmini.tail1234.ts.net": new Error("net::ERR_CERT_COMMON_NAME_INVALID"), "http://macmini.tail1234.ts.net": refused(), "http://macmini.tail1234.ts.net:8799": refused() });
  assert.equal((await probeServer({ address: "macmini.tail1234.ts.net", fetch: typed.fetch, tailnet: () => true })).problem, "certificate");
  const shared = fakeFetch({ "http://macmini.tail1234.ts.net:8799": () => descriptor("env-mini", "Mac mini") });
  const found = await probeServer({ address: "macmini.tail1234.ts.net", code: "abcd-efgh-jklm", fetch: shared.fetch, tailnet: () => true });
  assert.deepEqual([found.outcome, found.origin, found.transport], ["found", "http://macmini.tail1234.ts.net:8799", "tailscale"]);
});

test("a link to this computer is caught: nothing there, or this app's own workspace", async () => {
  assert.deepEqual(await probeServer({ address: "http://127.0.0.1:8799/pair#code=ABCD-EFGH-JKLM", fetch: fakeFetch({}).fetch }), { outcome: "problem", problem: "loopback", host: "127.0.0.1:8799" });
  const own = fakeFetch({ "http://127.0.0.1:18799": () => descriptor("mine") });
  assert.equal((await probeServer({ address: "http://127.0.0.1:18799", fetch: own.fetch, ownEnvironmentId: async () => "mine" })).problem, "loopback");
  const other = fakeFetch({ "http://127.0.0.1:8799": () => descriptor("a-server-here") });
  assert.equal((await probeServer({ address: "http://127.0.0.1:8799", fetch: other.fetch, ownEnvironmentId: async () => "mine" })).outcome, "found");
});

test("connecting opens only the server it found; a pasted link asks first and throws the problem's sentence", async () => {
  const opened = [];
  const asked = [];
  const make = (answer) => createServerConnect({ fetch: fakeFetch({ "http://192.168.1.20:8799": () => descriptor("env-a") }).fetch, ownEnvironmentId: async () => null,
    ask: async (found) => { asked.push(found.label); return answer; }, open: (found, name) => opened.push([found.origin, found.code, name]), t: (key, params) => `${key} ${params.host}` });
  assert.deepEqual(await make(true).connect("http://192.168.1.20:8799", "abcd-efgh-jklm"), { outcome: "connected", label: "hetzner-1" });
  assert.deepEqual(opened.pop(), ["http://192.168.1.20:8799", "ABCD-EFGH-JKLM", undefined]);
  assert.equal((await make(true).connect("http://192.168.1.50:8799")).problem, "unreachable");
  assert.equal(await make(false).connectAsking("http://192.168.1.20:8799/pair#code=ABCD-EFGH-JKLM"), false);
  assert.deepEqual([asked, opened], [["hetzner-1"], []]);
  assert.equal(await make(true).connectAsking("http://192.168.1.20:8799/pair#code=ABCD-EFGH-JKLM", "Kitchen"), true);
  assert.deepEqual(opened.pop(), ["http://192.168.1.20:8799", "ABCD-EFGH-JKLM", "Kitchen"]);
  await assert.rejects(make(true).connectAsking("http://203.0.113.9"), /native\.connect\.publicHttp 203\.0\.113\.9/);
});

test("another computer's desktop app (its Remote access answers 401) is named as a desktop app, not as no MausBot at all", async () => {
  const desktop = () => new Response(JSON.stringify({ error: "pair this device from Remote access settings on the host computer" }), { status: 401, headers: { "content-type": "application/json" } });
  assert.deepEqual(await probeServer({ address: "192.168.1.30:8799", fetch: fakeFetch({ "http://192.168.1.30:8799": desktop }).fetch, platform: "linux" }), { outcome: "problem", problem: "desktopApp", host: "192.168.1.30:8799" });
  assert.deepEqual(await probeServer({ address: "192.168.1.30:8799", fetch: fakeFetch({ "https://192.168.1.30:8799": desktop }).fetch, platform: "linux" }), { outcome: "problem", problem: "desktopApp", host: "192.168.1.30:8799" });
  // Any other refusal still reads as no MausBot server.
  const otherRefusal = () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
  assert.equal((await probeServer({ address: "maus.example.com", fetch: fakeFetch({ "https://maus.example.com": otherRefusal }).fetch })).problem, "notMausBot");
  const oddError = () => new Response(JSON.stringify({ error: { toString: null } }), { status: 401 });
  assert.equal((await probeServer({ address: "maus.example.com", fetch: fakeFetch({ "https://maus.example.com": oddError }).fetch })).problem, "notMausBot");
  const huge = () => new Response(JSON.stringify({ error: `pair this device from Remote access settings ${"x".repeat(5_000)}` }), { status: 401 });
  assert.equal((await probeServer({ address: "maus.example.com", fetch: fakeFetch({ "https://maus.example.com": huge }).fetch })).problem, "notMausBot");
});

test("a 401 body with no or a wrong Content-Length is read only up to the refusal limit", async () => {
  for (const headers of [{}, { "content-length": "10" }]) {
    let pulled = 0;
    let cancelled = false;
    const endless = () => new Response(new ReadableStream({
      pull(controller) { pulled += 1; controller.enqueue(new Uint8Array(1_024).fill(120)); },
      cancel() { cancelled = true; },
    }), { status: 401, headers });
    assert.equal((await probeServer({ address: "maus.example.com", fetch: fakeFetch({ "https://maus.example.com": endless }).fetch })).problem, "notMausBot");
    assert.equal(cancelled, true);
    assert.ok(pulled <= 8, `pulled ${pulled} chunks`);
  }
});

test("a 401 whose Content-Length is over the refusal limit is cancelled unread", async () => {
  let pulled = 0;
  let cancelled = false;
  const big = () => new Response(new ReadableStream({
    pull(controller) { pulled += 1; controller.enqueue(new Uint8Array(1_024).fill(120)); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 }), { status: 401, headers: { "content-length": "1000000" } });
  assert.equal((await probeServer({ address: "maus.example.com", fetch: fakeFetch({ "https://maus.example.com": big }).fetch })).problem, "notMausBot");
  assert.equal(cancelled, true);
  assert.equal(pulled, 0);
});

test("a 401 body whose cancellation never settles does not hold up the probe", async () => {
  for (const headers of [{ "content-length": "1000000" }, {}]) {
    const stuck = () => new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(1_024).fill(120)); },
      cancel() { return new Promise(() => {}); },
    }, { highWaterMark: 0 }), { status: 401, headers });
    assert.equal((await probeServer({ address: "maus.example.com", fetch: fakeFetch({ "https://maus.example.com": stuck }).fetch })).problem, "notMausBot");
  }
});
