const { spawn: defaultSpawn } = require("node:child_process");
const {
  DEFAULT_BUTTON_LAYOUT,
  INTERFACE_NS,
  PORTAL_DEST,
  PORTAL_PATH,
  WM_PREFERENCES_NS,
  detectLinuxDesktop,
  readGnomeDesktopSettingsAsync,
} = require("./gnome-button-layout.cjs");
const { FALLBACK_WINDOW_ICONS, loadGnomeWindowIconsAsync } = require("./gnome-symbolic-icons.cjs");

const DEFAULT_DEBOUNCE_MS = 120;
const DEFAULT_THROTTLE_MS = 500;
const MAX_STDOUT_BUFFER_BYTES = 64 * 1024;
const UNSET_THEME = Symbol("unset-icon-theme");
const DEFAULT_SNAPSHOT = Object.freeze({
  layout: DEFAULT_BUTTON_LAYOUT,
  icons: FALLBACK_WINDOW_ICONS,
  iconTheme: null,
});

function isPortalSettingRelevant(line) {
  if (typeof line !== "string" || !line.includes("SettingChanged")) return false;
  return (
    (line.includes(WM_PREFERENCES_NS) && line.includes("button-layout"))
    || (line.includes(INTERFACE_NS) && line.includes("icon-theme"))
  );
}

/** GNOME provider: watches XDG Desktop Portal SettingChanged via `gdbus monitor` with async refresh, in-flight deduplication, icon-theme caching, and SIGTERM cleanup. */
function createGnomeCsdProvider({
  env = process.env,
  spawn = defaultSpawn,
  readSettings = () => readGnomeDesktopSettingsAsync({ platform: "linux", env }),
  loadIcons = (iconTheme) => loadGnomeWindowIconsAsync({ iconTheme, env }),
  onChange = () => {},
  debounceMs = DEFAULT_DEBOUNCE_MS,
  throttleMs = DEFAULT_THROTTLE_MS,
  now = Date.now,
  log = () => {},
}) {
  let snapshot = DEFAULT_SNAPSHOT;
  let fingerprint = JSON.stringify({ layout: snapshot.layout, icons: snapshot.icons });
  let cachedIconTheme = UNSET_THEME;
  let cachedIcons = null;
  let child = null;
  let debounceTimer = null;
  let stdoutBuffer = "";
  let inFlight = null;
  let rerunRequested = false;
  let lastCompletedAt = 0;
  let generation = 0;

  async function readSnapshotAsync() {
    const { buttonLayout, iconTheme } = await readSettings();
    let icons = cachedIcons;
    if (icons === null || iconTheme !== cachedIconTheme) {
      const loaded = await loadIcons(iconTheme);
      icons = loaded.icons;
      cachedIconTheme = iconTheme;
      cachedIcons = icons;
    }
    return { layout: buttonLayout, icons, iconTheme };
  }

  function current() {
    return snapshot;
  }

  function refresh({ force = false } = {}) {
    if (inFlight) {
      if (force) rerunRequested = true;
      return inFlight;
    }
    if (!force && lastCompletedAt > 0 && throttleMs > 0 && now() - lastCompletedAt < throttleMs) {
      return Promise.resolve(false);
    }
    const runGeneration = generation;
    const run = (async () => {
      try {
        const prevFingerprint = fingerprint;
        const next = await readSnapshotAsync();
        if (runGeneration !== generation) return false;
        const nextFingerprint = JSON.stringify({ layout: next.layout, icons: next.icons });
        snapshot = next;
        fingerprint = nextFingerprint;
        lastCompletedAt = now();
        if (nextFingerprint !== prevFingerprint) {
          try {
            onChange(next);
          } catch (error) {
            log(`linux csd monitor notify failed: ${error?.message ?? error}`);
          }
          return true;
        }
        return false;
      } catch (error) {
        log(`linux csd monitor refresh failed: ${error?.message ?? error}`);
        return false;
      } finally {
        if (inFlight === run) inFlight = null;
        if (rerunRequested && runGeneration === generation) {
          rerunRequested = false;
          void refresh({ force: true });
        }
      }
    })();
    inFlight = run;
    return run;
  }

  function scheduleRefresh() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void refresh({ force: true });
    }, debounceMs);
    debounceTimer.unref?.();
  }

  function start() {
    if (child) return;
    void refresh({ force: true });
    try {
      const proc = spawn(
        "gdbus",
        ["monitor", "--session", "--dest", PORTAL_DEST, "--object-path", PORTAL_PATH],
        { stdio: ["ignore", "pipe", "ignore"], env },
      );
      child = proc;
      stdoutBuffer = "";
      proc.stdout?.on("data", (chunk) => {
        stdoutBuffer += String(chunk);
        const lines = stdoutBuffer.split(/\r?\n/);
        stdoutBuffer = lines.pop() ?? "";
        if (stdoutBuffer.length > MAX_STDOUT_BUFFER_BYTES) {
          stdoutBuffer = stdoutBuffer.slice(-MAX_STDOUT_BUFFER_BYTES);
        }
        if (lines.some(isPortalSettingRelevant)) scheduleRefresh();
      });
      proc.on("error", () => {
        if (child === proc) child = null;
      });
      proc.on("exit", () => {
        if (child === proc) child = null;
      });
    } catch {
      child = null;
    }
  }

  function stop() {
    generation += 1;
    rerunRequested = false;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    const proc = child;
    child = null;
    stdoutBuffer = "";
    if (!proc) return;
    try {
      proc.stdout?.removeAllListeners();
      proc.removeAllListeners();
      // Keep a no-op error listener so an async spawn failure after stop() cannot surface as an uncaught exception.
      proc.on("error", () => {});
      proc.kill("SIGTERM");
    } catch {}
  }

  return { current, refresh, start, stop };
}

const LINUX_CSD_PROVIDERS = Object.freeze({
  gnome: createGnomeCsdProvider,
});

function createNoopMonitor() {
  return {
    current: () => DEFAULT_SNAPSHOT,
    refresh: () => Promise.resolve(false),
    start: () => {},
    stop: () => {},
  };
}

/** Dispatches to the active Linux desktop CSD provider (GNOME today; no-op on other desktops). */
function createLinuxCsdMonitor({
  platform = process.platform,
  env = process.env,
  ...options
} = {}) {
  const desktop = platform === "linux" ? detectLinuxDesktop(env) : null;
  const providerFactory = desktop ? LINUX_CSD_PROVIDERS[desktop] : null;
  if (!providerFactory) return createNoopMonitor();
  return providerFactory({ env, ...options });
}

module.exports = {
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_THROTTLE_MS,
  MAX_STDOUT_BUFFER_BYTES,
  createLinuxCsdMonitor,
  isPortalSettingRelevant,
};
