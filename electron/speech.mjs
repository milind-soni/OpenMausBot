// macOS privacy enforcement requires the code calling Speech/AVFoundation to launch with its own Info.plist identity.
// Windows listens through its built-in recognizer, driven by resources/speech-helper-windows.ps1 over stdin/stdout.
import { execFile, spawn } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  unwatchFile,
  watchFile,
  writeFileSync,
} from "node:fs";
import { Socket } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app } from "electron";
import { createSpeechTranscript } from "./speech-transcript.mjs";

import {
  buildSpeechHelper,
  speechHelperBinary,
  speechHelperBundle,
} from "./build-speech-helper.mjs";
import { pageOf } from "./place-page.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(__dirname, "resources", "speech-helper.swift");
const INFO = path.join(__dirname, "resources", "speech-helper-Info.plist");
const WINDOWS_HELPER = path.join(__dirname, "resources", "speech-helper-windows.ps1");
// Run by WINDOWS_HELPER from the same session folder when the desktop recognizer lacks the display language.
const WINDOWS_ONECORE_HELPER = path.join(__dirname, "resources", "speech-helper-windows-onecore.ps1");
// A signed app bundle must never be rewritten: lazy compilation would break its seal.
const BUNDLE = app.isPackaged
  ? path.join(process.resourcesPath, "OpenMausBot Speech.app")
  : speechHelperBundle;
const BIN = app.isPackaged
  ? path.join(BUNDLE, "Contents", "MacOS", "speech-helper")
  : speechHelperBinary;

let child = null;

function ensureBuilt() {
  if (app.isPackaged) return;
  const binaryMtime = existsSync(BIN) ? statSync(BIN).mtimeMs : 0;
  const stale = binaryMtime < Math.max(statSync(SRC).mtimeMs, statSync(INFO).mtimeMs);
  if (!stale) return;
  buildSpeechHelper();
}

const RELEASE_MODIFIERS = ["control", "option", "shift", "command"];
const PAGE_GONE = ["render-process-gone", "did-navigate"];

function speechTarget(target) {
  if (typeof target?.transcript === "function") return {
      owner: target,
      transcript: (line) => target.transcript(line),
      end: (info) => target.end(info),
      replaced: () => target.replaced(),
      whenGone: (listener) => target.whenGone?.(listener) ?? (() => {}),
      recording: (line) => target.recording?.(line),
    };
  const send = (channel, body) => {
    if (!target.isDestroyed()) pageOf(target).send(channel, body);
  };
  return {
    owner: target,
    transcript: (line) => send("speech:transcript", line),
    end: (info) => send("speech:end", info),
    replaced: () => {},
    whenGone: (listener) => {
      // Electron: a destroyed BrowserWindow throws when its webContents is read.
      const contents = pageOf(target);
      target.on("closed", listener);
      for (const event of PAGE_GONE) contents.on(event, listener);
      return () => {
        target.removeListener("closed", listener);
        for (const event of PAGE_GONE) contents.removeListener(event, listener);
      };
    },
  };
}

// Begin only after the helper has authorized recognition and can consume PCM.
// A late port message must never reach another session, even if its file descriptor was reused.
function selectedInput(session, input, getStream, { waitForWrites = false } = {}) {
  if (typeof input !== "function") return;
  let closed = false, close, deadline;
  session.closeInput = () => {
    if (closed) return;
    closed = true;
    clearTimeout(deadline);
    close?.();
  };
  const lost = reason => {
    if (closed || child !== session) return;
    stopSpeech(session.owner);
    session.target.end({ code: 1, reason: reason === "microphone-denied" ? reason : "microphone-missing" });
  };
  let finishing = false, paused = false, pending = 0, onDrained;
  const written = error => {
    if (error) return lost();
    if (--pending === 0) onDrained?.();
  };
  session.finishInput = () => {
    if (closed || finishing) return;
    finishing = true;
    const complete = () => {
      if (closed || child !== session) return;
      try {
        session.finish();
        session.closeInput();
      } catch { lost(); }
    };
    const flushed = () => {
      if (closed || child !== session) return;
      if (pending) onDrained = complete;
      else complete();
    };
    deadline = setTimeout(lost, 3000);
    if (!close?.flush) return flushed();
    try { close.flush(flushed); } catch { lost(); }
  };
  const flow = command => {
    if (!closed && !finishing && child === session) close?.flow?.(command);
  };
  session.ready = () => {
    if (closed || close || child !== session) return;
    try {
      close = input(bytes => {
        if (closed || child !== session) return;
        try {
          const stream = getStream(lost);
          if (waitForWrites) pending++;
          if (!stream.write(bytes, waitForWrites ? written : undefined) && !paused) {
            paused = true;
            flow("pause");
            stream.once("drain", () => {
              paused = false;
              flow("resume");
            });
          }
        } catch { lost(); }
      }, lost);
    } catch { lost(); }
  };
}

