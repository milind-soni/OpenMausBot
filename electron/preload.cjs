// contextIsolation stays on: the renderer sees only window.ogb, never Node or ipcRenderer.
const { contextBridge, ipcRenderer, webFrame, webUtils } = require("electron");

// Sandboxed preloads get Electron's restricted `require`, which cannot load sibling CommonJS files.
const desktopRemoteClient = process.argv.includes("--openmausbot-remote-client");

let pendingPackageInstallUrl = null;
const packageInstallListeners = new Set();
ipcRenderer.on("package:install", (_event, url) => {
  if (typeof url !== "string") return;
  pendingPackageInstallUrl = url;
  for (const listener of packageInstallListeners) listener(url);
});

let pendingChatLink = null;
const chatLinkListeners = new Set();
ipcRenderer.on("chat:open", (_event, link) => {
  if (typeof link !== "string") return;
  if (!chatLinkListeners.size) {
    pendingChatLink = link;
    return;
  }
  for (const listener of chatLinkListeners) listener(link);
});

// A new bot asked for from the person's other place is made only by a page that is listening soon after: held for a
// page still starting, then forgotten, so a sign-in document or an older page never makes one later.
const NEW_BOT_HELD_MS = 10_000;
let pendingNewBotAt = null;
const newBotListeners = new Set();
const hearNewBot = () => {
  pendingNewBotAt = null;
  void ipcRenderer.invoke("places-together:new-bot-heard").catch(() => {});
  for (const listener of newBotListeners) listener();
};
ipcRenderer.on("places-together:new-bot", () => {
  if (!newBotListeners.size) { pendingNewBotAt = Date.now(); return; }
  hearNewBot();
});
ipcRenderer.on("places-together:new-bot-cancel", () => { pendingNewBotAt = null; });
let pendingNotificationOpen = null;
const notificationDenyListeners = new Set();
ipcRenderer.on("desktop-notifications:deny", (_event, target) => {
  for (const listener of notificationDenyListeners) listener(target);
});
const notificationOpenListeners = new Set();
ipcRenderer.on("desktop-notifications:open", (_event, target) => {
  if (!notificationOpenListeners.size) {
    pendingNotificationOpen = target;
    return;
  }
  for (const listener of notificationOpenListeners) listener(target);
});

// Only fixed actions are retained, never a destination supplied by a renderer.
const FIXED_SETTINGS_ACTIONS = new Set(["organization", "cloud", "cloud-settings", "cloud-add", "cloud-add-howto",
  "overview", "devices", "phone", "ai", "bots", "desktops", "vault", "usage", "transfer", "storage", "data", "people", "customers", "installations", "account", "plan", "app", "general", "voice", "appearance", "privacy", "features"]);
let pendingSettingsAction = null;
const appSettingsListeners = new Set();
ipcRenderer.on("app:open-settings", (_event, section) => {
  const fixedSection = FIXED_SETTINGS_ACTIONS.has(section) ? section : undefined;
  if (fixedSection && !appSettingsListeners.size) pendingSettingsAction = fixedSection;
  if (!appSettingsListeners.size) return;
  pendingSettingsAction = null;
  for (const listener of appSettingsListeners) listener(fixedSection);
});

// The full bridge goes only to the local server's UI; a remote page gets the safe subset, and main enforces the same rule.
const localOrigin = process.argv.find((arg) => arg.startsWith("--omb-local-origin="))?.slice("--omb-local-origin=".length) ?? null;
const isLocalPage = !localOrigin || location.origin === localOrigin;
// The look of the page beside the window's rail, kept for the rail's page if it listens after main told it.
const railLookOf = (look) => (look && typeof look === "object" && typeof look.skin === "string" ? look : null);
let railLook = null;
if (isLocalPage) ipcRenderer.on("rail:look", (_event, look) => { railLook = railLookOf(look) ?? railLook; });
function hearRailLook(cb) {
  const handler = (_event, look) => { const told = railLookOf(look); if (told) cb(told); };
  ipcRenderer.on("rail:look", handler);
  // Main tells the look once the page loads, which can be before the page listens.
  if (railLook) cb(railLook);
  return () => ipcRenderer.removeListener("rail:look", handler);
}
// Likewise the page beside's news dot, for the rail's foot: null until that page says (main, electron/chrome-rail.mjs).
const railNews = (unread) => (typeof unread === "boolean" ? unread : null);
let railUnread = null;
if (isLocalPage) ipcRenderer.on("rail:unread", (_event, unread) => { railUnread = railNews(unread); });
// And where the rail's places sit as tabs in the top bar of the page beside, in the window's points: null at its left edge.
const tabsRoomOf = (room) => (room && typeof room === "object" ? { x: Number(room.x), width: Number(room.width), height: Number(room.height) } : null);
let railTabs = null;
if (isLocalPage) ipcRenderer.on("rail:tabs", (_event, room) => { railTabs = tabsRoomOf(room); });

