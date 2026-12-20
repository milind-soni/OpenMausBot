import { confirmRoomSpeech } from "./room-speech-consent.mjs";
import { createRoomSpeechSession } from "./room-speech-session.mjs";

/** A room can request a native confirmation. Only main knows the authenticated origin and receives helper output. */
export function installRoomSpeech({ ipcMain, speech, selectedOrigin, placeTurn, parent, dialog, Tray, Menu, nativeImage, t }) {
  let current;
  function stop() {
    const previous = current;
    current = undefined;
    previous?.session.stop();
  }
  ipcMain.on("room-speech:available", event => {
    event.returnValue = Boolean(selectedOrigin(event)?.startsWith("https://"));
  });
  ipcMain.handle("room-speech:call", async (event, action, key, roomId, threadId, endpointMs) => {
    const origin = selectedOrigin(event);
    const page = event.sender;
    const source = { sender: page, senderFrame: event.senderFrame };
    if (!origin || !origin.startsWith("https://") || typeof key !== "string" || !/^[\w-]{16,80}$/.test(key)) return false;
    if (action !== "begin" && action !== "direct") {
      if (!current || current.page !== page || key !== current.key) return false;
      if (action === "stop") {
        stop();
        return true;
      }
      if (action === "pause") return current.session.pause();
      return action === "listen" && current.session.listen(endpointMs);
    }
    const turn = placeTurn();
    const win = parent();
    if (!win?.isFocused() || !page.isFocused() || turn == null || typeof threadId !== "string" || !threadId) return false;
    stop();
    const record = { key, page };
    const selected = () => current === record && !page.isDestroyed() && parent() === win &&
      !win.isDestroyed() && placeTurn() === turn && selectedOrigin(source) === origin;
    const session = createRoomSpeechSession({
      page, selected, speech,
      fetch: (url, init) => {
        if (!selected() || new URL(url).origin !== origin) throw new Error("Place changed");
        return page.session.fetch(url, { ...init, headers: { ...init.headers, Origin: origin }, credentials: "include" });
      },
      confirm: (detail, signal) => confirmRoomSpeech(dialog, win, t, detail, signal),
      indicator: ({ server, room }, end) => {
        const tray = new Tray(nativeImage.createEmpty());
        try {
          tray.setTitle("☏ " + room + " · " + server);
          tray.setContextMenu(Menu.buildFromTemplate([{ label: t("native.point.stopRecording"), click: end }]));
          return () => tray.destroy();
        } catch (error) {
          tray.destroy();
          throw error;
        }
      },
      notify: status => {
        if (selected()) page.send("room-speech:status", key, status);
        if (status === "ended" && current === record) current = undefined;
      },
    });
    record.session = session;
    current = record;
    const accepted = await session.begin(roomId, threadId, action === "direct" ? key : undefined);
    if (!accepted && current === record) stop();
    return accepted && selected();
  });
  return { stop };
}
