import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createLocalVoice } from "./local-voice.mjs";
import { createPointVoice } from "./point-voice.mjs";

const PATH = [[10, 10, 0], [60, 20, 400]];
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A Show and tell voice with fake models, helper and Speech helper; `installed`: a model in use. */
export function harness({ installed = true, chosen = installed, mic = "authorized", busy = false, call = false, micStatus = async () => mic, busyAfter = false, setTimer = (run, ms) => setTimeout(run, ms).unref() } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "point-voice-"));
  let asked = false;
  const sent = [], started = [], stopped = [], finished = [], words = [], installs = [];
  let inUse = installed ? { id: "whisper-base", engine: "whisper", folder: "/models/whisper-base" } : null;
  const models = {
    inUse: () => inUse, chosen: () => chosen, close() {},
    install: (id) => { installs.push(id); return new Promise((resolve, reject) => { models.cancelInstall = () => resolve(false); models.failInstall = () => reject(new Error("offline")); models.finishInstall = () => { inUse = { id, engine: "whisper", folder: `/models/${id}` }; resolve(true); }; }); },
    /** Another model chosen in Settings while the first use downloads. */
    useOther: () => { inUse = { id: "whisper-small", engine: "whisper", folder: "/models/whisper-small" }; },
    state: () => ({ inUse: inUse?.id ?? null, models: installs.length && !inUse ? [{ id: "whisper-base", installing: { done: 50, total: 200 } }] : [] }),
    use() {}, remove() {}, cancel() {},
  };
  const speech = {
    start: (owner, options) => started.push({ owner, options }),
    stop: (owner) => stopped.push(owner),
    finish: (owner) => finished.push(owner),
    busy: () => busy || (busyAfter && asked),
    micStatus: (...args) => { asked = true; return micStatus(...args); },
  };
  const local = createLocalVoice({
    models, speech, supported: () => true, tmpdir: dir, setTimer,
    helper: { start() {}, stop() {}, send: (type, fields) => { sent.push({ type, ...fields }); return true; } },
  });
  const preparing = [], errors = [];
  const voice = createPointVoice({ voice: local, speech, voiceInUse: () => call, setTimer, onWords: (id, said) => words.push({ id, said }), onPreparing: (percent) => preparing.push(percent), onError: reason => errors.push(reason) });
  /** The Speech helper closes the recording it was given and exits. */
  const recorded = (seconds = 2, start = 100.25) => {
    const { owner, options } = started.at(-1);
    writeFileSync(options.record, Buffer.alloc(16));
    owner.recording({ recorded: options.record, start, seconds });
    owner.end({ code: 0, reason: "completed" });
  };
  return { dir, voice, local, errors, preparing, sent, started, stopped, finished, words, installs, models, recorded, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a trail records from its first movement, and at the let-go its words are heard and tied to that capture", async () => {
  const h = harness();
  try {
    h.voice.event({ type: "trail", at: 100, startedAt: 99.9 });
    await tick();
    assert.equal(h.started.length, 1);
    assert.equal(h.started[0].options.recordOnly, true);
    assert.match(h.started[0].options.record, /\.pcm$/);
    assert.deepEqual(h.sent[0], { type: "voice-load", engine: "whisper", model: "whisper-base", folder: "/models/whisper-base" });
    h.voice.captured({ id: 7, what: "trail", path: PATH }, 3);
    assert.deepEqual(h.finished, [h.started[0].owner]);
    const file = h.started[0].options.record;
    h.recorded();
    await tick();
    const ask = h.sent.find((each) => each.type === "transcribe");
    assert.deepEqual(ask, { type: "transcribe", job: 1, file, start: 100.25, startedAt: 99.9, path: PATH, engine: "whisper", model: "whisper-base", folder: "/models/whisper-base" });
    h.local.event({ type: "transcript", job: 1, text: "move this here", words: [["move", 0, 100, 0]], marks: [] });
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
    h.voice.event({ type: "trail", at: 1, startedAt: 0.9 });
    await tick();
    h.voice.captured({ id: 1, what: "trail", path: PATH }, 1);
    const file = h.started[0].options.record;
    h.recorded();
    await tick();
    h.local.event({ type: "transcript", job: 1, text: "", words: [], marks: [] });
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
    h.voice.event({ type: "trail", at: 1, startedAt: 0.9 });
    await tick();
    h.voice.cancelled();
    assert.deepEqual(h.stopped, [h.started[0].owner]);
    assert.equal(h.sent.some((each) => each.type === "transcribe"), false);
    h.voice.event({ type: "trail", at: 2, startedAt: 1.9 });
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
      h.voice.event({ type: "trail", at: 1, startedAt: 0.9 });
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
    h.voice.event({ type: "trail", at: 1, startedAt: 0.9 });
    await tick();
    assert.deepEqual(h.installs, ["whisper-base"]);
    assert.equal(h.started.length, 1);
    h.voice.captured({ id: 2, what: "trail", path: PATH }, 5);
    h.recorded();
    await tick();
    assert.equal(h.sent.some((each) => each.type === "transcribe"), false, "nothing is heard before the model is in");
    h.models.finishInstall();
    await tick();
    await tick();
    assert.deepEqual(h.sent.find((each) => each.type === "transcribe")?.path, PATH);
  } finally {
    h.done();
  }
});


