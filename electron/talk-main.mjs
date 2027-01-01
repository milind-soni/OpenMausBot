import { remoteTalk, talkTarget } from "./remote-talk.mjs";
import { createPointConsent } from "./room-speech-consent.mjs";
import { installRoomSpeech } from "./room-speech-main.mjs";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import nativeText from "./native-text.cjs";
import { developmentPointerHelper } from "./build-pointer-helper.mjs";
import { createLocalVoice } from "./local-voice.mjs";
import { createMacPermissionPrompts } from "./mac-permission-prompts.mjs";
import { createPointerHelper } from "./point-helper.mjs";
import { createPointPlaces } from "./point-places.mjs";
import { createPointAndAsk, pointerHelperPath, pointerSupported, POINT_AND_ASK_UNAVAILABLE } from "./point-main.mjs";
import { fileRecorder } from "./point-voice.mjs";
import { createVoiceModels } from "./voice-models.mjs";
import skins from "./skin-overlay.cjs";
import { createTalkPanel } from "./talk-panel.mjs";
import { createTalkServer } from "./talk-server.mjs";
import { pageOf, placePage, placePageIsLocal, windowOf } from "./place-page.mjs";
import { createTalkSession } from "./talk-session.mjs";
import { createCallPresence, createTalkShortcut, TALK_SHORTCUT_UNAVAILABLE } from "./talk-shortcut.mjs";

export { isTalkPanel } from "./talk-panel.mjs";

let pointMenu = () => null;
/** "Point at something" in the app's menu: what choosing it does while Show and tell runs here, else null. */
export const pointAtMenu = () => pointMenu();

/**
 * The microphone's IPC for this app's pages (dictation, calls, the talk setting), then the talk shortcut once the app
 * is ready. `speech`: speech.mjs's start/stop/finish/busy. `packaged`: asks go to `localRequest`, this computer's own
 * server; in development to `devUrl`, whose Vite /api proxy reaches `pnpm dev:server`. Show and tell starts here too, on
 * the same terms as the talk shortcut: `privacySettings(pane)` opens a System Settings pane, `openExternal(url)` a web
 * link in the person's browser, `systemPreferences` is Electron's.
 */
