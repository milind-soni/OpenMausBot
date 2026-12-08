// The desktop app's daily check-in: one anonymous `app_active` event per install per local day, sent by main and by
// nothing else on this computer (its pages and its own server send none). It follows the "Daily check-in" switch
// alone, never usage data's. Security: it carries the check-in's own random id, the app's version, the operating system
// and the kind of app, nothing else.
import { desktopPrivacy } from "./desktop-privacy.mjs";
import { analyticsSilenced, desktopOs, sendDesktopEvent } from "./launch-analytics.mjs";

const CHECK_MS = 10 * 60_000;

/** The computer's own calendar day, as the app's pages write it. */
export function localDay(date) {
  const pad = part => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * `check()` sends the day's event when a window of the app is in view (`visible()`), this install may send
 * (`installId()` is its id, null with the check-in off or in a run that sends nothing) and the day kept in `day` is not
 * today. The day is kept once the event was taken, so a send that failed is tried again at the next check, and a
 * restart on the same day sends nothing more. Security: nothing is read, made or sent while no window is in view.
 */
export function createDesktopActive({ fetch, installId, day, visible, version, platform, now = Date.now, today = () => localDay(new Date(now())) }) {
  let sending = null;
  return {
    check() {
      if (!visible()) return;
      const id = installId();
      if (!id) return;
      const date = today();
      if (sending === date || day.read() === date) return;
      sending = date;
      const properties = { app_version: version, platform: "desktop", $os: desktopOs(platform), $geoip_disable: true };
      void sendDesktopEvent(fetch, { event: "app_active", id, at: now(), properties }).then(taken => {
        // Security: a switch turned off while the event was on its way keeps no day.
        if (taken && installId()) day.write(date);
        if (sending === date) sending = null;
      });
    },
  };
}

/** A window the person can see: shown, not minimized, not put away in the tray. */
export const inView = windows => windows.some(win => !win.isDestroyed() && win.isVisible() && !win.isMinimized());

/** The check-in's id, or null and its id and day deleted: with the check-in off, and in a run that sends nothing. */
export function checkinIdOf({ prefs, privacy, silenced }) {
  if (silenced) return null;
  if (!privacy().dailyCheckin) {
    prefs.forgetCheckin();
    return null;
  }
  return prefs.checkinId();
}

/**
 * This app's check-in: checked when a window is shown, restored or focused, and every ten minutes, which is how a day
 * that changes while the app stays open is counted. A start at login out of sight shows no window, so it counts nothing.
 * `windows()`: the app's own windows. `readConfig()`: the workspace's config.json, which keeps the switch.
 */
export function installDesktopActive({ app, session, prefs, windows, readConfig, env = process.env, setInterval = globalThis.setInterval }) {
  const silenced = analyticsSilenced({ packaged: app.isPackaged, env });
  const active = createDesktopActive({
    fetch: (...args) => session.defaultSession.fetch(...args), visible: () => inView(windows()),
    installId: () => checkinIdOf({ prefs, privacy: () => desktopPrivacy(readConfig, env), silenced }),
    day: { read: () => prefs.activeDay(), write: date => prefs.setActiveDay(date) }, version: app.getVersion(), platform: process.platform,
  });
  const check = () => { try { active.check(); } catch {} };
  app.on("browser-window-focus", check);
  app.on("browser-window-created", (_event, win) => { for (const shown of ["show", "restore", "ready-to-show"]) win.on(shown, check); });
  setInterval(check, CHECK_MS).unref?.();
  return active;
}
