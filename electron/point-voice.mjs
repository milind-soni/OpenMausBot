// Show and tell's voice, heard on this Mac by a local model: while ⌃⌥ is held and a trail is drawn the Speech helper
// records (it owns the microphone), and at the let-go the Pointer helper hears the recording and ties its words to the
// trail. The same model hears the app's mics once it is the one in use. Audio never leaves this Mac and is deleted once
// heard.
import { copyFileSync, existsSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { DEFAULT_VOICE_MODEL } from "./voice-models.mjs";

/** A transcript that has not come back by then is given up, and its audio deleted. */
const HEAR_WAIT_MS = 120_000;
/** A first use waits this long at most for the default model to arrive. */
const INSTALL_WAIT_MS = 15 * 60_000;
const SHORTEST_SECONDS = 0.3;
const PAGE_GONE = ["render-process-gone", "did-navigate"];

const remove = (file) => { try { rmSync(file, { force: true }); } catch {} };

/**
 * `models`: voice-models.mjs. `helper`: the Pointer helper's `send(type, fields)`. `speech`: speech.mjs's start, stop,
 * finish, busy and micStatus. `voiceInUse()`: a call holds the mic. `folder()`: a private folder for recordings, made on
 * first use. `onWords(number, said)`: a capture's words, by this side's capture number.
 */
export function createPointVoice({ models, helper, speech, voiceInUse = () => false, folder, onWords = () => {}, log = () => {}, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let available = false, reported = false, recordings = 0, jobs = 0, hold = null, closed = false, micAllowed = false;
  const waiting = new Map();
  const dictations = new Map();

  const ref = () => {
    const model = models.inUse();
    return available && model ? { engine: model.engine, model: model.id, folder: model.folder } : null;
  };
  const newFile = () => path.join(folder(), `voice-${process.pid}-${++recordings}.pcm`);

  /** Hears `file` with the model in use; the promise gives what was said, or null. The file is deleted either way. */
  function hear(file, start, capture) {
    const model = ref();
    if (!model || !existsSync(file)) { remove(file); return Promise.resolve(null); }
    const job = ++jobs;
    return new Promise((resolve) => {
      const timer = setTimer(() => done(null), HEAR_WAIT_MS);
      const done = (said) => {
        clearTimer(timer);
        waiting.delete(job);
        remove(file);
        resolve(said);
      };
      waiting.set(job, done);
      if (!helper.send("transcribe", { job, file, start, ...(capture ? { capture } : {}), ...model })) done(null);
    });
  }

  /** The first use with nothing ever chosen fetches the default model, and only that one. */
  function firstUse() {
    if (models.inUse() || models.chosen()) return null;
    return models.install(DEFAULT_VOICE_MODEL).catch(() => false);
  }

  async function heardHold(current) {
    const recorded = current.recorded;
    if (!recorded || current.dropped || recorded.seconds < SHORTEST_SECONDS || current.capture === null) { remove(current.file); return; }
    if (current.installing) {
      let timer;
      const timeout = new Promise((resolve) => { timer = setTimer(() => resolve(false), INSTALL_WAIT_MS); });
      const installed = await Promise.race([current.installing, timeout]);
      clearTimer(timer);
      if (!installed && !models.inUse()) { remove(current.file); return; }
    }
    const said = await hear(current.file, recorded.start, current.capture.helperId);
    if (said?.text && !closed) onWords(current.capture.number, said);
  }

  function settle(current) {
    if (current.settled || !current.ended || (!current.dropped && current.capture === undefined)) return;
    current.settled = true;
    if (hold === current) hold = null;
    void heardHold(current);
  }

  /** A trail began: record from now, unless the mic is someone else's or there is no model to hear it. */
  function trailStarted(at) {
    if (closed || !available || hold || speech.busy() || voiceInUse()) return;
    const installing = ref() ? null : firstUse();
    if (!ref() && !installing) return;
    const current = { file: newFile(), recorded: null, capture: undefined, ended: false, dropped: false, installing, settled: false };
    current.owner = {
      transcript: () => {},
      recording: (line) => { if (typeof line.recorded === "string") current.recorded = line; },
      end: () => { current.ended = true; settle(current); },
      replaced: () => { current.dropped = true; },
    };
    hold = current;
    // Once allowed, the mic is not asked about again: each ask costs a launch before the recording can start.
    void (micAllowed ? Promise.resolve("authorized") : Promise.resolve(speech.micStatus?.())).then((mic) => {
      if (hold !== current || current.dropped) return;
      if (mic === "authorized") micAllowed = true;
      // Denied or restricted: nothing is asked again; a first use asks through the Speech helper's own dialog.
      if (mic === "denied" || mic === "restricted") { current.dropped = current.ended = true; settle(current); return; }
      const model = ref();
      if (model) helper.send("voice-load", model);
      speech.start(current.owner, { record: current.file, recordOnly: true, at });
    });
  }

  return {
    /** Events from the Pointer helper that are about voice; false for any other. */
    event(event) {
      switch (event.type) {
        case "voice":
          available = event.available === true;
          reported = true;
          return true;
        case "trail":
          trailStarted(event.at);
          return true;
        case "voice-model":
          if (event.state === "failed") log(`voice model ${event.model} did not load`);
          return true;
        case "transcript": {
          const done = waiting.get(event.job);
          done?.(event.error ? null : { text: event.text, words: event.words, marks: event.marks });
          return true;
        }
        default:
          return false;
      }
    },
    /** A hold was let go as a capture: a trail's recording is closed and heard for it. */
    captured(event, number) {
      const current = hold;
      if (!current || current.capture !== undefined) return;
      current.capture = event.what === "trail" ? { number, helperId: event.id } : null;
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
    /** One of the app's mics (`win`: the page asking) with the model in use: the system's live words while speaking,
     * then the model's at the end. False when no local model is in use, for the system's recognizer alone. */
    dictate(win, options = {}) {
      const model = ref();
      if (!model || closed) return false;
      const file = newFile();
      let recorded = null;
      const send = (channel, body) => { if (!win.isDestroyed()) win.webContents.send(channel, body); };
      const owner = {
        transcript: (line) => send("speech:transcript", line),
        recording: (line) => { if (typeof line.recorded === "string") recorded = line; },
        end: (info) => {
          if (dictations.get(win) === owner) dictations.delete(win);
          if (!recorded || recorded.seconds < SHORTEST_SECONDS) { remove(file); send("speech:end", info); return; }
          void hear(file, recorded.start, null).then((said) => {
            if (said?.text) send("speech:transcript", { partial: false, text: said.text, local: true });
            send("speech:end", said ? { code: 0, reason: "completed" } : info);
          });
        },
        replaced: () => { if (dictations.get(win) === owner) dictations.delete(win); },
        whenGone: (listener) => {
          const contents = win.webContents;
          win.on("closed", listener);
          for (const each of PAGE_GONE) contents.on(each, listener);
          return () => {
            win.removeListener("closed", listener);
            for (const each of PAGE_GONE) contents.removeListener(each, listener);
          };
        },
      };
      dictations.set(win, owner);
      helper.send("voice-load", model);
      speech.start(owner, { ...options, record: file });
      return true;
    },
    /** speech.mjs's own start, stop and finish for a page's mic, through the model in use when there is one. */
    start(win, options) {
      if (!this.dictate(win, options)) speech.start(win, options);
    },
    stop: (win) => speech.stop(dictations.get(win) ?? win),
    finish: (win) => speech.finish(dictations.get(win) ?? win),
    busy: () => speech.busy(),
    /** Settings: whether this Mac can run a local model, which one is in use, and each model's state. */
    state: () => ({ available: reported ? available : null, ...models.state() }),
    act(action, id) {
      if (!available) return this.state();
      if (action === "install") void models.install(id, { use: true }).catch(() => {});
      else if (action === "cancel") models.cancel(id);
      else if (action === "remove") { models.remove(id); helper.send("voice-unload"); }
      else if (action === "use") { models.use(id || null); if (!id) helper.send("voice-unload"); }
      return this.state();
    },
    /** The helper stopped: whatever it was hearing is given up. */
    helperStopped() {
      available = reported = false;
      for (const done of [...waiting.values()]) done(null);
    },
    close() {
      closed = true;
      if (hold) { speech.stop(hold.owner); hold.dropped = hold.ended = true; settle(hold); }
      for (const done of [...waiting.values()]) done(null);
      models.close();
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
