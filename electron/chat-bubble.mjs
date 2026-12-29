import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import nativeText from "./native-text.cjs";
import skins from "./skin-overlay.cjs";

const require = createRequire(import.meta.url);
const { parseWindowState, resolveWindowState } = require("./window-state.cjs");

export const CHAT_BUBBLE = Object.freeze({ width: 120, height: 48, margin: 24, saveMs: 250, settleMs: 1000, recheckMs: 50 });
const SIZE = Object.freeze({ width: CHAT_BUBBLE.width, height: CHAT_BUBBLE.height });
const MASCOT_PX = 28;

/** The bubble's colours in a skin, as CSS declarations. */
function bubblePaint(skin) {
  const { menu, hairline, ink, inkSecondary, accent } = skins.SKIN_TOKENS[skin];
  return `color-scheme:${skins.skinIsLight(skin) ? "light" : "dark"};--menu:${menu};--hairline:${hairline};--ink:${ink};--ink2:${inkSecondary};--accent:${accent}`;
}

const bubbles = new WeakSet();
const bubblePages = new WeakSet();

export function isChatBubble(win) {
  return bubbles.has(win);
}

/** The bubble's own page. It has a fixed size, so the View menu's zoom commands leave it alone. */
export function isChatBubblePage(contents) {
  return bubblePages.has(contents);
}

/**
 * The saved record: whether the bubble is on, where it was last put, and the app's last skin.
 * Anything unreadable is off, with no place and no skin.
 */
export function chatBubbleRecord(raw) {
  const record = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const skin = skins.isKnownSkin(record.skin) ? record.skin : null;
  return { shown: record.shown === true, bounds: parseWindowState(record)?.bounds ?? null, ...(skin ? { skin } : {}) };
}

/** `workAreas` puts the primary display first. With no saved place, the bubble sits bottom-right of the primary display. */
export function chatBubbleBounds(saved, workAreas) {
  if (saved) {
    const { bounds } = resolveWindowState({ bounds: { ...saved, ...SIZE } }, workAreas, SIZE, SIZE);
    if (Number.isInteger(bounds.x) && Number.isInteger(bounds.y)) return bounds;
  }
  const area = workAreas[0] ?? { x: 0, y: 0, width: 1024, height: 768 };
  return {
    x: area.x + area.width - CHAT_BUBBLE.margin - CHAT_BUBBLE.width,
    y: area.y + area.height - CHAT_BUBBLE.margin - CHAT_BUBBLE.height,
    ...SIZE,
  };
}

