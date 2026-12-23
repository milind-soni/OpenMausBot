import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPointRecording, readRecording, recordingPick, RECORDING_LIMITS } from "./point-recording.mjs";

const tick = () => new Promise((resolve) => setImmediate(resolve));

const timeline = (steps, extra = {}) => ({ video: "recording.mp4", durationMs: 65_000, display: { width: 1512, height: 982 }, steps, ...extra });

test("a timeline becomes a pick held to what a send carries", () => {
  const steps = Array.from({ length: 260 }, (_, index) => ({ kind: "click", at: index * 10, text: "x".repeat(500), app: "a".repeat(300), window: "w".repeat(400), frame: `frame-${index + 1}.jpg`, x: 10.4, y: 20 }));
  const made = recordingPick(timeline(steps), { narration: "n".repeat(9_000), names: (file) => `named-${file}` });
  assert.equal(made.pick.steps.length, RECORDING_LIMITS.steps);
  assert.equal(made.pick.steps[0].text.length, RECORDING_LIMITS.text);
  assert.equal(made.pick.steps[0].app.length, RECORDING_LIMITS.app);
  assert.equal(made.pick.steps[0].window.length, RECORDING_LIMITS.window);
  assert.equal(made.pick.narration.length, RECORDING_LIMITS.narration);
  assert.equal(made.frames.length, RECORDING_LIMITS.pictures);
  assert.equal(made.pick.steps.filter((step) => step.picture).length, RECORDING_LIMITS.pictures);
  assert.deepEqual(made.frames[0], { file: "frame-1.jpg", name: "named-frame-1.jpg" });
  assert.deepEqual({ x: made.pick.steps[0].x, y: made.pick.steps[0].y }, { x: 10, y: 20 });
});

test("what was typed into a password field never leaves, whatever the helper sent, and unknown steps are dropped", () => {
  const made = recordingPick(timeline([
    { kind: "type", at: 0, text: "hunter2", role: "AXSecureTextField" },
    { kind: "drag", at: 1 },
    { kind: "type", at: -5, text: "x" },
    { kind: "key", at: 2, text: "⌘S\u0000" },
    { kind: "click", at: 3, frame: "../secret.jpg" },
  ]));
  assert.deepEqual(made.pick.steps, [
    { kind: "type", at: 0, text: "(hidden)", role: "AXSecureTextField" },
    { kind: "type", at: 0, text: "x" },
    { kind: "key", at: 2, text: "⌘S" },
    { kind: "click", at: 3 },
  ]);
  assert.equal(made.frames.length, 0);
  assert.equal(recordingPick({ steps: [] }), null);
  assert.equal(recordingPick(null), null);
});

