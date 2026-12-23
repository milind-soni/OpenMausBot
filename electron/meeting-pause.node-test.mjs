import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

const available = process.platform === "darwin" && spawnSync("xcrun", ["--find", "swiftc"]).status === 0;
const check = (title, run) => test(title, { skip: !available && "needs macOS with swiftc" }, run);
let dir, bin;

const replay = String.raw`
import Foundation
import AVFoundation
if CommandLine.arguments.contains("--stereo") {
  for interleaved in [false, true] {
    let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 48000, channels: 2, interleaved: interleaved)!
    let audio = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1024)!
    audio.frameLength = 1024
    let samples = audio.floatChannelData!
    for i in 0..<1024 {
      samples[0][i * audio.stride] = 0
      if interleaved { samples[0][2 * i + 1] = 0.04 }
      else { samples[1][i] = 0.04 }
    }
    print(SilenceEndpointer.level(audio, stereo: true) ?? -1)
  }
  exit(0)
}
if CommandLine.arguments.contains("--talk") {
  struct Frame: Decodable {
    let level: Double
    let playing: Bool
  }
  let frames = try JSONDecoder().decode([Frame].self, from: FileHandle.standardInput.readDataToEndOfFile())
  // As the microphone gives them: 48 kHz sound in buffers that do not end where a frame does.
  let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 48000, channels: 1, interleaved: false)!
  let samples = frames.flatMap { [Float](repeating: Float($0.level), count: 48 * TalkOver.frameMs) }
  var whole = FrameLevels()
  var levels: [Double] = []
  for start in stride(from: 0, to: samples.count, by: 1024) {
    let audio = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1024)!
    audio.frameLength = AVAudioFrameCount(min(1024, samples.count - start))
    for i in 0..<Int(audio.frameLength) { audio.floatChannelData![0][i] = samples[start + i] }
    levels += whole.add(audio)
  }
  guard levels.count == frames.count else { print("0 \(levels.count)-levels"); exit(0) }
  var talk = TalkOver()
  for (i, level) in levels.enumerated() {
    let ms = i * TalkOver.frameMs
    if let sign = talk.heard(level, playing: frames[i].playing, at: ms) { print(ms, sign.rawValue) }
  }
  exit(0)
}
if CommandLine.arguments.contains("--replay") {
  struct Event: Decodable {
    let ms: Int
    let level: Double?
    let text: String?
    let boundary: Bool?
  }
  struct Trace: Decodable {
    let gap: Int
    let mode: String?
    let events: [Event]
  }
  let trace = try JSONDecoder().decode(Trace.self, from: FileHandle.standardInput.readDataToEndOfFile())
  var pause = SpeechPause(gapMs: trace.gap, meeting: trace.mode.flatMap(MeetingPause.init(rawValue:)))
  for e in trace.events {
    if let level = e.level { pause.heard(level, at: e.ms) }
    if let text = e.text { pause.saw(text, boundary: e.boundary == true, at: e.ms) }
    if pause.ready(at: e.ms) { print(e.ms); exit(0) }
  }
  print(-1)
  exit(0)
}
`;

