// Show and tell's recording: triple-tap Control (or the pill's Stop) starts and stops it. The Pointer helper writes the
// video and the timeline into a folder made here; the Speech helper records the narration (it owns the microphone);
// at the stop the local model hears the narration, everything is read into one recording and the folder is deleted.
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import path from "node:path";

/** shared/demonstration.ts DEMONSTRATION_LIMITS and DEMONSTRATION_MAX_MS (point-protocol.test.mjs keeps them equal). */
export const RECORDING_LIMITS = Object.freeze({ steps: 200, text: 200, app: 80, window: 200, role: 40, narration: 4_000, pictures: 10, duration: 16 * 60_000, coordinate: 100_000 });
export const RECORDING_MAX_MS = 15 * 60_000;
const KINDS = new Set(["click", "type", "key", "scroll", "app", "point", "mark"]);
const FRAME = /^frame-\d{1,3}\.jpg$/;
const FRAME_MAX_BYTES = 8 * 1024 * 1024;
/** 15 minutes at the helper's bit rate is about 170 MB, which a page takes in a few seconds. */
const VIDEO_MAX_BYTES = 256 * 1024 * 1024;
const TIMELINE_MAX_BYTES = 1024 * 1024;
/** Once the video is in, the narration has this long to close before the recording goes without words. */
const NARRATION_CLOSE_MS = 5_000;
/** A stop the helper never answers lets the next triple tap start afresh. */
const STOP_WAIT_MS = 60_000;
/** A narration is heard by the local model for at most this long. */
const HEAR_WAIT_MS = 10 * 60_000;
const SECURE = "AXSecureTextField";
const HIDDEN = "(hidden)";

const record = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const whole = (value, limit) => (Number.isFinite(value) ? Math.max(0, Math.min(limit, Math.round(value))) : null);
const words = (value, limit) => (typeof value === "string" && value.trim() ? Array.from(value.replace(/[\p{Cc}]+/gu, " ").trim()).slice(0, limit).join("") : undefined);

/** A file directly inside `dir` whose name matches, read once; null for anything else. */
export function readInside(dir, name, pattern, limit, { read = readFileSync, real = realpathSync, size = (file) => statSync(file).size } = {}) {
  if (typeof name !== "string" || !pattern.test(name)) return null;
  try {
    const found = real(path.join(dir, name));
    if (path.dirname(found) !== real(dir) || size(found) > limit) return null;
    const bytes = read(found);
    return bytes.length > 0 && bytes.length <= limit ? bytes : null;
  } catch {
    return null;
  }
}

/**
 * The helper's timeline (native/pointer RecordingSummary) as the `demonstration` pick a send carries, held to its
 * limits: each step's words cut, what was typed into a password field never kept, at most `pictures` frames named
 * `names(frame)`. `frames` gives the frame file of each step that has one.
 */
export function recordingPick(timeline, { narration = "", names = (file) => file } = {}) {
  if (!record(timeline) || !Array.isArray(timeline.steps) || !record(timeline.display)) return null;
  const L = RECORDING_LIMITS;
  const width = whole(timeline.display.width, L.coordinate), height = whole(timeline.display.height, L.coordinate);
  const duration = whole(timeline.durationMs, L.duration);
  if (width === null || height === null || duration === null) return null;
  const frames = [];
  const steps = [];
  for (const each of timeline.steps.slice(0, L.steps)) {
    if (!record(each) || !KINDS.has(each.kind)) continue;
    const at = whole(each.at, L.duration);
    if (at === null) continue;
    const role = words(each.role, L.role);
    // Security: a password field's typing is "(hidden)" whatever the helper sent.
    const text = each.kind === "type" && role === SECURE ? HIDDEN : words(each.text, L.text);
    const step = {
      kind: each.kind, at,
      ...(words(each.app, L.app) ? { app: words(each.app, L.app) } : {}),
      ...(words(each.window, L.window) ? { window: words(each.window, L.window) } : {}),
      ...(text ? { text } : {}),
      ...(role ? { role } : {}),
      ...(Number.isFinite(each.x) && Number.isFinite(each.y) && Math.abs(each.x) <= L.coordinate && Math.abs(each.y) <= L.coordinate ? { x: Math.round(each.x), y: Math.round(each.y) } : {}),
    };
    if (typeof each.frame === "string" && FRAME.test(each.frame) && frames.length < L.pictures) {
      const name = names(each.frame);
      frames.push({ file: each.frame, name });
      step.picture = name;
    }
    steps.push(step);
  }
  const said = words(narration, L.narration);
  return { pick: { kind: "demonstration", duration, display: { width, height }, steps, ...(said ? { narration: said } : {}) }, frames };
}