/** One helper line at a time: transcripts reach the page only while this session is current; the end says why it stopped. */
function speechLines(speechSession, sink) {
  let transcript = createSpeechTranscript();
  let reportedError = null;
  let completed = false;
  return {
    line(raw) {
      const line = raw.trim();
      if (!line) return;
      try {
        const parsed = JSON.parse(line);
        if (parsed.pcmReady === true) {
          speechSession.ready?.();
          return;
        }
        if (parsed.pcmFinish === true) {
          if (child === speechSession) speechSession.finishInput?.();
          return;
        }
        if (parsed.pcmDone === true) {
          if (child === speechSession) {
            speechSession.closeInput?.();
            if (process.platform === "win32") speechSession.finish();
          }
          return;
        }
        if (typeof parsed.error === "string") reportedError = parsed.error;
        if (parsed.fresh === true) {
          transcript = createSpeechTranscript();
          return;
        }
        if (parsed.partial === false && typeof parsed.text === "string") completed = true;
        // A recording for a local model: its first sample's time, then the file once it is closed.
        if (parsed.recording === true || typeof parsed.recorded === "string") {
          if (parsed.recorded) completed = true;
          if (child === speechSession) sink.recording?.(parsed);
          return;
        }
        // A stopped or replaced helper can flush one last chunk: never into the session that replaced it.
        if (child === speechSession) sink.transcript(transcript(parsed));
      } catch {
      }
    },
    end(code) {
      if (reportedError) {
        sink.end({ code: 1, reason: reportedError });
      } else if (completed && code === 0) {
        sink.end({ code: 0, reason: "completed" });
      } else {
        sink.end({ code: 1, reason: "helper-exited" });
      }
    },
  };
}

const windowsPowerShell = () =>
  path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

/** The app's own language setting as the helper's -Language ("es", "pt-br"), or none to follow the display language. */
const SPEECH_LANGUAGE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2}$/i;
const languageArgs = (language) => typeof language === "string" && SPEECH_LANGUAGE.test(language) ? ["-Language", language] : [];

// The script is read from the app (inside the asar archive when packaged) and run from a session folder PowerShell can open.
function startWindowsSpeech(sink, endpointMs, language, input) {
  let sessionDir;
  let script;
  try {
    sessionDir = mkdtempSync(path.join(app.getPath("temp"), "openmausbot-speech-"));
    script = path.join(sessionDir, "speech-helper.ps1");
    writeFileSync(script, readFileSync(WINDOWS_HELPER));
    writeFileSync(path.join(sessionDir, "speech-helper-onecore.ps1"), readFileSync(WINDOWS_ONECORE_HELPER));
  } catch {
    if (sessionDir) rmSync(sessionDir, { recursive: true, force: true });
    sink.end({ code: 1, reason: "helper-start-failed" });
    return;
  }
  const speechSession = { proc: null, owner: sink.owner, target: sink };
  child = speechSession;
  const lines = speechLines(speechSession, sink);
  const forgetWindow = sink.whenGone(() => stopSpeech(sink.owner));
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    speechSession.closeInput?.();
    forgetWindow();
    // Windows can still hold the script open for a moment (a virus scan): a folder left in temp must not stop the end.
    try {
      rmSync(sessionDir, { recursive: true, force: true });
    } catch {}
  };
  speechSession.cleanup = cleanup;
  const ended = (end) => {
    cleanup();
    if (child !== speechSession) return;
    child = null;
    end();
  };
  let proc;
  try {
    // stdin is the helper's lifeline too: when this app is gone the pipe closes and the helper exits.
    proc = spawn(
      windowsPowerShell(),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-EndpointMs", String(endpointMs), ...languageArgs(language), ...(input ? ["-PcmInput"] : [])],
      { stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
    );
  } catch {
    ended(() => sink.end({ code: 1, reason: "helper-start-failed" }));
    return;
  }
  speechSession.proc = proc;
  speechSession.stop = () => proc.kill();
  selectedInput(speechSession, input, () => proc.stdin);
  speechSession.finish = () => {
    if (!input) proc.stdin.write("finish\n");
    else if (!proc.stdin.writableEnded) proc.stdin.end();
  };
  proc.stdin.on("error", () => {});
  let buf = "";
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      lines.line(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
  });
  proc.on("close", (code) => {
    lines.line(buf);
    buf = "";
    ended(() => lines.end(code));
  });
  proc.on("error", () => ended(() => sink.end({ code: 1, reason: "helper-start-failed" })));
}