before(() => {
  if (!available) return;
  dir = mkdtempSync(join(tmpdir(), "speech-pause-"));
  bin = join(dir, "replay");
  const source = join(dir, "replay.swift");
  writeFileSync(source, replay + readFileSync(new URL("./resources/speech-helper.swift", import.meta.url), "utf8"));
  execFileSync("xcrun", ["swiftc", "-Onone", source, "-o", bin], { timeout: 120_000 });
});
after(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

const quiet = 0.0004, voice = 0.04;
const question = "Do either of you have any blockers";
const turn = ms => ms < 500 || ms > 1500 ? quiet : voice;
const words = { 900: "Do either", 1700: question };
const clear = { ...words, 2300: [question, true] };

function finish({ level = turn, transcript = clear, mode = "conversation", gap = 2200, frame = 20 } = {}) {
  const events = [];
  for (let ms = 0; ms <= 8000; ms += frame) {
    const update = transcript[ms];
    const [text, boundary] = Array.isArray(update) ? update : [update];
    events.push({ ms, level: level(ms), text, boundary });
  }
  return Number(execFileSync(bin, ["--replay"], {
    input: JSON.stringify({ mode, gap, events }), encoding: "utf8", timeout: 10_000,
  }));
}

check("speech in just the second mic channel counts as activity in both stereo layouts", () => {
  const levels = execFileSync(bin, ["--stereo"], { encoding: "utf8", timeout: 10_000 }).trim().split("\n").map(Number);
  assert.equal(levels.length, 2);
  for (const level of levels) assert.ok(Math.abs(level - voice) < 0.0001);
});

check("a stable native utterance boundary and measured quiet end an unpunctuated question promptly", () => {
  for (const frame of [20, 50, 100]) {
    const delay = finish({ frame }) - 1500;
    assert.ok(delay >= 1200 && delay <= 1300, "quiet ms " + delay);
  }
  assert.equal(finish({ transcript: { 1100: "質問", 1900: ["質問があります", true] } }), 2700);
});

check("a late revision does not start a second full pause, but the last words have to settle", () => {
  assert.equal(finish({ transcript: { ...words, 2400: question + "?" } }), 3700);
  assert.equal(finish({ transcript: { ...clear, 2520: "Do either of you have blockers today" } }), 3700);
  assert.ok(finish({ transcript: { ...words, 3620: question + " today" } }) >= 4120);
  assert.ok(finish({ transcript: { ...words, 2660: [question + " today", true] } }) >= 2960);
});

check("an uncertain pause or a pending blocker keeps a full thinking gap measured from the voice", () => {
  assert.equal(finish({ transcript: words }), 3700);
  assert.equal(finish({ mode: "decision" }), 3700);
  assert.equal(finish({ transcript: { ...clear, 2300: ["And then…", true] } }), 3700);
  assert.equal(finish({ transcript: { ...clear, 2300: ["それから、", true] } }), 3700);
});

check("words the recognizer had early do not shorten the pause after the voice", () => {
  assert.equal(finish({ mode: "decision", transcript: { 500: question } }), 3700);
  assert.equal(finish({ transcript: { 500: question } }), 3700);
});

check("a new word, a hesitant speaker and a second clause keep the microphone open", () => {
  for (const restart of [2120, 2660, 2700]) {
    const finishAt = finish({
      level: ms => ms >= restart && ms <= 3500 ? voice : turn(ms),
      transcript: { ...clear, 3300: "and Tango", 4060: ["and Tango please go ahead", true] },
    });
    assert.equal(finishAt, 5700);
  }
  const combined = { ...clear, 4020: "and Rocket", 4980: ["and Rocket and Tango any blockers", true] };
  assert.equal(finish({ mode: "decision", transcript: combined,
    level: ms => ms >= 3600 && ms <= 4460 ? voice : turn(ms) }), 6660);
});

check("weak, absent, interrupted or ambiguous audio cannot certify an early finish", () => {
  for (const level of [() => undefined, () => quiet, () => 0.0029, ms => ms > 1880 ? undefined : turn(ms),
    ms => ms > 1500 ? 0.02 : turn(ms), ms => ms === 1500 ? voice : quiet]) {
    assert.ok(finish({ level }) >= 3900);
  }
  assert.equal(finish({ transcript: {} }), -1);
  assert.equal(finish({ transcript: { 1600: ["  ", true] } }), -1);
});

check("speech that resumes before the recognizer catches up takes priority over an old boundary", () => {
  const resumed = ms => ms >= 2600 && ms <= 3280 ? voice : turn(ms);
  const transcript = { ...clear, 4760: "and Rocket", 5040: ["and Rocket check the emails", true] };
  assert.ok(finish({ level: resumed, transcript }) >= 5480);
  assert.ok(finish({ level: resumed, transcript, mode: "decision" }) >= 5480);
});

check("a sound long before the first words cannot certify the end of very soft speech", () => {
  const transcript = { 4400: "And", 5400: ["And the others", true] };
  assert.equal(finish({ transcript }), 7600);
});

check("a long hole in the audio stream erases the fast path even if the next frame is loud", () => {
  const level = ms => ms > 1380 && ms < 2200 ? undefined : ms === 2200 ? voice : turn(ms);
  assert.equal(finish({ level }), 3900);
});

check("when dictation stalls, fresh audio protects speech and persistent noise has a bound", () => {
  const level = ms => ms > 1500 ? (ms % 200 < 120 ? voice : quiet) : turn(ms);
  const end = finish({ level });
  assert.ok(end >= 5600 && end <= 5900, "ended at " + end);
});

check("a steady noise floor cannot add a second wait to a short greeting", () => {
  const noisy = { level: ms => ms > 300 && ms <= 800 ? 0.026 : 0.012, transcript: { 1000: "Good morning" } };
  for (const mode of ["conversation", "decision"]) {
    for (const frame of [20, 50]) assert.equal(finish({ ...noisy, frame, mode }), 3200);
    // With so few sound levels a second, the noise is taken for a voice longer.
    const end = finish({ ...noisy, frame: 100, mode });
    assert.ok(end >= 0 && end <= 4600, "ended at " + end);
  }
});

check("an explicit pause or ordinary call keeps the original transcript clock", () => {
  for (const gap of [500, 1200, 1700, 2200, 3500, 5000]) {
    assert.equal(finish({ mode: null, gap, level: () => undefined, transcript: { 400: question, 600: question + "?", 780: [question + "?", true] } }), 600 + gap);
  }
  assert.equal(finish({ mode: null, transcript: { ...words, 2400: question + "?" } }), 4600);
  assert.equal(finish({ mode: null, gap: 1200, level: () => voice, transcript: { 400: question } }), 1600);
});

// What a MacBook Pro microphone still carried of a bot's voice from its own speakers after echo cancellation, in dB per 300 ms.
const echo = [-66.8, -64.6, -66, -65.9, -63.7, -65.4, -62.7, -63.4, -71.1, -79.2, -107.2, -89.4, -105.9, -87.3, -102.6, -67.9, -71.4, -66.3,
  -68.6, -61.5, -62.5, -62.4, -63.6, -65.8, -107.1, -78.3, -73.1, -80.3, -72.8, -63, -59.6, -61.3, -65.4, -74.3, -68.8, -66.2, -64.5];
const amplitude = db => 10 ** (db / 20);
const echoAt = ms => amplitude(echo[Math.floor(ms / 300) % echo.length]);

/** The signs given for a sound over a bot that reads until `holdMs` after the first of them, as the call window does. */
function talk(sound, { ms: length = 6000, holdMs = 60 } = {}) {
  const run = heldAt => {
    const frames = [];
    for (let ms = 0; ms < length; ms += 20) frames.push({ level: Math.max(echoAt(ms), sound(ms)), playing: ms < heldAt });
    return execFileSync(bin, ["--talk"], { input: JSON.stringify(frames), encoding: "utf8", timeout: 10_000 })
      .trim().split("\n").filter(Boolean).map(line => { const [ms, sign] = line.split(" "); return { ms: Number(ms), sign }; });
  };
  const started = run(Infinity)[0]?.ms;
  return started === undefined ? [] : run(started + holdMs);
}
const speech = (from, to, level = voice) => ms => ms >= from && ms < to && (ms - from) % 240 < 190 ? level : 0;

check("a bot's own voice from the speakers never counts as someone talking, even at twice what was measured", () => {
  assert.deepEqual(talk(() => 0, { ms: 60_000 }), []);
  assert.deepEqual(talk(ms => 2 * echoAt(ms), { ms: 60_000 }), []);
});

check("key presses, clicks and a knock on the desk do not hold a bot", () => {
  assert.deepEqual(talk(ms => ms % 180 < 20 ? 0.05 : 0, { ms: 20_000 }), []);
  assert.deepEqual(talk(ms => ms >= 2000 && ms < 2120 ? 0.2 : 0), []);
});

check("a knock counts for no longer than it was, wherever the microphone's buffers cut it", () => {
  for (let from = 2000; from < 2400; from += 20) assert.deepEqual(talk(ms => ms >= from && ms < from + 120 ? 0.2 : 0, { ms: 4000 }), [], "from " + from);
});

check("someone who talks over a bot holds it within a quarter of a second, at normal and at quiet volume", () => {
  for (const level of [0.04, 0.01, 0.005]) {
    const signs = talk(speech(2000, 5000, level));
    assert.deepEqual(signs.map(({ sign }) => sign).slice(0, 2), ["started", "sustained"], "level " + level);
    assert.ok(signs[0].ms - 2000 <= 250, "held after " + (signs[0].ms - 2000) + " ms");
    assert.ok(signs[1].ms - signs[0].ms <= 400, "sustained after " + (signs[1].ms - signs[0].ms) + " ms");
  }
});

check("one short word is enough to hold a bot, and a cough lets it go on within about a second", () => {
  const signs = talk(speech(2000, 2280));
  assert.deepEqual(signs.map(({ sign }) => sign), ["started", "stopped"]);
  assert.ok(signs[1].ms - 2280 <= 950, "let go after " + (signs[1].ms - 2280) + " ms");
});

check("a steady hum that starts under a bot's voice is heard once at most", () => {
  const signs = talk(ms => ms > 1000 ? 0.004 : 0, { ms: 30_000 });
  assert.ok(signs.filter(({ sign }) => sign === "started").length <= 1);
});