export function installTalk({ MessageChannelMain, dialog, ipcMain, localOnly, localOrHome, BrowserWindow, appleSpeech, windowsSpeech = false, speech, roomSpeech, language = () => "", packaged, devUrl, nativeImage, iconPath, openLink, reveal, log, fetch = globalThis.fetch, t = nativeText.englishText.t,
  privacySettings = () => false, openExternal = () => {}, systemPreferences = null, platform = process.platform, systemVersion = () => process.getSystemVersion?.() ?? "", resourcesPath = process.resourcesPath, pointerHelper = null, userData = null }) {
  const room = appleSpeech && platform === "darwin" && roomSpeech ? installRoomSpeech({ ...roomSpeech, ipcMain, speech, nativeImage, t }) : null;
  const callPresence = createCallPresence();
  let point = null, voice = null;
  // The page's microphone listens through the Mac's or Windows' own speech helper; the talk shortcut stays Mac only.
  const nativeSpeech = appleSpeech || windowsSpeech;
  let checkDestination = () => {};
  let shortcut = null, session = null, panel = null, theme = null;

  // Shortcuts have no requesting window. Keep the local page's current choice even while hidden.
  let shortcutInput = "";
  const cloudInputs = new WeakMap();
  const withInput = (options, id, page) => {
    if (id === "") return options;
    const frame = page?.mainFrame;
    return { ...options, input: (send, lost) => {
      if (!id || !frame || page.isDestroyed() || page.mainFrame !== frame) throw new Error("Microphone page unavailable");
      const { port1, port2 } = new MessageChannelMain();
      const close = () => {
        port1.removeListener("close", lost);
        port1.postMessage("stop");
        port1.close();
      };
      let flushed;
      close.flush = done => {
        flushed = done;
        port1.postMessage("flush");
      };
      close.flow = command => port1.postMessage(command);
      port1.on("close", lost);
      port1.on("message", ({ data }) => {
        if (data === "flushed" && flushed) return flushed();
        if (data === "microphone-denied") return lost(data);
        if (!(data instanceof ArrayBuffer) || !data.byteLength || data.byteLength > 4096 || data.byteLength % 2) return lost();
        send(Buffer.from(data));
      });
      port1.start();
      try {
        page.postMessage("speech:capture", id, [port2]);
      } catch (error) {
        close();
        throw error;
      }
      return close;
    } };
  };

  ipcMain.handle("speech:start", localOnly("speech:start", (event, options) => {
    const win = windowOf(event.sender);
    if (!win) return;
    if (!nativeSpeech) {
      pageOf(win).send("speech:end", { code: 2, reason: "unsupported-platform" });
      return;
    }
    // The app's language setting picks what Windows listens for; a page never names it.
    const { language: _page, microphoneId, input: _input, ...rest } = options ?? {};
    const asked = withInput(rest, microphoneId ?? "", event.sender);
    const chosen = language();
    const request = chosen ? { ...asked, language: chosen } : asked;
    return voice ? voice.start(win, request, callPresence.has(event.sender)) : speech.start(win, request);
  }));
  ipcMain.handle("speech:stop", localOnly("speech:stop", (event) => {
    if (nativeSpeech) (voice ?? speech).stop(windowOf(event.sender));
  }));
  ipcMain.handle("speech:finish", localOnly("speech:finish", (event) => {
    if (nativeSpeech) (voice ?? speech).finish(windowOf(event.sender));
  }));
  ipcMain.handle("speech:turn", localOnly("speech:turn", (event, turn) =>
    appleSpeech ? (voice ?? speech).turn(windowOf(event.sender), turn) : false));
  ipcMain.handle("talk-shortcut:state", localOnly("talk-shortcut:state", () => shortcut?.state() ?? TALK_SHORTCUT_UNAVAILABLE));
  ipcMain.handle("talk-shortcut:set", localOnly("talk-shortcut:set", (_event, change) => shortcut?.set({
    enabled: typeof change?.enabled === "boolean" ? change.enabled : undefined,
    key: typeof change?.key === "string" ? change.key : undefined,
  }) ?? TALK_SHORTCUT_UNAVAILABLE));
  const pointOnly = (channel, handler) => {
    const local = localOnly(channel, handler);
    return (event, ...args) => {
      if (point?.allows(event) || point?.allowsPicker(event)) return handler(event, ...args);
      if (point && !point.local()) return POINT_AND_ASK_UNAVAILABLE;
      return local(event, ...args);
    };
  };
  ipcMain.on?.("point-and-ask:picker", event => { event.returnValue = point?.allowsPicker(event) === true; });
  ipcMain.on?.("point-and-ask:cloud", event => { event.returnValue = point?.allows(event) === true; });
  ipcMain.handle("speech:input", pointOnly("speech:input", (event, id) => {
    if (typeof id !== "string" || point?.allowsPicker(event)) return;
    if (point?.allows(event)) cloudInputs.set(event.senderFrame, id);
    else shortcutInput = id;
  }));
  ipcMain.handle("point-and-ask:state", pointOnly("point-and-ask:state", () => point?.state() ?? POINT_AND_ASK_UNAVAILABLE));
  ipcMain.handle("point-and-ask:set", pointOnly("point-and-ask:set", (_event, change) => point?.set(change?.enabled, change?.pointScope) ?? POINT_AND_ASK_UNAVAILABLE));
  ipcMain.handle("local-voice", localOnly("local-voice", (_event, ask) => voice?.act(String(ask?.action ?? ""), typeof ask?.id === "string" ? ask.id : null) ?? null));
  ipcMain.handle("call:active", localOrHome("call:active", (event, active) => {
    callPresence.set(event.sender, active === true);
  }));

  // Electron: a throw inside a globalShortcut or webContents event callback reaches no caller.
  const logged = (what, run) => () => {
    try { run(); } catch (error) { log(`talk ${what} failed: ${error?.message ?? error}`); }
  };

  return {
    /** `remote()`: this desktop is a remote client of another computer. `away()`: this computer's bots moved to My Cloud,
     * so its own copy is frozen, and no profile of its own is on screen. `starting()`: this computer's server is on its
     * way up. `dataDir()`: the data folder this process runs. `origin()`: where the app's own page loads from.
     * `menuChanged()`: the app's menu is built again, as "Point at something" comes and goes. */
    start({ pointPlace = () => ({}), cloudFetch, cookies, unavailable, globalShortcut, screen, prefs, remote, away, starting, localRequest, dataDir, origin = () => new URL(devUrl).origin, menuChanged = () => {} }) {
      const macPermissionPrompts = userData ? createMacPermissionPrompts({ file: path.join(userData, "mac-permission-prompts.json") }) : null;
      const request = (route, init) => (packaged ? localRequest(route, init) : fetch(new URL(route, devUrl), init));
      const helperPath = pointerHelper ?? pointerHelperPath({ packaged, resourcesPath, build: developmentPointerHelper });
      // Development only, with holds simulated: recordings are copies of an audio file and the mic is never opened.
      const mic = !packaged && process.env.OMB_POINT_SIMULATED === "1" && process.env.OMB_POINT_VOICE_FILE ? fileRecorder(process.env.OMB_POINT_VOICE_FILE, speech) : speech;
      const shortcutMic = (recorder, cloudPage = null) => {
        const chosen = () => cloudPage ? cloudInputs.get(cloudPage.mainFrame) ?? "" : shortcutInput;
        return {
          ...recorder,
          micStatus: () => {
            if (chosen() === "") return recorder.micStatus?.();
            const status = systemPreferences?.getMediaAccessStatus("microphone");
            return status === "granted" ? "authorized" : status;
          },
          start: (owner, options) => {
            const page = cloudPage ?? (placePageIsLocal() ? placePage() : null);
            recorder.start(owner, withInput(options, chosen(), page));
          },
        };
      };
      if (platform === "darwin" && userData) {
        const canLoad = pointerSupported(systemVersion());
        const voiceHelper = createPointerHelper({ spawn, binary: helperPath, args: ["--voice-only"], log,
          onEvent: (event) => voice?.event(event), onStart: () => voice?.helperStarted(), onStop: () => voice?.helperStopped() });
        voice = createLocalVoice({ missingModel: () => dialog.showErrorBox(t("settings.voice.models"), t("native.voice.missing")),
          models: createVoiceModels({ dir: path.join(userData, "models"), log }), helper: voiceHelper, speech: mic, log, tmpdir: os.tmpdir(), voiceInUse: () => callPresence.active(),
          supported: () => canLoad && os.cpus()[0]?.model?.startsWith("Apple") === true, here: () => !remote() && !away() });
      }
      if (platform === "darwin" && pointerSupported(systemVersion())) {
        try {
          point = createPointPlaces({ here: pointPlace, remote, away, origin, request, cloudFetch, cookies, unavailable, openLink, reveal, changed: logged("menu", menuChanged),
            pickerOptions: () => ({ parent: roomSpeech.parent(), dialog, t, title: t("point.thread.title") }),
            make: destination => {
              const target = destination.pairedTarget;
              const remembered = target && new Set();
              const gate = target && createPointConsent({ paired: target.paired, parent: roomSpeech.parent(), dialog, t, remember: remembered });
              const paired = destination.paired ?? (gate && { scope: target.paired.pointScope, stop: gate.stop, send: draft => gate.send(target.page, draft) });
              return createPointAndAsk({ BrowserWindow, screen, ...destination, paired, t, log, packaged, helperPath,
                isTrusted: () => systemPreferences?.isTrustedAccessibilityClient(false) === true,
                openAccessibility: () => privacySettings("accessibility"), openScreenRecording: () => privacySettings("screen"), openExternal,
                localVoice: voice && shortcutMic(voice, destination.cloudPage), speech: shortcutMic(mic, destination.cloudPage), voiceInUse: () => callPresence.active(), changed: logged("menu", menuChanged),
                permissionPromptsDisabled: () => macPermissionPrompts?.disabled() === true });
            },
          });
          pointMenu = () => point?.menuAction() ?? null;
          void point.sync();
        } catch (error) {
          point = null;
          log(`point and ask unavailable: ${error?.message ?? error}`);
        }
      }
      try {
        let destination;
        const read = () => talkTarget(pointPlace(), remote());
        const panelText = key => t(destination?.frame && key === "native.talk.releaseToSend" ? "native.quickAsk.release"
          : destination?.frame && key === "native.talk.sending" ? "native.quickAsk.review" : key);
        panel = createTalkPanel({ t: panelText, BrowserWindow, screen, nativeImage, iconPath, theme, onOpen: logged("open", () => session.open()), onDismiss: logged("dismiss", () => session.dismiss()) });
        const here = () => !remote() && !away() && !pointPlace().active && roomSpeech?.placeTurn?.() !== null;
        const localKey = () => (packaged ? dataDir() : devUrl) ?? "local";
        checkDestination = (force = false) => {
          if (!destination || (!force && (destination.valid ? destination.valid() : here() && destination.key === localKey()))) return;
          const previous = destination;
          destination = null;
          previous.abort.abort();
          session.dismiss();
        };
        function localServer() {
          const key = localKey(), abort = new AbortController();
          const check = (signal = abort.signal) => {
            signal.throwIfAborted();
            if (!here() || localKey() !== key) throw new Error("Place changed");
          };
          const server = createTalkServer({
            checkDestination: check,
            prefs, starting, serverKey: () => key,
            async request(route, init = {}) {
              const signal = init.signal ? AbortSignal.any([abort.signal, init.signal]) : abort.signal;
              check(signal);
              const response = await request(route, { ...init, signal });
              check(signal);
              return response;
            },
          });
          return { key, abort, server };
        }
        session = createTalkSession({
          // The installed local model hears the talk shortcut too, through the same Speech helper's mic.
          speech: shortcutMic(voice ?? speech),
          server: {
            prepare: () => destination.server.prepare(),
            ask: options => destination.server.ask(options),
          },
          panel,
          voiceInUse: () => speech.busy() || callPresence.active(),
          release: () => shortcut.releaseModifiers(),
          openChat: chat => {
            if (!chat || !destination) return reveal();
            const link = `openmausbot://thread/${encodeURIComponent(chat.threadId)}?bot=${encodeURIComponent(chat.botId)}`;
            if (!destination.frame) return openLink(link);
            if (destination.valid()) destination.frame.send("chat:open", link);
            reveal();
          },
        });
        shortcut = createTalkShortcut({ globalShortcut, prefs, available: () => appleSpeech && ((!remote() && !away()) || Boolean(read())), onPress: logged("press", () => {
          checkDestination();
          if (session.busy()) return;
          if (here()) destination ??= localServer();
          else {
            const target = read();
            if (!target || !roomSpeech) return unavailable?.();
            destination ??= remoteTalk({ target, read, prefs, enrolledMac: roomSpeech.enrolledMac, parent: roomSpeech.parent(), dialog, t, changed: () => checkDestination() });
          }
          point?.cancel();
          if (destination) session.press();
        }) });
      } catch (error) {
        session = null;
        log(`talk shortcut unavailable: ${error?.message ?? error}`);
      }
    },
    placeChanged: logged("place change", () => { checkDestination(); shortcut?.refresh(); void point?.sync(); }),
    navigating: logged("navigation", () => { checkDestination(); point?.navigating(); }),
    /** Home changed (My Cloud, or this computer again): the key is let go or taken again to match. */
    homeChanged: logged("home change", () => { checkDestination(); shortcut?.refresh(); point?.refresh(); }),
    syncPermissionPrompts: () => point?.syncPermissionPrompts?.(),
    /** A page painted the app's skin (its id, resolved from the Theme setting): the box takes its light or dark. */
    skin(id) {
      if (!skins.isKnownSkin(id)) return;
      theme = skins.skinIsLight(id) ? "light" : "dark";
      logged("skin", () => panel?.setTheme(theme))();
    },
    /** Listening, or an ask on its way that has not been answered yet. */
    busy: () => session?.busy() ?? false,
    relabel: () => panel?.relabel(),
    stopRoomSpeech: () => { room?.stop(); checkDestination(true); },
    close() {
      logged("close", () => room?.stop())();
      logged("close", () => checkDestination(true))();
      logged("close", () => session?.close())();
      logged("close", () => shortcut?.close())();
      logged("close", () => point?.close())();
      logged("close", () => voice?.close())();
    },
  };
}
