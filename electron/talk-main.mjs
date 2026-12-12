import path from "node:path";
import nativeText from "./native-text.cjs";
import { developmentPointerHelper } from "./build-pointer-helper.mjs";
import { createPointAndAsk, pointerHelperPath, pointerSupported, POINT_AND_ASK_UNAVAILABLE } from "./point-main.mjs";
import skins from "./skin-overlay.cjs";
import { createTalkPanel } from "./talk-panel.mjs";
import { createTalkServer } from "./talk-server.mjs";
import { createTalkSession } from "./talk-session.mjs";
import { createCallPresence, createTalkShortcut, TALK_SHORTCUT_UNAVAILABLE } from "./talk-shortcut.mjs";

export { isTalkPanel } from "./talk-panel.mjs";

/**
 * The microphone's IPC for this app's pages (dictation, calls, the talk setting), then the talk shortcut once the app
 * is ready. `speech`: speech.mjs's start/stop/finish/busy. `packaged`: asks go to `localRequest`, this computer's own
 * server; in development to `devUrl`, whose Vite /api proxy reaches `pnpm dev:server`. Show and tell starts here too, on
 * the same terms as the talk shortcut: `privacySettings(pane)` opens a System Settings pane, `openExternal(url)` a web
 * link in the person's browser, `systemPreferences` is Electron's.
 */
export function installTalk({ ipcMain, localOnly, localOrHome, BrowserWindow, appleSpeech, windowsSpeech = false, speech, language = () => "", packaged, devUrl, nativeImage, iconPath, openLink, reveal, log, fetch = globalThis.fetch, t = nativeText.englishText.t,
  privacySettings = () => false, openExternal = () => {}, systemPreferences = null, platform = process.platform, systemVersion = () => process.getSystemVersion?.() ?? "", resourcesPath = process.resourcesPath, pointerHelper = null, userData = null }) {
  const callPresence = createCallPresence();
  let point = null;
  // The page's microphone listens through the Mac's or Windows' own speech helper; the talk shortcut stays Mac only.
  const nativeSpeech = appleSpeech || windowsSpeech;
  let shortcut = null, session = null, panel = null, theme = null;

  ipcMain.handle("speech:start", localOnly("speech:start", (event, options) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    if (!nativeSpeech) {
      win.webContents.send("speech:end", { code: 2, reason: "unsupported-platform" });
      return;
    }
    // The app's language setting picks what Windows listens for; a page never names it.
    const { language: _page, ...asked } = options ?? {};
    const chosen = language();
    (point?.voice ?? speech).start(win, chosen ? { ...asked, language: chosen } : asked);
  }));
  ipcMain.handle("speech:stop", localOnly("speech:stop", (event) => {
    if (nativeSpeech) (point?.voice ?? speech).stop(BrowserWindow.fromWebContents(event.sender));
  }));
  ipcMain.handle("speech:finish", localOnly("speech:finish", (event) => {
    if (nativeSpeech) (point?.voice ?? speech).finish(BrowserWindow.fromWebContents(event.sender));
  }));
  ipcMain.handle("talk-shortcut:state", localOnly("talk-shortcut:state", () => shortcut?.state() ?? TALK_SHORTCUT_UNAVAILABLE));
  ipcMain.handle("talk-shortcut:set", localOnly("talk-shortcut:set", (_event, change) => shortcut?.set({
    enabled: typeof change?.enabled === "boolean" ? change.enabled : undefined,
    key: typeof change?.key === "string" ? change.key : undefined,
  }) ?? TALK_SHORTCUT_UNAVAILABLE));
  ipcMain.handle("point-and-ask:state", localOnly("point-and-ask:state", () => point?.state() ?? POINT_AND_ASK_UNAVAILABLE));
  ipcMain.handle("point-and-ask:set", localOnly("point-and-ask:set", (_event, change) => point?.set(change?.enabled) ?? POINT_AND_ASK_UNAVAILABLE));
  ipcMain.handle("point-voice", localOnly("point-voice", (_event, ask) => point?.voice?.act(String(ask?.action ?? ""), typeof ask?.id === "string" ? ask.id : null) ?? null));
  ipcMain.handle("call:active", localOrHome("call:active", (event, active) => {
    callPresence.set(event.sender, active === true);
  }));

  // Electron: a throw inside a globalShortcut or webContents event callback reaches no caller.
  const logged = (what, run) => () => {
    try { run(); } catch (error) { log(`talk ${what} failed: ${error?.message ?? error}`); }
  };

  return {
    /** `remote()`: this desktop is a remote client of another computer. `away()`: this computer's bots moved to My Cloud,
     * so its own copy is frozen. `starting()`: this computer's server is on its way up. `dataDir()`: the data folder
     * this process runs. `origin()`: where the app's own page loads from. */
    start({ globalShortcut, screen, prefs, remote, away, starting, localRequest, dataDir, origin = () => new URL(devUrl).origin }) {
      const request = (route, init) => (packaged ? localRequest(route, init) : fetch(new URL(route, devUrl), init));
      if (platform === "darwin" && pointerSupported(systemVersion())) {
        try {
          point = createPointAndAsk({ BrowserWindow, screen, request, origin, t, log, packaged, openLink,
            available: () => !remote() && !away(),
            helperPath: pointerHelper ?? pointerHelperPath({ packaged, resourcesPath, build: developmentPointerHelper }),
            isTrusted: () => systemPreferences?.isTrustedAccessibilityClient(false) === true,
            openAccessibility: () => privacySettings("accessibility"), openScreenRecording: () => privacySettings("screen"), openExternal,
            modelsDir: userData && path.join(userData, "models"), speech, voiceInUse: () => callPresence.active() });
          point.start();
        } catch (error) {
          point = null;
          log(`point and ask unavailable: ${error?.message ?? error}`);
        }
      }
      try {
        panel = createTalkPanel({ t, BrowserWindow, screen, nativeImage, iconPath, theme, onOpen: logged("open", () => session.open()), onDismiss: logged("dismiss", () => session.dismiss()) });
        session = createTalkSession({
          speech,
          server: createTalkServer({ request, prefs, starting, serverKey: () => (packaged ? dataDir() : devUrl) ?? "local" }),
          panel,
          voiceInUse: () => speech.busy() || callPresence.active(),
          release: () => shortcut.releaseModifiers(),
          openChat: chat => (chat ? openLink(`openmausbot://thread/${encodeURIComponent(chat.threadId)}?bot=${encodeURIComponent(chat.botId)}`) : reveal()),
        });
        shortcut = createTalkShortcut({ globalShortcut, prefs, available: () => appleSpeech && !remote() && !away(), onPress: logged("press", () => { point?.cancel(); session.press(); }) });
      } catch (error) {
        session = null;
        log(`talk shortcut unavailable: ${error?.message ?? error}`);
      }
    },
    /** Home changed (My Cloud, or this computer again): the key is let go or taken again to match. */
    homeChanged: logged("home change", () => { shortcut?.refresh(); point?.refresh(); }),
    /** A page painted the app's skin (its id, resolved from the Theme setting): the box takes its light or dark. */
    skin(id) {
      if (!skins.isKnownSkin(id)) return;
      theme = skins.skinIsLight(id) ? "light" : "dark";
      logged("skin", () => panel?.setTheme(theme))();
    },
    /** Listening, or an ask on its way that has not been answered yet. */
    busy: () => session?.busy() ?? false,
    relabel: () => panel?.relabel(),
    close() {
      logged("close", () => session?.close())();
      logged("close", () => shortcut?.close())();
      logged("close", () => point?.close())();
    },
  };
}
