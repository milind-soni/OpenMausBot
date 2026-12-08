import { fileURLToPath } from "node:url";

const NOTCH_WIDTH = 440;
const GRAB_EVERY_MS = 1500;
const MAX_RECORDING_MS = 10 * 60_000;
const MAX_KEPT = 120;
/** A turn carries at most ten images (server/turn-images.ts). */
export const MAX_STEPS = 10;
/** Mean channel difference, 0 to 255, above which a frame counts as a new step. */
const CHANGED = 2;

const notches = new WeakSet();

export const isTeachWindow = win => notches.has(win);

/** `count` picks spread evenly over `items`, the first and the last always in. */
export function spread(items, count = MAX_STEPS) {
  if (items.length <= count) return items;
  return Array.from({ length: count }, (_, i) => items[Math.round((i * (items.length - 1)) / (count - 1))]);
}

/** Mean per-channel difference of two same-size BGRA bitmaps; 255 when there is nothing to compare. */
export function difference(a, b) {
  if (!a || !b || a.length !== b.length) return 255;
  let sum = 0;
  for (let i = 0; i < a.length; i += 4) sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
  return sum / ((a.length / 4) * 3);
}

/** The bar across the top of the main display, around the notch: the menu bar's height, at least 32 px. */
export function notchBounds({ bounds, workArea }) {
  return {
    x: Math.round(bounds.x + (bounds.width - NOTCH_WIDTH) / 2),
    y: bounds.y,
    width: NOTCH_WIDTH,
    height: Math.max(32, workArea.y - bounds.y),
  };
}

/**
 * Teach a skill (Mac only): the bot sits in the notch while the person does the task, and every change on the screen
 * under the cursor is kept as a step. Stop hands the steps back to the page that asked, which drafts a /learn message.
 */
const SCREEN_SETTINGS = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";

export function installTeach({ ipcMain, localOnly, BrowserWindow, screen, desktopCapturer, systemPreferences, shell, log }) {
  let current = null;

  async function grab(session) {
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const width = Math.min(1600, Math.round(display.size.width * display.scaleFactor));
    const height = Math.round((width * display.size.height) / display.size.width);
    const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width, height } });
    if (current !== session) return;
    const image = (sources.find(source => source.display_id === String(display.id)) ?? sources[0])?.thumbnail;
    if (!image || image.isEmpty()) return;
    const small = image.resize({ width: 48 }).toBitmap();
    if (difference(small, session.last) < CHANGED) return;
    session.last = small;
    session.steps.push(image.toJPEG(80));
    if (session.steps.length > MAX_KEPT) session.steps = session.steps.filter((_, i, all) => i % 2 === 0 || i === all.length - 1);
  }

  function finish() {
    const session = current;
    if (!session) return;
    current = null;
    clearInterval(session.timer);
    clearTimeout(session.limit);
    if (!session.win.isDestroyed()) session.win.destroy();
    session.resolve(spread(session.steps));
  }

  function start(sender, botId) {
    finish();
    const win = new BrowserWindow({
      type: "panel",
      ...notchBounds(screen.getPrimaryDisplay()),
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      focusable: false,
      skipTaskbar: true,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      // Electron/macOS: without it the window is pushed below the menu bar.
      enableLargerThanScreen: true,
      show: false,
      acceptFirstMouse: true,
      hiddenInMissionControl: true,
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: false,
        backgroundThrottling: false,
        session: sender.session,
        preload: fileURLToPath(new URL("./follow-preload.cjs", import.meta.url)),
      },
    });
    notches.add(win);
    win.excludedFromShownWindowsMenu = true;
    // Keeps the notch out of the steps it records.
    win.setContentProtection(true);
    win.setAlwaysOnTop(true, "screen-saver");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", event => event.preventDefault());
    win.webContents.on("ipc-message", (_event, channel, kind) => {
      if (channel === "follow:report" && kind === "stop" && current?.win === win) finish();
    });
    win.webContents.once("did-finish-load", () => {
      if (win.isDestroyed()) return;
      win.setBounds(notchBounds(screen.getPrimaryDisplay()));
      win.showInactive();
    });
    win.on("closed", () => { if (current?.win === win) finish(); });

    return new Promise(resolve => {
      const session = { win, steps: [], last: null, busy: false, resolve };
      session.timer = setInterval(() => {
        if (session.busy) return;
        session.busy = true;
        grab(session).catch(error => log(`[teach] screen grab failed: ${error?.message ?? error}`)).finally(() => { session.busy = false; });
      }, GRAB_EVERY_MS);
      session.limit = setTimeout(() => { if (current === session) finish(); }, MAX_RECORDING_MS);
      current = session;
      win.loadURL(`${new URL(sender.getURL()).origin}/follow?bot=${encodeURIComponent(botId)}&notch=1`).catch(error => {
        log(`[teach] notch page failed to load: ${error?.message ?? error}`);
        if (current === session) finish();
      });
    });
  }

  ipcMain.handle("teach:start", localOnly("teach:start", (event, botId) => {
    if (process.platform !== "darwin" || typeof botId !== "string" || !botId) return null;
    // macOS hands back blank frames without Screen Recording; asking once lists the app there for the person to allow.
    if (systemPreferences.getMediaAccessStatus("screen") !== "granted") {
      void desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 1, height: 1 } }).catch(() => {});
      void shell.openExternal(SCREEN_SETTINGS);
      log("[teach] Screen Recording is not allowed; opened its settings");
      return null;
    }
    return start(event.sender, botId);
  }));
  ipcMain.handle("teach:stop", localOnly("teach:stop", () => finish()));

  return { close: finish };
}
