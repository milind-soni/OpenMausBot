import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, verify } from "node:crypto";
import { approveSpeech } from "./speech-approval.mjs";

const server = "https://team.example.invalid";
const audience = "a".repeat(64);
const line = { text: "read this", sendId: randomUUID() };
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const mac = { server, privateKey, device: randomUUID(), registration: randomUUID() };

function setup(reviewed, change = () => {}, expectedHost = server, origin = server) {
  const life = new AbortController();
  const id = randomUUID();
  const grant = randomUUID();
  const scope = reviewed ? ["quick", reviewed.sendId, reviewed.text] : ["call"];
  const fields = ["speech-v1", randomUUID(), mac.registration, audience, ...scope, server];
  change(fields);
  const bytes = Buffer.from(JSON.stringify(fields));
  let stream;
  const requests = [];
  const call = { signal: life.signal, stop: () => life.abort(), current: () => !life.signal.aborted,
    audience, endpoint: server + "/api/bots/a/speech" };
  async function fetch(url, init) {
    requests.push(url);
    assert.equal(init.redirect, "error");
    const body = JSON.parse(init.body);
    if (url.endsWith("/challenge")) {
      assert.deepEqual(body, { server: expectedHost, device: mac.device, audience, ...(reviewed && { line: reviewed }) });
      const frame = Buffer.from(JSON.stringify({ id, payload: bytes.toString("base64") }) + "\n");
      return new Response(new ReadableStream({ start(controller) {
        stream = controller;
        stream.enqueue(frame.subarray(0, 9));
        stream.enqueue(frame.subarray(9));
      } }), { headers: { "content-type": "application/x-ndjson" } });
    }
    assert.equal(url, origin + "/api/speech/devices/confirm");
    assert.equal(body.id, id);
    assert.ok(verify(null, bytes, publicKey, Buffer.from(body.signature, "base64")));
    return Response.json({ grant });
  }
  return { call, requests, grant, fetch, begin: () => approveSpeech(mac, call, fetch, reviewed), disconnect: () => stream.close() };
}

for (const reviewed of [undefined, line]) {
  test("confirm split challenge and end on disconnect: " + (reviewed ? "quick" : "call"), async () => {
    const f = setup(reviewed);
    assert.equal(await f.begin(), f.grant);
    assert.ok(f.call.current());
    f.disconnect();
    await new Promise(resolve => f.call.signal.addEventListener("abort", resolve, { once: true }));
  });
}
for (const index of [0, 1, 2, 3, 4, 5, 6, 7]) {
  test("reject changed field " + index + " before sending signature", async () => {
    const f = setup(line, fields => { fields[index] = "changed"; });
    await assert.rejects(f.begin());
    assert.equal(f.requests.length, 1);
    assert.ok(f.call.signal.aborted);
  });
}
test("a changed origin cannot receive reviewed text", async () => {
  const f = setup(line);
  f.call.endpoint = "https://other.invalid/api/bots/a/speech";
  await assert.rejects(f.begin());
  assert.equal(f.requests.length, 0);
});

test("binds a paired call to the device identity, never to the loopback address", async () => {
  const host = "desktop:" + "ab".repeat(16);
  const local = "http://127.0.0.1:8798";
  const { call, grant, fetch } = setup(undefined, fields => { fields[5] = host; }, host, local);
  call.endpoint = local + "/api/bots/a/speech";
  assert.equal(await approveSpeech({ ...mac, server: host }, call, fetch, undefined, host), grant);
  call.stop();
});
