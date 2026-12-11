// Point and ask (Mac, this computer's own server, `features.pointAndAsk` in its config.json): hold ⌃⌥ over anything
// and an outline follows the pointer; let go and a small input opens beside what was pointed at.
import { spawn as spawnProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import nativeText from "./native-text.cjs";
import { createPointerHelper } from "./point-helper.mjs";
import { createPointCard } from "./point-panels.mjs";
import { pointedLabel } from "./point-protocol.mjs";

export const POINT_PAGE = "/point";
/** While this computer's server is still coming up; after these the flag is read again only on a switch or home change. */
const FLAG_RETRY_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000, 30_000];
const ACCESS_WATCH_MS = 2_000;
const ACCESS_WATCH_FOR_MS = 3 * 60_000;

export const POINT_AND_ASK_UNAVAILABLE = Object.freeze({ available: false, enabled: false, accessibility: false });

/** The helper is built for macOS 14 and later. `version`: Electron's process.getSystemVersion(), such as "14.6.1". */
export function pointerSupported(version) {
  return Number.parseInt(String(version ?? "").split(".")[0], 10) >= 14;
}

/** Where the helper is: inside the app when packaged; in development, built from native/pointer when missing or older
 * than its sources. */
export function pointerHelperPath({ packaged, resourcesPath, build }) {
  if (packaged) {
    return () => {
      const binary = path.join(resourcesPath ?? "", "OpenMausBot Pointer.app", "Contents", "MacOS", "pointer-helper");
      return resourcesPath && existsSync(binary) ? binary : null;
    };
  }
  let built = null;
  return () => (built ??= build().catch(error => { built = null; throw error; }));
}

/**
 * `available()`: this computer's own app, at home here. `request(route, init)`: this computer's server, as its owner.
 * `origin()`: the origin the app's own page loads from. `isTrusted()`: whether macOS lets this app use Accessibility.
 * `openAccessibility()`: its pane in System Settings.
 */
export function createPointAndAsk({ BrowserWindow, screen, request, origin, available, helperPath, isTrusted, openAccessibility, spawn = spawnProcess, ownerPid = process.pid,
  t = nativeText.englishText.t, log = () => {}, setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now }) {
  let flag = false, known = false, accessibility = false, flagTimer = null, flagTries = 0, accessWatch = null, closed = false;

  const card = createPointCard({ BrowserWindow, screen, url: () => `${origin()}${POINT_PAGE}`, onClose: () => helper.send("clear"), log });
  const helper = createPointerHelper({
    spawn, binary: helperPath, ownerPid, log,
    onStart: () => helper.send("strings", { needsAccess: t("native.point.needsAccess"), allow: t("native.point.allow") }),
    onEvent: event => {
      switch (event.type) {
        case "ready":
        case "access":
          accessibility = event.accessibility;
          if (event.type === "access" && event.accessibility) helper.restart();
          break;
        case "point":
          card.open({ app: event.app ?? null, label: pointedLabel(event), role: event.element?.role ?? null, rect: event.rect, source: event.source, windowTitle: event.windowTitle ?? null });
          break;
        case "hold":
          card.close();
          break;
        case "escape":
          card.close();
          break;
        case "allow":
          openAccessibility();
          watchAccess();
          break;
        case "log":
          log(`pointer helper: ${event.message}`);
          break;
      }
    },
  });

  /** After Allow: once macOS says yes, a new helper starts under the grant. */
  function watchAccess() {
    if (accessWatch) return;
    const until = now() + ACCESS_WATCH_FOR_MS;
    const look = () => {
      accessWatch = null;
      if (closed) return;
      if (isTrusted()) { accessibility = true; helper.restart(); return; }
      if (now() < until) accessWatch = setTimer(look, ACCESS_WATCH_MS);
    };
    accessWatch = setTimer(look, ACCESS_WATCH_MS);
  }

  function apply() {
    if (!closed && known && flag && available()) {
      helper.start();
    } else {
      card.close();
      helper.stop();
    }
  }

  async function readFlag() {
    flagTimer = null;
    if (closed) return;
    if (!available()) { apply(); return; }
    let answered = false;
    try {
      const response = await request("/api/config", { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5_000) });
      const config = response.ok ? await response.json() : null;
      if (config && typeof config === "object") {
        flag = config.features?.pointAndAsk === true;
        known = answered = true;
      }
    } catch {}
    if (closed) return;
    apply();
    if (!answered && available() && flagTries < FLAG_RETRY_MS.length) flagTimer = setTimer(() => void readFlag(), FLAG_RETRY_MS[flagTries++]);
  }

  function reread() {
    if (flagTimer) clearTimer(flagTimer);
    flagTimer = null;
    flagTries = 0;
    void readFlag();
  }

  return {
    start: reread,
    /** For Settings: the switch, where this computer can show it. */
    state: () => (available() ? { available: true, enabled: known && flag, accessibility: accessibility || isTrusted() } : POINT_AND_ASK_UNAVAILABLE),
    async set(enabled) {
      if (!available() || typeof enabled !== "boolean") return this.state();
      const response = await request("/api/config", {
        method: "PATCH",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ features: { pointAndAsk: enabled } }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`the server did not save the switch (${response.status})`);
      flag = enabled;
      known = true;
      apply();
      return this.state();
    },
    /** Home changed: the flag is read again where this computer's own server is home. */
    refresh: reread,
    /** Another shortcut took the keys (the talk shortcut): a hold going on ends without opening anything. */
    cancel: () => void helper.send("cancel"),
    close() {
      closed = true;
      if (flagTimer) clearTimer(flagTimer);
      if (accessWatch) clearTimer(accessWatch);
      flagTimer = accessWatch = null;
      helper.stop();
      card.destroy();
    },
  };
}
