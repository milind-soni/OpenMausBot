import { fileURLToPath } from "node:url";
import { addTalkPanel } from "./talk-panel.mjs";

export const POINT_CARD = Object.freeze({ width: 360, height: 128, gap: 12, margin: 8 });

const centre = rect => ({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
const inside = (area, at) => at.x >= area.x && at.x < area.x + area.width && at.y >= area.y && at.y < area.y + area.height;
const distance = (area, at) => Math.hypot(Math.max(area.x - at.x, 0, at.x - (area.x + area.width)), Math.max(area.y - at.y, 0, at.y - (area.y + area.height)));

/** The display the pointed thing is on: the one holding its centre, else the nearest. */
export function displayFor(rect, displays) {
  const at = centre(rect);
  return displays.find(display => inside(display.bounds, at))
    ?? [...displays].sort((a, b) => distance(a.bounds, at) - distance(b.bounds, at))[0];
}

/** Where the input opens: beside the pointed rect on its right, else its left, else below, else above, else over its
 * corner; always inside the work area of the rect's display. */
export function cardBounds(rect, displays, size = POINT_CARD) {
  const area = displayFor(rect, displays).workArea;
  const { width, height, gap, margin } = size;
  const left = area.x + margin, right = area.x + area.width - margin, top = area.y + margin, bottom = area.y + area.height - margin;
  const clampX = x => Math.round(Math.min(Math.max(x, left), right - width));
  const clampY = y => Math.round(Math.min(Math.max(y, top), bottom - height));
  const place = (side, x, y) => ({ side, bounds: { x: clampX(x), y: clampY(y), width, height } });
  if (rect.x + rect.width + gap + width <= right) return place("right", rect.x + rect.width + gap, rect.y);
  if (rect.x - gap - width >= left) return place("left", rect.x - gap - width, rect.y);
  if (rect.y + rect.height + gap + height <= bottom) return place("below", rect.x, rect.y + rect.height + gap);
  if (rect.y - gap - height >= top) return place("above", rect.x, rect.y - gap - height);
  return place("over", rect.x + rect.width - width, rect.y + rect.height - height);
}

/**
 * The Point and ask input: a panel that takes typing without bringing this app forward (Electron/macOS: a "panel"
 * window is an NSPanel that does not activate its app, so focus() makes it key and leaves the front app in front). It
 * loads `url()` in the default session, the one the app's own page uses, and is kept out of screenshots.
 */
export function createPointCard({ BrowserWindow, screen, url, onClose, log = () => {} }) {
  let win = null, loaded = false, view = null;
  const live = () => win && !win.isDestroyed();

  function present() {
    if (!live() || !loaded || !view) return;
    win.webContents.send("point-card:show", view);
    win.showInactive();
    win.focus();
  }

  function create() {
    loaded = false;
    const target = new BrowserWindow({
      type: "panel",
      width: POINT_CARD.width,
      height: POINT_CARD.height,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      skipTaskbar: true,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      show: false,
      acceptFirstMouse: true,
      hiddenInMissionControl: true,
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: false,
        backgroundThrottling: false,
        preload: fileURLToPath(new URL("./point-preload.cjs", import.meta.url)),
      },
    });
    addTalkPanel(target);
    target.excludedFromShownWindowsMenu = true;
    target.setContentProtection(true);
    target.setAlwaysOnTop(true, "screen-saver");
    // Electron/macOS: skipTransformProcessType keeps the Dock icon.
    target.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    target.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    target.webContents.on("will-navigate", event => event.preventDefault());
    target.webContents.on("did-finish-load", () => {
      if (win !== target) return;
      loaded = true;
      present();
    });
    const drop = () => {
      if (win !== target) return;
      win = null;
      target.destroy();
      close();
    };
    target.webContents.on("render-process-gone", drop);
    // Electron: -3 is a load the page itself replaced, not a failure.
    target.webContents.on("did-fail-load", (_event, code, _description, _url, mainFrame) => {
      if (mainFrame && code !== -3) {
        log(`point input did not load (${code})`);
        drop();
      }
    });
    target.on("blur", () => {
      if (win === target) close();
    });
    target.webContents.on("ipc-message", (_event, channel) => {
      if (channel === "point-card:close" && win === target) close();
    });
    target.on("closed", () => {
      if (win === target) win = null;
    });
    target.loadURL(url()).catch(error => log(`point input did not load: ${error?.message ?? error}`));
    return target;
  }

  function close() {
    const wasOpen = Boolean(view);
    view = null;
    if (live() && win.isVisible()) win.hide();
    if (wasOpen) onClose();
  }

  return {
    /** `pointed`: the helper's point event (point-protocol.mjs) and the label the input names it by. */
    open(pointed) {
      const placed = cardBounds(pointed.rect, screen.getAllDisplays());
      view = { ...pointed, side: placed.side };
      if (!live()) win = create();
      win.setBounds(placed.bounds);
      present();
    },
    close,
    isOpen: () => Boolean(view),
    destroy() {
      view = null;
      if (live()) win.destroy();
      win = null;
    },
  };
}
