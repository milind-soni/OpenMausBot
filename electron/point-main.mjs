// Point and ask (Mac, this computer's own server or My Cloud, `features.pointAndAsk` in its config.json): hold ⌃⌥ and the bot's
// pointer shows beside yours, and a trail follows it as it moves; let go and the capture lands as a chip in a small
// input there, to ask about.
import { spawn as spawnProcess } from "node:child_process";
import { createReadStream, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import nativeText from "./native-text.cjs";
import { createPointerHelper } from "./point-helper.mjs";
import { createPointCard } from "./point-panels.mjs";
import { createPointRecording } from "./point-recording.mjs";
import { createPointRoute } from "./point-route.mjs";
import { screenPick } from "./point-protocol.mjs";
import { DEFAULT_VOICE_MODEL } from "./voice-models.mjs";
import { createPointVoice } from "./point-voice.mjs";

export const POINT_PAGE = "/point";
/** While this computer's server is still coming up; after these the flag is read again only on a switch or home change. */
const FLAG_RETRY_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000, 30_000];
const ACCESS_WATCH_MS = 2_000;
const ACCESS_WATCH_FOR_MS = 3 * 60_000;
/** A picture bigger than this is not one the helper made. */
const PICTURE_MAX_BYTES = 8 * 1024 * 1024;
const ID = /^[\w-]{1,128}$/;
const HEX = /^#[0-9a-f]{6}$/i;

/** Development only, from the environment: `simulated` takes holds from `dev-hold` commands instead of the keys (so a
 * check never fires on the real ⌃⌥). */
export function pointerDevArgs(env, packaged) {
  if (packaged) return [];
  return env.OMB_POINT_SIMULATED === "1" ? ["--dev-simulated"] : [];
}

/** The picture the helper wrote, read once and removed: only a file directly inside `dir` is taken. */
export function takePicture(file, dir, { read = readFileSync, real = realpathSync, remove = unlinkSync } = {}) {
  try {
    const found = real(file);
    if (path.dirname(found) !== real(dir) || !/^screen-\d+-\d+\.jpg$/.test(path.basename(found))) return null;
    const bytes = read(found);
    remove(found);
    return bytes.length > 0 && bytes.length <= PICTURE_MAX_BYTES ? bytes : null;
  } catch {
    return null;
  }
}

const PICTURE_FOLDER = /^omb-point-(\d+)-/;

