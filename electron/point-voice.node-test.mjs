import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPointVoice } from "./point-voice.mjs";

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A Show and tell voice with fake models, helper and Speech helper; `installed`: a model in use. */
function harness({ installed = true, chosen = installed, mic = "authorized", busy = false, call = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "point-voice-"));
  const sent = [], started = [], stopped = [], finished = [], words = [], installs = [];
  let inUse = installed ? { id: "whisper-base", engine: "whisper", folder: "/models/whisper-base" } : null;
  const models = {
    inUse: () => inUse, chosen: () => chosen, state: () => ({ inUse: inUse?.id ?? null, models: [] }), close() {},
    install: (id) => { installs.push(id); return new Promise((resolve) => { models.finishInstall = () => { inUse = { id, engine: "whisper", folder: `/models/${id}` }; resolve(true); }; }); },
    use() {}, remove() {}, cancel() {},
  };
  const speech = {
    start: (owner, options) => started.push({ owner, options }),
    stop: (owner) => stopped.push(owner),
    finish: (owner) => finished.push(owner),
    busy: () => busy,
    micStatus: async () => mic,
  };
  const voice = createPointVoice({
    models, speech, voiceInUse: () => call, setTimer: (run, ms) => setTimeout(run, ms).unref(), folder: () => dir, onWords: (id, said) => words.push({ id, said }),
    helper: { send: (type, fields) => { sent.push({ type, ...fields }); return true; } },
  });
  voice.event({ type: "voice", available: true });
  /** The Speech helper closes the recording it was given and exits. */
  const recorded = (seconds = 2, start = 100.25) => {
    const { owner, options } = started.at(-1);
    writeFileSync(options.record, Buffer.alloc(16));
    owner.recording({ recorded: options.record, start, seconds });
    owner.end({ code: 0, reason: "completed" });
  };
  return { dir, voice, sent, started, stopped, finished, words, installs, models, recorded, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a trail records from its first movement, and at the let-go its words are heard and tied to that capture", async () => {
  const h = harness();
  try {
    h.voice.event({ type: "trail", at: 100 });
    await tick();
    assert.equal(h.started.length, 1);
    assert.equal(h.started[0].options.recordOnly, true);
    assert.match(h.started[0].options.record, /\.pcm$/);
    assert.deepEqual(h.sent[0], { type: "voice-load", engine: "whisper", model: "whisper-base", folder: "/models/whisper-base" });
    h.voice.captured({ id: 7, what: "trail" }, 3);
    assert.deepEqual(h.finished, [h.started[0].owner]);
    const file = h.started[0].options.record;
    h.recorded();
    await tick();
    const ask = h.sent.find((each) => each.type === "transcribe");
    assert.deepEqual(ask, { type: "transcribe", job: 1, file, start: 100.25, capture: 7, engine: "whisper", model: "whisper-base", folder: "/models/whisper-base" });
    h.voice.event({ type: "transcript", job: 1, text: "move this here", words: [["move", 0, 100, 0]], marks: [] });
    await tick();
    assert.deepEqual(h.words, [{ id: 3, said: { text: "move this here", words: [["move", 0, 100, 0]], marks: [] } }]);
    assert.equal(existsSync(file), false, "the audio is deleted once heard");
  } finally {
    h.done();
  }
});

test("silence gives no words, and the audio is still deleted", async () => {
  const h = harness();
  try {
    h.voice.event({ type: "trail", at: 1 });
    await tick();
    h.voice.captured({ id: 1, what: "trail" }, 1);
    const file = h.started[0].options.record;
    h.recorded();
    await tick();
    h.voice.event({ type: "transcript", job: 1, text: "", words: [], marks: [] });
    await tick();
    assert.deepEqual(h.words, []);
    assert.equal(existsSync(file), false);
  } finally {
    h.done();
  }
});

test("a cancelled hold deletes its recording and hears nothing; the next trail records again", async () => {
  const h = harness();
  try {
    h.voice.event({ type: "trail", at: 1 });
    await tick();
    h.voice.cancelled();
    assert.deepEqual(h.stopped, [h.started[0].owner]);
    assert.equal(h.sent.some((each) => each.type === "transcribe"), false);
    h.voice.event({ type: "trail", at: 2 });
    await tick();
    assert.equal(h.started.length, 2);
  } finally {
    h.done();
  }
});

test("nothing records while dictation or a call holds the mic, when the mic is refused, or when no model is wanted", async () => {
  for (const options of [{ busy: true }, { call: true }, { mic: "denied" }, { installed: false, chosen: true }]) {
    const h = harness(options);
    try {
      h.voice.event({ type: "trail", at: 1 });
      await tick();
      assert.equal(h.started.length, 0, JSON.stringify(options));
      assert.equal(h.installs.length, 0);
    } finally {
      h.done();
    }
  }
});

test("the first use with nothing ever chosen fetches only the default model, and hears the recording once it is in", async () => {
  const h = harness({ installed: false, chosen: false });
  try {
    h.voice.event({ type: "trail", at: 1 });
    await tick();
    assert.deepEqual(h.installs, ["whisper-base"]);
    assert.equal(h.started.length, 1);
    h.voice.captured({ id: 2, what: "trail" }, 5);
    h.recorded();
    await tick();
    assert.equal(h.sent.some((each) => each.type === "transcribe"), false, "nothing is heard before the model is in");
    h.models.finishInstall();
    await tick();
    await tick();
    assert.equal(h.sent.find((each) => each.type === "transcribe")?.capture, 2);
  } finally {
    h.done();
  }
});

test("a mic with a model in use shows the system's live words, then the model's at the end", async () => {
  const h = harness();
  try {
    const win = Object.assign(new EventEmitter(), { webContents: Object.assign(new EventEmitter(), { sent: [], send(channel, body) { this.sent.push([channel, body]); } }), isDestroyed: () => false });
    h.voice.start(win, {});
    assert.equal(h.started.length, 1);
    assert.equal(h.started[0].options.recordOnly, undefined, "the system recognizer runs beside the recording");
    const owner = h.started[0].owner;
    owner.transcript({ partial: true, text: "helo wrld" });
    h.voice.finish(win);
    assert.deepEqual(h.finished, [owner]);
    writeFileSync(h.started[0].options.record, Buffer.alloc(16));
    owner.recording({ recorded: h.started[0].options.record, start: 5, seconds: 1.5 });
    owner.end({ code: 0, reason: "completed" });
    await tick();
    const ask = h.sent.find((each) => each.type === "transcribe");
    assert.equal(ask.capture, undefined);
    h.voice.event({ type: "transcript", job: ask.job, text: "Hello world.", words: [], marks: [] });
    await tick();
    assert.deepEqual(win.webContents.sent, [
      ["speech:transcript", { partial: true, text: "helo wrld" }],
      ["speech:transcript", { partial: false, text: "Hello world.", local: true }],
      ["speech:end", { code: 0, reason: "completed" }],
    ]);
  } finally {
    h.done();
  }
});

test("with no local model in use, a mic is the system recognizer's alone, exactly as before", () => {
  const h = harness({ installed: false });
  try {
    const win = { isDestroyed: () => false };
    h.voice.start(win, { endpointMs: 800 });
    assert.deepEqual(h.started, [{ owner: win, options: { endpointMs: 800 } }]);
    h.voice.stop(win);
    assert.deepEqual(h.stopped, [win]);
  } finally {
    h.done();
  }
});