// Electron's did-stop-loading can precede the first React commit while the new place reads its session.
let cancelPaint;
ipcRenderer.on("rail:check-paint", (_event, ticket) => {
  cancelPaint?.();
  const root = document.getElementById("root");
  let observer, frame;
  const stop = () => {
    observer?.disconnect();
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    cancelPaint = undefined;
  };
  const timer = setTimeout(stop, 30_000);
  cancelPaint = stop;
  const ready = () => {
    if (root && !root.firstElementChild) return;
    observer?.disconnect();
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        stop();
        ipcRenderer.send("rail:painted", ticket);
      });
    });
  };
  if (root && !root.firstElementChild) {
    observer = new MutationObserver(ready);
    observer.observe(root, { childList: true });
  } else ready();
});
const RAIL_ACTIONS = new Set(["team-map", "plan", "announcements", "shortcuts", "about", "usage"]);
// The rail's own page keeps its size whatever the zoom of this app's page: Chromium gives every page of a host the same
// zoom, the rail's included, so the rail takes it back out and stays as wide as its strip.
function railKeepsItsSize() {
  if (!isLocalPage || location.pathname !== "/rail" || typeof document === "undefined" || !document.documentElement) return;
  const zoom = Number(webFrame?.getZoomFactor?.()) || 1;
  document.documentElement.style.zoom = zoom === 1 ? "" : String(Math.round((1 / zoom) * 10000) / 10000);
}
if (typeof window !== "undefined") for (const type of ["resize", "DOMContentLoaded"]) window.addEventListener(type, railKeepsItsSize);
/** A page's typed array can arrive from another realm, where `instanceof Uint8Array` is false. */
const iconBytes = (value) => (ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : undefined);
const REMOTE_SAFE = new Set(["roomSpeech", "platform", "app", "getCapabilities", "onCapabilitiesChanged", "applySkin", "setUnreadCount", "permStatus", "workspaces", "rail", "cloudAdd", "cloudPlan", "cloudSendPage", "placesTogether", "accountSheet", "desktopNotices", "desktopNotifications", "desktopAnalytics", "desktopLanguage", "updatesConsent", "windowControls", "onOpenAppSettings", "windowFrame", "softwareRendering", "appUpdate", "lendComputer"]);
/** My Cloud's own page once it is the person's home (main checks the sender again): it is this app's page then. */
const HOME_PAGE = ["home", "onChatLink", "localApps", "onPackageInstall", "exportDiagnostics", "openLogsFolder", "openAtLogin", "callActive", "retryDelay"];
function mainConfirms(channel) {
  try { return ipcRenderer.sendSync(channel) === true; } catch { return false; }
}
/** The self-hosted server chosen as home (main checks the sender again): its page is this app's too, for the app-level keys only. */
const OWN_HOME_PAGE = ["exportDiagnostics", "openLogsFolder", "openAtLogin", "callActive", "retryDelay"];
function savedAnalyticsChoice() {
  try { const saved = ipcRenderer.sendSync("desktop-analytics:read"); return typeof saved === "boolean" ? saved : null; } catch { return null; }
}
let analyticsChoice;
function savedLanguageChoice() {
  try { const saved = ipcRenderer.sendSync("desktop-language:read"); return typeof saved === "string" ? saved : null; } catch { return null; }
}
let languageChoice;
const languageListeners = new Set();
ipcRenderer.on("desktop-language:changed", (_event, language) => {
  if (typeof language !== "string") return;
  languageChoice = language;
  for (const listener of languageListeners) listener(language);
});
const onHomePage = !isLocalPage && mainConfirms("home:page");
const onOwnHomePage = !isLocalPage && !onHomePage && mainConfirms("own-home:page");
const pointCloud = !isLocalPage && !desktopRemoteClient && process.platform === "darwin" && mainConfirms("point-and-ask:cloud");
const speechInput = id => { void ipcRenderer.invoke("speech:input", id).catch(() => {}); };
if ((isLocalPage || pointCloud) && !desktopRemoteClient && (process.platform === "darwin" || process.platform === "win32")) {
  try { const saved = localStorage.getItem("omb-microphone"); if (saved) speechInput(saved); } catch {}
  ipcRenderer.on("speech:capture", async ({ ports: [port] }, id) => {
    let stream, context, node, closed = false;
    const stop = error => {
      if (!closed && error?.name === "NotAllowedError") port.postMessage("microphone-denied");
      closed = true;
      stream?.getTracks().forEach(track => track.stop());
      node?.disconnect();
      if (context && context.state !== "closed") void context.close().catch(() => {});
      port.close();
    };
    port.onmessage = ({ data } = {}) => {
      if (!closed && data === "flush") {
        if (!node) { port.postMessage("flushed"); return stop(); }
        node.port.postMessage("flush");
        return void context.resume().catch(stop);
      }
      if (!closed && context && ["pause", "resume"].includes(data)) return void (data === "pause" ? context.suspend() : context.resume()).catch(stop);
      stop();
    };
    port.addEventListener?.("close", stop, { once: true });
    port.onmessageerror = stop;
    try {
      if (!id || typeof id !== "string") return stop();
      stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: id } } });
      const track = stream.getAudioTracks()[0];
      if (closed || track?.readyState !== "live" || track.getSettings().deviceId !== id) return stop();
      track.addEventListener("ended", stop, { once: true });
      context = new AudioContext({ sampleRate: 16000 });
      const source = `registerProcessor("speech-pcm", class extends AudioWorkletProcessor {
        constructor() { super();
          this.port.onmessage = () => { this.done = true; this.port.postMessage("flushed"); };
        }
        process([[samples]]) {
          if (this.done || !samples) return !this.done;
          const pcm = Int16Array.from(samples, x => Math.max(-32768, Math.min(32767, x * 32768)));
          this.port.postMessage(pcm.buffer, [pcm.buffer]);
          return true;
        } });`;
      const url = URL.createObjectURL(new Blob([source], { type: "application/javascript" }));
      try { await context.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
      if (closed) return;
      node = new AudioWorkletNode(context, "speech-pcm", { numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit" });
      node.onprocessorerror = stop;
      node.port.onmessage = ({ data }) => { if (!closed) port.postMessage(data, data === "flushed" ? [] : [data]); };
      context.createMediaStreamSource(stream).connect(node);
      await context.resume();
    } catch (error) { stop(error); }
  });
}
const remoteKeys = isLocalPage ? REMOTE_SAFE : new Set([
  ...REMOTE_SAFE,
  ...(!pointCloud && !desktopRemoteClient && process.platform === "darwin" && mainConfirms("point-and-ask:picker") ? ["pointAndAsk", "onChatLink"] : []),
  ...(pointCloud ? ["speechInput", "pointAndAsk", "pointCaptures", "onChatLink"] : []),
  ...(mainConfirms("update:offered") ? ["updater"] : []),
  ...(onHomePage ? HOME_PAGE : onOwnHomePage ? OWN_HOME_PAGE : []),
]);

// Keep in parity with shared/workspace-backup-client.ts (a sandboxed preload cannot import it).
const COMPANY_BACKUP_CLIENT_KEYS = [
  "omb-drafts", "omb-draft-attachments", "omb-draft-send-ids", "omb-draft-channel-modes",
  "omb-skin", "omb-show-threads", "omb-show-run-card", "omb-send-key", "omb-color-user-bubbles", "omb-chat-width", "openmausbot.sidebarDensity",
  "openmausbot.sidebarToolsLayout",
  "openmausbot.sidebarCollapsedSections.v1", "openmausbot.sidebarSectionOrder.v1",
  "omb-analytics-opt-out", "openmausbot.remote-voice.v1",
];
if (isLocalPage && !desktopRemoteClient && process.argv.includes("--omb-company-desktop=1")) {
  ipcRenderer.on("company-backups:collect-client-state", (_event, request) => {
    if (!request || typeof request.requestId !== "string" || !/^[a-f0-9-]{36}$/.test(request.requestId)) return;
    try {
      // Check the origin again; a later navigation must not export remote data.
      if (!localOrigin || location.origin !== localOrigin) throw new Error("Not the local workspace");
      const clientState = {};
      for (const key of COMPANY_BACKUP_CLIENT_KEYS) {
        const value = localStorage.getItem(key);
        if (value !== null) clientState[key] = value;
      }
      if (new TextEncoder().encode(JSON.stringify(clientState)).byteLength > 2 * 1024 ** 2) throw new Error("Browser state too large");
      ipcRenderer.send("company-backups:client-state", { requestId: request.requestId, clientState });
    } catch {
      ipcRenderer.send("company-backups:client-state", { requestId: request.requestId, unavailable: true });
    }
  });
}

// main passes app.getVersion(): a server's page carries that server's version, so About asks this for the app's own.
const appVersion = (process.argv.find((arg) => arg.startsWith("--omb-app-version="))?.slice("--omb-app-version=".length) ?? "").slice(0, 64);

/** ipcRenderer wraps a main-process throw in "Error invoking remote method"; the page shows the text verbatim. */
function invokeWithPlainError(channel, ...args) {
  return ipcRenderer.invoke(channel, ...args).catch((error) => {
    const message = String(error?.message ?? error);
    throw new Error(message.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, ""));
  });
}

/** A page's listener on one of main's channels, and the function that stops it. The page hears the one value main sends,
 * shaped by `take`, or nothing at all when `take` is null. */
function hear(channel, take = (value) => value) {
  return (cb) => {
    const handler = take === null ? () => cb() : (_event, value) => cb(take(value));
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  };
}

function hearState(channel, initial = channel) {
  return cb => {
    ipcRenderer.invoke(initial).then(value => cb(value)).catch(() => {});
    return hear(channel)(cb);
  };
}