/** Everything the helper left in `dir`, read: the pick, its frames' bytes and the video's. */
export function readRecording(dir, { narration = "", tag = randomBytes(3).toString("hex"), id = 0, read } = {}) {
  const text = readInside(dir, "timeline.json", /^timeline\.json$/, TIMELINE_MAX_BYTES, read);
  let timeline = null;
  try { timeline = text ? JSON.parse(text.toString("utf8")) : null; } catch {}
  const made = recordingPick(timeline, { narration, names: (file) => `recording-${id}-${tag}-${file.slice("frame-".length)}` });
  if (!made) return null;
  const frames = made.frames.flatMap(({ file, name }) => {
    const bytes = readInside(dir, file, FRAME, FRAME_MAX_BYTES, read);
    return bytes ? [{ name, bytes }] : [];
  });
  const kept = new Set(frames.map((frame) => frame.name));
  const pick = { ...made.pick, steps: made.pick.steps.map(({ picture, ...step }) => (picture && kept.has(picture) ? { ...step, picture } : step)) };
  const video = timeline.video === "recording.mp4" ? readInside(dir, "recording.mp4", /^recording\.mp4$/, VIDEO_MAX_BYTES, read) : null;
  return { pick, frames, video };
}

/**
 * `helper`: the Pointer helper (send). `speech`: speech.mjs's start, stop, finish, busy and micStatus. `voice`:
 * local-voice.mjs, or null. `deliver(recording)`: the finished recording, `{ pick, frames, video, app }`. `voiceInUse()`:
 * a call holds the mic. `tmpdir`: where the private folder is made, named for this process so a later run sweeps it
 * (point-main.mjs sweepPictureFolders).
 */