/** What macOS says about the Speech helper's microphone ("authorized", "denied", "restricted", "undetermined"), asked
 * without any dialog; null where it cannot be read. Through LaunchServices like a session, so it is the helper's own
 * answer, not this app's. */
export function speechMicStatus(meeting = false) {
  if (process.platform !== "darwin") return Promise.resolve(null);
  try { ensureBuilt(); } catch { return Promise.resolve(null); }
  const dir = mkdtempSync(path.join(app.getPath("temp"), "openmausbot-speech-"));
  const out = path.join(dir, "stdout.ndjson");
  return new Promise((resolve) => {
    // macOS 26: `open -W` can return before a helper this quick has written ("Unable to block on application").
    const read = (tries) => {
      let status = null;
      try { status = JSON.parse(readFileSync(out, "utf8").trim().split("\n").pop() || "{}").mic ?? null; } catch {}
      if (status || tries <= 0) {
        rmSync(dir, { recursive: true, force: true });
        resolve(status);
      } else setTimeout(() => read(tries - 1), 50);
    };
    execFile("/usr/bin/open", ["-n", "-g", "-W", "-o", out, BUNDLE, "--args", meeting === true ? "--meeting-access" : "--mic-status"], { timeout: meeting === true ? 120_000 : 10_000 }, () => read(40));
  });
}

/** Whose turn it is, as a session that listens through the bots' voices reads it. */
function turnState({ playing, meetingPause } = {}) {
  if (playing === true) return "playing";
  return meetingPause === "conversation" || meetingPause === "decision" ? meetingPause : "listening";
}

/** Tells a `talkOver` session whether a bot's voice is playing. False when the mic is not such a session: one that would
 * hear that voice as a person is stopped before it plays. */
export function speechTurn(owner, turn) {
  if (!ownedBy(owner)) return false;
  if (child.turn) {
    try {
      child.turn(turn);
      return true;
    } catch {}
  }
  if (turn?.playing === true) stopSpeech(owner);
  return false;
}

export function speechBusy() {
  return child !== null;
}