const bridge = {
  platform: process.platform,
  retryDelay: (ms) => ipcRenderer.invoke("desktop:retry-delay", ms),
  /** Linux without a GPU (electron/linux-gpu.mjs): the page drops its backdrop blurs. */
  softwareRendering: process.argv.includes("--omb-software-rendering=1"),
  /** This app's version, and whether this page is this app's own (served by this computer, not a server from the Server menu). */
  app: { version: appVersion, ownPage: isLocalPage, ownHomePage: onOwnHomePage },
  // Safe on a cloud page: the person chooses in a native menu, or a circle of the rail main listed (only for this app's
  // page and a hosted Cloud's, never addresses), and only from their click; no saved-list reads, host files or secrets.
  workspaces: {
    warm: (action, key, value) => {
      if (typeof action !== "string" || action.length > 16 || (key != null && (typeof key !== "string" || key.length > 64)) ||
          (value != null && (typeof value !== "string" || value.length > 1048576))) return Promise.resolve(null);
      return ipcRenderer.invoke("workspaces:warm", action, key, value);
    },
    state: () => ipcRenderer.invoke("workspaces:state"),
    menu: (options) => ipcRenderer.invoke("workspaces:menu", ...(options?.from === "howto" ? ["howto"] : [])),
    line: () => ipcRenderer.invoke("workspaces:line"),
    places: () => ipcRenderer.invoke("workspaces:places"),
    open: (id) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("workspaces:open", String(id)) : Promise.reject(new Error("Choose a place to open it.")),
    add: (choice, link, code) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("workspaces:add", String(choice), ...(typeof link === "string" ? [link, ...(typeof code === "string" ? [code] : [])] : [])) : Promise.reject(new Error("Choose what to add.")),
    probe: (address, code) => ipcRenderer.invoke("workspaces:probe", String(address ?? ""), String(code ?? "")),
    tailscalePeers: () => ipcRenderer.invoke("workspaces:tailscale-peers"),
    // Back to This computer, from a saved server's sign-in page: one fixed place, only from the person's click.
    thisComputer: () => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("workspaces:this-computer") : Promise.reject(new Error("Choose This computer.")),
    // The colour of the place this page is (never another's): read, and changed only from the person's click.
    look: () => ipcRenderer.invoke("workspaces:look"),
    color: (swatch) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("workspaces:color", swatch === null ? null : String(swatch)) : Promise.reject(new Error("Choose a color.")),
    // The colour of a place the window's rail lists, from a click on the rail's own page (main refuses any other page).
    recolor: (id, swatch) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("workspaces:recolor", String(id), swatch === null ? null : String(swatch)) : Promise.reject(new Error("Choose a color.")),
    // Remove from list, for a Cloud the window's rail lists as removable, from a click on the rail's own page (main refuses any other page).
    remove: (id) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("workspaces:remove", String(id)) : Promise.reject(new Error("Choose Remove from list.")),
    // Rename a server saved by hand, from a click on the rail's own page (main refuses any other page).
    rename: (id, name) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("workspaces:rename", String(id), String(name)) : Promise.reject(new Error("Choose Rename.")),
    // Make a server of the person's own their bots' home, from a click on the rail's own page (main refuses any other page).
    makeHome: (id) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("workspaces:make-home", String(id)) : Promise.reject(new Error("Choose Make my home.")),
    // The ids of the servers main offers Make … my home for now (this computer's own page and the rail's only).
    homeOffers: () => ipcRenderer.invoke("workspaces:home-offers"),
    // Settings' place switch: how many places there are, and main's menu of them from the person's click.
    settingsPlaces: () => ipcRenderer.invoke("settings:places"),
    settingsMenu: (page) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("settings:place-menu", String(page ?? "")) : Promise.reject(new Error("Choose a place.")),
    // Show bots together (This computer and My Cloud together), from a click in a circle's menu on the rail's own page (main refuses any other page).
    together: (on) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("places-together:rail-set", on === true) : Promise.reject(new Error("Choose Show bots together.")),
    onChanged: hear("workspaces:changed", null),
    // A workspace of this computer's own, from a click on the rail's page or this computer's own page (main refuses any
    // other): a new one by its name and colour, and a name, colour or removal for one the rail lists.
    local: {
      create: (name, color) => isLocalPage || navigator.userActivation?.isActive === true
        ? ipcRenderer.invoke("workspaces:local-new", String(name), color === null || color === undefined ? null : String(color)) : Promise.reject(new Error("Choose a name.")),
      edit: (id, changes) => isLocalPage || navigator.userActivation?.isActive === true
        ? ipcRenderer.invoke("workspaces:local-edit", String(id), typeof changes?.name === "string" ? { name: changes.name } : { color: changes?.color === null || changes?.color === undefined ? null : String(changes.color) })
        : Promise.reject(new Error("Choose a change.")),
      remove: (id) => isLocalPage || navigator.userActivation?.isActive === true
        ? ipcRenderer.invoke("workspaces:local-remove", String(id)) : Promise.reject(new Error("Choose Remove.")),
    },
    // The Server menu's New workspace on this computer, for this computer's own page to ask its name.
    onNewLocal: hear("workspaces:new-local", null),
  },
  // The window's own rail (this app's page at /rail, beside every place's page): while a sheet of its own is open it
  // covers the window; the look of the page beside it comes from main, and whether that page draws the window's frame.
  rail: {
    // Older Cloud pages still query the desktop for the visibility control.
    state: async () => ({ available: false, hidden: false }),
    setHidden: async () => ({ available: false, hidden: false }),
    onState: () => () => {},
    drawsFrame: (drawn, height) => ipcRenderer.invoke("rail:draws-frame", drawn !== false, ...(typeof height === "number" ? [height] : [])),
    tabs: (room) => ipcRenderer.invoke("rail:tabs", tabsRoomOf(room)),
    // "Switch to This computer" on a Cloud's settings: only from the person's click, and only a settings page's name.
    openComputer: (page) => navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("rail:open-computer", typeof page === "string" && /^[a-z-]{1,32}$/.test(page) ? page : "")
      : Promise.reject(new Error("Choose Switch to This computer.")),
    onAct: cb => hear("rail:act")(action => { if (RAIL_ACTIONS.has(action)) cb(action); }),
    setUnread: (unread) => ipcRenderer.invoke("rail:unread", unread === true),
    showLook: (look) => ipcRenderer.send("rail:look", look),
    ...(isLocalPage ? {
      act: (action) => navigator.userActivation?.isActive === true && RAIL_ACTIONS.has(action)
        ? ipcRenderer.invoke("rail:act", action) : Promise.reject(new Error("Choose what to open.")),
      onUnread: (cb) => {
        const unsubscribe = hear("rail:unread", railNews)(cb);
        // The foot loads after the rail's page, and main may have told it already.
        if (railUnread !== null) cb(railUnread);
        return unsubscribe;
      },
      expand: (on) => ipcRenderer.invoke("rail:expand", on === true),
      onTabs: (cb) => {
        const unsubscribe = hear("rail:tabs", tabsRoomOf)(cb);
        cb(railTabs);
        return unsubscribe;
      },
      onLook: hearRailLook,
      // The older name, for a rail page of an earlier release: the skin of that look alone.
      onSkin: (cb) => hearRailLook((look) => cb(look.skin)),
      onFramed: hear("rail:framed", (framed) => framed === true),
    } : {}),
  },
  // The window's own frame, this desktop's choice for every page of its window; a server's page changes it only from the
  // person's click.
  windowFrame: {
    state: () => ipcRenderer.invoke("window-frame:state"),
    set: (on) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("window-frame:set", on === true) : Promise.reject(new Error("Choose to turn the window frame on or off.")),
  },
  // Buying another Cloud from the rail's ＋, on this app's page or a hosted Cloud's: plain words in, what the sheet says
  // out; the account, the token and the checkout page stay in main. Only from the person's click where it opens anything.
  cloudAdd: {
    state: () => ipcRenderer.invoke("cloud-add:state"),
    start: (tier, name, color, source) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-add:start", String(tier), String(name), color === null ? null : String(color), ...(source == null ? [] : [String(source)]))
      : Promise.reject(new Error("Choose Continue to checkout.")),
    reopen: () => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-add:reopen") : Promise.reject(new Error("Choose Reopen checkout.")),
    copyLink: () => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-add:copy-link") : Promise.reject(new Error("Choose Copy link.")),
    open: () => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-add:open") : Promise.reject(new Error("Choose Open to open it.")),
    interest: () => ipcRenderer.invoke("cloud-add:interest"),
    sheet: (open) => ipcRenderer.invoke("cloud-add:sheet", open === true),
    organization: (name, color) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-add:organization", String(name), color === null ? null : String(color)) : Promise.reject(new Error("Choose Create organization.")),
  },
  getCapabilities: () => ipcRenderer.invoke("desktop:capabilities"),
  onCapabilitiesChanged: hear("desktop:capabilities-changed"),
  /** The bearer stays in the main process and is never returned over this bridge. */
  remoteClient: {
    active: desktopRemoteClient,
    state: () => ipcRenderer.invoke("desktop-remote:state"),
    pair: (endpoint, code) => ipcRenderer.invoke("desktop-remote:pair", endpoint, code),
    disconnect: () => ipcRenderer.invoke("desktop-remote:disconnect"),
  },
  companion: {
    state: () => ipcRenderer.invoke("companion:state"),
    start: (routes) => ipcRenderer.invoke("companion:start", Array.isArray(routes) ? routes.filter((route) => typeof route === "string") : undefined),
    stop: () => ipcRenderer.invoke("companion:stop"),
    keepAwake: (enabled) => ipcRenderer.invoke("companion:keep-awake", enabled),
    refreshTailscale: () => ipcRenderer.invoke("companion:refresh-tailscale"),
    probeTailscale: () => ipcRenderer.invoke("companion:probe-tailscale"),
    setTailscale: (on) => ipcRenderer.invoke("companion:tailscale", on === true),
    setTailscaleComputers: (on) => ipcRenderer.invoke("companion:tailscale-computers", on === true),
    setRoute: (route, on) => ipcRenderer.invoke("companion:route", String(route), on === true),
    dismissNotice: (route) => ipcRenderer.invoke("companion:notice-dismiss", String(route)),
    pairing: (open, expectedToken) => ipcRenderer.invoke("companion:pairing", open, expectedToken),
    cloudDesktop: (deviceId, allowed) => ipcRenderer.invoke("companion:cloud-desktop", deviceId, allowed),
    browserControl: (deviceId, allowed) => ipcRenderer.invoke("companion:browser-control", deviceId, allowed),
    revoke: (deviceId) => ipcRenderer.invoke("companion:revoke", deviceId),
    renewPairing: () => ipcRenderer.invoke("companion:pairing-renew"),
    routes: (deviceId, routes) => ipcRenderer.invoke("companion:routes", deviceId, routes),
  },
  routines: {
    wakeState: () => ipcRenderer.invoke("routines:wake-state"),
    keepAwake: (enabled) => ipcRenderer.invoke("routines:keep-awake", enabled),
  },
  /** Secrets stay in the main process; the renderer sees only status and narrow actions. */
  companionAccount: {
    state: () => ipcRenderer.invoke("companion-account:state"),
    requestCode: (email) => ipcRenderer.invoke("companion-account:request-code", email),
    verifyCode: (email, code) => ipcRenderer.invoke("companion-account:verify-code", email, code),
    retry: () => ipcRenderer.invoke("companion-account:retry"),
    prepare: () => ipcRenderer.invoke("companion-account:prepare"),
    signOut: () => ipcRenderer.invoke("companion-account:sign-out"),
  },
  /** Full/Custom never go through the loopback API, only the embedded server's private utilityProcess port. */
  approvals: {
    setMode: (botId, mode, options) => ipcRenderer.invoke("approvals:set-trusted-mode", botId, mode, options),
  },
  localControl: {
    status: () => ipcRenderer.invoke("cua:linux-status"),
    enable: () => ipcRenderer.invoke("cua:linux-enable"),
    disable: () => ipcRenderer.invoke("cua:linux-disable"),
    retry: () => ipcRenderer.invoke("cua:linux-retry"),
    permissionPrompts: () => ipcRenderer.invoke("cua:permission-prompts-get"),
    setPermissionPromptsDisabled: (disabled) => ipcRenderer.invoke("cua:permission-prompts-set", disabled === true),
  },
  /** Arms exactly one display-media request from the current renderer frame. */
  beginScreenPreviewIntent: () => ipcRenderer.sendSync("screen:preview-intent"),
  screenFrame: () => ipcRenderer.invoke("screen:frame"),
  /** Physical USB devices only; network ADB is deliberately excluded. */
  androidDevice: {
    status: () => ipcRenderer.invoke("android-device:status"),
    frame: (serial) => ipcRenderer.invoke("android-device:frame", serial),
    input: (serial, payload) =>
      ipcRenderer.invoke("android-device:input", serial, payload).then(() => undefined),
  },
  meetingAccess: () => ipcRenderer.invoke("perm:meeting"),
  ...((!isLocalPage || desktopRemoteClient) && process.platform === "darwin" && mainConfirms("room-speech:available") ? {
    roomSpeech: {
      ownCloud: true,
      begin: (key, room, thread, direct, meetingId) => navigator.userActivation?.isActive === true
        ? ipcRenderer.invoke("room-speech:call", direct === true ? "direct" : "begin", key, room, thread, undefined, meetingId) : Promise.resolve(false),
      listen: (key, endpointMs) => ipcRenderer.invoke("room-speech:call", "listen", key, null, null, endpointMs),
      pause: key => ipcRenderer.invoke("room-speech:call", "pause", key),
      stop: key => ipcRenderer.invoke("room-speech:call", "stop", key),
      subscribe: (key, report) => {
        const listener = (_event, target, status, reason) => { if (key === target) report(status, reason); };
        ipcRenderer.on("room-speech:status", listener);
        return () => ipcRenderer.removeListener("room-speech:status", listener);
      },
    },
  } : {}),
  speechInput,
  speechStart: (options) => ipcRenderer.invoke("speech:start", options),
  speechStop: () => ipcRenderer.invoke("speech:stop"),
  speechFinish: () => ipcRenderer.invoke("speech:finish"),
  ...(process.platform === "darwin" ? { speechTurn: (turn) => ipcRenderer.invoke("speech:turn", turn) } : {}),
  onSpeechTranscript: hear("speech:transcript"),
  onSpeechEnd: hear("speech:end"),
  talkShortcut: {
    state: () => ipcRenderer.invoke("talk-shortcut:state"),
    set: (change) => ipcRenderer.invoke("talk-shortcut:set", {
      ...(typeof change?.enabled === "boolean" ? { enabled: change.enabled } : {}),
      ...(typeof change?.key === "string" ? { key: change.key } : {}),
    }),
  },
  ...(process.platform === "darwin" ? { pointAndAsk: {
    state: () => ipcRenderer.invoke("point-and-ask:state"),
    set: (enabled, pointScope) => (isLocalPage && !desktopRemoteClient) || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("point-and-ask:set", { enabled: enabled === true, ...(typeof pointScope === "string" && { pointScope }) }) : Promise.reject(new Error("Choose Show and tell.")),
    ...(isLocalPage ? { voice: (action, id) => ipcRenderer.invoke("local-voice", { action: String(action), id: typeof id === "string" ? id : null }) } : {}),
  } } : {}),
  callActive: (active) => ipcRenderer.invoke("call:active", active === true).then(() => undefined),
  onOpenAppSettings: (cb) => {
    appSettingsListeners.add(cb);
    queueMicrotask(() => {
      const section = pendingSettingsAction;
      if (!section || !appSettingsListeners.size) return;
      pendingSettingsAction = null;
      for (const listener of appSettingsListeners) listener(section);
    });
    return () => appSettingsListeners.delete(cb);
  },
  /** Electron 32 removed File.path, and only the preload can ask. */
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return "";
    }
  },
  /** No screen field: macOS 15+ caches that status per process, so it would lie after a grant. */
  permStatus: () => ipcRenderer.invoke("perm:status"),
  permRequestMic: () => ipcRenderer.invoke("perm:request-mic"),
  permOpenSettings: (pane) => ipcRenderer.invoke("perm:open-settings", pane),
  relaunch: () => ipcRenderer.invoke("desktop:relaunch"),

  openInstallTerminal: (command) => ipcRenderer.invoke("engine:open-terminal", command),
  copyText: (text) => ipcRenderer.invoke("clipboard:write-text", text),
  /** Unlike window.open, this still works after an asynchronous API request. */
  openExternal: (url) => ipcRenderer.invoke("desktop:open-external", url),
  applySkin: (skin) => ipcRenderer.invoke("desktop:skin", skin),
  windowControls: {
    minimize: () => ipcRenderer.invoke("window:minimize"),
    toggleMaximize: () => ipcRenderer.invoke("window:toggle-maximize"),
    close: () => ipcRenderer.invoke("window:close"),
    state: () => ipcRenderer.invoke("window:state"),
    onMaximizedChanged: hear("window:maximized-changed"),
  },
  onPackageInstall: (cb) => {
    packageInstallListeners.add(cb);
    if (pendingPackageInstallUrl) cb(pendingPackageInstallUrl);
    return () => packageInstallListeners.delete(cb);
  },
  onChatLink: (cb) => {
    chatLinkListeners.add(cb);
    if (pendingChatLink) {
      const link = pendingChatLink;
      pendingChatLink = null;
      cb(link);
    }
    return () => chatLinkListeners.delete(cb);
  },
  localApps: {
    openWindow: (id) => ipcRenderer.invoke("local-apps:open-window", id),
    openChat: (link) => ipcRenderer.invoke("local-apps:open-chat", link),
  },
  /** A chat of this computer's page in a window of its own: the chat without the sidebar (openmausbot://thread/<id>?bot=<id>). */
  chatPopout: {
    open: (link) => ipcRenderer.invoke("chat-popout:open", link),
  },
  setUnreadCount: (count) => ipcRenderer.send("desktop:unread-count", count),
  desktopViewer: {
    open: (url, title, contextId) => ipcRenderer.invoke("desktop-viewer:open", url, title, contextId),
    close: (contextId) => ipcRenderer.invoke("desktop-viewer:close", contextId),
    currentState: () => ipcRenderer.invoke("desktop-viewer:state-now"),
    onState: hear("desktop-viewer:state"),
  },
  desktopWorkspace: {
    open: (input) => ipcRenderer.invoke("desktop-workspace:open", input),
    layout: (items) => ipcRenderer.invoke("desktop-workspace:layout", items),
    setInteractive: (contextId) => ipcRenderer.invoke("desktop-workspace:set-interactive", contextId),
    close: (contextId) => ipcRenderer.invoke("desktop-workspace:close", contextId),
    onState: hear("desktop-workspace:state"),
  },
  // This computer's page only: where a bot's Browser panel shows its native browser view.
  browserPane: {
    show: (input) => ipcRenderer.invoke("browser-pane:show", input),
    hold: (input) => ipcRenderer.invoke("browser-pane:hold", input),
  },
  // This computer's page only: a site's sign-in from the person's own browsers into a bot's, which they start themselves.
  browserCookies: {
    sources: () => ipcRenderer.invoke("browser-cookies:sources"),
    offer: (input) => ipcRenderer.invoke("browser-cookies:offer", input),
    import: (input) => ipcRenderer.invoke("browser-cookies:import", input),
  },
  pickFolder: (current) => ipcRenderer.invoke("desktop:pick-folder", current),
  pickSkillFolder: () => ipcRenderer.invoke("desktop:pick-skill-folder"),
  exportDiagnostics: () => ipcRenderer.invoke("desktop:export-diagnostics"),
  saveFile: (filePath) => invokeWithPlainError("desktop:save-file", filePath),
  openMessageMedia: (route) => ipcRenderer.invoke("desktop:open-message-media", route),
  revealInFolder: (filePath) => ipcRenderer.invoke("desktop:reveal-file", filePath),
  openFolder: (folderPath) => ipcRenderer.invoke("desktop:open-folder", folderPath),
  openHtmlInBrowser: (source, name) => invokeWithPlainError("desktop:open-html", source, name),
  // This app's own logs folder (server.log, desktop-crashes.log, updater.log); the page names no path.
  openLogsFolder: () => ipcRenderer.invoke("desktop:open-logs"),
  alwaysOnHome: {
    state: () => ipcRenderer.invoke("always-on-home:state"),
    set: on => ipcRenderer.invoke("always-on-home:set", on === true),
  },
  // A server's page (My Cloud's or a self-hosted home's) switches it either way only from the person's click.
  openAtLogin: {
    state: () => ipcRenderer.invoke("open-at-login:state"),
    set: on => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("open-at-login:set", on === true) : Promise.reject(new Error("Use the switch to change whether OpenMausBot opens at login.")),
  },
  setCredential: (name, value, options) => ipcRenderer.invoke("credential:set", name, value, options),
  // Saved keys this launch could not read, and "Reset saved keys" (main asks the person first, then restarts).
  credentialStore: {
    unreadable: () => ipcRenderer.invoke("credential-store:unreadable"),
    reset: () => ipcRenderer.invoke("credential-store:reset"),
  },

  // A server's page from the Server menu, once that server is newer than this app, asks for this app's own update from
  // the person's click. It learns only what was done; main asks in a dialog of its own before anything restarts.
  appUpdate: {
    request: () => navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("update:for-server-page") : Promise.reject(new Error("Choose Update app.")),
  },

  updater: {
    check: () => ipcRenderer.invoke("update:check"),
    install: () => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("update:install") : Promise.reject(new Error("Choose Restart to update.")),
    setAutomatic: (on) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("update:set-automatic", on === true) : Promise.reject(new Error("Use the switch to change automatic updates.")),
    seen: () => ipcRenderer.invoke("update:seen"),
    onState: hearState("update:state", "update:get-state"),
  },

  /** Update all on Settings → Devices: this app's own page only (never REMOTE_SAFE; main checks the sender again). */
  updateAll: {
    survey: (fresh) => ipcRenderer.invoke("update-all:survey", fresh === true),
    start: (ids, withApp, engines) => ipcRenderer.invoke("update-all:start", ids, withApp === true, Array.isArray(engines) ? engines : []),
    retry: (id) => ipcRenderer.invoke("update-all:retry", id),
    onState: hearState("update-all:state"),
  },

  /** MausBot, the Chrome extension, signing in through this app: this app's own page only (never REMOTE_SAFE; main checks
   * the sender again). `connect(id, code)`: the person typed MausBot's code for waiting request `id`; main has the server
   * check it, then gathers its grants and allows it. */
  extensionLogin: {
    connect: (id, code) => ipcRenderer.invoke("extension-login:connect", String(id), String(code ?? "")),
  },

  /** Add a server over ssh, on Settings → Devices: this app's own page only (never REMOTE_SAFE; main checks the sender
   * again). `start({ target, name?, sshPort?, port?, folder? })`; `onState` and `onTunnels` call back at once and on each
   * change. */
  serverInstall: {
    hosts: () => ipcRenderer.invoke("server-install:hosts"),
    start: (input) => ipcRenderer.invoke("server-install:start", input),
    cancel: () => ipcRenderer.invoke("server-install:cancel"),
    reconnect: (id) => ipcRenderer.invoke("server-install:reconnect", String(id)),
    uninstall: (id, removeData) => ipcRenderer.invoke("server-install:uninstall", String(id), removeData === true),
    onState: hearState("server-install:state"),
    onTunnels: hearState("server-install:tunnels"),
  },

  /** Saved apps as launchers on this computer: this app's own page only (never REMOTE_SAFE; main checks the sender
   * again). `install({ id, name, iconPng?, desktopShortcut? })`, `uninstall(id)`, `addToDesktop(id)`, `removeFromDesktop(id)`,
   * `list()`, `cleanup(ids)` (every saved app's id). */
  appInstall: {
    install: (input) => ipcRenderer.invoke("app-install:install", {
      id: input?.id, name: input?.name, iconPng: iconBytes(input?.iconPng), desktopShortcut: input?.desktopShortcut === true,
    }),
    uninstall: (id) => ipcRenderer.invoke("app-install:uninstall", id),
    addToDesktop: (id) => ipcRenderer.invoke("app-install:add-to-desktop", id),
    removeFromDesktop: (id) => ipcRenderer.invoke("app-install:remove-from-desktop", id),
    list: () => ipcRenderer.invoke("app-install:list"),
    cleanup: (ids) => ipcRenderer.invoke("app-install:cleanup", Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : null),
  },

  /** A remote page may read the list but never change where this window goes. */
  environments: {
    state: () => ipcRenderer.invoke("environments:state"),
    switch: (id) => ipcRenderer.invoke("environments:switch", id),
    // The ＋'s New bot on…: that saved place opens and makes the bot itself, only from the person's click.
    newBotThere: (id) => navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("environments:new-bot-there", String(id)) : Promise.reject(new Error("Choose where the new bot lives.")),
    addFromLink: (link, name) => ipcRenderer.invoke("environments:add-from-link", link, name),
    create: (name, dataDir) => ipcRenderer.invoke("environments:create", name, dataDir),
    pickDir: () => ipcRenderer.invoke("environments:pick-dir"),
    forget: (id, purge) => ipcRenderer.invoke("environments:forget", id, purge === true),
    status: () => ipcRenderer.invoke("environments:status"),
    retry: (id) => ipcRenderer.invoke("environments:retry", ...(typeof id === "string" ? [id] : [])),
    onStatus: hear("environments:status-changed", null),
    onOpenSettings: hear("workspaces:open-settings"),
  },
  cloudAccount: process.argv.includes("--omb-company-desktop=1") ? {
    state: () => ipcRenderer.invoke("cloud-account:state"),
    begin: () => ipcRenderer.invoke("cloud-account:begin"),
    signInAgain: () => ipcRenderer.invoke("cloud-account:signInAgain"),
    reopen: () => ipcRenderer.invoke("cloud-account:reopen"),
    cancel: () => ipcRenderer.invoke("cloud-account:cancel"),
    refresh: () => ipcRenderer.invoke("cloud-account:refresh"),
    signOut: () => ipcRenderer.invoke("cloud-account:signOut"),
    openDashboard: () => ipcRenderer.invoke("cloud-account:openDashboard"),
    offer: () => ipcRenderer.invoke("cloud-account:offer"),
    checkout: (plan, source) => ipcRenderer.invoke("cloud-account:checkout", String(plan), String(source)),
    // The buying sheet: plain text in, outcomes out; the attempt, the token and the checkout page stay in main.
    signInStart: email => ipcRenderer.invoke("cloud-account:signInStart", String(email)),
    signInVerify: code => ipcRenderer.invoke("cloud-account:signInVerify", String(code)),
    signInCancel: () => ipcRenderer.invoke("cloud-account:signInCancel"),
    resetSaved: () => ipcRenderer.invoke("cloud-account:resetSaved"),
    reopenCheckout: (plan, source) => ipcRenderer.invoke("cloud-account:reopenCheckout", String(plan), String(source)),
    copyCheckoutLink: () => ipcRenderer.invoke("cloud-account:copyCheckoutLink"),
    interest: () => ipcRenderer.invoke("cloud-account:interest"),
    look: () => ipcRenderer.invoke("cloud-account:look"),
    setLook: (name, color) => ipcRenderer.invoke("cloud-account:setLook", String(name), String(color)),
    sheet: open => ipcRenderer.invoke("cloud-account:sheet", open === true),
    readySeen: () => ipcRenderer.invoke("cloud-account:readySeen"),
    connectHome: () => ipcRenderer.invoke("cloud-account:connectHome"),
    connectHomeForPhone: () => ipcRenderer.invoke("cloud-account:connectHomeForPhone"),
    openTeam: teamId => ipcRenderer.invoke("cloud-account:openTeam", String(teamId)),
    // Cancel trial / Cancel plan and Keep my plan: the survey's words only; main names the Cloud from the verified session.
    cancelPlan: survey => ipcRenderer.invoke("cloud-account:cancelPlan", survey ?? null),
    keepPlan: () => ipcRenderer.invoke("cloud-account:keepPlan"),
    onState: hear("cloud-account:state-changed"),
    files: {
      state: () => ipcRenderer.invoke("files:state"),
      pickFolder: () => ipcRenderer.invoke("files:pick"),
      checkFolders: paths => ipcRenderer.invoke("files:check", paths),
      share: token => ipcRenderer.invoke("files:share", token),
      stopSharing: folderId => ipcRenderer.invoke("files:stop", folderId),
      answerDeletes: (folderId, remove) => ipcRenderer.invoke("files:deletes", folderId, remove),
      locate: folderId => ipcRenderer.invoke("files:locate", folderId),
      setOutputs: enabled => ipcRenderer.invoke("files:outputs", enabled),
      open: target => ipcRenderer.invoke("files:open", target),
      moreSpace: () => ipcRenderer.invoke("files:more-space"),
      onState: hear("files:state-changed"),
    },
  } : undefined,
  // Either page: the one-time move's line.
  cloudSendPage: process.argv.includes("--omb-company-desktop=1") ? {
    notice: () => ipcRenderer.invoke("cloud-send:notice"), dismiss: signature => ipcRenderer.invoke("cloud-send:dismiss", String(signature)),
    moveRetry: () => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-send:move-retry") : Promise.reject(new Error("Choose Try again to move.")),
    // My Cloud's page: a bot of its moving into one of its person's teams.
    teams: () => ipcRenderer.invoke("cloud-send:teams"),
    moveToTeam: (botId, teamId, name) => navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-send:team-move", String(botId), String(teamId), String(name ?? "")) : Promise.reject(new Error("Choose Move to move the bot.")),
    moveToTeamCoded: (botId, teamId, name) => navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-send:team-move-coded", String(botId), String(teamId), String(name ?? "")) : Promise.reject(new Error("Choose Move to move the bot.")),
    teamRetry: () => navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-send:team-retry") : Promise.reject(new Error("Choose Try again to move.")),
    openTeam: teamId => ipcRenderer.invoke("cloud-send:team-open", String(teamId)),
    // A team's own page: its person's bots on My Cloud, and one moved in once they agree in main's own confirm.
    teamBring: () => ipcRenderer.invoke("cloud-send:team-bring"),
    teamBringMove: botId => navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-send:team-bring-move", String(botId)) : Promise.reject(new Error("Choose Move to move the bot.")), teamBringStatus: () => ipcRenderer.invoke("cloud-send:team-bring-status"),
    // Which of this computer's bots move to My Cloud: asked on either page, and only from the person's click on My Cloud's.
    botMoveState: () => ipcRenderer.invoke("cloud-send:bot-move-state"),
    botChoices: () => ipcRenderer.invoke("cloud-send:bot-choices"),
    // `options`: what the move step chose to lend (main asks its own dialog before commands are lent).
    moveBots: (ids, options) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-send:move-bots", Array.isArray(ids) ? ids.map(String) : [], { folder: options?.folder !== false, commands: options?.commands === true, code: options?.code === true })
      : Promise.reject(new Error("Choose which bots move.")),
    moveChanges: ids => ipcRenderer.invoke("cloud-send:move-changes", Array.isArray(ids) ? ids.map(String) : []),
    moveCode: ids => ipcRenderer.invoke("cloud-send:move-code", Array.isArray(ids) ? ids.map(String) : []),
    moveEverything: () => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-send:move-everything") : Promise.reject(new Error("Choose which bots move.")),
    botMoveRetry: botId => ipcRenderer.invoke("cloud-send:bot-move-retry", ...(typeof botId === "string" ? [botId] : [])), openMyCloud: () => ipcRenderer.invoke("cloud-send:open-my-cloud"),
    // This computer's page only (main refuses any other): Copy my bots to My Cloud, its offer and its outcome.
    ...Object.fromEntries(["state", "start", "preview", "decline", "seen"].map(name => [`copy${name[0].toUpperCase()}${name.slice(1)}`, () => ipcRenderer.invoke(`cloud-copy:${name}`)])),
    // Settings → MausBot Cloud, Advanced: "Keep this computer's bots on this computer".
    keepHere: () => ipcRenderer.invoke("one-home:keep"),
    setKeepHere: on => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("one-home:keep-set", on === true) : Promise.reject(new Error("Turn the switch to keep this computer's bots here.")),
    onNotice: hear("cloud-send:notice-changed"),
  } : undefined,
  // This computer's page only (main answers nothing anywhere else): one bot moved to a server of the person's own.
  placeMove: process.argv.includes("--omb-company-desktop=1") && isLocalPage ? {
    state: () => ipcRenderer.invoke("place-move:state"),
    facts: (botId, key) => ipcRenderer.invoke("place-move:facts", String(botId), String(key)),
    start: (botId, key) => ipcRenderer.invoke("place-move:start", String(botId), String(key)),
    cancel: botId => ipcRenderer.invoke("place-move:cancel", String(botId)),
    retry: botId => ipcRenderer.invoke("place-move:retry", ...(typeof botId === "string" ? [botId] : [])),
    seen: botId => ipcRenderer.invoke("place-move:seen", String(botId)),
    open: key => ipcRenderer.invoke("place-move:open", String(key)),
    ask: (card, key) => ipcRenderer.invoke("place-move:ask", { id: String(card?.id), botId: String(card?.botId), bot: String(card?.bot), code: Array.isArray(card?.code) ? card.code.map(String) : card?.code ? [] : null }, String(key)),
    onChanged: hear("place-move:changed", null),
  } : undefined,
  // This computer's page and My Cloud's own page (main refuses any other): the other one's bots, listed beside this one's.
  placesTogether: process.argv.includes("--omb-company-desktop=1") ? {
    state: () => ipcRenderer.invoke("places-together:state"),
    set: (on, from) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("places-together:set", on === true, ...(from === "notice" ? ["notice"] : [])) : Promise.reject(new Error("Turn the switch to list both places' bots.")),
    open: (botId, place) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("places-together:open", String(botId), ...(typeof place === "string" ? [place] : [])) : Promise.reject(new Error("Choose a bot to open it.")),
    placeOnRail: key => (isLocalPage ? ipcRenderer.invoke("places-together:place-on-rail", String(key)) : Promise.resolve(null)),
    // A bot of My Cloud, or of a server of the person's own (`key`), opened in this computer's window (main readies the
    // session this computer's server forwards it with).
    setPlace: (key, on) => (isLocalPage ? ipcRenderer.invoke("places-together:place", String(key), on === true) : Promise.reject(new Error("Turn a place on or off from this computer's page."))),
    cloudAwake: () => (isLocalPage ? ipcRenderer.invoke("places-together:cloud-awake") : Promise.resolve(false)),
    openInPlace: (botId, fresh, key) => (isLocalPage ? ipcRenderer.invoke("places-together:open-in-place", ...(typeof key === "string" && key !== "cloud" ? [key] : []), String(botId), fresh === true) : Promise.resolve({ ok: false })),
    // Where the person dragged bots in the one list: main keeps it beside the switch, and checks every entry.
    arrange: entries => ipcRenderer.invoke("places-together:arrange", Array.isArray(entries) ? entries.slice(0, 2000) : []),
    onChanged: hear("places-together:changed", null),
    // The notice of the default was drawn on this page, and the person closed it (main answers this computer's page only).
    noticeShown: () => ipcRenderer.invoke("places-together:notice-shown"),
    noticeDone: () => ipcRenderer.invoke("places-together:notice-done"),
    setCommands: on => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("places-together:commands", on === true) : Promise.reject(new Error("Turn the switch to let My Cloud's bots run commands.")),
    commandsBetween: () => (isLocalPage ? ipcRenderer.invoke("places-together:commands-between") : Promise.resolve([])),
    // Turning one on lets a place run commands on another: only from the person's own click in Settings.
    setCommandsBetween: (from, to, on) => (isLocalPage && (on !== true || navigator.userActivation?.isActive === true) ? ipcRenderer.invoke("places-together:set-commands-between", String(from), String(to), on === true) : Promise.reject(new Error("Choose this from Settings on this computer's page."))),
    newBotChoice: () => ipcRenderer.invoke("places-together:new-bot-choice"),
    newBot: place => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("places-together:new-bot", ...(typeof place === "string" ? [place] : [])) : Promise.reject(new Error("Choose where the new bot lives.")),
    onNewBot: cb => {
      newBotListeners.add(cb);
      if (pendingNewBotAt !== null && Date.now() - pendingNewBotAt <= NEW_BOT_HELD_MS) hearNewBot();
      pendingNewBotAt = null;
      return () => newBotListeners.delete(cb);
    },
  } : undefined,
  // This computer's page only (never in REMOTE_SAFE, and main refuses any other): bots in two places, brought together on one.
  twoPlaces: {
    state: () => ipcRenderer.invoke("two-places:state"),
    accept: key => ipcRenderer.invoke("two-places:accept", String(key)),
    dismiss: key => ipcRenderer.invoke("two-places:dismiss", String(key)),
    onChanged: hear("two-places:changed", null),
  },
  // Who is signed in on this device: this app's own pages only (main checks the sender). No token ever comes through here.
  accounts: process.argv.includes("--omb-company-desktop=1") ? {
    list: () => ipcRenderer.invoke("accounts:list"),
    signOut: id => ipcRenderer.invoke("accounts:sign-out", String(id)),
    addStart: email => ipcRenderer.invoke("accounts:add-start", String(email)),
    addVerify: code => ipcRenderer.invoke("accounts:add-verify", String(code)),
    addBrowser: () => ipcRenderer.invoke("accounts:add-browser"),
    addReopen: () => ipcRenderer.invoke("accounts:add-reopen"),
    addResult: () => ipcRenderer.invoke("accounts:add-result"),
    addCancel: () => ipcRenderer.invoke("accounts:add-cancel"),
    sheetPending: () => ipcRenderer.invoke("accounts:sheet-pending"),
    sheetClosed: () => ipcRenderer.invoke("accounts:sheet-closed"),
    onChanged: hear("accounts:changed", null),
    onOpenSheet: hear("accounts:open-sheet", (request) => request && typeof request === "object" ? request : {}),
  } : undefined,
  // Any place's page: opens the accounts sheet on the rail's page, from the person's click. The page learns nothing of them.
  accountSheet: process.argv.includes("--omb-company-desktop=1") ? {
    offered: () => ipcRenderer.invoke("accounts:offered"),
    who: () => ipcRenderer.invoke("accounts:who"),
    open: () => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("accounts:open") : Promise.reject(new Error("Choose your account to open it.")),
  } : undefined,
  cloudPlan: process.argv.includes("--omb-company-desktop=1") ? {
    state: () => ipcRenderer.invoke("cloud-plan:state"),
    manage: () => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-plan:manage") : Promise.reject(new Error("Choose Manage to open your Plan page.")),
    signIn: () => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("home:sign-in") : Promise.reject(new Error("Choose Sign in to sign in again.")),
    noticeSeen: () => ipcRenderer.invoke("cloud-plan:notice-seen"),
    plans: () => ipcRenderer.invoke("cloud-plan:plans"),
    // The usage meter's Upgrade: both only from the person's click (Upgrade, then the confirm's Upgrade), never by themselves.
    upgradePreview: (plan, source) => navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-plan:upgrade-preview", String(plan), String(source)) : Promise.reject(new Error("Choose Upgrade to see the price.")),
    upgrade: (plan, source) => navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-plan:upgrade", String(plan), String(source)) : Promise.reject(new Error("Choose Upgrade to change your plan.")),
    // Cancel trial / Cancel plan and Keep my plan: only from the person's click; the survey's words only, main names the Cloud.
    cancel: survey => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-plan:cancel", survey ?? null) : Promise.reject(new Error("Choose Cancel to cancel your plan.")),
    keep: () => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-plan:keep") : Promise.reject(new Error("Choose Keep my plan to keep it.")),
    // The room card's Not now, and Restart now after its upgrade: only from the person's click.
    roomNotNow: id => navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-plan:room-not-now", String(id)) : Promise.reject(new Error("Choose Not now.")),
    restartNow: () => navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-plan:restart-now") : Promise.reject(new Error("Choose Restart now to restart the Cloud.")),
  } : undefined,
  organization: process.argv.includes("--omb-company-desktop=1") ? {
    settingsOpened: () => ipcRenderer.invoke("organization:settings-opened"),
    state: () => ipcRenderer.invoke("organization:state"),
    begin: input => ipcRenderer.invoke("organization:begin", input),
    reopen: () => ipcRenderer.invoke("organization:reopen"),
    cancelEnrollment: () => ipcRenderer.invoke("organization:cancel"),
    refresh: () => ipcRenderer.invoke("organization:refresh"),
    disconnect: () => ipcRenderer.invoke("organization:disconnect"),
    onState: hear("organization:state-changed"),
  } : undefined,
  companyBackups: process.argv.includes("--omb-company-desktop=1") ? {
    state: () => ipcRenderer.invoke("company-backups:state"),
    list: () => ipcRenderer.invoke("company-backups:list"),
    create: input => ipcRenderer.invoke("company-backups:create", input),
    configureSchedule: input => ipcRenderer.invoke("company-backups:configure-schedule", input),
    prepareRestore: input => ipcRenderer.invoke("company-backups:preview", input),
    restore: input => ipcRenderer.invoke("company-backups:restore", input),
    delete: input => ipcRenderer.invoke("company-backups:delete", input),
    cancel: () => ipcRenderer.invoke("company-backups:cancel"),
    onState: hear("company-backups:state-changed"),
  } : undefined,
  computerSharing: {
    state: id => ipcRenderer.invoke("sharing:state", id),
    chooseFolder: () => ipcRenderer.invoke("sharing:folder"),
    save: (id, grant) => ipcRenderer.invoke("sharing:save", id, grant),
    revoke: id => ipcRenderer.invoke("sharing:revoke", id),
    activity: id => ipcRenderer.invoke("sharing:activity", id),
    servers: () => ipcRenderer.invoke("sharing:servers"),
    allow: id => ipcRenderer.invoke("sharing:allow", id),
    pause: () => ipcRenderer.invoke("sharing:pause"),
    resume: () => ipcRenderer.invoke("sharing:resume"),
  },
  // The one switch for lending this computer to a server of the person's own (server-lending.mjs). On a server's own page
  // it is about that server only (main ignores the id), and a change needs the person's own click.
  lendComputer: {
    state: id => ipcRenderer.invoke("lend:state", isLocalPage ? id : null),
    set: (id, on) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("lend:set", isLocalPage ? id : null, on === true) : Promise.reject(new Error("Use the switch to change this.")),
    allowScreen: id => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("lend:allow-screen", isLocalPage ? id : null) : Promise.reject(new Error("Use the button to allow this.")),
    choose: id => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("lend:choose", isLocalPage ? id : null) : Promise.reject(new Error("Use the button to choose this.")),
    pause: id => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("lend:pause", isLocalPage ? id : null) : Promise.reject(new Error("Use the button to pause.")),
    resume: id => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("lend:resume", isLocalPage ? id : null) : Promise.reject(new Error("Use the button to resume.")),
    wish: isLocalPage ? (address, on) => ipcRenderer.invoke("lend:wish", String(address ?? ""), on === true) : undefined,
  },
  confirm: message => ipcRenderer.invoke("dialog:confirm", message),
  /** The window onto My Cloud once it is the person's home: this computer's screen while My Cloud can't be opened, and
   * on My Cloud's own page a new session when its own has ended. */
  home: {
    state: () => ipcRenderer.invoke("home:state"),
    onState: hear("home:state-changed"),
    // `pressed`: Try again's own press (only this computer's screen may ask), never its looks as it opens, comes online or
    // comes to the front.
    retry: pressed => ipcRenderer.invoke("home:retry", pressed === true || (pressed === "focus" ? "focus" : false)),
    remove: () => ipcRenderer.invoke("home:remove"), useHere: () => ipcRenderer.invoke("home:use-here"),
    signIn: () => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("home:sign-in") : Promise.reject(new Error("Choose Sign in to sign in again.")),
    repair: () => ipcRenderer.invoke("home:repair"),
    updating: onHomePage && mainConfirms("home:updating"),
    // My Cloud's own page. `operation`: while its live stream is down, what the Admin says has it down (an update, resize, move...), or null.
    operation: onHomePage ? () => ipcRenderer.invoke("home:operation") : undefined, power: onHomePage ? (recent) => ipcRenderer.invoke("home:power", recent === true) : undefined, shareFolder: onHomePage ? () => (navigator.userActivation?.isActive === true ? ipcRenderer.invoke("files:share-from-cloud") : Promise.reject(new Error("Choose Share a folder to share one."))) : undefined, // on a click only: main's picker and question, then the folder's name (cloud-sync-main.mjs)
  },
  updatesConsent: {
    state: () => ipcRenderer.invoke("updates-consent:state"),
    choose: choice => ipcRenderer.invoke("updates-consent:choose", {
      status: String(choice?.status),
      ...(typeof choice?.email === "string" ? { email: choice.email } : {}),
    }),
  },
  desktopProfile: {
    systemName: () => ipcRenderer.invoke("desktop-profile:system-name"),
  },
  desktopNotices: {
    state: () => ipcRenderer.invoke("desktop-notices:state"),
    seen: id => ipcRenderer.invoke("desktop-notices:seen", String(id)),
    // A Cloud or server page on 0.1.135 or older calls this as its Cloud Pro popup opens, and the whole page went blank
    // when it was missing. Nothing asks main any more: never the first showing today, so that page reports nothing.
    shown: () => Promise.resolve(false),
  },
  // A bot's notification, shown by main so its click outlives this page; older apps have no such key and the page shows its own.
  desktopNotifications: {
    show: (note) => ipcRenderer.invoke("desktop-notifications:show", note),
    keepChoices: (choices) => ipcRenderer.invoke("desktop-notifications:choices", choices),
    status: () => ipcRenderer.invoke("desktop-notifications:status"),
    test: (note) => ipcRenderer.invoke("desktop-notifications:test", note),
    openSettings: () => ipcRenderer.invoke("desktop-notifications:open-settings"),
    onDeny: (cb) => {
      notificationDenyListeners.add(cb);
      return () => notificationDenyListeners.delete(cb);
    },
    onOpen: (cb) => {
      notificationOpenListeners.add(cb);
      if (pendingNotificationOpen) {
        const target = pendingNotificationOpen;
        pendingNotificationOpen = null;
        cb(target);
      }
      return () => notificationOpenListeners.delete(cb);
    },
  },
  desktopAnalytics: {
    enabled: () => {
      if (analyticsChoice === undefined) analyticsChoice = savedAnalyticsChoice();
      return analyticsChoice;
    },
    ...(isLocalPage ? { set: enabled => { analyticsChoice = enabled === true; return ipcRenderer.invoke("desktop-analytics:set", analyticsChoice); },
      id: () => { try { const id = ipcRenderer.sendSync("desktop-analytics:id"); return typeof id === "string" ? id : null; } catch { return null; } } } : {}),
  },
  desktopLanguage: {
    choice: () => {
      if (languageChoice === undefined) languageChoice = savedLanguageChoice();
      return languageChoice;
    },
    set: language => {
      languageChoice = String(language);
      return ipcRenderer.invoke("desktop-language:set", languageChoice);
    },
    onChange: listener => {
      languageListeners.add(listener);
      return () => { languageListeners.delete(listener); };
    },
    shown: language => { ipcRenderer.send("desktop-language:shown", String(language)); },
  },
  /** Point and ask's captures made while this window is in front; the callback says whether its message box took one. */
  pointCaptures: (cb) => { if (!isLocalPage && !pointCloud) return () => {};
    const handler = (_event, kind, value) => { const answer = Promise.resolve().then(() => cb({ kind, value })).catch(() => false); if (kind === "capture" || kind === "recording") void answer.then((taken) => ipcRenderer.send("point:taken", value?.id, taken === true)); };
    ipcRenderer.on("point:main", handler); return () => ipcRenderer.removeListener("point:main", handler);
  },
};

contextBridge.exposeInMainWorld(
  "ogb",
  isLocalPage ? bridge : Object.fromEntries(Object.entries(bridge).filter(([key]) => remoteKeys.has(key))),
);
