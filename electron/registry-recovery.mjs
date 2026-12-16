// The desktop's recovery page (docs/design/threads-in-sqlite.md, section 4 (c2), PR 15). When the server stops at
// start because it cannot safely load the conversations (exit 78: a person must choose; exit 74: starting again is
// the fix), it leaves the stop in registry-stop.json. This module shows that stop as a page a person can act on, in
// the app's language, and restarts the server once with the choice they pressed.
// A press changes data, so it is accepted only when all of these hold: this process saw the server for that folder
// exit with one of the two codes in this run; the window still shows the very page this process rendered for it; the
// link carries that page's random token; the choice is one the stop offers; and no server is running or starting.
// The choice goes to the next start of that one folder, with the id of the stop it answers, and is spent there.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { escapeHtml as escapeText } from "./error-pages.mjs";
import { pageOf } from "./place-page.mjs";

export const REGISTRY_STOP_FILE = "registry-stop.json";
export const REGISTRY_STOP_EXIT_CODE = 78;
export const REGISTRY_RETRY_EXIT_CODE = 74;
export const REGISTRY_RECOVERY_ENV = "OMB_REGISTRY_RECOVERY";
export const RECOVERY_SCHEME = "omb-recovery://";
export const RECOVERY_CHOICES = ["put-back", "restore-copy", "before-rows", "take-inline", "keep-rows"];
const RETRY_REASONS = ["busy", "read_only", "no_space", "unexpected"];
const CHOICE_REASONS = ["records_unreadable", "db_missing", "db_damaged", "db_newer_version", "db_not_flipped", "missing_active_thread", "newer_record", "newer_generation"];
const escapeHtml = (value) => escapeText(String(value));


/** The stop the server recorded in `dataDir`, with only what the page uses; null when absent or not understood. */
export function readRegistryStop(dataDir) {
  if (!dataDir) return null;
  const file = path.join(dataDir, REGISTRY_STOP_FILE);
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !/^[0-9a-f]{8,64}$/.test(raw.id)) return null;
    if (!RETRY_REASONS.includes(raw.reason) && !CHOICE_REASONS.includes(raw.reason)) return null;
    const retry = RETRY_REASONS.includes(raw.reason);
    // A choice that had started and could not be finished: only its undo can be pressed.
    const unfinished = Boolean(raw.applying) && RECOVERY_CHOICES.includes(raw.applying.choice);
    // The server's own order, which the page keeps: known choices only, each once.
    const offered = !Array.isArray(raw.choices) || (retry && !unfinished) ? [] : raw.choices.filter((choice, at) => RECOVERY_CHOICES.includes(choice) && raw.choices.indexOf(choice) === at);
    const choices = unfinished ? offered.filter((choice) => choice === "put-back") : offered;
    const failed = raw.failed && RECOVERY_CHOICES.includes(raw.failed.choice) ? { choice: raw.failed.choice, at: Date.parse(raw.failed.at) || 0 } : null;
    return {
      id: raw.id,
      reason: raw.reason,
      retry: retry && !unfinished,
      choices,
      ...(unfinished ? { unfinished: true } : {}),
      detail: typeof raw.detail === "string" ? raw.detail.slice(0, 600) : "",
      ...(Number.isSafeInteger(raw.gap) && raw.gap > 0 ? { gap: raw.gap } : {}),
      ...(failed ? { failed } : {}),
    };
  } catch {
    return null;
  }
}

