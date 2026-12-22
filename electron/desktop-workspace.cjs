const { desktopViewerUrl, sameDesktopViewerOrigin } = require("./desktop-viewer.cjs");

const MAX_WORKSPACE_VIEWS = 2;
const CONTEXT_ID = /^[A-Za-z0-9:_-]{1,120}$/;

function isLoopbackHostname(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/**
 * The noVNC endpoint must stay on this host. noVNC reads view_only once, when the page loads, and a loadURL that
 * changes only the fragment is a same-document navigation in Chromium (Electron 43) that does not reload it, so
 * view_only lives in the query. The short-lived password stays in the fragment.
 */
function desktopWorkspaceUrl(rawUrl, interactive = false) {
  const url = desktopViewerUrl(rawUrl);
  if (!isLoopbackHostname(url.hostname)) {
    throw new Error("Local VM desktops must use a loopback address");
  }
  const fragment = new URLSearchParams(url.hash.slice(1));
  fragment.delete("view_only");
  url.hash = fragment.toString();
  url.searchParams.set("view_only", interactive ? "false" : "true");
  return url;
}

function desktopWorkspaceIdentity(url) {
  // Query and hash can carry credentials, so neither they nor a derivative is kept.
  return `${url.protocol}//${url.host}${url.pathname}`;
}

function desktopWorkspaceContextId(value) {
  if (Object.prototype.toString.call(value) !== "[object String]" || !CONTEXT_ID.test(value)) {
    throw new Error("The desktop workspace context is invalid");
  }
  return value;
}

/**
 * The panel measures its box in CSS pixels; setBounds and the window's content size are in DIPs, which differ by the
 * app window's zoom. Each edge is scaled, so the box keeps its right and bottom edges where the panel's are.
 */
function panelBoundsInWindow(bounds, factor) {
  if (!Number.isFinite(factor) || factor <= 0 || factor === 1) return bounds;
  if (Object.prototype.toString.call(bounds) !== "[object Object]") return bounds;
  if (![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)) return bounds;
  const x = Math.round(bounds.x * factor);
  const y = Math.round(bounds.y * factor);
  return { x, y, width: Math.round((bounds.x + bounds.width) * factor) - x, height: Math.round((bounds.y + bounds.height) * factor) - y };
}

function normalizeDesktopWorkspaceBounds(rawBounds, contentSize) {
  if (Object.prototype.toString.call(rawBounds) !== "[object Object]") {
    throw new Error("Desktop workspace bounds are invalid");
  }
  if (!Array.isArray(contentSize) || contentSize.length !== 2) {
    throw new Error("The desktop workspace owner size is unavailable");
  }
  const values = [rawBounds.x, rawBounds.y, rawBounds.width, rawBounds.height];
  if (values.some((value) => !Number.isFinite(value))) {
    throw new Error("Desktop workspace bounds are invalid");
  }

  const ownerWidth = Math.max(1, Math.floor(contentSize[0]));
  const ownerHeight = Math.max(1, Math.floor(contentSize[1]));
  let x = Math.round(rawBounds.x);
  let y = Math.round(rawBounds.y);
  let width = Math.round(rawBounds.width);
  let height = Math.round(rawBounds.height);
  if (width < 1 || height < 1) throw new Error("Desktop workspace bounds are empty");

  x = Math.max(0, Math.min(x, ownerWidth - 1));
  y = Math.max(0, Math.min(y, ownerHeight - 1));
  width = Math.max(1, Math.min(width, ownerWidth - x));
  height = Math.max(1, Math.min(height, ownerHeight - y));
  return { x, y, width, height };
}

/**
 * `page`: the area of `owner` its page fills, from place-page.mjs (main passes it): `size()` for bounds the page gives,
 * `toWindow(bounds)` for where they are in the window. Without it, the window's whole content area.
 */
function createDesktopWorkspaceManager({ owner, createView, notify, partitionPrefix, page = { size: () => owner.getContentSize(), toWindow: (bounds) => bounds } }) {
  function windowBounds(raw) {
    const scaled = panelBoundsInWindow(raw, page.zoom?.());
    return page.toWindow(normalizeDesktopWorkspaceBounds(scaled, page.size()));
  }
  if (!owner || owner.isDestroyed?.()) throw new Error("The OpenMausBot window is unavailable");
  if (createView?.constructor !== Function) throw new Error("The desktop workspace viewer is unavailable");
  const emit = notify?.constructor === Function ? notify : () => {};
  const entries = new Map();
  let partitionCounter = 0;
  let interactiveOperation = Promise.resolve();

  const serializeInteractiveChange = (operation) => {
    const pending = interactiveOperation.catch(() => {}).then(operation);
    // A failed reload must fail its caller without poisoning later demotions.
    interactiveOperation = pending.catch(() => {});
    return pending;
  };

  const stateFor = (entry, status, code) => {
    const state = {
      contextId: entry.contextId,
      open: status !== "closed",
      status,
      interactive: entry.interactive,
    };
    if (code) state.code = code;
    return state;
  };

  const removeEntry = (entry, status = "closed", code) => {
    if (entries.get(entry.contextId) !== entry) {
      return entry.terminalState ?? stateFor(entry, status, code);
    }
    entries.delete(entry.contextId);
    try {
      entry.view.setVisible(false);
    } catch {}
    try {
      owner.contentView.removeChildView(entry.view);
    } catch {}
    try {
      if (!entry.view.webContents.isDestroyed()) {
        entry.view.webContents.close({ waitForBeforeUnload: false });
      }
    } catch {}
    const terminalState = stateFor(entry, status, code);
    entry.terminalState = terminalState;
    emit(terminalState);
    return terminalState;
  };

  const secureView = (entry, viewerOrigin) => {
    const contents = entry.view.webContents;
    contents.session.setPermissionCheckHandler(() => false);
    contents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    contents.setWindowOpenHandler(() => ({ action: "deny" }));

    const keepOnOrigin = (event, target) => {
      if (sameDesktopViewerOrigin(target, viewerOrigin)) return;
      event.preventDefault();
    };
    contents.on("will-navigate", keepOnOrigin);
    contents.on("will-redirect", keepOnOrigin);
    contents.on("did-fail-load", (_event, code, _description, _failedUrl, isMainFrame) => {
      if (!isMainFrame || code === -3 || entries.get(entry.contextId) !== entry) return;
      removeEntry(entry, "error", "load-failed");
    });
    contents.on("render-process-gone", () => {
      if (entries.get(entry.contextId) === entry) removeEntry(entry, "error", "renderer-gone");
    });
  };

  const loadMode = async (entry, interactive) => {
    try {
      const current = entry.view.webContents.getURL();
      const next = desktopWorkspaceUrl(current, interactive);
      entry.interactive = interactive;
      emit(stateFor(entry, "opening"));
      await entry.view.webContents.loadURL(next.toString());
    } catch {
        // A failed demotion must never leave an old interactive noVNC document receiving input: fail closed.
      removeEntry(entry, "error", "load-failed");
      throw new Error("The Local VM desktop did not load");
    }
    if (entries.get(entry.contextId) === entry) emit(stateFor(entry, "ready"));
  };

  return {
    async open(input) {
      if (Object.prototype.toString.call(input) !== "[object Object]") {
        throw new Error("Desktop workspace input is invalid");
      }
      const contextId = desktopWorkspaceContextId(input.contextId);
      if (entries.has(contextId)) throw new Error("That desktop workspace slot is already open");
      if (entries.size >= MAX_WORKSPACE_VIEWS) {
        throw new Error("Only two Local VM desktops can be open together");
      }

      const url = desktopWorkspaceUrl(input.url, false);
      const identity = desktopWorkspaceIdentity(url);
      if ([...entries.values()].some((entry) => entry.identity === identity)) {
        throw new Error("That Local VM desktop is already open");
      }
      const bounds = windowBounds(input.bounds);
      const partition = `${partitionPrefix}-${++partitionCounter}`;
      const view = createView({
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          webSecurity: true,
          allowRunningInsecureContent: false,
          // No persist: prefix: each pane receives a private in-memory session.
          partition,
        },
      });
      const entry = { contextId, view, identity, interactive: false };
      entries.set(contextId, entry);
      secureView(entry, url.origin);
      view.setBounds(bounds);
      view.setVisible(false);
      owner.contentView.addChildView(view);
      emit(stateFor(entry, "opening"));
      try {
        await view.webContents.loadURL(url.toString());
      } catch {
        removeEntry(entry, "error", "load-failed");
        throw new Error("The Local VM desktop did not load");
      }
      if (entries.get(contextId) === entry) {
        const readyState = stateFor(entry, "ready");
        emit(readyState);
        return readyState;
      }
      return entry.terminalState ?? stateFor(entry, "closed");
    },

    layout(items) {
      if (!Array.isArray(items) || items.length > MAX_WORKSPACE_VIEWS) {
        throw new Error("Desktop workspace layout is invalid");
      }
      const seen = new Set();
      for (const item of items) {
        if (Object.prototype.toString.call(item) !== "[object Object]") {
          throw new Error("Desktop workspace layout is invalid");
        }
        const contextId = desktopWorkspaceContextId(item.contextId);
        if (seen.has(contextId)) throw new Error("Desktop workspace layout contains a duplicate slot");
        seen.add(contextId);
        const entry = entries.get(contextId);
        if (!entry) throw new Error("That desktop workspace slot is not open");
        const bounds = windowBounds(item.bounds);
        entry.view.setBounds(bounds);
        entry.view.setVisible(item.visible === true);
      }
      return true;
    },

    setInteractive(rawContextId) {
      const contextId = rawContextId == null ? null : desktopWorkspaceContextId(rawContextId);
      const targetEntry = contextId === null ? null : entries.get(contextId);
      if (contextId !== null && !targetEntry) {
        return Promise.reject(new Error("That desktop workspace slot is not open"));
      }
      return serializeInteractiveChange(async () => {
        if (targetEntry && entries.get(contextId) !== targetEntry) {
          throw new Error("That desktop workspace slot is not open");
        }
          // Finish every demotion before promoting; the queue keeps overlapping IPC from seeing a flag change mid-reload.
        for (const entry of entries.values()) {
          if (
            entries.get(entry.contextId) === entry &&
            entry.interactive &&
            entry.contextId !== contextId
          ) {
            await loadMode(entry, false);
          }
        }
        if (targetEntry && !targetEntry.interactive) {
          await loadMode(targetEntry, true);
        }
        return true;
      });
    },

    close(rawContextId) {
      if (rawContextId == null) {
        for (const entry of entries.values()) removeEntry(entry);
        return true;
      }
      const contextId = desktopWorkspaceContextId(rawContextId);
      const entry = entries.get(contextId);
      if (entry) removeEntry(entry);
      return true;
    },

    closeAll() {
      for (const entry of entries.values()) removeEntry(entry);
    },

    size() {
      return entries.size;
    },
  };
}

module.exports = {
  MAX_WORKSPACE_VIEWS,
  createDesktopWorkspaceManager,
  desktopWorkspaceContextId,
  desktopWorkspaceUrl,
  normalizeDesktopWorkspaceBounds,
  panelBoundsInWindow,
};
