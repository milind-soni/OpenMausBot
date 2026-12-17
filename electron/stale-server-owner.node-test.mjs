import assert from "node:assert/strict";
import test from "node:test";

import { pollServerIdentity } from "./server-boot-probe.mjs";
import { stopStaleServer } from "./stale-server-owner.mjs";

const OUR_BODY = () => ({ app: "openmausbot", pid: 4242, static: true });

function okFetch({ body = OUR_BODY(), status = 200 } = {}) {
  return async () => ({ ok: status >= 200 && status < 300, status, json: async () => body });
}

test("a foreign OpenMausBot server answers with the pid the launcher may clear", async () => {
  const outcome = await pollServerIdentity({
    port: 8799,
    pid: () => 4242,
    bootTimeoutMs: 5_000,
    fetchImpl: okFetch({ body: { app: "openmausbot", pid: 999, static: true } }),
  });
  assert.equal(outcome.outcome, "foreign-owner");
  assert.equal(outcome.foreignPid, 999);
});

test("a foreign owner that is not an OpenMausBot server reports no pid to clear", async () => {
  const outcome = await pollServerIdentity({
    port: 8799,
    pid: () => 4242,
    bootTimeoutMs: 5_000,
    fetchImpl: okFetch({ body: { app: "something-else", pid: 999, static: true } }),
  });
  assert.equal(outcome.outcome, "foreign-owner");
  assert.equal(outcome.foreignPid, undefined);
});

test("a non-JSON foreign owner reports no pid to clear", async () => {
  const outcome = await pollServerIdentity({
    port: 8799,
    pid: () => 4242,
    bootTimeoutMs: 5_000,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => "not json-shaped" }),
  });
  assert.equal(outcome.outcome, "foreign-owner");
  assert.equal(outcome.foreignPid, undefined);
});

test("stops a confirmed stale server and waits until the port stops answering as it", async () => {
  let alive = true;
  let pid = 999;
  const probe = async () => (alive ? { app: "openmausbot", pid } : null);
  const killed = [];
  const freed = await stopStaleServer({
    port: 8799,
    stalePid: 999,
    probe,
    terminate: (p) => killed.push(p),
    sleep: async () => { alive = false; },
    now: () => 0,
  });
  assert.equal(freed, true);
  assert.deepEqual(killed, [999]);
});

test("never signals a pid that no longer matches the answering server (pid reuse)", async () => {
  const probe = async () => ({ app: "openmausbot", pid: 777 });
  const killed = [];
  const freed = await stopStaleServer({ port: 8799, stalePid: 999, probe, terminate: (p) => killed.push(p) });
  assert.equal(freed, false);
  assert.deepEqual(killed, []);
});

test("a port held by something that is not an OpenMausBot server is left alone", async () => {
  const probe = async () => ({ app: "some-other-app", pid: 999 });
  const killed = [];
  const freed = await stopStaleServer({ port: 8799, stalePid: 999, probe, terminate: (p) => killed.push(p) });
  assert.equal(freed, false);
  assert.deepEqual(killed, []);
});

test("a server that refuses to die reports the port as not freed", async () => {
  const probe = async () => ({ app: "openmausbot", pid: 999 });
  let clock = 0;
  const freed = await stopStaleServer({
    port: 8799,
    stalePid: 999,
    probe,
    terminate: () => {},
    sleep: async () => {},
    now: () => (clock += 15_000),
  });
  assert.equal(freed, false);
});

test("an implausible stale pid is ignored without probing", async () => {
  const probe = async () => ({ app: "openmausbot", pid: 999 });
  const killed = [];
  const freed = await stopStaleServer({ port: 8799, stalePid: -1, probe, terminate: (p) => killed.push(p) });
  assert.equal(freed, false);
  assert.deepEqual(killed, []);
});
