// What the window shows while this computer's server installs a restored backup and has no page to serve: the rail and
// the place's own page both come from that server, so without this the window is blank, with nothing to click. The page
// is this app's own, says what is happening, and lists the person's other places, each opened as the Server menu opens
// it, so the wait never locks them out of the app.
//
// Security: a link here opens only a place main listed itself, and only from this page while it is on screen, by a
// one-time token in the link; any other page in the window that names the same address is refused (and its navigation
// is stopped by the window's own guard as for any unknown address).
import { randomBytes } from "node:crypto";

import { escapeHtml } from "./error-pages.mjs";

export const RESTORE_LINK_HOST = "restore.openmausbot.invalid";
const PREFIX = "data:text/html;charset=utf-8,";

/** The page: its title, the line saying what happens and for how long, and the other places as links. */
export function restoringPageUrl({ title, line, othersLabel, others = [], token, lang = "en", frameless = false, closeLabel = "Close" }) {
  const links = others.map((place) => `<li><a href="https://${RESTORE_LINK_HOST}/${token}/${encodeURIComponent(place.id)}" style="color:#fcfcfc">${escapeHtml(place.name)}</a></li>`).join("");
  const framelessBar = frameless
    ? `<div data-window-drag style="position:fixed;top:0;left:0;right:0;height:48px;-webkit-app-region:drag;display:flex;align-items:center;justify-content:flex-end;padding:0 12px"><button type="button" aria-label="${escapeHtml(closeLabel)}" title="${escapeHtml(closeLabel)}" onclick="window.ogb?.windowControls?.close?.()||window.close()" style="-webkit-app-region:no-drag;width:30px;height:30px;border:0;border-radius:9999px;background:#fcfcfc1a;color:#fcfcfc;font:16px/1 system-ui;cursor:pointer;display:inline-flex;align-items:center;justify-content:center">&times;</button></div>`
    : "";
  return PREFIX + encodeURIComponent(`<!doctype html><html lang="${escapeHtml(lang)}"><meta charset="utf-8"><meta name="color-scheme" content="dark"><title>${escapeHtml(title)}</title>`
    + `<body data-restoring style="margin:0;display:flex;align-items:center;justify-content:center;height:100vh;background:#121212;color:#fcfcfc;font:15px -apple-system,system-ui,sans-serif">${framelessBar}`
    + `<main style="text-align:center;max-width:420px;padding:24px"><div style="width:18px;height:18px;margin:0 auto 14px;border-radius:50%;border:2px solid #ffffff21;border-top-color:#a6c9ff;animation:s .9s linear infinite"></div>`
    + `<h2 style="font-weight:600;margin:0 0 8px">${escapeHtml(title)}</h2><p style="color:#fcfcfc99;line-height:1.5;margin:0">${escapeHtml(line)}</p>`
    + (links ? `<p style="color:#fcfcfc99;margin:20px 0 6px">${escapeHtml(othersLabel)}</p><ul style="list-style:none;padding:0;margin:0;line-height:1.9">${links}</ul>` : "")
    + `</main><style>@keyframes s{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:reduce){div{animation:none}}</style></body></html>`);
}

/** The place a link on the page asks for: its id when `url` is one of this page's own links (`token`), else null. */
export function restoreLinkPlace(url, token) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.protocol !== "https:" || parsed.hostname !== RESTORE_LINK_HOST) return null;
  const [given, id, ...rest] = parsed.pathname.split("/").filter(Boolean);
  if (!token || given !== token || !id || rest.length) return null;
  try { return decodeURIComponent(id); } catch { return null; }
}

/**
 * @param {{ t(key: string, params?: object): string, lang?(): string, others(): Array<{ id: string, name: string }>,
 *   open(id: string): unknown, line?(): string | null, localOrigin?(): string, waiting?: { add(win: object): void, delete(win: object): void },
 *   log?(line: string): void }} deps
 * `others()`: the places a link may open (not the one restoring). `open(id)`: opens a place as the Server menu does.
 * `line()`: while a restore installs, what to say; null otherwise. `waiting`: the windows that load this computer's page
 * once its server answers; a window that goes to another place leaves it.
 */
export function createRestoringPage({ t, lang = () => "en", others, open, line = () => null, localOrigin = () => "", waiting = null, frameless = () => false, log = () => {} }) {
  /** Each page's token while this page is the one on screen. */
  const tokens = new WeakMap();
  const watched = new WeakSet();
  const shows = (page) => tokens.has(page) && String(page.getURL?.() ?? "").startsWith(PREFIX);
  function watch(win, page) {
    if (watched.has(page)) return;
    watched.add(page);
    page.on("will-navigate", (event, url) => {
      if (!url.startsWith(`https://${RESTORE_LINK_HOST}/`)) return;
      event.preventDefault();
      const id = restoreLinkPlace(url, tokens.get(page));
      if (id === null || !shows(page) || !others().some((place) => place.id === id)) { log("restoring page: a link to a place was refused"); return; }
      void Promise.resolve().then(() => open(id)).catch((error) => log(`restoring page: ${id} did not open (${error?.message ?? error})`));
    });
    // Gone to another place: no link of this page is honoured any more, and, while a restore installs, its finishing does not
    // take the window back. With no restore, the window waits for this computer's page as it always did.
    page.on("did-navigate", (_event, url) => {
      if (url.startsWith(PREFIX)) return;
      tokens.delete(page);
      if (line() !== null && !pageWaitsOnLocal(url, localOrigin())) waiting?.delete(win);
    });
    // A reload, or any other load of this computer's page, while its server installs a restore: this page, not a blank one.
    page.on("did-fail-load", (_event, code, _description, url, isMainFrame) => {
      const said = line();
      if (isMainFrame && code !== -3 && said && pageWaitsOnLocal(url, localOrigin())) cover(win, page, said);
    });
  }
  function cover(win, page, said) {
    const token = randomBytes(16).toString("hex");
    tokens.set(page, token);
    watch(win, page);
    waiting?.add(win);
    void page.loadURL(restoringPageUrl({ title: t("native.restore.title"), line: said, othersLabel: t("native.restore.others"), others: others(), token, lang: lang(), frameless: Boolean(frameless()), closeLabel: t("native.common.close") })).catch(() => {});
  }
  return {
    /** Watches a window's page from its start, so a load of this computer's page that fails while a restore installs shows
     * this page instead. */
    watch,
    /** Puts the page in `win` (its page `page`): `said` says what happens and for how long. */
    cover,
    /** While a restore installs, covers `win` when its page has nothing to show without this computer's server; true then. */
    coverIfWaiting(win, page) {
      const said = line();
      if (!said || !(pageWaitsOnLocal(page.getURL(), localOrigin()) || shows(page))) return false;
      cover(win, page, said);
      return true;
    },
    /** This page is the one `page` shows now. */
    shows,
  };
}

/** Whether the window's page has nothing a person could use while this computer's server is down: nothing loaded yet, or
 * this computer's own page (`localOrigin`), which that server serves. A page of another place is left as it is. */
export function pageWaitsOnLocal(url, localOrigin) {
  if (!url || url === "about:blank") return true;
  try { return new URL(url).origin === new URL(localOrigin).origin; } catch { return false; }
}