export function createPointRecording({ helper, speech, voice = null, deliver, voiceInUse = () => false, tmpdir, ownerPid = process.pid, stop: stopWord = () => "Stop",
  noScreenAccess = () => {}, log = () => {}, setTimer = setTimeout, clearTimer = clearTimeout, read } = {}) {
  /** idle, starting, recording, stopping */
  let state = "idle", current = null, number = 0;

  function drop(reason) {
    const was = current;
    current = null;
    state = "idle";
    if (!was) return;
    clearTimer(was.timer);
    if (was.narration && !was.narration.ended) speech.stop(was.narration.owner);
    try { rmSync(was.dir, { recursive: true, force: true }); } catch {}
    if (reason) log(`recording dropped: ${reason}`);
  }

  function narrate(session) {
    if (!speech || speech.busy() || voiceInUse() || voice?.missingExternal?.()) return;
    const file = path.join(session.dir, "narration.pcm");
    const narration = { file, recorded: null, ended: false, owner: null };
    narration.owner = {
      transcript: () => {},
      recording: (line) => { if (typeof line.recorded === "string") narration.recorded = line; },
      end: () => { narration.ended = true; settle(session); },
      // Dictation or a call took the mic: the recording goes on without words.
      replaced: () => { narration.ended = true; narration.recorded = null; settle(session); },
    };
    session.narration = narration;
    void Promise.resolve(speech.micStatus?.()).then((mic) => {
      if (current !== session || state !== "recording" || narration.ended) { narration.ended = true; return; }
      if (mic === "denied" || mic === "restricted" || speech.busy() || voiceInUse() || voice?.missingExternal?.()) { narration.ended = true; return; }
      narration.started = true;
      speech.start(narration.owner, { record: file, recordOnly: true, recordLong: true });
    }, () => { narration.ended = true; });
  }

  async function hear(session) {
    const narration = session.narration;
    if (!narration?.recorded || !voice?.ref?.()) return "";
    const said = await voice.hear(narration.file, narration.recorded.start, null, { waitMs: HEAR_WAIT_MS });
    return said?.text ?? "";
  }

  /** Once the video and the narration are both in, the recording is put together and its folder deleted. */
  function settle(session) {
    if (session.settling || !session.finished || (session.narration && !session.narration.ended)) return;
    session.settling = true;
    clearTimer(session.timer);
    void hear(session).catch(() => "").then((narration) => {
      const made = session.finished.ok ? readRecording(session.dir, { narration, id: session.id, read }) : null;
      try { rmSync(session.dir, { recursive: true, force: true }); } catch {}
      if (current === session) { current = null; state = "idle"; }
      if (!made) { log("recording produced nothing usable"); return; }
      log(`recording ${session.id}: ${made.pick.steps.length} steps, ${made.frames.length} frames, ${made.video ? made.video.length : 0} video bytes, ${narration ? "with" : "without"} words`);
      deliver({ id: session.id, ...made, app: made.pick.steps.find((step) => step.app)?.app ?? null });
    });
  }

  function start() {
    if (state !== "idle") return;
    let dir;
    try { dir = mkdtempSync(path.join(tmpdir, `omb-point-${ownerPid}-rec-`)); } catch (error) { log(`recording has no folder: ${error?.message ?? error}`); return; }
    current = { id: ++number, dir, timer: null, narration: null, finished: null, settling: false };
    state = "starting";
    if (!helper.send("record-start", { directory: dir, stop: stopWord() })) drop("the helper is not running");
  }

  function stop() {
    const session = current;
    if (!session) return;
    if (state === "starting") { helper.send("record-cancel"); drop(); return; }
    if (state !== "recording") return;
    state = "stopping";
    clearTimer(session.timer);
    session.timer = setTimer(() => { if (current === session && !session.finished) drop("the helper did not finish the recording"); }, STOP_WAIT_MS);
    const narration = session.narration;
    if (narration && !narration.ended) {
      if (narration.started) speech.finish(narration.owner);
      else narration.ended = true;
    }
    helper.send("record-stop");
  }

  return {
    toggle: () => (state === "idle" ? start() : stop()),
    stop,
    recording: () => state !== "idle",
    /** The helper's recording events; false for any other. */
    event(event) {
      if (event.type === "recording") {
        const session = current;
        if (event.state === "stop-asked") { stop(); return true; }
        if (!session || state !== "starting") return true;
        if (event.state === "failed") {
          drop(event.reason === "no-access" ? "Screen Recording is not allowed" : "the capture did not start");
          if (event.reason === "no-access") noScreenAccess();
          return true;
        }
        state = "recording";
        session.timer = setTimer(stop, RECORDING_MAX_MS);
        narrate(session);
        return true;
      }
      if (event.type === "recorded") {
        const session = current;
        if (session && path.resolve(event.directory) === path.resolve(session.dir)) {
          clearTimer(session.timer);
          session.finished = { ok: event.ok };
          const narration = session.narration;
          if (narration && !narration.ended && !narration.started) narration.ended = true;
          // speech.mjs: a session something else stopped never says it ended.
          if (narration && !narration.ended) {
            session.timer = setTimer(() => {
              if (narration.ended) return;
              narration.ended = true;
              narration.recorded = null;
              speech.stop(narration.owner);
              settle(session);
            }, NARRATION_CLOSE_MS);
          }
          settle(session);
        }
        return true;
      }
      return false;
    },
    /** The helper started again (or stopped): a recording it had is gone. */
    reset: () => drop(current ? "the helper restarted" : null),
    close() {
      if (current) helper.send("record-cancel");
      drop();
    },
  };
}
