import { fileURLToPath } from "node:url";

const SIZE = 56;
const OFFSET = 24;
const TICK_MS = 16;
const EASE = 0.3;

const followers = new WeakSet();

export const isFollowWindow = win => followers.has(win);

/** Where the mascot sits for a cursor at `point`: below and right of it, flipped to stay on `bounds`. */
export function anchorFor(point, bounds) {
  const x = point.x + OFFSET + SIZE > bounds.x + bounds.width ? point.x - OFFSET - SIZE : point.x + OFFSET;
  const y = point.y + OFFSET + SIZE > bounds.y + bounds.height ? point.y - OFFSET - SIZE : point.y + OFFSET;
  return { x, y };
}

/** One bot at a time trails the cursor in a click-through window, and the talk shortcut can grab the screen under it. Mac only. */
export function installFollow({ ipcMain, localOnly, BrowserWindow, screen, desktopCapturer, log }) {
  let current = null;
  const listeners = new Set();

  const tell = () => {
    for (const contents of listeners) {
      if (contents.isDestroyed()) listeners.delete(contents);
      else contents.send("follow:changed", current?.botId ?? null);
    }
  };

  function stop() {
    if (!current) return;
    const { win, timer } = current;
    current = null;
    clearInterval(timer);
    if (!win.isDestroyed()) win.destroy();
    tell();
  }

  function start(sender, botId) {
    stop();
    const win = new BrowserWindow({
      type: "panel",
      width: SIZE,
      height: SIZE,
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
      show: false,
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
    followers.add(win);
    win.excludedFromShownWindowsMenu = true;
    win.setIgnoreMouseEvents(true);
    // Keeps the mascot out of the screenshot the ask carries, and out of the bot's own screenshots.
    win.setContentProtection(true);
    win.setAlwaysOnTop(true, "screen-saver");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", event => event.preventDefault());
    win.webContents.once("did-finish-load", () => { if (!win.isDestroyed()) win.showInactive(); });
    win.on("closed", () => { if (current?.win === win) stop(); });

    let at = null;
    const timer = setInterval(() => {
      if (win.isDestroyed()) return;
      const point = screen.getCursorScreenPoint();
      const target = anchorFor(point, screen.getDisplayNearestPoint(point).bounds);
      const next = at ? { x: at.x + (target.x - at.x) * EASE, y: at.y + (target.y - at.y) * EASE } : target;
      const [x, y] = [Math.round(next.x), Math.round(next.y)];
      if (!at || x !== Math.round(at.x) || y !== Math.round(at.y)) win.setPosition(x, y);
      at = next;
    }, TICK_MS);

    current = { botId, win, timer };
    win.loadURL(`${new URL(sender.getURL()).origin}/follow?bot=${encodeURIComponent(botId)}`).catch(error => {
      log(`[follow] page failed to load: ${error?.message ?? error}`);
      if (current?.win === win) stop();
    });
    tell();
  }

  ipcMain.handle("follow:start", localOnly("follow:start", (event, botId) => {
    if (process.platform !== "darwin" || typeof botId !== "string" || !botId) return;
    start(event.sender, botId);
  }));
  ipcMain.handle("follow:stop", localOnly("follow:stop", () => stop()));
  ipcMain.handle("follow:current", localOnly("follow:current", event => {
    listeners.add(event.sender);
    return current?.botId ?? null;
  }));

  return {
    following: () => current?.botId ?? null,
    /** The display under the cursor as a JPEG, with the cursor's place in its pixels; null when no bot follows. */
    async screenshot() {
      if (!current) return null;
      const point = screen.getCursorScreenPoint();
      const display = screen.getDisplayNearestPoint(point);
      const { width, height } = display.size;
      const sources = await desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: { width: Math.round(width * display.scaleFactor), height: Math.round(height * display.scaleFactor) },
      });
      const image = (sources.find(source => source.display_id === String(display.id)) ?? sources[0])?.thumbnail;
      if (!image || image.isEmpty()) return null;
      const size = image.getSize();
      const scale = size.width / width;
      return {
        jpeg: image.toJPEG(85),
        size,
        point: { x: Math.round((point.x - display.bounds.x) * scale), y: Math.round((point.y - display.bounds.y) * scale) },
      };
    },
    close: stop,
  };
}
