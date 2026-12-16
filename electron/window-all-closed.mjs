// The splash can be destroyed mid-boot: during startup an empty window set means boot is still working, not quit.
// `stayOpen()`: the app started at login out of sight, so it runs with no window until the person opens one.
// `reopen()`: during startup, with no window, what brings one back when nothing else would show the app for a long while
// (a start installing a restored backup); true when it did.
export function createAllWindowsClosedQuit({ app, platform = process.platform, allWindows, stayOpen = () => false, reopen = () => false }) {
  let startupSettled = false;
  const maybeQuit = () => {
    if (platform === "darwin" || stayOpen()) return;
    if (allWindows().length > 0) return;
    if (!startupSettled) { reopen(); return; }
    app.quit();
  };
  app.on("window-all-closed", maybeQuit);
  return {
    // window-all-closed does not repeat for an already-empty set, so the drained check runs here too.
    settleStartup: () => {
      startupSettled = true;
      maybeQuit();
    },
    /** What kept the app open with no window may have ended: quit now if nothing else does. */
    check: maybeQuit,
  };
}
