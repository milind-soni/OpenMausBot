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
export const RUN_SHORTCUT = "Control+Alt+R";
const PICKER = { width: 360, height: 320, closeAfterMs: 30_000 };
const STATUS_KINDS = new Set(["working", "needs-you", "done"]);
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

/** The notch's status from the app's page, or null when it is not one: a conversation at work, waiting on the person, or
 * just done, and how many others are at work or waiting. */
export function parseStatus(value) {
  if (!STATUS_KINDS.has(value?.kind) || typeof value.botId !== "string" || !value.botId || typeof value.threadId !== "string" || !value.threadId) return null;
  const more = Number.isInteger(value.more) && value.more > 0 ? Math.min(value.more, 99) : 0;
  const preview = value.kind === "done" && typeof value.preview === "string" ? value.preview.slice(0, 160) : "";
  return { kind: value.kind, botId: value.botId, threadId: value.threadId, more, preview };
}

export function statusPath(status) {
  const query = new URLSearchParams({ bot: status.botId, status: status.kind, ...(status.more ? { more: String(status.more) } : {}), ...(status.preview ? { preview: status.preview } : {}) });
  return `/teach?${query}`;
}

/** What the person said across helper runs: each run's last transcript, in order. */
export function joinNarration(parts) {
  return parts.map(part => part.trim()).filter(Boolean).join(" ");
}

/**
 * Teach a skill (Mac only): the bot sits in the notch while the person does the task and talks it through. Every change on
 * the screen under the cursor, and every step the person marks, is kept with the pointer's place. Stop hands the steps and
 * the narration back to the page that asked; the person can pause it. Between recordings, while the app is in the
 * background, the notch shows a conversation that needs the person, has just finished, or is at work. ⌃⌥T starts or stops a
 * recording from anywhere, and ⌃⌥R opens the shown bot's skills under the notch to run one.
 */
export function installTeach({ app, ipcMain, localOnly, BrowserWindow, screen, desktopCapturer, systemPreferences, shell, speech, openChat, log }) {
  let current = null;
  let shown = null;
  let home = null;
  let status = null;
  let picker = null;
  let active = true;
  const shortcuts = [];

  function openNotch(sender, path, onMessage, bounds = () => notchBounds(screen.getPrimaryDisplay())) {
    const win = new BrowserWindow({
      type: "panel",
      ...bounds(),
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
      win.setBounds(bounds());
      win.showInactive();
    });
    win.loadURL(`${new URL(sender.getURL()).origin}${path}`).catch(error => {
      log(`[teach] notch page failed to load: ${error?.message ?? error}`);
      if (!win.isDestroyed()) win.destroy();
    });
    return win;
  }

  // The status shows in the notch while the app is in the background and nothing records.
  function showStatus() {
    const wanted = !current && !active && status && home && !home.isDestroyed() ? status : null;
    const path = wanted ? statusPath(wanted) : null;
    if (shown && shown.path !== path) {
      if (!shown.win.isDestroyed()) shown.win.destroy();
      shown = null;
    }
    if (!wanted || shown) return;
    const win = openNotch(home, path, channel => {
      if (channel === "notch:open" && shown?.win === win) openChat(wanted.botId, wanted.threadId);
    });
    shown = { path, win };
  }

  function closePicker() {
    if (!picker) return;
    clearTimeout(picker.timer);
    if (!picker.win.isDestroyed()) picker.win.destroy();
    picker = null;
  }

  // The bot's skills in a panel under the notch; picking one sends it to the conversation and closes the panel.
  function openPicker(sender, botId, threadId) {
    closePicker();
    const below = () => {
      const { x, y, width, height } = notchBounds(screen.getPrimaryDisplay());
      return { x: Math.round(x + (width - PICKER.width) / 2), y: y + height + 6, width: PICKER.width, height: PICKER.height };
    };
    const win = openNotch(sender, `/teach?bot=${encodeURIComponent(botId)}&thread=${encodeURIComponent(threadId)}&pick=1`, channel => {
      if (channel === "notch:close" && picker?.win === win) closePicker();
    }, below);
    picker = { win, timer: setTimeout(() => { if (picker?.win === win) closePicker(); }, PICKER.closeAfterMs) };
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
    if (session.pausedAt || (session.busy && !marked)) return;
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
      // Taking the words clears them, so the end that follows a pause or a stop does not add them again.
      takeSaid: () => { const text = said; said = ""; return text; },
    };
    session.listening = sink;
    try {
      speech.start(sink, {});
    } catch (error) {
      session.listening = null;
      log(`[teach] narration unavailable: ${error?.message ?? error}`);
    }
  }

  // Pausing stops the screen grabs and the listening; the time paused is left out of the steps' times.
  function pause(session) {
    if (session.pausedAt) {
      session.startedAt += Date.now() - session.pausedAt;
      session.pausedAt = 0;
      listen(session);
      return;
    }
    session.pausedAt = Date.now();
    const sink = session.listening;
    session.listening = null;
    if (sink) {
      session.narration.push(sink.takeSaid());
      speech.stop(sink);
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
      session.narration.push(sink.takeSaid());
      speech.stop(sink);
    }
    if (!session.win.isDestroyed()) session.win.destroy();
    session.resolve({ steps: pickSteps(session.steps), narration: joinNarration(session.narration) });
    showStatus();
  }

  function start(sender, botId) {
    finish();
    if (shown) {
      if (!shown.win.isDestroyed()) shown.win.destroy();
      shown = null;
    }
    return new Promise(resolve => {
      const session = { steps: [], last: null, busy: false, narration: [], listening: null, startedAt: Date.now(), pausedAt: 0, resolve };
      session.win = openNotch(sender, `/teach?bot=${encodeURIComponent(botId)}`, channel => {
        if (current !== session) return;
        if (channel === "notch:stop") finish();
        else if (channel === "notch:mark") queueGrab(session, true);
        else if (channel === "notch:pause") pause(session);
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
  ipcMain.handle("teach:status", localOnly("teach:status", (event, next) => {
    home = event.sender;
    status = parseStatus(next);
    showStatus();
  }));
  ipcMain.handle("teach:pick", localOnly("teach:pick", (event, botId, threadId) => {
    if (process.platform !== "darwin" || typeof botId !== "string" || !botId || typeof threadId !== "string" || !threadId) return;
    openPicker(event.sender, botId, threadId);
  }));

  if (process.platform === "darwin") {
    app.on("did-become-active", () => { active = true; showStatus(); });
    app.on("did-resign-active", () => { active = false; showStatus(); });
  }

  return {
    /** After app ready: ⌃⌥T stops a recording or asks the app's page to teach the bot it shows; ⌃⌥R closes the skill
     * panel or asks the page to open it for that bot. */
    start({ globalShortcut }) {
      if (process.platform !== "darwin") return;
      const ask = channel => { if (home && !home.isDestroyed()) home.send(channel); };
      const keys = [
        [TEACH_SHORTCUT, () => (current ? finish() : ask("teach:shortcut"))],
        [RUN_SHORTCUT, () => (picker ? closePicker() : ask("teach:run-shortcut"))],
      ];
      for (const [accelerator, press] of keys) {
        if (globalShortcut.register(accelerator, press)) shortcuts.push(() => globalShortcut.unregister(accelerator));
        else log(`[teach] ${accelerator} is taken by another app`);
      }
    },
    close() {
      finish();
      closePicker();
      status = null;
      showStatus();
      for (const release of shortcuts.splice(0)) release();
    },
  };
}
