import assert from "node:assert/strict";
import test from "node:test";

import { allowedServerOrigin, isPrivateHost, pairingPageUrl, parseServerInput, plainHttpServerOrigins, readPairingCode, serverTransport, tailnetMismatch, preparePlainHttpServers } from "./server-address.mjs";

const CODE = "ABCD-EFGH-JKLM";

test("http is accepted on private networks and refused on the open internet", () => {
  for (const host of ["192.168.1.20:8799", "10.0.0.5", "172.16.4.2:3000", "172.31.255.1", "100.101.102.103:8799", "100.64.0.1", "box.tail1234.ts.net",
    "kitchen.local", "nas.home.arpa", "hetzner-1:8799", "localhost:8799", "127.0.0.1:8799", "[::1]:8799", "169.254.10.2", "[fd12:3456::1]:8799", "[fe80::1]"]) {
    const parsed = parseServerInput(`http://${host}/pair#code=${CODE}`);
    assert.equal(parsed.ok, true, host);
    assert.deepEqual(parsed.candidates, [`http://${host}`], host);
    assert.equal(parsed.code, CODE, host);
  }
  for (const host of ["203.0.113.9:8799", "maus.example.com", "100.128.0.1", "172.32.0.1", "11.0.0.1", "8.8.8.8", "[2001:db8::1]", "box.ts.net.evil.com"]) {
    assert.deepEqual(parseServerInput(`http://${host}`), { ok: false, problem: "publicHttp", host: new URL(`http://${host}`).host }, host);
  }
});

