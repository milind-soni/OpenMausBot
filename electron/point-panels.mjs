import { fileURLToPath } from "node:url";
import { addTalkPanel } from "./talk-panel.mjs";

/** The input's first size, before its page says how big it is; `gap` from what was pointed at, `margin` inside the
 * work area, and the most the page may ask for. The page draws its own shadow inside `inset` on every side. */
export const POINT_CARD = Object.freeze({ width: 300, height: 76, gap: 6, margin: 8, maxWidth: 440, maxHeight: 620, inset: 14 });
/** An element taller than this is not what the input sits under: it sits under the pointer instead. */
const ANCHOR_ELEMENT_MAX = 140;

const centre = rect => ({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
const inside = (area, at) => at.x >= area.x && at.x < area.x + area.width && at.y >= area.y && at.y < area.y + area.height;
const distance = (area, at) => Math.hypot(Math.max(area.x - at.x, 0, at.x - (area.x + area.width)), Math.max(area.y - at.y, 0, at.y - (area.y + area.height)));

/** The display a rect is on: the one holding its centre, else the nearest. */
export function displayFor(rect, displays) {
  const at = centre(rect);
  return displays.find(display => inside(display.bounds, at))
    ?? [...displays].sort((a, b) => distance(a.bounds, at) - distance(b.bounds, at))[0];
}

/** What the input sits under, in global points: an area's own box; the element let go over when it is a small one
 * holding the point, else the trail's box, else a spot just below the drawn pointer. */
export function captureAnchor(capture) {
  if (capture.area) return capture.area;
  const at = capture.point;
  const found = capture.element?.rect;
  if (found && found.height <= ANCHOR_ELEMENT_MAX && found.width <= 600 && inside({ ...found, x: found.x - 1, y: found.y - 1, width: found.width + 2, height: found.height + 2 }, at)) return found;
  if (capture.path?.length) {
    const xs = capture.path.map(([x]) => x), ys = capture.path.map(([, y]) => y);
    const x = Math.min(...xs), y = Math.min(...ys);
    return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
  }
  return { x: at.x - 4, y: at.y - 4, width: 8, height: 34 };
}

/** The page reports CSS pixels; `setBounds` takes window points, so a zoomed page's numbers must be scaled up by its
 * zoom factor (Chromium: CSS size = points / factor). Without this, a zoom above 100% makes the window shrink on every
 * size report until it reaches the floor. */
export function pageToWindowSize(width, height, factor) {
  const scale = Number.isFinite(factor) && factor > 0 ? factor : 1;
  return { width: width * scale, height: height * scale };
}

/** Where the input opens: under the anchor, its left edge on the anchor's, else above it; always inside the work area
 * of the anchor's display. `size` is the page's own size, shadow included. */
export function cardBounds(anchor, displays, size = POINT_CARD, side = null) {
  const area = displayFor(anchor, displays).workArea;
  const { inset } = POINT_CARD;
  const width = Math.min(size.width, area.width - 2 * POINT_CARD.margin), height = Math.min(size.height, area.height - 2 * POINT_CARD.margin);
  const left = area.x + POINT_CARD.margin - inset, right = area.x + area.width - POINT_CARD.margin + inset;
  const top = area.y + POINT_CARD.margin - inset, bottom = area.y + area.height - POINT_CARD.margin + inset;
  const x = Math.round(Math.min(Math.max(anchor.x - inset, left), right - width));
  const below = anchor.y + anchor.height + POINT_CARD.gap - inset;
  const above = anchor.y - POINT_CARD.gap + inset - height;
  // The side is kept as the page grows, so the input stays where it opened; below unless the chat would not fit.
  const chosen = side ?? (below + POINT_CARD.maxHeight * 0.6 <= bottom || below + height <= bottom && anchor.y - area.y < 240 ? "below" : "above");
  const y = Math.round(Math.min(Math.max(chosen === "below" ? below : above, top), bottom - height));
  return { side: chosen, bounds: { x, y, width, height } };
}

/**
 * The Show and tell input and its little chat: a panel that takes typing without bringing this app forward
 * (Electron/macOS: a "panel" window is an NSPanel that does not activate its app, so focus() makes it key and leaves the
 * front app in front). It loads `url()` in the default session, the one the app's own page uses. Screen recordings and
 * screen sharing see it; the helper's own pictures leave it out by its number (`onWindow`). `takesFocus`: false only for simulated holds in development, so a
 * check never takes the keys from whoever is typing. `onMessage(channel, value)`: the page's other messages.
 * `onWindow(id)`: the window's number, each time one is made, to leave it out of pictures. `openExternal(url)`: a reply's
 * web link.
 */
const webLink = (link) => {
  try {
    const parsed = new URL(link);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
};

/** How long an open input may stay undrawn before its page is loaded again. */
export const POINT_DRAW_WAIT_MS = 5_000;

export function createPointCard({ BrowserWindow, screen, url, cloud = false, paired = null, active = () => true, onClose, onMessage = () => {}, onWindow = () => {}, openExternal = () => {}, takesFocus = true, log = () => {},
  setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now }) {
  let win = null, loaded = false, drawn = false, shown = false, anchor = null, side = null, size = { width: POINT_CARD.width, height: POINT_CARD.height };
  let mode = { chat: false, busy: false }, dragged = false, access = null, drawWatch = null, openedAt = null;
  /** What the open input was told: a page that loads again (it crashed, or development reloaded it) is told again. */
  const told = new Map();
  /** An alert for whoever opens the input next (the mic refused), kept until the input has been seen with it: a page
   * that loads again is told again, and so is the next capture after a reset. */
  let alert = null;
  const live = () => win && !win.isDestroyed();
  let delivery;
  function stopDelivery() {
    delivery?.abort();
    delivery = undefined;
    paired?.stop?.();
  }
  let announced = false;
  let loadedFrame = null;
  let measuredFrame = null;
  function accepts(page, measuring = false) {
    if (!active()) return false;
    try {
      if (paired && (loadedFrame ? page.mainFrame !== loadedFrame : !measuring)) return false;
      return !cloud || (page.getURL() === url() && page.mainFrame.url === url());
    } catch { return false; }
  }
  function acceptsMessage(page, event, measuring = false) {
    if (!accepts(page, measuring)) return false;
    if (!cloud && !paired) return true;
    try {
      const sender = event?.senderFrame;
      return !!sender && sender === page.mainFrame;
    } catch { return false; }
  }
  const pageAccepted = () => accepts(win.webContents);
  const deliver = (channel, value) => {
    if (live() && loaded && pageAccepted()) win.webContents.send(channel, value);
  };
  const readyToShow = () => live() && loaded && drawn && shown && (!paired || pageAccepted());
  const seen = () => { if (alert && readyToShow() && win.isVisible()) alert = null; };

  const send = (channel, value) => {
    if (channel === "point-card:access") access = [channel, value];
    else if (channel === "point-card:capture" || channel === "point-card:recording") {
      told.set(value.id, new Map([[channel, value]]));
      for (const id of [...told.keys()].slice(0, -32)) told.delete(id);
    } else if (value?.id !== undefined) {
      if (!told.has(value.id)) return;
      told.get(value.id).set(channel, value);
    }
    deliver(channel, value);
  };

  /** Said to the input until it has been seen with it, whatever resets or reloads it first. */
  const sendUntilSeen = (channel, value) => {
    alert = [channel, value];
    deliver(channel, value);
    seen();
  };

  function place() {
    if (!live() || !anchor) return;
    if (dragged) {
      const now = win.getBounds();
      win.setBounds({ x: now.x, y: now.y, width: size.width, height: size.height });
      return;
    }
    const placed = cardBounds(anchor, screen.getAllDisplays(), size, side);
    side = placed.side;
    win.setBounds(placed.bounds);
  }

  /** Shown once the page has drawn (it says its size), so an open input is never an empty window. */
  function present() {
    if (!readyToShow()) return;
    if (drawWatch) { clearTimer(drawWatch); drawWatch = null; }
    if (!win.isVisible()) {
      win.showInactive();
      if (takesFocus) win.focus();
      if (openedAt !== null) log(`point input shown ${now() - openedAt} ms after its capture arrived`);
      openedAt = null;
    }
    if (paired?.picker && !announced && win.isVisible()) {
      announced = true;
      deliver("point-card:visible");
    }
    seen();
  }

  function create() {
    announced = false;
    measuredFrame = loadedFrame = null;
    loaded = false;
    drawn = false;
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
      // Only the chat's header moves it, by telling this side how far it was dragged.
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
        ...(paired ? { additionalArguments: ["--paired-point", ...(paired.picker ? ["--signed-in-point"] : []), `--point-scope=${paired.scope}`] } : {}),
        preload: fileURLToPath(new URL("./point-preload.cjs", import.meta.url)),
      },
    });
    const contents = target.webContents;
    if (paired) {
      const allowed = event => win === target && live() && loaded && shown && drawn &&
        target.isVisible() && acceptsMessage(contents, event);
      const picker = paired.picker;
      if (picker) {
        const invoke = async (event, call) => {
          if (!allowed(event)) return false;
          const { signal } = delivery ??= new AbortController();
          const result = await call(signal);
          return !signal.aborted && allowed(event) ? result : false;
        };
        contents.ipc.handle("point-card:replies", event => invoke(event, signal => picker.replies(signal)));
        contents.ipc.handle("point-card:list", event => invoke(event, signal => picker.list(signal)));
        contents.ipc.handle("point-card:create", (event, botId, sendId) =>
          invoke(event, signal => picker.create(botId, sendId, signal)));
        contents.ipc.handle("point-card:send", (event, draft) => invoke(event, signal => picker.send(draft, signal)));
      } else {
        contents.ipc.handle("point-card:send", (event, draft) => allowed(event) && paired.send(draft));
      }
    }
    addTalkPanel(target);
    target.excludedFromShownWindowsMenu = true;
    target.setAlwaysOnTop(true, "screen-saver");
    // Electron/macOS: skipTransformProcessType keeps the Dock icon.
    target.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    // A web link in a reply opens in the person's browser; the page itself never goes anywhere.
    const openReplyLink = link => {
      if (win === target && live() && accepts(contents) && webLink(link)) openExternal(link);
    };
    contents.setWindowOpenHandler(({ url: link }) => { openReplyLink(link); return { action: "deny" }; });
    contents.on("will-navigate", (event, link) => { event.preventDefault(); openReplyLink(link); });
    if (cloud) contents.on("will-redirect", event => event.preventDefault());
    contents.on("did-start-loading", () => {
      if (win !== target) return;
      stopDelivery();
      announced = false;
      measuredFrame = loadedFrame = null;
      loaded = false;
      drawn = false;
    });
    contents.on("did-finish-load", () => {
      if (win !== target) return;
      if (paired) {
        try { loadedFrame = contents.mainFrame; } catch { drop(); return; }
        drawn = drawn && measuredFrame === loadedFrame;
      }
      if (!accepts(contents)) { drop(); return; }
      loaded = true;
      for (const [channel, value] of [...(access ? [access] : []), ...[...told.values()].flatMap(events => [...events]), ...(alert ? [alert] : [])]) deliver(channel, value);
      present();
    });
    const drop = () => {
      if (win !== target) return;
      win = null;
      target.destroy();
      close();
    };
    contents.on("render-process-gone", drop);
    // Electron: -3 is a load the page itself replaced, not a failure.
    contents.on("did-fail-load", (_event, code, _description, _url, mainFrame) => {
      if (mainFrame && code !== -3) {
        log(`point input did not load (${code})`);
        drop();
      }
    });
    // Clicking elsewhere closes the input, and a chat that is not waiting on its bot; a reply on its way stays.
    target.on("blur", () => {
      if (win === target && shown && !mode.busy) close();
    });
    contents.on("ipc-message", (_event, channel, value) => {
      if (win !== target || !acceptsMessage(contents, _event, channel === "point-card:size")) return;
      if (channel === "point-card:open-in-app" && paired?.picker &&
          (!readyToShow() || !target.isVisible() || !paired.picker.canOpen(value, delivery?.signal))) return;
      if (channel === "point-card:cancel-send") stopDelivery();
      else if (channel === "point-card:retain" && Array.isArray(value?.ids) && Number.isSafeInteger(value.through)) {
        const kept = new Set(value.ids.filter(id => Number.isSafeInteger(id) && id > 0));
        for (const id of told.keys()) if (id <= value.through && !kept.has(id)) told.delete(id);
      } else if (channel === "point-card:close") close();
      else if (channel === "point-card:mode") mode = { chat: value?.chat === true, busy: value?.busy === true };
      else if (channel === "point-card:drag") {
        const dx = Number(value?.dx), dy = Number(value?.dy);
        if (!Number.isFinite(dx) || !Number.isFinite(dy) || !shown) return;
        dragged = true;
        const now = win.getBounds();
        win.setPosition(Math.round(now.x + dx), Math.round(now.y + dy));
      }
      else if (channel === "point-card:size") {
        const width = Number(value?.width), height = Number(value?.height);
        if (!Number.isFinite(width) || !Number.isFinite(height)) return;
        const scaled = pageToWindowSize(width, height, contents.getZoomFactor?.());
        size = { width: Math.round(Math.min(Math.max(scaled.width, 120), POINT_CARD.maxWidth)), height: Math.round(Math.min(Math.max(scaled.height, 40), POINT_CARD.maxHeight)) };
        if (paired) measuredFrame = contents.mainFrame;
        drawn = true;
        place();
        present();
      } else onMessage(channel, value);
    });
    target.on("closed", () => {
      if (win !== target) return;
      win = null;
      if (paired && shown) close();
    });
    target.loadURL(url()).catch(error => log(`point input did not load: ${error?.message ?? error}`));
    // Electron: a window's media source id is "window:<CGWindowID>:0"; the helper leaves that window out of pictures.
    const id = Number(String(target.getMediaSourceId?.() ?? "").split(":")[1]);
    if (Number.isInteger(id) && id > 0) onWindow(id);
    return target;
  }

  function close() {
    stopDelivery();
    const wasOpen = shown;
    announced = false;
    shown = false;
    anchor = null;
    side = null;
    dragged = false;
    mode = { chat: false, busy: false };
    told.clear();
    if (drawWatch) { clearTimer(drawWatch); drawWatch = null; }
    if (live() && win.isVisible()) win.hide();
    deliver("point-card:reset");
    if (wasOpen) onClose();
  }

  return {
    /** The page loads ahead, so the first capture opens without waiting for it. */
    prepare() {
      if (!live()) win = create();
    },
    /** A capture (or a recording, `kind`) lands in the input as a chip: the input opens under it, or takes it where it
     * already is. */
    add(capture, view, kind = "capture") {
      if (!live()) win = create();
      if (!shown) {
        shown = true;
        openedAt = now();
        anchor = captureAnchor(capture);
        side = null;
        dragged = false;
        place();
      }
      send(`point-card:${kind}`, view);
      // A reset since the alert came cleared it from the page.
      if (alert) deliver(...alert);
      // macOS can take the panel off screen while Electron still calls it visible (a screen recorder, a Space change):
      // each capture puts it back in front.
      if (readyToShow() && win.isVisible()) { win.showInactive(); win.moveTop(); }
      present();
      // A page that has not drawn by now is stuck (a development server that reloaded under it): it loads again and is
      // told everything again.
      if (!drawn && !drawWatch) {
        drawWatch = setTimer(() => {
          drawWatch = null;
          if (!live() || !shown || drawn) return;
          log("point input did not draw; loading it again");
          win.webContents.reload();
        }, POINT_DRAW_WAIT_MS);
      }
    },
    send,
    sendUntilSeen,
    close,
    window: () => (live() ? win : null),
    isOpen: () => shown,
    busy: () => shown && mode.busy,
    destroy() {
      close();
      if (live()) win.destroy();
      win = null;
    },
  };
}
