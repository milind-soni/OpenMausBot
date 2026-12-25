import { readOwnCloudApproval } from "./own-cloud-speech.mjs";
import { approveSpeech } from "./speech-approval.mjs";
import { signInChanged, snapshotSignIns } from "./place-sign-in.mjs";
import { confirmRoomSpeech } from "./room-speech-consent.mjs";
import { createRoomSpeechSession } from "./room-speech-session.mjs";

async function watchSignIn(record, origin) {
  const { cookies } = record.page.session;
  let sessions;
  function changed(_event, cookie, cause, removed) {
    if (!signInChanged(origin, sessions, cookie, cause, removed)) return;
    record.session.stop("signed-out");
    record.revoked = true;
  }
  cookies.on("changed", changed);
  record.unwatch = () => cookies.off("changed", changed);
  sessions = snapshotSignIns(await cookies.get({ url: origin }));
  return sessions.size > 0 && !record.revoked;
}

/** A room can request a native confirmation. Only main knows the authenticated origin and receives helper output. */
export function installRoomSpeech({ ipcMain, speech, enrolledMac, pairing = () => null, selectedOrigin, ownCloudPage, placeTurn, parent, dialog, Tray, Menu, nativeImage, t }) {
  let current;
  function stop() {
    const previous = current;
    current = undefined;
    previous?.unwatch?.();
    previous?.session.stop();
  }
  ipcMain.on("room-speech:available", event => {
    const paired = pairing(event);
    event.returnValue = paired ? typeof paired.approveSpeech === "function" : Boolean(selectedOrigin(event)?.startsWith("https://"));
  });
  ipcMain.handle("room-speech:call", async (event, action, key, roomId, threadId, endpointMs, meetingId) => {
    const paired = pairing(event);
    const origin = paired?.origin ?? selectedOrigin(event);
    const page = event.sender;
    const source = { sender: page, senderFrame: event.senderFrame };
    if (!origin || (!paired && !origin.startsWith("https://")) || typeof key !== "string" || !/^[\w-]{16,80}$/.test(key)) return false;
    if (action !== "begin" && action !== "direct") {
      if (!current || current.page !== page || key !== current.key) return false;
      if (action === "stop") {
        stop();
        return true;
      }
      if (action === "pause") return current.session.pause();
      return action === "listen" && current.session.listen(endpointMs);
    }
    if (paired && typeof paired.approveSpeech !== "function") return false;
    const turn = placeTurn();
    const win = parent();
    if (!win?.isFocused() || !page.isFocused() || turn == null || typeof threadId !== "string" || !threadId) return false;
    stop();
    const record = { key, page };
    const selected = () => current === record && !page.isDestroyed() && parent() === win &&
      !win.isDestroyed() && placeTurn() === turn && pairing(source) === paired && (Boolean(paired) || selectedOrigin(source) === origin);
    const session = createRoomSpeechSession({
      page, selected, speech, paired,
      approve: paired ? call => paired.approveSpeech?.(call) : enrolledMac ? async (call, fetch) => {
        // Security: only a Cloud of the account signed in to this app may say its owner needs no approved Mac. Any other
        // server could say it too, so it is never asked.
        const ownPage = ownCloudPage(source);
        let ownCloud = null;
        try {
          if (ownPage) ownCloud = await readOwnCloudApproval(origin, call, fetch);
        } catch {
          session.stop("connection");
          return null;
        }
        if (ownCloud === "none") return true;
        if (ownCloud === "old") {
          // A page from that Cloud has no words for this, so the app says it.
          session.stop("told");
          void dialog.showMessageBox(win, { type: "info", message: t("native.roomSpeech.oldCloud"), detail: t("native.roomSpeech.oldCloudDetail"), buttons: [t("native.common.ok")] }).catch(() => {});
          return null;
        }
        return approveSpeech(await enrolledMac(origin, call, fetch), call, fetch);
      } : undefined,
      fetch: (url, init) => {
        if (!selected() || new URL(url).origin !== origin) throw new Error("Place changed");
        if (paired) return paired.fetch(url, init);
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
      notify: (status, reason) => {
        if (status === "ended") record.unwatch?.();
        // The page still owns this key after a place change: "ended" alone frees its call controls.
        if (selected() || (status === "ended" && !page.isDestroyed())) page.send("room-speech:status", key, status, ...(reason ? [reason] : []));
        if (status === "ended" && current === record) current = undefined;
      },
    });
    record.session = session;
    current = record;
    let accepted = false;
    try {
      if (!paired && !await watchSignIn(record, origin)) return false;
      if (!selected()) return false;
      accepted = await session.begin(roomId, threadId, action === "direct" ? key : undefined, meetingId) && selected();
      return accepted;
    } catch {
      return false;
    } finally {
      if (!accepted && current === record) stop();
    }
  });
  return { stop };
}
