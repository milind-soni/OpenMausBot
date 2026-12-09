import { fileURLToPath } from "node:url";

const NOTCH_WIDTH = 440;
const GRAB_EVERY_MS = 1500;
const MAX_RECORDING_MS = 10 * 60_000;
const MAX_KEPT = 120;
/** A turn carries at most ten images (server/turn-images.ts). */
export const MAX_STEPS = 10;
/** Mean channel difference, 0 to 255, above which a frame counts as a new step. */
const CHANGED = 2;
export const TEACH_SHORTCUT = "Control+Alt+T";
const SCREEN_SETTINGS = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";

const notches = new WeakSet();

export const isTeachWindow = win => notches.has(win);

/** `count` picks spread evenly over `items`, the first and the last always in. */
export function spread(items, count = MAX_STEPS) {
  if (items.length <= count) return items;
  return Array.from({ length: count }, (_, i) => items[Math.round((i * (items.length - 1)) / (count - 1))]);
}

/** The steps a recording hands back: every step the person marked, then the others spread over what room is left, in order. */
export function pickSteps(steps, count = MAX_STEPS) {
  const marked = steps.filter(step => step.marked);
  if (marked.length >= count) return spread(marked, count);
  const kept = new Set([...marked, ...spread(steps.filter(step => !step.marked), count - marked.length)]);
  return steps.filter(step => kept.has(step));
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

/** What the person said across helper runs: each run's last transcript, in order. */
export function joinNarration(parts) {
  return parts.map(part => part.trim()).filter(Boolean).join(" ");
}

/**
 * Teach a skill (Mac only): the bot sits in the notch while the person does the task and talks it through. Every change on
 * the screen under the cursor, and every step the person marks, is kept with the pointer's place. Stop hands the steps and
 * the narration back to the page that asked. Between recordings the notch shows a bot at work while the app is in the
 * background, and ⌃⌥T starts or stops a recording from anywhere.
 */
export function installTeach({ app, ipcMain, localOnly, BrowserWindow, screen, desktopCapturer, systemPreferences, shell, speech, openChat, log }) {
  let current = null;
  let shown = null;
  let home = null;
  let work = null;
  let active = true;
  let shortcut = null;

  function openNotch(sender, path, onMessage) {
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
        preload: fileURLToPath(new URL("./notch-preload.cjs", import.meta.url)),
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
    win.webContents.on("ipc-message", (_event, channel) => onMessage(channel));
    win.webContents.once("did-finish-load", () => {
      if (win.isDestroyed()) return;
      win.setBounds(notchBounds(screen.getPrimaryDisplay()));
      win.showInactive();
    });
    win.loadURL(`${new URL(sender.getURL()).origin}${path}`).catch(error => {
      log(`[teach] notch page failed to load: ${error?.message ?? error}`);
      if (!win.isDestroyed()) win.destroy();
    });
    return win;
  }

  // A bot at work shows in the notch while the app is in the background and nothing records.
  function showWork() {
    const wanted = !current && !active && work && home && !home.isDestroyed() ? work : null;
    if (shown && (!wanted || shown.botId !== wanted.botId || shown.threadId !== wanted.threadId)) {
      if (!shown.win.isDestroyed()) shown.win.destroy();
      shown = null;
    }
    if (!wanted || shown) return;
    const win = openNotch(home, `/teach?bot=${encodeURIComponent(wanted.botId)}&working=1`, channel => {
      if (channel === "notch:open" && shown?.win === win) openChat(wanted.botId, wanted.threadId);
    });
    shown = { ...wanted, win };
  }

  async function grab(session, marked = false) {
    const point = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(point);
    const width = Math.min(1600, Math.round(display.size.width * display.scaleFactor));
    const height = Math.round((width * display.size.height) / display.size.width);
    const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width, height } });
    if (current !== session) return;
    const image = (sources.find(source => source.display_id === String(display.id)) ?? sources[0])?.thumbnail;
    if (!image || image.isEmpty()) return;
    const small = image.resize({ width: 48 }).toBitmap();
    if (!marked && difference(small, session.last) < CHANGED) return;
    session.last = small;
    const scale = width / display.size.width;
    session.steps.push({
      jpeg: image.toJPEG(80),
      seconds: Math.round((Date.now() - session.startedAt) / 1000),
      pointer: { x: Math.round((point.x - display.bounds.x) * scale), y: Math.round((point.y - display.bounds.y) * scale) },
      marked,
    });
    if (session.steps.length > MAX_KEPT) session.steps = session.steps.filter((step, i, all) => step.marked || i % 2 === 0 || i === all.length - 1);
  }

  function queueGrab(session, marked = false) {
    if (session.busy && !marked) return;
    session.busy = true;
    grab(session, marked).catch(error => log(`[teach] screen grab failed: ${error?.message ?? error}`)).finally(() => { session.busy = false; });
  }

  // The speech helper runs while the person talks the task through; a run that ends on its own starts again.
  function listen(session) {
    if (speech.busy()) return;
    let said = "";
    const sink = {
      transcript(line) { if (typeof line?.text === "string") said = line.text; },
      replaced() { session.listening = null; },
      end(info) {
        session.narration.push(said);
        said = "";
        if (current !== session || session.listening !== sink) return;
        session.listening = null;
        // Only a run that finished normally starts again; a refusal or a failure would only fail again.
        if (info?.reason === "completed") setTimeout(() => { if (current === session) listen(session); }, 300);
      },
      said: () => said,
    };
    session.listening = sink;
    try {
      speech.start(sink, {});
    } catch (error) {
      session.listening = null;
      log(`[teach] narration unavailable: ${error?.message ?? error}`);
    }
  }

  function finish() {
    const session = current;
    if (!session) return;
    current = null;
    clearInterval(session.timer);
    clearTimeout(session.limit);
    const sink = session.listening;
    session.listening = null;
    if (sink) {
      session.narration.push(sink.said());
      speech.stop(sink);
    }
    if (!session.win.isDestroyed()) session.win.destroy();
    session.resolve({ steps: pickSteps(session.steps), narration: joinNarration(session.narration) });
    showWork();
  }

  function start(sender, botId) {
    finish();
    if (shown) {
      if (!shown.win.isDestroyed()) shown.win.destroy();
      shown = null;
    }
    return new Promise(resolve => {
      const session = { steps: [], last: null, busy: false, narration: [], listening: null, startedAt: Date.now(), resolve };
      session.win = openNotch(sender, `/teach?bot=${encodeURIComponent(botId)}`, channel => {
        if (current !== session) return;
        if (channel === "notch:stop") finish();
        else if (channel === "notch:mark") queueGrab(session, true);
      });
      session.win.on("closed", () => { if (current === session) finish(); });
      session.timer = setInterval(() => queueGrab(session), GRAB_EVERY_MS);
      session.limit = setTimeout(() => { if (current === session) finish(); }, MAX_RECORDING_MS);
      current = session;
      listen(session);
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
  ipcMain.handle("teach:working", localOnly("teach:working", (event, next) => {
    home = event.sender;
    work = typeof next?.botId === "string" && typeof next?.threadId === "string" ? { botId: next.botId, threadId: next.threadId } : null;
    showWork();
  }));

  if (process.platform === "darwin") {
    app.on("did-become-active", () => { active = true; showWork(); });
    app.on("did-resign-active", () => { active = false; showWork(); });
  }

  return {
    /** After app ready: ⌃⌥T stops a recording, or asks the app's page to teach the bot it shows. */
    start({ globalShortcut }) {
      if (process.platform !== "darwin") return;
      const press = () => {
        if (current) finish();
        else if (home && !home.isDestroyed()) home.send("teach:shortcut");
      };
      if (globalShortcut.register(TEACH_SHORTCUT, press)) shortcut = () => globalShortcut.unregister(TEACH_SHORTCUT);
      else log(`[teach] ${TEACH_SHORTCUT} is taken by another app`);
    },
    close() {
      finish();
      work = null;
      showWork();
      shortcut?.();
      shortcut = null;
    },
  };
}