/** Whether a process is running (one this user may not signal is). */
function running(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/** Picture folders an earlier run left behind (it crashed or was killed before it could remove its own): each is named
 * for the app process that made it, and only those whose process is gone are removed. */
export function sweepPictureFolders(tmpdir, { alive = running, list = readdirSync, remove = rmSync, own = process.pid } = {}) {
  let names = [];
  try { names = list(tmpdir); } catch { return; }
  for (const name of names) {
    const pid = Number(PICTURE_FOLDER.exec(name)?.[1]);
    if (pid && pid !== own && !alive(pid)) {
      try { remove(path.join(tmpdir, name), { recursive: true, force: true }); } catch {}
    }
  }
}

export const POINT_AND_ASK_UNAVAILABLE = Object.freeze({ available: false, enabled: false, accessibility: false });

/** The helper is built for macOS 14 and later. `version`: Electron's process.getSystemVersion(), such as "14.6.1". */
export function pointerSupported(version) {
  return Number.parseInt(String(version ?? "").split(".")[0], 10) >= 14;
}

/** Where the helper is: inside the app when packaged; in development, built from native/pointer when missing or older
 * than its sources. */
export function pointerHelperPath({ packaged, resourcesPath, build }) {
  if (packaged) {
    return () => {
      const binary = path.join(resourcesPath ?? "", "OpenMausBot Pointer.app", "Contents", "MacOS", "pointer-helper");
      return resourcesPath && existsSync(binary) ? binary : null;
    };
  }
  let built = null;
  return () => (built ??= build().catch(error => { built = null; throw error; }));
}

/**
 * `available()`: the chosen destination is still active. `request(route, init)`: that server, as its owner.
 * `origin()`: the origin the app's own page loads from. `isTrusted()`: whether macOS lets this app use Accessibility.
 * `openAccessibility()` and `openScreenRecording()`: their panes in System Settings. `openExternal(url)`: a web link from a
 * reply, in the person's browser.
 */
export function createPointAndAsk({ BrowserWindow, screen, request, origin, available, cloudPage = null, paired = null, helperPath, isTrusted, openAccessibility, openScreenRecording = () => false, openExternal = () => {}, openLink = () => {}, spawn = spawnProcess, ownerPid = process.pid,
  t = nativeText.englishText.t, log = () => {}, setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now, env = process.env, packaged = true, tmpdir = os.tmpdir(), localVoice = null, speech = null, voiceInUse = () => false, changed = () => {}, permissionPromptsDisabled = () => false }) {
  let flag = false, known = false, runs = false, accessibility = false, screenRecording = false, askedScreen = false, sentAsked = null, flagTimer = null, flagTries = 0, accessWatch = null, closed = false;
  let look = { accent: "#1084fe", dark: false, bot: "" }, pictures = null, swept = false, captures = 0, cardWindow = null;
  function sendAccess(asked = askedScreen || permissionPromptsDisabled()) {
    sentAsked = asked;
    card.send("point-card:access", { screenRecording, asked });
  }
  /** This side's own number for each capture: the helper counts again from 1 each time it starts. */
  const numbers = new Map();
  const devArgs = pointerDevArgs(env, packaged);

  /** A folder only this user reads, made when the helper first starts and removed when Show and tell stops. */
  const pictureDir = () => {
    if (!swept) { swept = true; sweepPictureFolders(tmpdir, { own: ownerPid }); }
    return (pictures ??= mkdtempSync(path.join(tmpdir, `omb-point-${ownerPid}-`)));
  };
  const dropPictures = () => {
    if (pictures) rmSync(pictures, { recursive: true, force: true });
    pictures = null;
  };

  const active = () => !closed && available();
  const card = createPointCard({
    cloud: cloudPage !== null || !!paired, paired, active,
    BrowserWindow, screen, url: () => `${origin()}${POINT_PAGE}`, onClose: () => { helper.send("clear"); stopCardMic(); }, takesFocus: !devArgs.includes("--dev-simulated"), log, openExternal, setTimer, clearTimer, now,
    onWindow: id => { cardWindow = id; helper.send("exclude", { windows: [id] }); },
    onMessage: (channel, value) => {
      if (channel === "point-card:look") {
        look = {
          accent: typeof value?.accent === "string" && HEX.test(value.accent) ? value.accent : look.accent,
          dark: value?.dark === true,
          bot: typeof value?.bot === "string" ? value.bot.slice(0, 40) : look.bot,
        };
        helper.send("look", look);
      } else if (channel === "point-card:allow-screen") {
        if (permissionPromptsDisabled()) return;
        askedScreen = true;
        helper.send("ask-screen-access");
      } else if (channel === "point-card:voice-cancel") {
        void localVoice?.act("cancel", DEFAULT_VOICE_MODEL);
      } else if (channel === "point-card:dictate") {
        const win = card.window();
        if (win && localVoice && value === true) localVoice.start(win, {});
        else if (win && localVoice) localVoice.finish(win);
      } else if (channel === "point-card:open-in-app") {
        if (ID.test(value?.botId ?? "") && ID.test(value?.threadId ?? "")) openLink(`openmausbot://thread/${encodeURIComponent(value.threadId)}?bot=${encodeURIComponent(value.botId)}`);
      }
    },
  });
  const route = createPointRoute({
    BrowserWindow, origin, active, cloudPage, paired: !!paired, setTimer, clearTimer, log, cardOpen: () => card.isOpen(), onMain: () => helper.send("clear"),
    toCard: { capture: (event, view, kind) => card.add(event, view, kind), picture: view => card.send("point-card:picture", view), words: view => card.send("point-card:words", view) },
  });
  const voice = localVoice && speech
    ? createPointVoice({ voice: localVoice, speech, voiceInUse, setTimer, clearTimer, onWords: (id, said) => route.words({ id, said }),
      // The refused mic is said once, so it waits until the input is seen with it.
      onError: reason => (reason === "permission" ? card.sendUntilSeen : card.send)("point-card:voice-error", { reason }),
      onPreparing: (percent, megabytes) => card.send("point-card:voice-ready", percent === null ? { percent } : { percent, megabytes }) })
    : null;
  const recording = createPointRecording({
    helper: { send: (type, fields) => helper.send(type, fields) }, speech, voice: localVoice, voiceInUse, tmpdir, ownerPid, log, setTimer, clearTimer,
    stop: () => t("native.point.stopRecording"),
    // Asked as a picture's Allow asks: macOS's own dialog once, then its pane; a grant starts a fresh helper.
    noScreenAccess: () => {
      if (permissionPromptsDisabled()) return;
      askedScreen = true;
      helper.send("ask-screen-access");
    },
    deliver: (made) => {
      if (!active()) return;
      const id = ++captures;
      const at = screen.getCursorScreenPoint?.() ?? { x: 0, y: 0 };
      route.capture({ point: at }, { ...made, id }, "recording");
    },
  });
  /** The input's own mic stops with the input. */
  function stopCardMic() {
    const win = card.window();
    if (win && localVoice) localVoice.stop(win);
  }
  const helper = createPointerHelper({
    spawn, binary: helperPath, ownerPid, log, args: devArgs,
    onStart: () => {
      helper.send("strings", { needsAccess: t("native.point.needsAccess"), allow: t("native.point.allow") });
      helper.send("look", look);
      numbers.clear();
      if (cardWindow) helper.send("exclude", { windows: [cardWindow] });
      try {
        helper.send("pictures", { directory: pictureDir() });
      } catch (error) {
        log(`point pictures have no folder: ${error?.message ?? error}`);
      }
      card.prepare();
      // A helper that started again forgets the hold it had: a recording for it is dropped.
      voice?.cancelled();
      recording.reset();
    },
    onEvent: event => {
      if (!active()) return;
      if (voice?.event(event) || recording.event(event)) return;
      switch (event.type) {
        case "ready":
          accessibility = event.accessibility;
          screenRecording = event.screenRecording;
          sendAccess();
          break;
        case "access":
          accessibility = event.accessibility;
          if (event.accessibility) helper.restart();
          break;
        case "screen-access":
          screenRecording = event.screenRecording;
          sendAccess(true);
          // macOS asks only once: after a no, its pane in System Settings is the only way to grant it.
          if (!screenRecording && !permissionPromptsDisabled()) openScreenRecording();
          // A running helper may not see a new grant: a fresh one does.
          if (screenRecording) helper.restart();
          break;
        case "capture": {
          if (sentAsked !== null && (askedScreen || permissionPromptsDisabled()) !== sentAsked) sendAccess();
          const id = ++captures;
          numbers.set(event.id, id);
          voice?.captured(event, id);
          route.capture(event, { id, pick: screenPick(event), app: event.app?.name ?? null, icon: event.icon ?? null });
          break;
        }
        case "picture": {
          const id = numbers.get(event.id);
          numbers.delete(event.id);
          const bytes = event.file && pictures ? takePicture(event.file, pictures) : null;
          if (id === undefined) break;
          route.picture(bytes ? { id, bytes, width: event.width, height: event.height } : { id, error: event.error ?? "failed", asked: askedScreen || permissionPromptsDisabled() });
          break;
        }
        case "escape":
          card.close();
          break;
        case "cancel":
          voice?.cancelled();
          break;
        case "triple-tap":
          recording.toggle();
          break;
        case "allow":
          if (permissionPromptsDisabled()) break;
          openAccessibility();
          watchAccess();
          break;
        case "log":
          log(`pointer helper: ${event.message}`);
          break;
      }
    },
  });

  /** After Allow: once macOS says yes, a new helper starts under the grant. */
  function watchAccess() {
    if (accessWatch) return;
    const until = now() + ACCESS_WATCH_FOR_MS;
    const look = () => {
      accessWatch = null;
      if (closed) return;
      if (isTrusted()) { accessibility = true; helper.restart(); return; }
      if (now() < until) accessWatch = setTimer(look, ACCESS_WATCH_MS);
    };
    accessWatch = setTimer(look, ACCESS_WATCH_MS);
  }

  function apply() {
    const on = !closed && known && flag && available() && !(permissionPromptsDisabled() && !isTrusted());
    // The app's menu offers "Point at something" only while Show and tell runs.
    if (on !== runs) { runs = on; changed(); }
    if (on) {
      helper.start();
    } else {
      recording.close();
      card.close();
      helper.stop();
      route.clear();
      dropPictures();
    }
  }

  async function readFlag() {
    flagTimer = null;
    if (closed) return;
    if (!available()) { apply(); return; }
    let answered = false;
    try {
      const response = await request("/api/config", { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5_000) });
      const config = response.ok ? await response.json() : null;
      if (config && typeof config === "object") {
        flag = config.features?.pointAndAsk === true;
        known = answered = true;
      }
    } catch {}
    if (closed) return;
    apply();
    if (!answered && available() && flagTries < FLAG_RETRY_MS.length) flagTimer = setTimer(() => void readFlag(), FLAG_RETRY_MS[flagTries++]);
  }

  function reread() {
    if (flagTimer) clearTimer(flagTimer);
    flagTimer = null;
    flagTries = 0;
    void readFlag();
  }

  // Development only: with holds simulated, each line of the file (a FIFO) at OMB_POINT_DEV_INPUT is one dev-hold,
  // `{"record":true}` in place of a triple tap, or `{"area":{x,y,width,height}}` for a box dragged with the area keys.
  if (devArgs.includes("--dev-simulated") && env.OMB_POINT_DEV_INPUT) {
    const input = createReadStream(env.OMB_POINT_DEV_INPUT, { encoding: "utf8" });
    input.on("error", error => log(`point dev input: ${error?.message ?? error}`));
    createInterface({ input }).on("line", text => {
      try {
        const { phase, x, y, record, area } = JSON.parse(text);
        if (record === true) recording.toggle();
        else if (area) helper.send("dev-area", area);
        else helper.send("dev-hold", { phase, x, y });
      } catch {}
    });
  }

  return {
    start(initial) {
      if (paired) { known = true; return; }
      if (!cloudPage || typeof initial !== "boolean") return reread();
      flag = initial;
      known = true;
      apply();
    },
    /** For Settings: the switch, where this computer can show it. */
    state: () => (available() ? { available: true, enabled: known && flag, accessibility: accessibility || isTrusted() } : POINT_AND_ASK_UNAVAILABLE),
    async set(enabled) {
      if (!available() || typeof enabled !== "boolean") return this.state();
      if (paired) {
        flag = enabled;
        known = true;
        apply();
        return this.state();
      }
      const response = await request("/api/config", {
        method: "PATCH",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ features: { pointAndAsk: enabled } }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!active()) return POINT_AND_ASK_UNAVAILABLE;
      if (!response.ok) throw new Error("The server did not save the switch");
      flag = enabled;
      known = true;
      apply();
      return this.state();
    },
    /** Re-read the local flag when this Mac becomes home again. */
    refresh: reread,
    /** Sync helper lifecycle and popup Screen Recording prompt visibility after the macOS opt-out changes. */
    syncPermissionPrompts() {
      apply();
      if (runs && sentAsked !== null && (askedScreen || permissionPromptsDisabled()) !== sentAsked) sendAccess();
    },
    /** Another shortcut took the keys (the talk shortcut): a hold going on ends without opening anything. */
    cancel: () => void helper.send("cancel"),
    /** Whether the app's menu offers "Point at something". */
    running: () => runs,
    /** The app's menu: the crosshair shows without the keys, to click a spot or drag a box. */
    pointAt: () => { if (runs) helper.send("point-at"); },
    close() {
      closed = true;
      if (flagTimer) clearTimer(flagTimer);
      if (accessWatch) clearTimer(accessWatch);
      flagTimer = accessWatch = null;
      voice?.close();
      recording.close();
      helper.stop();
      route.clear();
      card.destroy();
      dropPictures();
    },
  };
}