test("a recording's folder is read only for files directly inside it, and frames the steps name", () => {
  const dir = mkdtempSync(join(tmpdir(), "point-recording-"));
  const outside = mkdtempSync(join(tmpdir(), "point-recording-outside-"));
  try {
    writeFileSync(join(outside, "secret.jpg"), "secret");
    symlinkSync(join(outside, "secret.jpg"), join(dir, "frame-2.jpg"));
    writeFileSync(join(dir, "frame-1.jpg"), "one");
    writeFileSync(join(dir, "recording.mp4"), "video");
    writeFileSync(join(dir, "timeline.json"), JSON.stringify(timeline([
      { kind: "click", at: 100, frame: "frame-1.jpg" }, { kind: "click", at: 200, frame: "frame-2.jpg" },
    ])));
    const read = readRecording(dir, { narration: "hello", tag: "abc", id: 4 });
    assert.deepEqual(read.frames.map((frame) => [frame.name, frame.bytes.toString()]), [["recording-4-abc-1.jpg", "one"]]);
    assert.deepEqual(read.pick.steps, [{ kind: "click", at: 100, picture: "recording-4-abc-1.jpg" }, { kind: "click", at: 200 }]);
    assert.equal(read.pick.narration, "hello");
    assert.equal(read.video.toString(), "video");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

/** A recording with a fake Pointer helper, Speech helper and local model. */
function harness({ mic = "authorized", model = true, busy = false } = {}) {
  let asked = 0;
  const base = mkdtempSync(join(tmpdir(), "point-recording-run-"));
  const sent = [], started = [], stopped = [], finished = [], delivered = [], heard = [], timers = [];
  const speech = {
    start: (owner, options) => started.push({ owner, options }),
    stop: (owner) => stopped.push(owner),
    finish: (owner) => finished.push(owner),
    busy: () => busy,
    micStatus: async () => mic,
  };
  const voice = { ref: () => (model ? { model: "whisper-base" } : null), hear: async (file, start, trail, options) => { heard.push({ file, start, options }); rmSync(file, { force: true }); return { text: "first open mail" }; } };
  const recording = createPointRecording({
    helper: { send: (type, fields) => { sent.push({ type, ...fields }); return true; } }, speech, voice, tmpdir: base, ownerPid: 4242,
    deliver: (made) => delivered.push(made), noScreenAccess: () => { asked += 1; }, setTimer: (run, ms) => { timers.push({ run, ms }); return timers.length; }, clearTimer: () => {},
  });
  /** The helper finished: it wrote the video, a frame and the timeline into the folder it was given. */
  const helperFinished = (ok = true) => {
    const { directory } = sent.find((each) => each.type === "record-start");
    writeFileSync(join(directory, "recording.mp4"), "video");
    writeFileSync(join(directory, "frame-1.jpg"), "frame");
    writeFileSync(join(directory, "timeline.json"), JSON.stringify(timeline([{ kind: "app", at: 0, app: "Mail" }, { kind: "click", at: 900, app: "Mail", text: "Inbox", frame: "frame-1.jpg" }])));
    recording.event({ type: "recorded", directory, ok });
  };
  const speechFinished = () => {
    const { owner, options } = started.at(-1);
    writeFileSync(options.record, Buffer.alloc(16));
    owner.recording({ recorded: options.record, start: 50, seconds: 3 });
    owner.end({ code: 0, reason: "completed" });
  };
  return { asked: () => asked, base, sent, started, stopped, finished, delivered, heard, timers, recording, helperFinished, speechFinished, done: () => rmSync(base, { recursive: true, force: true }) };
}

test("a triple tap records the screen and the narration; the next one stops both, and one recording arrives with the words heard", async () => {
  const h = harness();
  try {
    h.recording.toggle();
    const start = h.sent[0];
    assert.equal(start.type, "record-start");
    assert.match(start.directory, /omb-point-4242-rec-/);
    assert.equal(start.stop, "Stop");
    h.recording.event({ type: "recording", state: "started", at: 10 });
    await tick();
    assert.equal(h.started.length, 1);
    assert.deepEqual({ ...h.started[0].options, record: "" }, { record: "", recordOnly: true, recordLong: true });
    assert.equal(h.timers[0].ms, 15 * 60_000);
    h.recording.toggle();
    assert.deepEqual(h.sent.at(-1), { type: "record-stop" });
    assert.deepEqual(h.finished, [h.started[0].owner]);
    h.helperFinished();
    assert.equal(h.delivered.length, 0, "it waits for the narration");
    h.speechFinished();
    await tick(); await tick();
    assert.equal(h.delivered.length, 1);
    const [made] = h.delivered;
    assert.equal(made.pick.narration, "first open mail");
    assert.equal(made.app, "Mail");
    assert.equal(made.video.toString(), "video");
    assert.equal(made.frames.length, 1);
    assert.equal(h.heard[0].options.waitMs, 10 * 60_000);
    assert.equal(existsSync(start.directory), false, "the folder is deleted once read");
    assert.equal(h.recording.recording(), false);
  } finally { h.done(); }
});

test("the pill's Stop and the 15-minute limit stop it too", async () => {
  const h = harness();
  try {
    h.recording.toggle();
    h.recording.event({ type: "recording", state: "started", at: 10 });
    await tick();
    h.recording.event({ type: "recording", state: "stop-asked" });
    assert.deepEqual(h.sent.at(-1), { type: "record-stop" });
    const other = harness();
    try {
      other.recording.toggle();
      other.recording.event({ type: "recording", state: "started", at: 10 });
      other.timers[0].run();
      assert.deepEqual(other.sent.at(-1), { type: "record-stop" });
    } finally { other.done(); }
  } finally { h.done(); }
});

test("without a local model, or with the mic refused or taken, the recording still arrives, without words", async () => {
  for (const options of [{ model: false }, { mic: "denied" }, { busy: true }]) {
    const h = harness(options);
    try {
      h.recording.toggle();
      h.recording.event({ type: "recording", state: "started", at: 10 });
      await tick();
      if (h.started.length) {
        h.recording.toggle();
        h.speechFinished();
      } else h.recording.toggle();
      h.helperFinished();
      await tick(); await tick();
      assert.equal(h.delivered.length, 1, JSON.stringify(options));
      assert.equal(h.delivered[0].pick.narration, undefined);
      assert.equal(h.heard.length, 0);
      assert.deepEqual(readdirSync(h.base), [], "nothing is left behind");
    } finally { h.done(); }
  }
});

test("dictation taking the mic mid-recording leaves the recording without words", async () => {
  const h = harness();
  try {
    h.recording.toggle();
    h.recording.event({ type: "recording", state: "started", at: 10 });
    await tick();
    h.started[0].owner.replaced();
    h.recording.toggle();
    h.helperFinished();
    await tick(); await tick();
    assert.equal(h.delivered.length, 1);
    assert.equal(h.delivered[0].pick.narration, undefined);
  } finally { h.done(); }
});

test("a recording that fails to start, a helper that restarts and Show and tell turning off leave nothing behind", async () => {
  const h = harness();
  try {
    h.recording.toggle();
    h.recording.event({ type: "recording", state: "failed", reason: "no-access" });
    assert.equal(h.recording.recording(), false);
    assert.deepEqual(readdirSync(h.base), []);
    h.recording.toggle();
    h.recording.event({ type: "recording", state: "started", at: 10 });
    await tick();
    h.recording.reset();
    assert.deepEqual(h.stopped, [h.started[0].owner]);
    assert.deepEqual(readdirSync(h.base), []);
    h.recording.toggle();
    h.recording.close();
    assert.deepEqual(h.sent.at(-1), { type: "record-cancel" });
    assert.deepEqual(readdirSync(h.base), []);
    assert.equal(h.delivered.length, 0);
  } finally { h.done(); }
});

test("a finished recording from another folder is ignored", () => {
  const h = harness();
  try {
    h.recording.toggle();
    h.recording.event({ type: "recording", state: "started", at: 10 });
    const elsewhere = join(h.base, "elsewhere");
    mkdirSync(elsewhere);
    h.recording.event({ type: "recorded", directory: elsewhere, ok: true });
    assert.equal(h.delivered.length, 0);
    assert.equal(h.recording.recording(), true);
  } finally { h.done(); }
});

test("a narration that never closes, or a helper that never finishes, never leaves the next triple tap stuck", async () => {
  const h = harness();
  try {
    h.recording.toggle();
    h.recording.event({ type: "recording", state: "started", at: 10 });
    await tick();
    h.recording.toggle();
    h.helperFinished();
    await tick();
    assert.equal(h.delivered.length, 0);
    h.timers.at(-1).run();
    await tick(); await tick();
    assert.equal(h.delivered.length, 1);
    assert.equal(h.delivered[0].pick.narration, undefined);
    assert.deepEqual(h.stopped, [h.started[0].owner]);
    assert.equal(h.recording.recording(), false);
    h.recording.toggle();
    h.recording.event({ type: "recording", state: "started", at: 20 });
    await tick();
    h.recording.toggle();
    h.timers.at(-1).run();
    assert.equal(h.recording.recording(), false);
    assert.deepEqual(readdirSync(h.base), []);
  } finally { h.done(); }
});

test("without Screen Recording the app asks for it, as a picture does", () => {
  const h = harness();
  try {
    h.recording.toggle();
    h.recording.event({ type: "recording", state: "failed", reason: "no-access" });
    assert.equal(h.asked(), 1);
    h.recording.toggle();
    h.recording.event({ type: "recording", state: "failed", reason: "failed" });
    assert.equal(h.asked(), 1);
  } finally { h.done(); }
});
