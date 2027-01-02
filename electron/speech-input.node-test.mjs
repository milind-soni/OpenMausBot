import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

function preload(getUserMedia, remote = false, audio = {}) {
  const calls = [], handlers = new Map(), origin = "http://127.0.0.1:48993";
  vm.runInNewContext(readFileSync(new URL("./preload.cjs", import.meta.url), "utf8"), {
    process: { platform: "darwin", argv: ["--omb-local-origin=" + origin] },
    location: { origin: remote ? "https://example.test" : origin },
    navigator: { mediaDevices: { getUserMedia } },
    TextEncoder,
    ...audio,
    localStorage: { getItem: key => key === "omb-microphone" ? "usb" : null },
    require: () => ({
      webUtils: {},
      contextBridge: { exposeInMainWorld() {} },
      ipcRenderer: {
        on: (key, fn) => handlers.set(key, fn),
        invoke: async (...args) => { calls.push(args); },
      },
    }),
  });
  return { calls, capture: handlers.get("speech:capture") };
}

test("the local preload registers the selected mic and rejects a substituted device", async () => {
  const asked = [];
  let stopped = false, closed = false;
  const track = { readyState: "live", getSettings: () => ({ deviceId: "other" }), stop: () => { stopped = true; } };
  const { calls, capture } = preload(async options => {
    asked.push(options.audio.deviceId.exact);
    return { getAudioTracks: () => [track], getTracks: () => [track] };
  });
  assert.equal(preload(null, true).capture, undefined);
  assert.deepEqual(calls, [["speech:input", "usb"]]);
  await capture({ ports: [{ close() { closed = true; } }] }, "usb");
  assert.deepEqual(asked, ["usb"]);
  assert.ok(stopped && closed);
});

test("releasing during permission closes a late stream", async () => {
  const pending = Promise.withResolvers();
  let stopped = false;
  const port = { close() {} };
  const start = preload(() => pending.promise).capture({ ports: [port] }, "usb");
  port.onmessage();
  pending.resolve({ getAudioTracks: () => [], getTracks: () => [{ stop() { stopped = true; } }] });
  await start;
  assert.ok(stopped);
});

test("denied capture reports permission before the port closes", async () => {
  const events = [];
  const port = { postMessage: value => events.push(value), close: () => events.push("closed") };
  await preload(async () => { throw new DOMException("blocked", "NotAllowedError"); }).capture({ ports: [port] }, "usb");
  assert.deepEqual(events, ["microphone-denied", "closed"]);
});

test("the worklet acknowledges finish after its last frame, even when paused", async () => {
  const events = [];
  let processor, node;
  const track = { readyState: "live", getSettings: () => ({ deviceId: "usb" }), stop() {}, addEventListener() {} };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const { capture } = preload(async () => stream, false, {
    Blob, URL,
    AudioContext: class {
      audioWorklet = { async addModule(url) {
        const source = await (await fetch(url)).text();
        vm.runInNewContext(source, {
          AudioWorkletProcessor: class { port = { postMessage: data => node.port.onmessage({ data }) }; },
          registerProcessor(_, Processor) { processor = new Processor(); },
        });
      } };
      createMediaStreamSource() { return { connect() {} }; }
      async resume() { events.push("resume"); }
      async suspend() { events.push("pause"); }
      async close() {}
    },
    AudioWorkletNode: class {
      constructor() { node = this; }
      port = { postMessage: data => events.push(data) };
      disconnect() {}
    },
  });
  const port = { postMessage: data => events.push(data.byteLength ?? data), close() {} };
  await capture({ ports: [port] }, "usb");
  port.onmessage({ data: "pause" });
  port.onmessage({ data: "flush" });
  assert.equal(processor.process([[[0.5]]]), true);
  processor.port.onmessage({ data: "flush" });
  assert.equal(processor.process([[[0.7]]]), false);
  assert.deepEqual(events, ["resume", "pause", "flush", "resume", 2, "flushed"]);
  port.onmessage({ data: "stop" });
});
