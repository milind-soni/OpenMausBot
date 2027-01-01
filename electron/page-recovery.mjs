// Brings a page back after its renderer process went away (a crash, the system ending it for memory).

/** A page that goes away this many times without lasting HEALTHY_MS in between is not loaded again at once. */
export const PAGE_RELOADS = 3;
export const HEALTHY_MS = 60_000;
/** A load that brings no page (its server is restarting) is tried again this often, for this long. */
export const LOAD_RETRY_MS = 3_000;
export const LOAD_WAIT_MS = 30_000;

/**
 * `reload(attempt)` loads `contents` again; no `attempt` when it repeats one that brought no page. `gaveUp(again)` is
 * told once a page won't stay or won't load; `again()` starts over. Without `gaveUp`, one more reload follows every
 * HEALTHY_MS. `stopping()`: the app is quitting, when pages go away on their own.
 */
export function recoverPage(contents, { reload, gaveUp = null, stopping = () => false }) {
  let reloads = 0, reloadedAt = -Infinity, timer = null;
  const later = (ms, work) => {
    clearTimeout(timer);
    timer = setTimeout(() => { if (!stopping()) work(); }, ms);
    timer.unref?.();
  };
  const again = () => {
    reloads += 1;
    reloadedAt = Date.now();
    awaitPage();
    reload(reloads);
  };
  const awaitPage = () => later(LOAD_RETRY_MS, () => {
    if (Date.now() - reloadedAt >= LOAD_WAIT_MS) return giveUp();
    awaitPage();
    if (!contents.isLoadingMainFrame()) reload();
  });
  const giveUp = () => {
    clearTimeout(timer);
    if (gaveUp) gaveUp(() => { reloads = 0; again(); });
    else later(HEALTHY_MS, again);
  };
  contents.on("render-process-gone", (_event, details) => {
    if (details?.reason === "clean-exit" || stopping()) return;
    if (Date.now() - reloadedAt >= HEALTHY_MS) reloads = 0;
    if (reloads < PAGE_RELOADS) again();
    else giveUp();
  });
  // Electron 43 reports an error page as did-fail-load, never here.
  contents.on("did-navigate", () => clearTimeout(timer));
  contents.once("destroyed", () => clearTimeout(timer));
}

/** The app's own notes (this computer's server is down, a restore runs) are data: pages. Only the app can bring one here:
 * Chromium and the navigation guard refuse a data: address a page asks for. */
const isNote = (url) => url.startsWith("data:");
/** A window came back on screen. In Electron 43 a full screen one that was minimised on Windows has no `restore`. */
const BACK_EVENTS = ["show", "restore", "focus"];

/** The app window's page: loaded again where the person was, and when that doesn't last, a native question, since the
 * page has no way to say anything itself. `allowed(url)`: the navigation guard's rule, asked here because loadURL() does
 * not pass the guard; `home()`: the start of the place that is open. `record(event)`: main's crash record. */
export function recoverWindowPage(win, page, { allowed, home, dialog, t, quit, stopping, record }) {
  let going = "", asking = false, askWhenBack = null;
  // A blob: address has its page's origin and is gone with that page.
  const mayLoad = (url) => /^https?:/.test(url) && allowed(url);
  // Electron 43 emits this before will-navigate, so also for an address the guard then refuses.
  page.on("did-start-navigation", (_event, url, inPlace, main) => { if (main && !inPlace && mayLoad(url)) going = url; });
  page.on("did-navigate", (_event, url) => { if (mayLoad(url) || isNote(url)) going = url; askWhenBack = null; });
  // A crash that cut off a switch to another place leaves the old address here, while the app has the new place as open.
  const address = () => {
    const url = page.getURL();
    if (mayLoad(url)) return url;
    return mayLoad(going) || isNote(going) ? going : home();
  };
  const ask = async (again) => {
    asking = true;
    const { response } = await dialog.showMessageBox(win, {
      type: "error",
      buttons: [t("native.dialog.pageStopped.reload"), t("native.recovery.quitPlain")],
      defaultId: 0,
      cancelId: 0,
      message: t("native.dialog.pageStopped.title"),
      detail: t("native.dialog.pageStopped.detail"),
    });
    asking = false;
    if (win.isDestroyed() || stopping()) return;
    if (response === 1) quit();
    else again();
  };
  for (const event of BACK_EVENTS) win.on(event, () => {
    // On Linux a load can give a minimised window `focus`.
    if (!askWhenBack || !win.isVisible()) return;
    const due = askWhenBack;
    askWhenBack = null;
    due();
  });
  recoverPage(page, {
    stopping,
    reload(attempt) {
      if (attempt) record({ kind: "recovery", attempt });
      // Not reload(): in Electron 43 it can start nothing when the crash cut off a load of another page.
      void page.loadURL(address()).catch(() => {});
    },
    gaveUp(again) {
      if (asking) return;
      record({ kind: "recovery" });
      if (win.isVisible()) void ask(again);
      else askWhenBack = () => void ask(again);
    },
  });
}
