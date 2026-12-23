// Show and tell's voice: while ⌃⌥ is held and a trail is drawn the Speech helper records (it owns the microphone), and
// at the let-go the local model (local-voice.mjs) hears the recording and ties its words to the trail.
import { copyFileSync, statSync } from "node:fs";
import { DEFAULT_VOICE_MODEL } from "./voice-models.mjs";
import { remove } from "./local-voice.mjs";

/** A first use waits this long at most for the default model to arrive. */
const INSTALL_WAIT_MS = 15 * 60_000;
const SHORTEST_SECONDS = 0.3;

const PROGRESS_MS = 500;
const STILL_DOWNLOADING = Symbol("still downloading");

/**
 * `voice`: local-voice.mjs. `speech`: speech.mjs's start, stop, finish, busy and micStatus. `voiceInUse()`: a call holds
 * the mic. `onWords(number, said)`: a capture's words, by this side's capture number. `onPreparing(percent, megabytes)`: how far
 * the first use's model download is and how large it is, then null once it is in or gone.
 */
export function createPointVoice({ voice, speech, voiceInUse = () => false, onWords = () => {}, onPreparing = () => {}, onError = () => {}, setTimer = setTimeout, clearTimer = clearTimeout }) {
  // `micRefusalTold`: the refused mic is said once; later trails stay quiet, as someone who chose to type expects.
  let hold = null, closed = false, micAllowed = false, micRefusalTold = false;

  /** The first use, with the mic allowed and no model ever installed, chosen, cancelled or deleted, fetches the
   * default model and only that one, saying how far it is. */
  function firstUse() {
    if (voice.models.inUse() || voice.models.chosen()) return null;
    const installing = voice.models.install(DEFAULT_VOICE_MODEL).catch(() => null);
    let timer = null;
    const tell = () => {
      const model = voice.models.state().models.find((each) => each.id === DEFAULT_VOICE_MODEL), job = model?.installing;
      if (job) onPreparing(Math.min(99, Math.floor((job.done / Math.max(1, job.total)) * 100)), Math.round((model.bytes ?? job.total) / 1_000_000));
      timer = setTimer(tell, PROGRESS_MS);
    };
    tell();
    void installing.then(() => { clearTimer(timer); onPreparing(null); });
    return installing;
  }

  async function heard(current) {
    const recorded = current.recorded;
    if (!recorded || current.dropped || recorded.seconds < SHORTEST_SECONDS || !current.capture) { remove(current.file); return; }
    if (current.installing) {
      let timer;
      const timeout = new Promise((resolve) => { timer = setTimer(() => resolve(STILL_DOWNLOADING), INSTALL_WAIT_MS); });
      const installed = await Promise.race([current.installing, timeout]);
      clearTimer(timer);
      // Still downloading: this recording is let go, and the input keeps showing how far the download is, and says so
      // if it fails after all.
      if (installed === STILL_DOWNLOADING) {
        remove(current.file);
        void current.installing.then((done) => { if (done === null && !closed && !voice.ref()) onError("download"); });
        return;
      }
      if (!installed && !voice.ref()) { remove(current.file); if (!closed && installed === null) onError("download"); return; }
    }
    const said = await voice.hear(current.file, recorded.start, current.capture.trail);
    if (said?.text && !closed) onWords(current.capture.number, said);
    else if (!said && !closed) onError("transcription");
  }

  function settle(current) {
    if (current.settled || !current.ended || (!current.dropped && current.capture === undefined)) return;
    current.settled = true;
    if (hold === current) hold = null;
    void heard(current);
  }

  /** A trail began: record from now, unless the mic is someone else's or there is no model to hear it. */
  function trailStarted(at, startedAt) {
    if (closed || !voice.available() || hold || speech.busy() || voiceInUse()) return;
    if (voice.missingExternal?.() || (!voice.ref() && voice.models.chosen())) return;
    const current = { file: voice.newFile(), startedAt, recorded: null, capture: undefined, ended: false, dropped: false, installing: null, settled: false };
    current.owner = {
      transcript: () => {},
      recording: (line) => { if (typeof line.recorded === "string") current.recorded = line; },
      end: () => { current.ended = true; settle(current); },
      replaced: () => { current.dropped = current.ended = true; settle(current); },
    };
    hold = current;
    // Once allowed, the mic is not asked about again: each ask costs a launch before the recording can start.
    void (micAllowed ? Promise.resolve("authorized") : Promise.resolve(speech.micStatus?.())).then((mic) => {
      if (hold !== current || current.dropped) return;
      if (mic === "authorized") micAllowed = true;
      // Let go before the mic could open: nothing records after the keys are up.
      if (current.capture !== undefined) { current.dropped = current.ended = true; settle(current); return; }
      const drop = () => { current.dropped = current.ended = true; settle(current); };
      // Denied or restricted: nothing is asked again; a first use asks through the Speech helper's own dialog.
      if (mic === "denied" || mic === "restricted") {
        if (!micRefusalTold) { micRefusalTold = true; onError("permission"); }
        drop();
        return;
      }
      // The wait for the answer may have let dictation or a call take the mic.
      if (speech.busy() || voiceInUse() || voice.missingExternal?.()) { drop(); return; }
      if (!voice.ref() && mic === "authorized") current.installing = firstUse();
      voice.warm();
      // The helper that owns the mic also closes it when the keys are let go, whatever Electron hears.
      speech.start(current.owner, { record: current.file, recordOnly: true, finishOnRelease: ["control", "option"], at });
    });
  }

  return {
    /** The Pointer helper's events about voice; false for any other. */
    event(event) {
      if (event.type !== "trail") return false;
      trailStarted(event.at, event.startedAt);
      return true;
    },
    /** A hold was let go as a capture: a trail's recording is closed and heard for it. */
    captured(event, number) {
      const current = hold;
      if (!current || current.capture !== undefined) return;
      current.capture = event.what === "trail" && event.path ? { number, trail: { startedAt: current.startedAt, path: event.path } } : null;
      if (current.capture) speech.finish(current.owner);
      else {
        // A stopped session never says it ended.
        speech.stop(current.owner);
        current.dropped = current.ended = true;
      }
      settle(current);
    },
    /** The hold ended without a capture: its recording is deleted. */
    cancelled() {
      const current = hold;
      if (!current) return;
      current.dropped = current.ended = true;
      speech.stop(current.owner);
      settle(current);
    },
    close() {
      closed = true;
      if (hold) { speech.stop(hold.owner); hold.dropped = hold.ended = true; settle(hold); }
    },
  };
}

/** Development only, with holds simulated (OMB_POINT_VOICE_FILE): a recording is a copy of `source`, audio in the Speech
 * helper's own format, and the mic is never opened. A trail's recording starts when the helper said the trail did, on
 * the helpers' own clock; Node has no reading of that clock. */
export function fileRecorder(source, speech) {
  const open = new Map();
  return {
    ...speech,
    busy: () => false,
    micStatus: async () => "authorized",
    start(owner, options) {
      if (!options?.record) return speech.start(owner, options);
      open.set(owner, { file: options.record, at: options.at ?? 0 });
    },
    stop(owner) {
      if (!open.delete(owner)) speech.stop(owner);
    },
    finish(owner) {
      const recording = open.get(owner);
      if (!recording) return speech.finish(owner);
      open.delete(owner);
      copyFileSync(source, recording.file);
      owner.recording({ recorded: recording.file, start: recording.at, seconds: statSync(source).size / 64_000 });
      owner.end({ code: 0, reason: "completed" });
    },
  };
}
