import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mkdirSync, readdirSync } from "node:fs";
import { createLocalVoice, sweepVoiceFolders } from "./local-voice.mjs";

const tick = () => new Promise((resolve) => setImmediate(resolve));

function harness({ installed = true, supported = true, up = true, call = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "local-voice-"));
  const sent = [], started = [], stopped = [], finished = [], life = [];
  let running = up;
  const inUse = installed ? { id: "parakeet-v3", engine: "parakeet", folder: "/models/parakeet-v3" } : null;
  const models = { inUse: () => inUse, chosen: () => true, state: () => ({ inUse: inUse?.id ?? null, models: [] }), close() {}, install: async () => true, use() {}, remove() {}, cancel() {} };
  const helper = {
    start: () => life.push("start"), stop: () => { life.push("stop"); running = false; },
    send: (type, fields) => { if (!running) return false; sent.push({ type, ...fields }); return true; },
  };
  const speech = { start: (owner, options) => started.push({ owner, options }), stop: (owner) => stopped.push(owner), finish: (owner) => finished.push(owner), busy: () => false };
  const voice = createLocalVoice({ models, helper, speech, supported: () => supported, voiceInUse: () => call, tmpdir: dir, setTimer: (run, ms) => setTimeout(run, ms).unref(), pid: 4242 });
  const win = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { sent: [], send(channel, body) { this.sent.push([channel, body]); } }),
    isDestroyed: () => false,
  });
  return { dir, voice, sent, started, stopped, finished, life, win, upNow: () => { running = true; voice.helperStarted(); }, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a mic with a model in use shows the system's live words, then the model's at the end, and deletes the audio", async () => {
  const h = harness();
  try {
    h.voice.start(h.win, {});
    assert.equal(h.started.length, 1);
    const { owner, options } = h.started[0];
    assert.equal(options.recordOnly, undefined, "the system recognizer runs beside the recording");
    assert.equal(options.onDeviceOnly, true, "but only on this Mac");
    assert.match(options.record, /omb-point-4242-voice-.*[\\/]voice-1\.pcm$/);
    assert.deepEqual(h.sent[0], { type: "voice-load", engine: "parakeet", model: "parakeet-v3", folder: "/models/parakeet-v3" });
    owner.transcript({ partial: true, text: "helo wrld" });
    h.voice.finish(h.win);
    assert.deepEqual(h.finished, [owner]);
    writeFileSync(options.record, Buffer.alloc(16));
    owner.recording({ recorded: options.record, start: 5, seconds: 1.5 });
    owner.end({ code: 0, reason: "completed" });
    await tick();
    const ask = h.sent.find((each) => each.type === "transcribe");
    assert.equal(ask.path, undefined, "a dictation has no trail");
    h.voice.event({ type: "transcript", job: ask.job, text: "Hello world.", words: [], marks: [] });
    await tick();
    assert.deepEqual(h.win.webContents.sent, [
      ["speech:transcript", { partial: true, text: "helo wrld", session: 1 }],
      ["speech:transcript", { partial: false, text: "Hello world.", local: true, session: 1 }],
      ["speech:end", { code: 0, reason: "completed", session: 1 }],
    ]);
    assert.equal(existsSync(options.record), false);
  } finally {
    h.done();
  }
});

test("with no local model in use, or on an Intel Mac, a mic is the system recognizer's alone, exactly as before", () => {
  for (const options of [{ installed: false }, { supported: false }]) {
    const h = harness(options);
    try {
      h.voice.start(h.win, { endpointMs: 800 });
      assert.deepEqual(h.started, [{ owner: h.win, options: { endpointMs: 800 } }]);
      h.voice.stop(h.win);
      assert.deepEqual(h.stopped, [h.win]);
      assert.deepEqual(h.life, [], "the voice helper is never started");
    } finally {
      h.done();
    }
  }
});