test("a hold let go before the mic could open records nothing", async () => {
  let answer;
  const h = harness({ micStatus: () => new Promise((resolve) => { answer = resolve; }) });
  try {
    h.voice.event({ type: "trail", at: 1, startedAt: 0.9 });
    h.voice.captured({ id: 1, what: "trail", path: PATH }, 1);
    answer("authorized");
    await tick();
    assert.equal(h.started.length, 0);
    h.voice.event({ type: "trail", at: 2, startedAt: 1.9 });
    await tick();
    assert.equal(h.started.length, 1, "the next trail records");
    assert.deepEqual(h.started[0].options.finishOnRelease, ["control", "option"]);
  } finally {
    h.done();
  }
});

test("a recording another mic took over ends the hold, so the next trail records", async () => {
  const h = harness();
  try {
    h.voice.event({ type: "trail", at: 1, startedAt: 0.9 });
    await tick();
    h.started[0].owner.replaced();
    h.voice.event({ type: "trail", at: 2, startedAt: 1.9 });
    await tick();
    assert.equal(h.started.length, 2);
  } finally {
    h.done();
  }
});

test("the first use downloads the default only once the mic is allowed, and says how far it is", async () => {
  const h = harness({ installed: false, chosen: false, mic: "undetermined" });
  try {
    h.voice.event({ type: "trail", at: 1, startedAt: 0.9 });
    await tick();
    assert.deepEqual(h.installs, [], "not before the mic is allowed");
    assert.equal(h.started.length, 1, "the recording itself is what asks for the mic");
  } finally {
    h.done();
  }
  const allowed = harness({ installed: false, chosen: false });
  try {
    allowed.voice.event({ type: "trail", at: 1, startedAt: 0.9 });
    await tick();
    assert.deepEqual(allowed.installs, ["whisper-base"]);
    assert.deepEqual(allowed.preparing, [25]);
    allowed.models.finishInstall();
    await tick();
    assert.equal(allowed.preparing.at(-1), null);
  } finally {
    allowed.done();
  }
});

test("a mic taken while its permission was being read is left alone", async () => {
  const h = harness({ busyAfter: true });
  try {
    h.voice.event({ type: "trail", at: 1, startedAt: 0.9 });
    await tick();
    assert.equal(h.started.length, 0);
  } finally {
    h.done();
  }
});

test("voice failures are actionable while a cancelled download stays quiet", async () => {
  const denied = harness({ mic: "denied" });
  try {
    for (let trail = 0; trail < 3; trail += 1) { denied.voice.event({ type: "trail", at: trail, startedAt: trail - 0.1 }); await tick(); }
    assert.deepEqual(denied.errors, ["permission"], "said once, then quiet for someone who types");
  } finally { denied.voice.close(); denied.done(); }
  for (const failed of [false, true]) {
    const h = harness({ installed: false, chosen: false });
    try {
      h.voice.event({ type: "trail", at: 1, startedAt: 0.9 }); await tick();
      h.voice.captured({ id: 1, what: "trail", path: PATH }, 1); h.recorded();
      const file = h.started[0].options.record;
      if (failed) h.models.failInstall(); else h.models.cancelInstall();
      await tick();
      assert.deepEqual(h.errors, failed ? ["download"] : []);
      assert.equal(existsSync(file), false);
      assert.equal(h.preparing.at(-1), null);
    } finally { h.voice.close(); h.done(); }
  }
});

test("a recording waiting past the download's time limit is let go quietly while the download goes on; a later failure is still said", async () => {
  for (const [failed, other] of [[false, false], [true, false], [true, true]]) {
    const waits = [];
    const h = harness({ installed: false, chosen: false, setTimer: (run, ms) => { if (ms > 60_000) waits.push(run); return setTimeout(() => {}, 0).unref(); } });
    try {
      h.voice.event({ type: "trail", at: 1, startedAt: 0.9 }); await tick();
      h.voice.captured({ id: 1, what: "trail", path: PATH }, 1); h.recorded();
      const file = h.started[0].options.record;
      await tick();
      assert.equal(waits.length, 1);
      waits[0]();
      await tick(); await tick();
      assert.deepEqual(h.errors, [], "no failure while the download still runs");
      assert.equal(existsSync(file), false);
      assert.notEqual(h.preparing.at(-1), null, "the download's progress is still shown");
      if (other) h.models.useOther();
      if (failed) h.models.failInstall(); else h.models.cancelInstall();
      await tick(); await tick();
      assert.deepEqual(h.errors, failed && !other ? ["download"] : [], "a failure after the wait is said once; a cancel, or another model chosen meanwhile, stays quiet");
      assert.equal(h.preparing.at(-1), null);
    } finally { h.voice.close(); h.done(); }
  }
});