export function startSpeech(target, options = {}) {
  const running = child;
  stopSpeech();
  running?.target.replaced();
  const sink = speechTarget(target);
  if (process.platform !== "darwin" && process.platform !== "win32") {
    sink.end({ code: 2, reason: "unsupported-platform" });
    return;
  }
  const requested = Number(options?.endpointMs);
  const endpointMs = Number.isFinite(requested) && requested > 0
    ? Math.min(5_000, Math.max(250, Math.round(requested)))
    : 0;
  if (process.platform === "win32") {
    startWindowsSpeech(sink, endpointMs, options?.language, options?.input);
    return;
  }
  // Talk-over needs the native input node for voice processing. An external stream cannot use that node.
  if (options?.input && endpointMs && Array.isArray(options.meetingNames) && options.talkOver === true) {
    sink.end({ code: 2, reason: "no-echo-cancel" });
    return;
  }
  const args = endpointMs ? ["--endpoint-ms", String(endpointMs)] : [];
  if (options?.input) args.push("--pcm-input");
  if (typeof options?.record === "string" && path.isAbsolute(options.record)) {
    args.push("--record", options.record, ...(options.recordOnly ? ["--record-only"] : []), ...(options.recordLong ? ["--record-long"] : []), ...(options.onDeviceOnly ? ["--on-device-only"] : []));
  }
  const release = [...new Set(Array.isArray(options?.finishOnRelease) ? options.finishOnRelease : [])]
    .filter((name) => RELEASE_MODIFIERS.includes(name));
  if (release.length) args.push("--finish-on-release", release.join(","));

  try {
    ensureBuilt();
  } catch {
    sink.end({ code: 1, reason: "helper-build-failed" });
    return;
  }

  // A direct spawn loses the bundle identity and TCC kills it; LaunchServices keeps it. `open` sends stdout/stderr to files, tailed here.
  const sessionDir = mkdtempSync(path.join(app.getPath("temp"), "openmausbot-speech-"));
  const outputPath = path.join(sessionDir, "stdout.ndjson");
  const errorPath = path.join(sessionDir, "stderr.log");
  const stopPath = path.join(sessionDir, "stop");
  const finishPath = path.join(sessionDir, "finish");
  const lifelinePath = path.join(sessionDir, "owner.pipe");
  let turnPath;
  if (Array.isArray(options?.meetingNames)) {
    const names = options.meetingNames.filter(n => typeof n === "string" && n.trim()).slice(0, 50).map(n => n.slice(0, 80));
    const context = path.join(sessionDir, "meeting.json");
    writeFileSync(context, JSON.stringify(names), { mode: 0o600 });
    args.push("--meeting-context", context);
    const mode = options.meetingPause;
    const live = endpointMs && !release.length && !options.record;
    if (live && options.talkOver === true) {
      turnPath = path.join(sessionDir, "turn");
      writeFileSync(turnPath, turnState(options));
      args.push("--talk-over", "--turn-file", turnPath);
    } else if (live && (mode === "conversation" || mode === "decision")) {
      args.push("--meeting-pause", mode);
    }
  }
  writeFileSync(outputPath, "");
  writeFileSync(errorPath, "");

  let lifeline;
  const speechSession = {
    proc: null, outputPath, errorPath, sessionDir,
    // The Mac helper watches these marker files.
    stop: () => writeFileSync(stopPath, "stop"),
    finish: () => writeFileSync(finishPath, "finish"),
    turn: turnPath ? (turn) => writeFileSync(turnPath, turnState(turn)) : null,
    owner: sink.owner, target: sink,
  };
  let pipe;
  selectedInput(speechSession, options?.input, lost => {
    if (!pipe) {
      // The FIFO doubles as the helper lifeline. Keep it open after the final PCM write.
      pipe = new Socket({ fd: lifeline, readable: false, writable: true });
      lifeline = undefined;
      pipe.on("error", lost);
    }
    return pipe;
  }, { waitForWrites: true });
  child = speechSession;
  const forgetWindow = sink.whenGone(() => stopSpeech(sink.owner));
  let buf = "";
  let offset = 0;
  const lines = speechLines(speechSession, sink);

  const drain = () => {
    let content;
    try {
      content = readFileSync(outputPath, "utf8");
    } catch {
      return;
    }
    if (content.length <= offset) return;
    buf += content.slice(offset);
    offset = content.length;
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      lines.line(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
  };
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    speechSession.closeInput?.();
    pipe?.destroy();
    if (lifeline !== undefined) closeSync(lifeline);
    forgetWindow();
    unwatchFile(outputPath, drain);
    rmSync(sessionDir, { recursive: true, force: true });
  };
  speechSession.cleanup = cleanup;
  const failed = () => {
    cleanup();
    if (child !== speechSession) return;
    child = null;
    sink.end({ code: 1, reason: "helper-start-failed" });
  };
  try {
    execFile("/usr/bin/mkfifo", ["-m", "600", lifelinePath], { timeout: 5_000 }, (error) => {
      if (cleaned) return;
      if (error) {
        failed();
        return;
      }
      try {
        const reader = openSync(lifelinePath, constants.O_RDONLY | constants.O_NONBLOCK);
        try {
          // Only Electron holds a writer; LaunchServices cannot inherit a lifeline through `open`.
          lifeline = openSync(lifelinePath, constants.O_WRONLY | constants.O_NONBLOCK);
        } finally {
          closeSync(reader);
        }
        watchFile(outputPath, { interval: 50, persistent: false }, drain);
        const proc = spawn(
          "/usr/bin/open",
          [
            "-n",
            "-g",
            "-W",
            "-o",
            outputPath,
            "--stderr",
            errorPath,
            BUNDLE,
            "--args",
            ...args,
            "--stop-file",
            stopPath,
            "--finish-file",
            finishPath,
            "--lifeline-file",
            lifelinePath,
          ],
          { stdio: "ignore" },
        );
        speechSession.proc = proc;
        drain();
        proc.on("close", (code) => {
          drain();
          cleanup();
          // stopSpeech() clears child before the stop marker, so intentional TTS muting never looks like the end of a spoken turn.
          if (child !== speechSession) return;
          child = null;
          lines.end(code);
        });
        proc.on("error", failed);
      } catch {
        failed();
      }
    });
  } catch {
    failed();
  }
}

const ownedBy = (owner) => child !== null && (owner === undefined || child.owner === owner);

export function stopSpeech(owner) {
  if (!ownedBy(owner)) return;
  const speechSession = child;
  child = null;
  speechSession.closeInput?.();
  if (!speechSession.proc) {
    speechSession.cleanup();
    return;
  }
  try {
    speechSession.stop();
  } catch {}
}

export function finishSpeech(owner) {
  if (!ownedBy(owner)) return;
  try {
    if (child.finishInput) child.finishInput();
    else child.finish();
  } catch {}
}