/** `omb-recovery://<token>/<action>[/<choice>]` as its parts, or null. */
export function parseRecoveryUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.startsWith(RECOVERY_SCHEME)) return null;
  const [token, action, choice, ...rest] = rawUrl.slice(RECOVERY_SCHEME.length).split(/[?#]/, 1)[0].split("/");
  if (rest.length || !/^[0-9a-f]{32}$/.test(token ?? "")) return null;
  if (action === "choose" && RECOVERY_CHOICES.includes(choice)) return { token, action, choice };
  if ((action === "retry" || action === "quit") && choice === undefined) return { token, action };
  return null;
}

/** The choice the page marks as the usual answer: keeping what is on this computer, when the database is only a few
 * recorded changes behind (the design's "usual answer" for a file-level restore). */
const recommended = (stop) => (stop.reason === "newer_generation" && stop.choices.includes("keep-rows") ? "keep-rows" : null);

const STYLE = `
:root{color-scheme:light dark;--bg:#fbfbfa;--fg:#161616;--soft:#5d5d5d;--faint:#8a8a8a;--card:#fff;--line:#dedede;--accent:#161616;--onaccent:#fff;--warn:#9a5b00;--warnbg:#fff6e5}
@media (prefers-color-scheme:dark){:root{--bg:#121212;--fg:#fcfcfc;--soft:#b9b9b9;--faint:#8c8c8c;--card:#1c1c1c;--line:#343434;--accent:#fcfcfc;--onaccent:#121212;--warn:#f0c674;--warnbg:#2a2415}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:var(--bg);color:var(--fg);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif}
main{width:100%;max-width:520px;padding:32px 28px}
h1{font-size:20px;font-weight:600;margin:0 0 10px;line-height:1.3}
p{margin:0 0 12px;color:var(--soft)}
.safe{color:var(--fg);font-weight:600}
.note{background:var(--warnbg);color:var(--warn);border-radius:10px;padding:10px 12px;margin:0 0 14px}
a.choice{display:block;text-decoration:none;color:var(--fg);background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin:0 0 10px}
a.choice:hover,a.choice:focus-visible{border-color:var(--fg);outline:none}
a.choice.usual{border-color:var(--fg);border-width:2px;padding:13px 15px}
.label{font-weight:600;font-size:15px}
.badge{display:inline-block;font-size:11px;font-weight:600;margin:0 0 8px;padding:1px 8px;border-radius:999px;background:var(--accent);color:var(--onaccent)}
.what{font-size:13px;color:var(--soft);margin-top:4px}
.lost{font-size:13px;color:var(--warn);margin-top:4px}
.row{display:flex;gap:10px;flex-wrap:wrap;margin:16px 0 0}
a.button{text-decoration:none;font-weight:600;font-size:14px;padding:9px 14px;border-radius:9px;border:1px solid var(--line);color:var(--fg);background:var(--card)}
a.button.primary{background:var(--accent);color:var(--onaccent);border-color:var(--accent)}
.kept{font-size:13px;color:var(--faint);margin:14px 0 0}
details{margin:18px 0 0;font-size:12px;color:var(--faint)}
summary{cursor:pointer}
details p{font-size:12px;color:var(--faint);margin:6px 0 0;overflow-wrap:anywhere}
details a{color:var(--soft)}
.busy{display:flex;align-items:center;gap:12px;color:var(--fg);font-weight:600}
.dot{width:14px;height:14px;border-radius:50%;border:2px solid var(--line);border-top-color:var(--fg);animation:spin 1s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
`.replace(/\n/g, "");

/** The app's words for each reason and each choice (`native.recovery.*` in the locale packs). */
const REASON_TEXT = {
  busy: "native.recovery.reason.busy",
  read_only: "native.recovery.reason.readOnly",
  no_space: "native.recovery.reason.noSpace",
  unexpected: "native.recovery.reason.unexpected",
  db_missing: "native.recovery.reason.dbMissing",
  db_damaged: "native.recovery.reason.dbDamaged",
  db_not_flipped: "native.recovery.reason.dbNotFlipped",
  missing_active_thread: "native.recovery.reason.older",
  newer_record: "native.recovery.reason.older",
  newer_generation: "native.recovery.reason.older",
  records_unreadable: "native.recovery.reason.recordsUnreadable",
  db_newer_version: "native.recovery.reason.dbNewerVersion",
};
const UNFINISHED_TEXT = "native.recovery.reason.unfinished";
const CHOICE_TEXT = {
  "put-back": { label: "native.recovery.choice.putBack.label", what: "native.recovery.choice.putBack.what", lost: "native.recovery.choice.putBack.lost" },
  "keep-rows": { label: "native.recovery.choice.keepRows.label", what: "native.recovery.choice.keepRows.what", lost: "native.recovery.choice.keepRows.lost" },
  "restore-copy": { label: "native.recovery.choice.restoreCopy.label", what: "native.recovery.choice.restoreCopy.what", lost: "native.recovery.choice.restoreCopy.lost" },
  "before-rows": { label: "native.recovery.choice.beforeRows.label", what: "native.recovery.choice.beforeRows.what", lost: "native.recovery.choice.beforeRows.lost" },
  "take-inline": { label: "native.recovery.choice.takeInline.label", what: "native.recovery.choice.takeInline.what", lost: "native.recovery.choice.takeInline.lost" },
};
/** What to do when no choice can work, by reason. */
const NONE_TEXT = { db_newer_version: "native.recovery.none.dbNewerVersion", records_unreadable: "native.recovery.none.recordsUnreadable" };
const NONE_UNFINISHED = "native.recovery.none.unfinished";

/**
 * The page, as a data URL, in `text`'s language. Everything on it comes from the app's own words (`native.recovery.*`),
 * chosen by the stop's reason and choice ids; the server's own sentence appears only under "Details for support".
 * `state`: "choose" (the buttons), "working" (after a press, no buttons), "failed" (the buttons again, under a line
 * that says the choice did not work).
 */
export function buildRecoveryPage({ stop, token, logDir, state = "choose" }, text) {
  const say = (key, params) => escapeHtml(text.t(key, params));
  const link = (action) => `${RECOVERY_SCHEME}${token}/${action}`;
  const logPath = logDir ? path.join(logDir, "server.log") : "";
  const details = `<details><summary>${say("native.recovery.details")}</summary><p>${escapeHtml(stop.reason)}${stop.detail ? `: ${escapeHtml(stop.detail)}` : ""}</p>${logPath ? `<p><a target="_blank" rel="noopener" href="${escapeHtml(pathToFileURL(logPath).href)}">${escapeHtml(logPath)}</a></p>` : ""}</details>`;
  const quit = `<a class="button" data-action="quit" href="${link("quit")}">${say(stop.retry ? "native.recovery.quitPlain" : "native.recovery.quit")}</a>`;
  const reason = say(stop.unfinished ? UNFINISHED_TEXT : REASON_TEXT[stop.reason]);
  let body;
  if (state === "working") {
    body = `<h1>${say("native.recovery.working.title")}</h1><p class="busy"><span class="dot"></span>${say("native.recovery.working.body")}</p>`;
  } else if (stop.retry) {
    body = `<h1>${say("native.recovery.retry.title")}</h1><p>${reason}</p><p class="safe">${say("native.recovery.retry.safe")}</p>`
      + `<div class="row"><a class="button primary" data-action="retry" href="${link("retry")}">${say("native.recovery.retry.button")}</a>${quit}</div>`;
  } else {
    const usual = recommended(stop);
    const count = stop.reason === "newer_generation" && !stop.unfinished ? stop.gap ?? 0 : 0;
    const choices = stop.choices.map((choice) => {
      const words = CHOICE_TEXT[choice];
      const lost = choice === "keep-rows" && count ? say("native.recovery.choice.keepRows.lostCount", { count }) : say(words.lost);
      return `<a class="choice${choice === usual ? " usual" : ""}" data-choice="${choice}" href="${link(`choose/${choice}`)}">${choice === usual ? `<div><span class="badge">${say("native.recovery.usual")}</span></div>` : ""}<div class="label">${say(words.label)}</div><div class="what">${say(words.what)}</div><div class="lost">${lost}</div></a>`;
    }).join("");
    body = `<h1>${say(stop.choices.length ? "native.recovery.title" : "native.recovery.titleNone")}</h1>`
      + (state === "failed" ? `<p class="note">${say("native.recovery.failed")}</p>` : "")
      + `<p>${reason}${count ? ` ${say("native.recovery.reason.olderCount", { count })}` : ""}</p>`
      + (stop.choices.length
        // After a choice that started, or beside its undo, something has already been moved: the line says only what
        // is still true.
        ? `<p class="safe">${say(stop.unfinished || stop.choices.includes("put-back") ? "native.recovery.untilYouChooseMore" : "native.recovery.untilYouChoose")}</p>${choices}<div class="row">${quit}</div><p class="kept">${say("native.recovery.kept")}</p>`
        : `<p class="safe">${say(stop.unfinished ? "native.recovery.none.notDeleted" : "native.recovery.none.safe")}</p><p>${say(stop.unfinished ? NONE_UNFINISHED : NONE_TEXT[stop.reason] ?? "native.recovery.none.noCopy")}</p><div class="row">${quit}</div>`);
  }
  return `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><html lang="${escapeHtml(text.intlTag())}"><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>${say("native.recovery.windowTitle")}</title><style>${STYLE}</style><body><main>${body}${details}</main></body></html>`)}`;
}

/**
 * `serverDown()`: no server child is running or being started by anyone else. `restart()`: starts the server for the
 * active folder, resolving to whether it came up. `quit()`: quits the app. `fallbackPage()`: the ordinary boot-failure
 * page, for a restart that failed without a stop this module understands.
 */
export function createRegistryRecovery({ text, logDir, serverDown, restart, quit, fallbackPage, log = () => {}, token = () => randomBytes(16).toString("hex") }) {
  /** dataDir -> the stop this process saw that folder's server exit with, in this run. */
  const stops = new Map();
  /** webContents -> the page this process rendered into it. */
  const pages = new WeakMap();
  const attached = new WeakSet();
  /** Folders with a server child of this process alive (starting or running). */
  const live = new Set();
  let pending = null, busy = false;

  function render(win, dataDir, state) {
    const stop = stops.get(dataDir);
    if (!stop || win.isDestroyed?.()) return false;
    const page = { dataDir, stop, token: token(), state };
    page.url = buildRecoveryPage({ stop, token: page.token, logDir, state }, text);
    pages.set(pageOf(win), page);
    void Promise.resolve(pageOf(win).loadURL(page.url))
      // Each render would otherwise be a step back in the window's history: Back must never show an earlier page of
      // this flow (a "Working on it" with nothing to press).
      .then(() => { if (!win.isDestroyed?.()) { const contents = pageOf(win); (contents.navigationHistory?.clear ?? contents.clearHistory)?.call(contents.navigationHistory ?? contents); } })
      .catch((error) => log(`[registry-recovery] page failed to load: ${error?.message ?? error}`));
    return true;
  }

  async function act(win, page, choice) {
    busy = true;
    const { dataDir, stop } = page;
    const startedAt = Date.now();
    pending = choice ? { dataDir, value: `${choice}:${stop.id}` } : null;
    log(`[registry-recovery] ${choice ? `"${choice}" chosen` : "trying again"}; starting the server`);
    render(win, dataDir, "working");
    let ok = false;
    try {
      ok = (await restart()) === true;
    } catch (error) {
      log(`[registry-recovery] restart failed: ${error?.message ?? error}`);
    } finally {
      // Spent or not, the choice never outlives this one start.
      pending = null;
      busy = false;
    }
    if (ok || win.isDestroyed?.()) return;
    const now = stops.get(dataDir);
    if (!now) {
      if (fallbackPage) void Promise.resolve(pageOf(win).loadURL(fallbackPage())).catch(() => {});
      return;
    }
    const failed = Boolean(choice) && now.id === stop.id && now.failed?.choice === choice && now.failed.at >= startedAt - 1000;
    render(win, dataDir, failed ? "failed" : "choose");
  }

  function attach(win) {
    const contents = pageOf(win);
    if (attached.has(contents)) return;
    attached.add(contents);
    contents.on("will-navigate", (event, url) => {
      if (typeof url !== "string" || !url.startsWith(RECOVERY_SCHEME)) return;
      event.preventDefault(); // the scheme is never a place to go, whoever asked
      const request = parseRecoveryUrl(url), page = pages.get(contents);
      const refuse = (why) => log(`[registry-recovery] a press was ignored: ${why}`);
      if (!request || !page) return refuse("no recovery page was shown in this window");
      if (request.token !== page.token || contents.getURL() !== page.url) return refuse("it did not come from the page this window shows");
      if (busy || page.state === "working") return refuse("a choice is already being applied");
      if (stops.get(page.dataDir)?.id !== page.stop.id) return refuse("the page is from an earlier stop");
      if (request.action === "quit") return void quit();
      if (live.has(page.dataDir) || !serverDown()) return refuse("a server is running or starting");
      if (request.action === "retry") return page.stop.retry ? void act(win, page, null) : refuse("this stop is not one to try again");
      if (!page.stop.choices.includes(request.choice)) return refuse(`"${request.choice}" is not offered for this stop`);
      void act(win, page, request.choice);
    });
  }

  return {
    /** Called for every server start, with the child's environment: a value inherited from the shell that launched the
     * app is always removed, and the pending choice is put in only for the folder it was made for, once. */
    childEnv(env, dataDir) {
      delete env[REGISTRY_RECOVERY_ENV];
      stops.delete(dataDir); // a new start of this folder: what an earlier one left is no longer current
      if (pending && pending.dataDir === dataDir) {
        env[REGISTRY_RECOVERY_ENV] = pending.value;
        pending = null;
      }
      return env;
    },
    /** Called once a server child for `dataDir` exists (the fork returned): from here until its exit, no press is taken.
     * Not before the fork: a fork that throws has no exit to clear the mark. */
    forked(dataDir) {
      live.add(dataDir);
    },
    /** Called when a server child exits: remembers the stop when the exit code says there is one. `needsPerson` is true
     * for exit 78 (nothing starts it again by itself) and false for 74 (starting again is the fix, so the ordinary
     * retries go on). */
    exited(dataDir, code) {
      live.delete(dataDir);
      if (code !== REGISTRY_STOP_EXIT_CODE && code !== REGISTRY_RETRY_EXIT_CODE) return null;
      const read = readRegistryStop(dataDir);
      // The code and the record must tell the same story: a stop that needs a choice is never 74. (A try-again kind
      // may be 78: an unexpected error that came back on several starts, or a started choice that will not finish.)
      if (!read || (code === REGISTRY_RETRY_EXIT_CODE && !read.retry && !read.unfinished)) return null;
      const stop = { ...read, needsPerson: code === REGISTRY_STOP_EXIT_CODE };
      stops.set(dataDir, stop);
      log(`[registry-recovery] the server stopped (${stop.reason}); showing ${stop.retry ? "try again" : `${stop.choices.length} choice(s)`}`);
      return stop;
    },
    stopFor: (dataDir) => stops.get(dataDir) ?? null,
    /** Shows the recovery page in `win` when the folder's server stopped in this run. Returns whether it did. */
    show(win, dataDir) {
      if (!pageOf(win) || !stops.has(dataDir)) return false;
      attach(win);
      return render(win, dataDir, "choose");
    },
  };
}
