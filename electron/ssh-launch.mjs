// Launching onto a server this app set up over ssh: the window says it is connecting while the tunnel opens, and a
// server that doesn't answer in time leaves the app on This computer only until it answers again.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { pageOf } from "./place-page.mjs";

const LOCAL_ID = "local";
export const LAUNCH_WAIT_MS = 15_000;
/** How long after a fallback the server answering again takes the app back by itself; later, or after a quit, it asks. */
export const AUTO_RETURN_MS = 10 * 60_000;
/** How often a server that answers again looks once more whether the window shows This computer yet. */
const SHOWING_EVERY_MS = 5_000;

const escapeText = (value) => String(value).replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** A page in the window's own colours (window-chrome.mjs windowBackground): `busy` adds a spinner. */
function page(title, lines, busy) {
  return "data:text/html;charset=utf-8," + encodeURIComponent(`<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="dark light">
<title>${escapeText(title)}</title>
<style>
:root{--bg:#fcfcfc;--ink:#1a1a1a;--soft:#1a1a1a22}
@media (prefers-color-scheme:dark){:root{--bg:#121212;--ink:#fcfcfc;--soft:#fcfcfc22}}
html,body{margin:0;height:100vh;background:var(--bg);color:var(--ink);font:14px -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif}
main{height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;padding:0 16px;text-align:center}
.spin{width:20px;height:20px;border-radius:50%;border:2px solid var(--soft);border-top-color:var(--ink);animation:spin .9s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.spin{animation:none}}
h2{margin:0;font-size:16px;font-weight:600}
p{margin:0;opacity:.72;overflow-wrap:anywhere;max-width:420px;line-height:1.5}
</style><main role="${busy ? "status" : "alert"}">${busy ? `<div class="spin" aria-hidden="true"></div>` : `<h2>${escapeText(title)}</h2>`}${lines.map((line) => `<p>${escapeText(line)}</p>`).join("")}</main>`);
}

/** The window's page while the tunnel opens. */
export function connectingPage(name, t) {
  const line = t("native.sshLaunch.connecting", { name });
  return page(line, [line], true);
}

/** The window's page when the server didn't answer and the switch to This computer didn't happen either. */
export function unreachablePage(name, reason, t) {
  return page(t("native.dialog.unreachable.title", { name }), [reason, t("native.sshLaunch.pickPlace")], false);
}

/** Why the server didn't answer, from its tunnel. */
function reasonOf(tunnel, t) {
  if (tunnel?.state === "noServer") return t("native.sshLaunch.reason.noServer");
  if (tunnel?.state === "down") return t("native.sshLaunch.reason.down");
  return t("native.sshLaunch.reason.slow");
}

/** The fallback outlives a quit, so a launch before the server answers again can still offer to go back. */
export function launchFallbackFile(file) {
  return {
    read() {
      try {
        const saved = JSON.parse(readFileSync(file, "utf8"));
        return typeof saved?.id === "string" ? { id: saved.id, chose: saved.chose === true, at: Number.isFinite(saved.at) ? saved.at : 0 } : null;
      } catch { return null; }
    },
    write(value) {
      try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify(value ?? {}));
      } catch {}
    },
  };
}

/**
 * `tunnels`: ready(id, ms) and view(). `entries()`: the saved list. `activeId()`: the saved place on screen.
 * `showingLocal()`: the window shows This computer's own page (not My Cloud, or its waking screen, which leave
 * `activeId` local). `switchTo(id)`: main's own switch. `dialog`: Electron's. `parent()`: the main window, since on macOS
 * (Electron 43) only a message box with a parent window can be closed through its AbortSignal. `store`:
 * launchFallbackFile.
 * After a fallback, the server answering again within AUTO_RETURN_MS of it, in the same run, takes the app back by
 * itself unless the person chose to stay on This computer; otherwise it asks once. Going to any other place drops it.
 */
