// Speech heard on this Mac by a local model, for every mic in the app and for Show and tell: the models (Settings'
// Voice page), the Pointer helper started with --voice-only only while there is something to hear, and the app's mics
// through the model in use. Audio never leaves this Mac and is deleted once heard.
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { pageOf } from "./place-page.mjs";

/** A transcript that has not come back by then is given up, and its audio deleted. */
const HEAR_WAIT_MS = 120_000;
/** The talk shortcut's box waits on the model at most this long, then goes with the system's live words. */
const TALK_WAIT_MS = 30_000;
/** The helper, and the model it holds, go once nothing has been heard for this long. */
const IDLE_MS = 10 * 60_000;
const SHORTEST_SECONDS = 0.3;
const PAGE_GONE = ["render-process-gone", "did-navigate"];

export const remove = (file) => { try { rmSync(file, { force: true, recursive: true }); } catch {} };

const FOLDER = /^omb-point-(\d+)-voice-/;
const running = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; } };

/** Recording folders a run that crashed or was killed left behind: only those whose app process is gone. */
export function sweepVoiceFolders(tmpdir, { alive = running, own = process.pid } = {}) {
  let names = [];
  try { names = readdirSync(tmpdir); } catch { return; }
  for (const name of names) {
    const pid = Number(FOLDER.exec(name)?.[1]);
    if (pid && pid !== own && !alive(pid)) remove(path.join(tmpdir, name));
  }
}

/**
 * `models`: voice-models.mjs. `helper`: a point-helper.mjs helper started with --voice-only. `speech`: speech.mjs's
 * start, stop, finish, busy and micStatus. `supported()`: an Apple Silicon Mac on macOS 14 or later. `here()`: this
 * computer's own app, at home here. `tmpdir`: where a private folder for recordings is made, named for this process
 * so a later run can sweep it (point-main.mjs sweepPictureFolders).
 */
