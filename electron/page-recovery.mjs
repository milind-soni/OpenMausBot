// Brings a page back after its renderer process went away (a crash, the system ending it for memory).

/** A page that goes away this many times without lasting HEALTHY_MS in between is not loaded again by itself. */
export const PAGE_RELOADS = 3;
export const HEALTHY_MS = 60_000;

/**
 * `reload()` loads `contents` again. `gaveUp(again)` is told once the reloads are used up; `again()` starts over.
 * `stopping()`: the app is quitting, when pages go away on their own.
 */
export function recoverPage(contents, { reload, gaveUp, stopping = () => false, now = Date.now }) {
  let reloads = 0, reloadedAt = -Infinity;
  const again = () => {
    reloads += 1;
    reloadedAt = now();
    reload(reloads);
  };
  contents.on("render-process-gone", (_event, details) => {
    if (details?.reason === "clean-exit" || stopping()) return;
    if (now() - reloadedAt >= HEALTHY_MS) reloads = 0;
    if (reloads < PAGE_RELOADS) again();
    else gaveUp(() => { reloads = 0; again(); });
  });
}

/** The app window's page: loaded again where the person was, and when that doesn't last, a native question, since the
 * page has no way to say anything itself. `record(event)`: main's crash record. */
export function recoverWindowPage(win, page, { dialog, t, quit, stopping, record }) {
  recoverPage(page, {
    stopping,
    reload(attempt) {
      record({ kind: "recovery", attempt });
      const url = page.getURL();
      // Electron 43's reload() can start nothing when the crash cut off a load of another page. It does start a first
      // load again, which has no URL yet.
      if (url) void page.loadURL(url).catch(() => {});
      else page.reload();
    },
    gaveUp(again) {
      record({ kind: "recovery" });
      const ask = async () => {
        const { response } = await dialog.showMessageBox(win, {
          type: "error",
          buttons: [t("native.dialog.pageStopped.reload"), t("native.recovery.quitPlain")],
          defaultId: 0,
          cancelId: 0,
          message: t("native.dialog.pageStopped.title"),
          detail: t("native.dialog.pageStopped.detail"),
        });
        if (win.isDestroyed() || stopping()) return;
        if (response === 1) quit();
        else again();
      };
      if (win.isVisible()) void ask();
      else win.once("show", () => { if (page.isCrashed()) void ask(); });
    },
  });
}