export function chatBubbleHtml(iconBase64) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>MausBot</title><style>
:root{color-scheme:dark light}
body{${bubblePaint("midnight")}}
@media (prefers-color-scheme: light){body{${bubblePaint("daylight")}}}
*{box-sizing:border-box}html,body{margin:0;height:100%;background:transparent;overflow:hidden;font:13px/1.4 -apple-system,BlinkMacSystemFont,system-ui,sans-serif;color:var(--ink);-webkit-user-select:none;user-select:none}
#bubble{display:flex;align-items:center;gap:2px;height:100%;padding:0 7px 0 11px;border:1px solid var(--hairline);border-radius:${CHAT_BUBBLE.height / 2}px;background:var(--menu);-webkit-app-region:drag;cursor:grab}
#mascot{flex:none;width:${MASCOT_PX}px;height:${MASCOT_PX}px;margin-right:4px}#mascot img{width:${MASCOT_PX}px;height:${MASCOT_PX}px;object-fit:contain;display:block;-webkit-user-drag:none}
button{-webkit-app-region:no-drag;flex:none;width:32px;height:32px;display:grid;place-items:center;padding:0;border:0;border-radius:50%;background:transparent;color:var(--ink2);cursor:pointer}
button:hover{background:color-mix(in srgb,var(--ink) 8%,transparent);color:var(--ink)}button:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}button svg{pointer-events:none}
</style></head><body><div id="bubble"><div id="mascot"><img src="data:image/png;base64,${iconBase64}" alt=""></div><button id="open" type="button" aria-label="Open OpenMausBot" title="Open OpenMausBot"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6M21 3l-9 9M19 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5"/></svg></button><button id="hide" type="button" aria-label="Hide bubble" title="Hide bubble"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg></button></div><script>
function render(view){
  document.body.style.cssText=view.paint||"";
  for(const [id,word] of [["open",view.open],["hide",view.hide]]){const b=document.getElementById(id);if(word){b.setAttribute("aria-label",word);b.title=word;}}
}
document.getElementById("open").addEventListener("click",()=>window.bubble.open());
document.getElementById("hide").addEventListener("click",()=>window.bubble.hide());
</script></body></html>`;
}

/** The mascot as a PNG at twice its CSS size, for Retina displays. */
function mascotPng(nativeImage, iconPath) {
  const icon = nativeImage.createFromPath(iconPath);
  if (icon.isEmpty()) throw new Error(`no chat bubble icon at ${iconPath}`);
  return icon.resize({ width: 2 * MASCOT_PX, height: 2 * MASCOT_PX, quality: "best" }).toPNG().toString("base64");
}

/**
 * A small window that stays on top of other apps; its open button brings the main window back. `store` keeps
 * `{ shown, bounds, skin }` (desktop-prefs.mjs jsonFile). `onOpen` shows the main window on the chat it had open. `app`
 * keeps the bubble on screen when the app hides on macOS.
 */
export function createChatBubble({ BrowserWindow, screen, nativeImage, iconPath, store, onOpen, onChange = () => {}, app = null, windows = () => BrowserWindow.getAllWindows(), platform = process.platform, t = nativeText.englishText.t, log = () => {} }) {
  let record = { shown: false, bounds: null };
  try { record = chatBubbleRecord(store.read()); } catch {}
  let win = null;
  let loaded = false;
  // A launch that starts hidden paints no page, so the bubble starts in the skin it last saw.
  let skin = record.skin ?? null;
  let page = null;
  let saveTimer = null;
  const putAway = new Set();
  let settling = null;

  const live = target => target && !target.isDestroyed();
  const workAreas = () => {
    const primary = screen.getPrimaryDisplay();
    return [primary, ...screen.getAllDisplays().filter(display => display.id !== primary.id)].map(display => display.workArea);
  };

  function save() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    if (live(win)) record = { ...record, bounds: win.getBounds() };
    try {
      const { bounds, ...rest } = record;
      store.write(bounds ? record : rest);
    } catch (error) {
      log(`chat bubble save failed: ${error?.message ?? error}`);
    }
  }
  function saveSoon() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(save, CHAT_BUBBLE.saveMs);
    saveTimer.unref?.();
  }

  function stopSettling() {
    if (!settling) return;
    clearTimeout(settling.timer);
    clearInterval(settling.recheck);
    for (const [other, listener] of settling.listeners) if (live(other)) other.removeListener("show", listener);
    settling = null;
  }

  // AppKit: hiding the app hides all its windows, and ordering one in again unhides the app without activating it,
  // which brings back every window the hide took. Electron 43 on macOS reports some of them visible only after the
  // unhide returns, and with no show event, so the bubble looks again every recheckMs until settleMs has passed.
  function stayWhileAppHidden(target) {
    if (settling || win !== target || !app?.isHidden()) return;
    const others = windows().filter(other => live(other) && other !== target);
    const takeBack = other => {
      if (!live(other) || other.isMinimized()) return;
      putAway.add(other);
      other.hide();
    };
    const recheck = () => { for (const other of others) if (live(other) && other.isVisible()) takeBack(other); };
    settling = {
      listeners: others.map(other => { const listener = () => takeBack(other); other.on("show", listener); return [other, listener]; }),
      recheck: setInterval(recheck, CHAT_BUBBLE.recheckMs),
      timer: setTimeout(stopSettling, CHAT_BUBBLE.settleMs),
    };
    settling.recheck.unref?.();
    settling.timer.unref?.();
    target.showInactive();
    recheck();
  }

  function returnWindows() {
    stopSettling();
    const taken = [...putAway];
    putAway.clear();
    for (const other of taken) {
      if (!live(other)) continue;
      if (other.isFocusable()) other.show();
      else other.showInactive();
    }
  }
  if (platform === "darwin") app?.on("did-become-active", returnWindows);

  function paint() {
    if (!live(win) || !loaded) return;
    const payload = JSON.stringify({ open: t("native.tray.open"), hide: t("native.bubble.hide"), ...(skin ? { paint: bubblePaint(skin) } : {}) });
    win.webContents.executeJavaScript(`render(${payload})`).catch(() => {});
  }

  function create() {
    page ??= `data:text/html;charset=utf-8,${encodeURIComponent(chatBubbleHtml(mascotPng(nativeImage, iconPath)))}`;
    const mac = platform === "darwin";
    const target = new BrowserWindow({
      // Electron: "panel" is macOS only; on Windows "toolbar" keeps the bubble out of Alt+Tab.
      ...(mac ? { type: "panel" } : platform === "win32" ? { type: "toolbar" } : {}),
      ...chatBubbleBounds(record.bounds, workAreas()),
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      focusable: !mac,
      skipTaskbar: true,
      hasShadow: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      show: false,
      // Electron/macOS: lets a click on an inactive window reach the page.
      acceptFirstMouse: true,
      hiddenInMissionControl: true,
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: false,
        preload: fileURLToPath(new URL("./chat-bubble-preload.cjs", import.meta.url)),
      },
    });
    bubbles.add(target);
    bubblePages.add(target.webContents);
    target.excludedFromShownWindowsMenu = true;
    target.setAlwaysOnTop(true, "floating");
    // Electron/macOS: skipTransformProcessType keeps the Dock icon.
    target.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    target.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    target.webContents.on("will-navigate", event => event.preventDefault());
    target.webContents.on("did-finish-load", () => {
      if (win !== target) return;
      loaded = true;
      paint();
      target.showInactive();
    });
    target.webContents.on("ipc-message", (_event, channel) => {
      try {
        if (channel === "chat-bubble:open") { returnWindows(); onOpen(); }
        else if (channel === "chat-bubble:hide") bubble.set(false);
      } catch (error) {
        log(`chat bubble ${channel} failed: ${error?.message ?? error}`);
      }
    });
    target.on("move", saveSoon);
    target.on("close", () => { if (win === target) record = { ...record, bounds: target.getBounds() }; });
    if (mac) target.on("hide", () => setTimeout(() => stayWhileAppHidden(target), 0));
    // destroy() lets go of the window first, so only a close from outside, such as Ctrl+W on Windows and Linux, gets here.
    // It turns the bubble off, as its hide button does.
    target.on("closed", () => {
      if (win !== target) return;
      win = null;
      loaded = false;
      bubble.set(false);
    });
    target.loadURL(page).catch(() => {});
    return target;
  }

  function open() {
    if (live(win)) return;
    loaded = false;
    try {
      win = create();
    } catch (error) {
      win = null;
      log(`chat bubble unavailable: ${error?.message ?? error}`);
    }
  }

  function destroy() {
    const target = win;
    win = null;
    loaded = false;
    if (live(target)) target.destroy();
  }

  const bubble = {
    shown: () => record.shown,
    /** Turns the bubble on or off and keeps the choice for the next launch. */
    set(on) {
      if (on === record.shown && on === live(win)) return;
      if (!on && live(win)) record = { ...record, bounds: win.getBounds() };
      record = { ...record, shown: on };
      if (on) open();
      else destroy();
      save();
      onChange(on);
    },
    /** At launch: shows the bubble when it was on as the app last quit. */
    restore() {
      if (record.shown) open();
    },
    /** A page painted the app's skin (its id): the bubble takes its colours. */
    skin(id) {
      if (!skins.isKnownSkin(id) || id === skin) return;
      skin = id;
      record = { ...record, skin };
      save();
      paint();
    },
    relabel: paint,
    /** Quitting: the bubble closes, and stays on for the next launch. */
    close() {
      if (saveTimer) save();
      destroy();
    },
  };
  return bubble;
}