test("the voice helper starts only when there is something to hear, and takes what waited once it is up", async () => {
  const h = harness({ up: false });
  try {
    assert.deepEqual(h.life, []);
    const file = join(h.dir, "rec.pcm");
    writeFileSync(file, Buffer.alloc(16));
    const heard = h.voice.hear(file, 1, { startedAt: 0.5, path: [[1, 1, 0], [2, 2, 10]] });
    assert.deepEqual(h.life, ["start"]);
    assert.deepEqual(h.sent, []);
    h.upNow();
    assert.equal(h.sent[0].type, "transcribe");
    assert.equal(h.sent[0].startedAt, 0.5);
    h.voice.event({ type: "transcript", job: h.sent[0].job, error: "failed" });
    assert.equal(await heard, null);
    assert.equal(existsSync(file), false);
  } finally {
    h.done();
  }
});

test("Settings says an Intel Mac cannot run a local model, and changes nothing there", () => {
  const h = harness({ supported: false });
  try {
    assert.equal(h.voice.state().available, false);
    h.voice.act("install", "whisper-base");
    assert.deepEqual(h.life, []);
  } finally {
    h.done();
  }
});

test("recording folders of a run that is gone are swept; a live run's and other folders are left", () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-sweep-"));
  try {
    for (const name of ["omb-point-11-voice-a", "omb-point-22-voice-b", "omb-point-33-pictures", "other"]) mkdirSync(join(dir, name));
    sweepVoiceFolders(dir, { alive: (pid) => pid === 22, own: 44 });
    assert.deepEqual(readdirSync(dir).sort(), ["omb-point-22-voice-b", "omb-point-33-pictures", "other"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a stopped local dictation is let go: a later stop, with the model switched off, reaches the mic", () => {
  const h = harness();
  try {
    h.voice.start(h.win, {});
    const owner = h.started[0].owner;
    h.voice.stop(h.win);
    assert.deepEqual(h.stopped, [owner]);
    h.voice.stop(h.win);
    assert.deepEqual(h.stopped, [owner, h.win], "the window itself, not the old recording");
  } finally {
    h.done();
  }
});

test("a late result from a stopped dictation never reaches the page's next mic session", async () => {
  const h = harness();
  try {
    h.voice.start(h.win, {});
    const first = h.started[0];
    h.voice.finish(h.win);
    writeFileSync(first.options.record, Buffer.alloc(16));
    first.owner.recording({ recorded: first.options.record, start: 5, seconds: 2 });
    first.owner.end({ code: 0, reason: "completed" });
    await tick();
    const ask = h.sent.find((each) => each.type === "transcribe");
    assert.equal(h.voice.start(h.win, {}), 2, "the next session, on another draft, before the first is heard");
    h.voice.event({ type: "transcript", job: ask.job, text: "old words", words: [], marks: [] });
    await tick();
    assert.deepEqual(h.win.webContents.sent, [], "nothing of the first session reaches the page");
    h.started[1].owner.transcript({ partial: true, text: "new" });
    assert.deepEqual(h.win.webContents.sent, [["speech:transcript", { partial: true, text: "new", session: 2 }]]);
  } finally {
    h.done();
  }
});

test("calls, push-to-talk holds and a mic during a call keep the system recognizer, exactly as before", () => {
  for (const [options, extra] of [[{ endpointMs: 900 }, {}], [{ finishOnRelease: ["control", "option"] }, {}], [{}, { call: true }]]) {
    const h = harness(extra);
    try {
      assert.equal(h.voice.start(h.win, options), undefined);
      assert.deepEqual(h.started, [{ owner: h.win, options }]);
      assert.equal(h.sent.length, 0, "the model is not even loaded");
    } finally {
      h.done();
    }
  }
});

test("a voice helper that dies fails what it was hearing at once, so the page stops showing the mic on", async () => {
  const h = harness();
  try {
    h.voice.start(h.win, {});
    const { owner, options } = h.started[0];
    writeFileSync(options.record, Buffer.alloc(16));
    owner.recording({ recorded: options.record, start: 5, seconds: 2 });
    owner.end({ code: 0, reason: "completed" });
    await tick();
    h.voice.helperStopped();
    await tick();
    assert.deepEqual(h.win.webContents.sent.at(-1), ["speech:end", { code: 0, reason: "completed", session: 1 }]);
  } finally {
    h.done();
  }
});