test("isPrivateHost draws the line at the private ranges", () => {
  assert.equal(isPrivateHost("100.63.255.255"), false);
  assert.equal(isPrivateHost("100.127.255.255"), true);
  assert.equal(isPrivateHost("192.169.0.1"), false);
  assert.equal(isPrivateHost("example"), true);
  assert.equal(isPrivateHost("example.com"), false);
  assert.equal(isPrivateHost(""), false);
  assert.equal(isPrivateHost("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateHost("::ffff:7f00:1"), true);
  assert.equal(isPrivateHost("::ffff:192.168.1.20"), true);
  assert.equal(isPrivateHost("::ffff:c0a8:114"), true);
  assert.equal(isPrivateHost("::ffff:8.8.8.8"), false);
  assert.equal(isPrivateHost("::ffff:808:808"), false);
  assert.equal(allowedServerOrigin("http://192.168.1.20:8799"), true);
  assert.equal(allowedServerOrigin("http://maus.example.com"), false);
  assert.equal(allowedServerOrigin("https://maus.example.com"), true);
  assert.equal(allowedServerOrigin("https://user:pw@maus.example.com"), false);
});

test("a bare address tries https first, then http only when the host is private", () => {
  assert.deepEqual(parseServerInput("192.168.1.20:8799"), { ok: true, candidates: ["https://192.168.1.20:8799", "http://192.168.1.20:8799"], code: null, credential: null });
  assert.deepEqual(parseServerInput("maus.example.com").candidates, ["https://maus.example.com"]);
  assert.deepEqual(parseServerInput(" https://maus.example.com/ ").candidates, ["https://maus.example.com"]);
  assert.deepEqual(parseServerInput("hetzner-1:8799").candidates, ["https://hetzner-1:8799", "http://hetzner-1:8799"]);
  // A tailnet name alone also tries the port a computer sharing itself on the tailnet listens on.
  assert.deepEqual(parseServerInput("macmini.tail1234.ts.net").candidates, ["https://macmini.tail1234.ts.net", "http://macmini.tail1234.ts.net", "http://macmini.tail1234.ts.net:8799"]);
  assert.deepEqual(parseServerInput("macmini.tail1234.ts.net:18799").candidates, ["https://macmini.tail1234.ts.net:18799", "http://macmini.tail1234.ts.net:18799"]);
});

test("an address and a code typed apart make one pairing", () => {
  const parsed = parseServerInput("192.168.1.20:8799", " abcd efgh jklm ");
  assert.equal(parsed.ok, true);
  assert.equal(parsed.code, CODE);
  assert.equal(pairingPageUrl("http://192.168.1.20:8799", parsed.code), `http://192.168.1.20:8799/pair#code=${CODE}`);
  assert.equal(pairingPageUrl("https://maus.example.com", null), "https://maus.example.com");
  assert.equal(parseServerInput(`https://maus.example.com/pair#code=${CODE}`, "").code, CODE);
  assert.equal(parseServerInput("https://maus.example.com/pair#code=ABCD%2DEFGH%2DJKLM").code, CODE);
  assert.equal(parseServerInput(`https://maus.example.com/pair?code=${CODE}`).code, CODE);
});

test("a code alone is moved, not refused without a word", () => {
  assert.deepEqual(parseServerInput(CODE), { ok: false, problem: "codeOnly", code: CODE });
  assert.deepEqual(parseServerInput("abcdefghjklm"), { ok: false, problem: "codeOnly", code: CODE });
  assert.deepEqual(parseServerInput(" abcd – efgh jklm "), { ok: false, problem: "codeOnly", code: CODE });
});

test("an address with as many letters as a code is an address, whole and while it is typed", () => {
  assert.deepEqual(parseServerInput("janes-mbp:8799", CODE), { ok: true, candidates: ["https://janes-mbp:8799", "http://janes-mbp:8799"], code: CODE, credential: null });
  assert.deepEqual(parseServerInput("agent.acme.dev").candidates, ["https://agent.acme.dev"]);
  for (const address of ["maus.example.com", "https://maus.example.com", "http://janes-mbp:8799", "janes-mbp-lab2.local"]) {
    for (let end = 1; end <= address.length; end += 1) assert.notEqual(parseServerInput(address.slice(0, end)).problem, "codeOnly", address.slice(0, end));
  }
});

test("the wrong kind of code says what it is, in either field", () => {
  assert.equal(parseServerInput("1234 5678").problem, "emailCode");
  assert.equal(parseServerInput("123456").problem, "oldCode");
  assert.equal(parseServerInput("omb_sess_abc").problem, "scriptKey");
  assert.equal(parseServerInput("maus.example.com", "12345678").problem, "emailCode");
  assert.equal(parseServerInput("maus.example.com", "654321").problem, "oldCode");
  assert.equal(parseServerInput("maus.example.com", "nope").problem, "notACode");
  assert.equal(parseServerInput("https://maus.example.com/pair#code=").problem, "notACode");
  assert.equal(parseServerInput("https://maus.example.com/pair#code=%").problem, "notACode");
  assert.deepEqual(readPairingCode(`omb_pair_${"a".repeat(43)}`), { kind: "credential", credential: `omb_pair_${"a".repeat(43)}` });
});

test("app links naming a server are read; a phone's link to a computer is named", () => {
  const parsed = parseServerInput(`openmausbot://pair?address=${encodeURIComponent("https://maus.example.com")}&code=${CODE}`);
  assert.deepEqual(parsed, { ok: true, candidates: ["https://maus.example.com"], code: CODE, credential: null });
  const token = `omb_pair_${"b".repeat(43)}`;
  assert.equal(parseServerInput(`openmausbot://pair?address=${encodeURIComponent("http://192.168.1.20:8799")}&token=${token}`).credential, token);
  assert.equal(parseServerInput("openmausbot://pair?address=192.168.1.20&port=8810&token=x").problem, "phoneLink");
});

test("anything that is not a server address is refused", () => {
  for (const bad of ["https:example.com", "https://a.example/other", "https://user:password@a.example", "https://a.example\\@b.example", "javascript:alert(1)", "ftp://a.example", "two words"]) {
    assert.equal(parseServerInput(bad).ok, false, bad);
  }
  assert.equal(parseServerInput("").problem, "empty");
});

test("each transport is named for the line under a saved server", () => {
  assert.equal(serverTransport("https://maus.example.com"), "https");
  assert.equal(serverTransport("https://box.tail1234.ts.net"), "tailscale");
  // Inside WireGuard: encrypted although the scheme is http.
  assert.equal(serverTransport("http://box.tail1234.ts.net:8799"), "tailscale");
  // A bare 100.64/10 address may be carrier NAT or another VPN.
  assert.equal(serverTransport("http://100.101.102.103:8799"), "private-http");
  assert.equal(serverTransport("http://192.168.1.20:8799"), "private-http");
  assert.equal(serverTransport("http://127.0.0.1:8799"), "loopback");
});

test("tailnetMismatch flags a saved server on a different Tailscale tailnet", () => {
  assert.equal(tailnetMismatch("https://box.tail1234.ts.net", "tail1234.ts.net"), null);
  assert.equal(tailnetMismatch("https://box.tail1234.ts.net", "laptop.tail1234.ts.net"), null);
  assert.deepEqual(tailnetMismatch("https://box.tail1234.ts.net", "tail9999.ts.net"), { targetTailnet: "tail1234.ts.net", activeTailnet: "tail9999.ts.net" });
  assert.equal(tailnetMismatch("https://maus.example.com", "tail9999.ts.net"), null);
  assert.equal(tailnetMismatch(null, "tail9999.ts.net"), null);
});

test("only saved servers at a private-network http address are vouched for, so Live calls there get the microphone", () => {
  const environments = [
    { id: "a", kind: "remote", origin: "http://192.168.1.20:8799" },
    { id: "b", kind: "remote", origin: "http://box.tail1234.ts.net:8799" },
    { id: "c", kind: "remote", origin: "https://maus.example.com" },
    { id: "d", kind: "remote", origin: "http://127.0.0.1:8799" },
    { id: "e", kind: "remote", origin: "http://localhost:3000" },
    { id: "f", kind: "remote", origin: "http://203.0.113.9:8799" },
    { id: "g", kind: "remote", origin: "http://maus.example.com" },
    { id: "h", kind: "local", dataDir: "/tmp/work" },
    { id: "i", kind: "remote", origin: "http://192.168.1.20:8799" },
    // Chromium splits the switch on commas, so this would also vouch for the public http://example.com.
    { id: "j", kind: "remote", origin: "http://example.com,.local" },
  ];
  assert.deepEqual(plainHttpServerOrigins(environments), ["http://192.168.1.20:8799", "http://box.tail1234.ts.net:8799"]);
  assert.deepEqual(plainHttpServerOrigins([]), []);
  assert.deepEqual(plainHttpServerOrigins(undefined), []);
});

test("vouching keeps an origin already on the command line and adds nothing when no server needs it", () => {
  const commandLine = (given) => {
    const switches = new Map(given ? [["unsafely-treat-insecure-origin-as-secure", given]] : []);
    return { switches, getSwitchValue: (name) => switches.get(name) ?? "", appendSwitch: (name, value) => switches.set(name, value) };
  };
  const servers = [{ id: "a", kind: "remote", origin: "http://192.168.1.20:8799" }];
  const fresh = commandLine();
  preparePlainHttpServers(fresh, servers);
  assert.equal(fresh.switches.get("unsafely-treat-insecure-origin-as-secure"), "http://192.168.1.20:8799");
  const given = commandLine("http://dev.lan:3000");
  preparePlainHttpServers(given, servers);
  assert.equal(given.switches.get("unsafely-treat-insecure-origin-as-secure"), "http://dev.lan:3000,http://192.168.1.20:8799");
  const none = commandLine();
  preparePlainHttpServers(none, [{ id: "c", kind: "remote", origin: "https://maus.example.com" }]);
  assert.equal(none.switches.has("unsafely-treat-insecure-origin-as-secure"), false);
});

test("live streams and slow requests never use up the connections to this computer's server or a plain http one", () => {
  const switches = new Map();
  preparePlainHttpServers({ getSwitchValue: (name) => switches.get(name) ?? "", appendSwitch: (name, value) => switches.set(name, value) }, [
    { id: "a", kind: "remote", origin: "http://192.168.1.20:8799" },
    { id: "b", kind: "remote", origin: "https://maus.example.com" },
  ]);
  assert.equal(switches.get("ignore-connections-limit"), "127.0.0.1,localhost,192.168.1.20");
});