export function createLocalVoice({ models, missingModel = () => {}, helper, speech, supported, here = () => true, voiceInUse = () => false, tmpdir, log = () => {}, setTimer = setTimeout, clearTimer = clearTimeout, pid = process.pid }) {
  let jobs = 0, recordings = 0, sessions = 0, idle = null, folder = null, closed = false;
  const waiting = new Map();
  const dictations = new Map();
  /** Each page's newest mic session: what an older one hears late goes nowhere. */
  const newest = new WeakMap();
  sweepVoiceFolders(tmpdir, { own: pid });
  /** Lines for a helper that is still starting. */
  const queued = [];

  const available = () => !closed && supported() && here();
  const ref = () => {
    const model = available() ? models.inUse() : null;
    return model ? { engine: model.engine, model: model.id, folder: model.folder } : null;
  };
  const externalProblem = () => {
    if (!models.state().external) return null;
    if (closed || !here()) return { code: 1, reason: "desktop-unavailable" };
    return { code: 2, reason: "missing-local-model" };
  };
  const keepAwhile = () => {
    if (idle) clearTimer(idle);
    idle = setTimer(() => { idle = null; if (!waiting.size && !dictations.size) helper.stop(); }, IDLE_MS);
  };
  const send = (type, fields) => {
    helper.start();
    keepAwhile();
    if (!helper.send(type, fields)) queued.push([type, fields]);
  };

  /** A recording's path, in a folder only this user can read. */
  function newFile() {
    folder ??= mkdtempSync(path.join(tmpdir, `omb-point-${pid}-voice-`));
    return path.join(folder, `voice-${++recordings}.pcm`);
  }

  /** Hears `file` with the model in use; the promise gives what was said (`text` "" for silence), or null. The file is
   * deleted either way. `trail`: `{ startedAt, path }` of the trail it was recorded over, whose points the words are
   * tied to. `waitMs`: how long the model may take. */
  function hear(file, start, trail = null, { waitMs = HEAR_WAIT_MS } = {}) {
    const model = ref();
    if (!model || !existsSync(file)) { remove(file); return Promise.resolve(null); }
    const job = ++jobs;
    return new Promise((resolve) => {
      const timer = setTimer(() => done(null), waitMs);
      const done = (said) => {
        clearTimer(timer);
        waiting.delete(job);
        remove(file);
        resolve(said);
      };
      waiting.set(job, done);
      send("transcribe", { job, file, start, ...(trail ? { startedAt: trail.startedAt, path: trail.path } : {}), ...model });
    });
  }

  return {
    available,
    ref,
    models,
    missingExternal() {
      const problem = externalProblem();
      if (problem?.reason === "missing-local-model") missingModel();
      return Boolean(problem);
    },
    newFile,
    hear,
    /** Loads the model in use ahead of the audio it will hear. */
    warm() {
      const model = ref();
      if (model) send("voice-load", model);
    },
    /** The helper's events; false for any other. */
    event(event) {
      if (event.type === "transcript") {
        waiting.get(event.job)?.(event.error ? null : { text: event.text, words: event.words, marks: event.marks });
        return true;
      }
      if (event.type === "voice-model") {
        if (event.state === "failed") log(`voice model ${event.model} did not load`);
        return true;
      }
      return event.type === "voice";
    },
    /** The helper is up: what waited for it goes now. */
    helperStarted() {
      for (const [type, fields] of queued.splice(0)) helper.send(type, fields);
    },
    /** The helper stopped: whatever it was hearing is given up. */
    helperStopped() {
      queued.length = 0;
      for (const done of waiting.values()) done(null);
    },
    /** One of the app's mics with the model in use: on-device live words while speaking, then the model's at the end;
     * the session's number, which every line it sends carries. `win` is the page asking, or a listener of speech.mjs's
     * own shape (the talk shortcut's box: transcript, end, replaced), whose push-to-talk hold ends on the keys' release
     * and waits on the model a shorter while. False when no local model is in use, for the system's recognizer alone,
     * and always for a call, which keeps it as it was. */
    dictate(win, options = {}) {
      if (!ref() || options.endpointMs || voiceInUse()) return false;
      const listener = typeof win?.transcript === "function" ? win : null;
      const file = newFile();
      const session = ++sessions;
      newest.set(win, session);
      let recorded = null;
      const tell = (channel, body) => {
        if (newest.get(win) !== session) return;
        if (!listener) { if (!win.isDestroyed()) pageOf(win).send(channel, { ...body, session }); return; }
        if (channel === "speech:transcript") listener.transcript({ ...body, session });
        else listener.end({ ...body, session });
      };
      const owner = {
        transcript: (line) => tell("speech:transcript", line),
        recording: (line) => { if (typeof line.recorded === "string") recorded = line; },
        end: (info) => {
          if (dictations.get(win) === owner) dictations.delete(win);
          if (!recorded || recorded.seconds < SHORTEST_SECONDS) { remove(file); tell("speech:end", info); return; }
          void hear(file, recorded.start, null, { waitMs: listener ? TALK_WAIT_MS : HEAR_WAIT_MS }).then((said) => {
            if (said?.text) tell("speech:transcript", { partial: false, text: said.text, local: true });
            tell("speech:end", said ? { code: 0, reason: "completed" } : info);
          });
        },
        replaced: () => {
          if (dictations.get(win) === owner) dictations.delete(win);
          remove(file);
          if (listener && newest.get(win) === session) listener.replaced();
        },
        whenGone: (gone) => {
          if (listener) return listener.whenGone?.(gone) ?? (() => {});
          const contents = pageOf(win);
          win.on("closed", gone);
          for (const each of PAGE_GONE) contents.on(each, gone);
          return () => {
            win.removeListener("closed", gone);
            for (const each of PAGE_GONE) contents.removeListener(each, gone);
          };
        },
      };
      dictations.set(win, owner);
      this.warm();
      // Privacy: with a local model the live words are heard on this Mac too, or not at all until the model's.
      speech.start(owner, { ...options, record: file, onDeviceOnly: true });
      return session;
    },
    /** speech.mjs's own start, stop and finish for a page's mic or the talk shortcut's box, through the model in use
     * when there is one; the session's number when it is the model's. */
    start(win, options, inCall = false) {
      const session = this.dictate(win, options);
      if (session) return session;
      newest.delete(win);
      const info = !inCall && externalProblem();
      if (info) {
        this.stop(win);
        if (typeof win?.transcript === "function") win.end(info);
        else if (!win.isDestroyed()) pageOf(win).send("speech:end", info);
        if (info.reason === "missing-local-model") missingModel();
        return undefined;
      }
      speech.start(win, options);
      return undefined;
    },
    stop(win) {
      // A stopped session never says it ended: the page's mic is let go here.
      const owner = dictations.get(win);
      dictations.delete(win);
      speech.stop(owner ?? win);
    },
    finish: (win) => speech.finish(dictations.get(win) ?? win),
    turn: (win, turn) => speech.turn(dictations.get(win) ?? win, turn),
    busy: () => speech.busy(),
    /** Settings: whether this Mac can run a local model, which one is in use, and each model's state. */
    state: () => ({ available: supported(), ...models.state() }),
    async act(action, id) {
      if (!available()) {
        if (!closed && here() && !supported() && action === "use" && id === null && models.state().external) models.use(null);
        return this.state();
      }
      if (action === "install") void models.install(id, { use: true }).catch(() => {});
      else if (action === "cancel") await models.cancel(id);
      else if (action === "remove") { await models.remove(id); helper.send("voice-unload"); }
      else if (action === "use") { models.use(id || null); helper.send("voice-unload"); }
      return this.state();
    },
    close() {
      closed = true;
      if (idle) clearTimer(idle);
      for (const done of waiting.values()) done(null);
      models.close();
      helper.stop();
      if (folder) rmSync(folder, { recursive: true, force: true });
    },
  };
}
