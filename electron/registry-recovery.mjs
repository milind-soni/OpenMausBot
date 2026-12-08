// Desktop recovery flow for a flipped SQLite registry stop (docs/design/threads-in-sqlite.md, section 4 (c2), PR 15).
// Reads registry-stop.json written by the server before exiting with code 78, renders one button per recovery choice on
// the boot-failure page, and restarts the server once with OMB_REGISTRY_RECOVERY=<choice>.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const REGISTRY_STOP_FILE = "registry-stop.json";
export const REGISTRY_STOP_EXIT_CODE = 78;
export const REGISTRY_RECOVERY_ENV = "OMB_REGISTRY_RECOVERY";
export const RECOVERY_URL_PREFIX = "omb-recovery://choose/";

const VALID_CHOICES = new Set(["restore-copy", "before-rows", "take-inline", "keep-rows"]);

function escapeText(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/** Reads `registry-stop.json` from `dataDir`, returning null when absent or unreadable. */
export function readRegistryStop(dataDir) {
  if (!dataDir) return null;
  const file = path.join(dataDir, REGISTRY_STOP_FILE);
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object" || typeof raw.message !== "string" || !Array.isArray(raw.choices)) return null;
    const choices = raw.choices.filter((c) => c && typeof c === "object" && VALID_CHOICES.has(c.id) && typeof c.label === "string");
    if (choices.length === 0) return null;
    return {
      reason: typeof raw.reason === "string" ? raw.reason : "unknown",
      message: raw.message,
      choices,
      ...(typeof raw.gap === "number" ? { gap: raw.gap } : {}),
      ...(typeof raw.at === "string" ? { at: raw.at } : {}),
    };
  } catch {
    return null;
  }
}

/** Extracts a valid recovery choice id from a `omb-recovery://choose/<id>` URL, or null. */
export function parseRecoveryChoiceUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.startsWith(RECOVERY_URL_PREFIX)) return null;
  const choice = rawUrl.slice(RECOVERY_URL_PREFIX.length).split(/[?#]/, 1)[0];
  return VALID_CHOICES.has(choice) ? choice : null;
}

/** Renders the desktop boot-failure page with the server's plain message and one button per recovery choice. */
export function buildRegistryRecoveryPage(notice, { logDir } = {}) {
  const serverLogPath = logDir ? path.join(logDir, "server.log") : "";
  const serverLogHref = serverLogPath ? pathToFileURL(serverLogPath).href : "";
  const buttons = notice.choices.map((choice) => {
    const primary = choice.recommended === true;
    const style = primary
      ? "display:block;width:100%;box-sizing:border-box;text-align:left;padding:12px 14px;border-radius:10px;background:#fcfcfc;color:#121212;text-decoration:none;border:1px solid #fcfcfc;margin-bottom:10px"
      : "display:block;width:100%;box-sizing:border-box;text-align:left;padding:12px 14px;border-radius:10px;background:#1e1e1e;color:#fcfcfc;text-decoration:none;border:1px solid #333;margin-bottom:10px";
    const descStyle = primary ? "font-size:12px;color:#121212b3;margin-top:4px;line-height:1.4" : "font-size:12px;color:#fcfcfc99;margin-top:4px;line-height:1.4";
    const badge = primary ? `<span style="font-size:11px;font-weight:600;margin-left:6px;padding:1px 6px;border-radius:999px;background:#1212121a">Recommended</span>` : "";
    return `<a data-recovery-choice="${escapeText(choice.id)}" href="${RECOVERY_URL_PREFIX}${escapeText(choice.id)}" style="${style}"><div style="font-size:14px;font-weight:600">${escapeText(choice.label)}${badge}</div>${choice.description ? `<div style="${descStyle}">${escapeText(choice.description)}</div>` : ""}</a>`;
  }).join("");
  const logLine = serverLogPath
    ? `<p style="font-size:12px;color:#fcfcfc66;margin-top:16px">Server log: <a target="_blank" rel="noopener" href="${escapeText(serverLogHref)}" style="color:#fcfcfc99">${escapeText(serverLogPath)}</a></p>`
    : "";
  return (
    "data:text/html;charset=utf-8," +
    encodeURIComponent(
      `<!doctype html><meta name="color-scheme" content="dark"><body style="margin:0;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#121212;color:#fcfcfc;font:15px -apple-system,system-ui"><main style="max-width:440px;width:100%;padding:28px;box-sizing:border-box"><div style="font-size:36px;text-align:center">🐭</div><h2 style="font-weight:600;margin:12px 0 8px;text-align:center">OpenMausBot needs your choice to start</h2><p style="color:#fcfcfcbb;line-height:1.5;margin:0 0 18px;font-size:14px">${escapeText(notice.message)}</p><div>${buttons}</div><p style="font-size:12px;color:#fcfcfc80;line-height:1.4;margin:8px 0 0">Nothing is deleted: replaced files are moved aside as copies.</p>${logLine}</main></body>`,
    )
  );
}

/** Coordinates one-shot OMB_REGISTRY_RECOVERY restarts from the desktop error page. */
export function createRegistryRecoveryController({ getDataDir, restartServer, loadLiveUrl, loadErrorPage, log = () => {} }) {
  let pendingChoice = null;
  let busy = false;
  const attached = new WeakSet();

  return {
    currentStop: () => readRegistryStop(getDataDir()),
    consumeEnv: () => {
      if (!pendingChoice) return {};
      const choice = pendingChoice;
      pendingChoice = null;
      return { [REGISTRY_RECOVERY_ENV]: choice };
    },
    attachWindow: (win) => {
      if (!win?.webContents || attached.has(win.webContents)) return;
      attached.add(win.webContents);
      win.webContents.on("will-navigate", (event, url) => {
        const choice = parseRecoveryChoiceUrl(url);
        if (!choice) return;
        event.preventDefault();
        if (busy) return;
        busy = true;
        pendingChoice = choice;
        log(`[registry-recovery] user selected "${choice}"; restarting server`);
        void Promise.resolve(restartServer())
          .then((ok) => {
            if (win.isDestroyed?.()) return;
            if (ok) loadLiveUrl(win);
            else loadErrorPage(win);
          })
          .catch((error) => {
            log(`[registry-recovery] restart failed: ${error?.message ?? error}`);
            if (!win.isDestroyed?.()) loadErrorPage(win);
          })
          .finally(() => {
            busy = false;
          });
      });
    },
  };
}