export function createSshLaunch({ tunnels, entries, activeId, showingLocal = () => true, switchTo, dialog, parent = () => null, t, store, waitMs = LAUNCH_WAIT_MS,
  now = Date.now, timers = { setTimeout, clearTimeout }, log = () => {} }) {
  let fallen = store.read();
  let thisRun = false;
  let telling = null;
  let offering = null;
  let dropping = null;
  let stranded = null;
  let later = null;

  const box = (options, signal) => {
    const win = parent();
    const withSignal = signal ? { ...options, signal } : options;
    return win ? dialog.showMessageBox(win, withSignal) : dialog.showMessageBox(withSignal);
  };
  const forget = () => {
    fallen = null;
    thisRun = false;
    telling?.abort();
    telling = null;
    offering?.abort();
    offering = null;
    dropping?.abort();
    dropping = null;
    timers.clearTimeout(later);
    later = null;
    store.write(null);
  };
  const save = () => store.write(fallen);
  const up = (id) => tunnels.view()[id]?.state === "up";
  const onOwnPage = (win) => !win.isDestroyed() && (pageOf(win)?.getURL?.() ?? "").startsWith("data:");

  async function fallBack(win, entry) {
    const reason = reasonOf(tunnels.view()[entry.id], t);
    log(`ssh launch: ${entry.id} didn't answer in ${Math.round(waitMs / 1000)} s (${tunnels.view()[entry.id]?.state ?? "no tunnel"}); This computer until it does`);
    await switchTo(LOCAL_ID);
    if (activeId() !== LOCAL_ID) {
      log(`ssh launch: the switch to This computer didn't happen (on ${activeId()})`);
      if (onOwnPage(win)) { stranded = { win, entry }; await pageOf(win).loadURL(unreachablePage(entry.name, reason, t)).catch(() => {}); }
      return;
    }
    fallen = { id: entry.id, chose: false, at: now() };
    thisRun = true;
    save();
    void tellWhy(entry, reason);
    look();
  }

  async function tellWhy(entry, reason) {
    const controller = new AbortController();
    telling = controller;
    const answer = await box({
      type: "warning", buttons: [t("native.common.ok"), t("native.sshLaunch.stay")], defaultId: 0, cancelId: 0,
      message: t("native.dialog.unreachable.title", { name: entry.name }),
      detail: t("native.sshLaunch.fellBack", { reason, name: entry.name }),
    }, controller.signal).catch(() => ({ response: 0 }));
    if (telling === controller) telling = null;
    if (answer.response === 1 && fallen?.id === entry.id) { fallen.chose = true; save(); }
  }

  async function answered(entry) {
    if (thisRun && !fallen.chose && now() - fallen.at < AUTO_RETURN_MS) {
      log(`ssh launch: ${entry.id} answers again; back to it`);
      forget();
      await switchTo(entry.id);
      return;
    }
    if (offering || dropping) return;
    const controller = new AbortController();
    offering = controller;
    const { response } = await box({
      type: "info", buttons: [t("native.sshLaunch.switchBack"), t("native.sshLaunch.notNow")], defaultId: 0, cancelId: 1,
      message: t("native.sshLaunch.back", { name: entry.name }),
    }, controller.signal).catch(() => ({ response: 1 }));
    if (offering !== controller) return;
    offering = null;
    if (fallen?.id !== entry.id) return;
    if (response !== 0) { forget(); return; }
    if (!up(entry.id) || activeId() !== LOCAL_ID) {
      fallen.chose = true;
      save();
      const said = new AbortController();
      dropping = said;
      await box({ type: "info", buttons: [t("native.common.ok")], message: t("native.sshLaunch.dropped", { name: entry.name }) }, said.signal).catch(() => {});
      if (dropping === said) dropping = null;
      return;
    }
    forget();
    await switchTo(entry.id);
  }

  function look() {
    timers.clearTimeout(later);
    later = null;
    if (!fallen || !up(fallen.id)) return;
    const entry = entries().find((candidate) => candidate.id === fallen.id && candidate.ssh);
    if (!entry || activeId() !== LOCAL_ID) { forget(); return; }
    if (!showingLocal()) { later = timers.setTimeout(look, SHOWING_EVERY_MS); later?.unref?.(); return; }
    void answered(entry);
  }

  return {
    /** At launch, for the window showing a server set up over ssh: connecting, then its page or the fallback. */
    async open(win, entry) {
      await pageOf(win).loadURL(connectingPage(entry.name, t)).catch(() => {});
      const answers = await tunnels.ready(entry.id, waitMs);
      if (win.isDestroyed() || activeId() !== entry.id) return;
      if (answers) { await pageOf(win).loadURL(entry.origin).catch(() => {}); return; }
      await fallBack(win, entry);
    },
    /** Each change to the tunnels: the server it fell back from opening again. */
    tunnelsChanged(view) {
      if (stranded && view[stranded.entry.id]?.state === "up") {
        const { win, entry } = stranded;
        stranded = null;
        // Main's own switch does nothing for the place it already has, so the window goes there from here.
        if (activeId() === entry.id && onOwnPage(win)) void pageOf(win).loadURL(entry.origin).catch(() => {});
      }
      if (fallen && view[fallen.id]?.state === "up") look();
    },
    /** Each change to the saved list: a place chosen other than This computer ends the wait. */
    placeChanged(id) {
      if (fallen && id !== undefined && id !== LOCAL_ID) forget();
    },
    pending: () => (fallen ? { ...fallen } : null),
  };
}
