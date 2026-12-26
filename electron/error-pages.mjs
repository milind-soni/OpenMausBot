import path from "node:path";
import { pathToFileURL } from "node:url";
import nativeText from "./native-text.cjs";

export function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

const escapeText = (value) =>
  String(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

function around(template, name) {
  const at = template.indexOf(`{${name}}`);
  return at < 0 ? [template, ""] : [template.slice(0, at), template.slice(at + name.length + 2)];
}

/** The page the main window shows when the background server never came up, in `text`'s language. */
/** `keepTrying`: this computer is an always-on home, so the app tries again by itself; the page says so in one line. */
/** `restore`: the start was installing a restored backup and did not finish; said in place of the usual reason. */
export function buildErrorPage({ allPortsOccupied, logDir, keepTrying = false, restore = null, frameless = false }, text = nativeText.englishText) {
  const serverLogPath = path.join(logDir, "server.log");
  const serverLogHref = pathToFileURL(serverLogPath).href;
  const reason = restore ?? text.t(allPortsOccupied ? "native.dialog.serverFailed.portsTaken" : "native.dialog.serverFailed.slow");
  const [before, after] = around(text.t("native.dialog.serverFailed.keepsHappening"), "log");
  const closeLabel = escapeText(text.t("native.common.close"));
  const framelessBar = frameless
    ? `<div data-window-drag style="position:fixed;top:0;left:0;right:0;height:48px;-webkit-app-region:drag;display:flex;align-items:center;justify-content:flex-end;padding:0 12px"><button type="button" aria-label="${closeLabel}" title="${closeLabel}" onclick="window.ogb?.windowControls?.close?.()||window.close()" style="-webkit-app-region:no-drag;width:30px;height:30px;border:0;border-radius:9999px;background:#fcfcfc1a;color:#fcfcfc;font:16px/1 system-ui;cursor:pointer;display:inline-flex;align-items:center;justify-content:center">&times;</button></div>`
    : "";
  return (
    "data:text/html;charset=utf-8," +
    encodeURIComponent(
      `<body style="margin:0;display:flex;align-items:center;justify-content:center;height:100vh;background:#121212;color:#fcfcfc;font:15px -apple-system,system-ui">${framelessBar}<div style="text-align:center;max-width:360px"><div style="font-size:40px">🐭</div><h2 style="font-weight:600;margin:12px 0 6px">${escapeText(text.t("native.dialog.serverFailed.title"))}</h2><p style="color:#fcfcfc99;line-height:1.5">${escapeHtml(reason)} ${escapeText(before)}<a target="_blank" rel="noopener" href="${serverLogHref}" style="color:#fcfcfc">${escapeHtml(serverLogPath)}</a>${escapeText(after)}</p>${keepTrying ? `<p style="color:#fcfcfc99;line-height:1.5">${escapeText(text.t("native.dialog.serverFailed.keepTrying"))}</p>` : ""}</div></body>`,
    )
  );
}

/**
 * The box shown when the packaged server did not start at launch, after the fallback to the default data folder: it
 * started and then stopped answering (`retried`), or it never started. Returns true when the app should quit.
 */
export function showBootFailure(dialog, t, { retried, folder }) {
  if (retried) dialog.showErrorBox(t("native.boot.unhealthy.title"), t("native.boot.unhealthy.body", { folder }));
  else dialog.showErrorBox(t("native.boot.failed.title"), t("native.boot.failed.body", { folder }));
  return !retried;
}

/** The page the live-desktop viewer shows when it cannot open, in `text`'s language. */
export function desktopViewerErrorPage(message, retryUrl, text = nativeText.englishText) {
  return (
    "data:text/html;charset=utf-8," +
    encodeURIComponent(`<!doctype html><html lang="${escapeText(text.intlTag())}"><meta name="color-scheme" content="dark"><title>${escapeText(text.t("native.viewer.title"))}</title>
      <body style="margin:0;display:grid;place-items:center;height:100vh;background:#121212;color:#f5f5f5;font:14px -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif">
        <main style="max-width:420px;padding:32px;text-align:center"><h2 style="margin:0 0 10px;font-size:18px">${escapeText(text.t("native.viewer.heading"))}</h2>
        <p style="margin:0 0 20px;color:#a1a1aa;line-height:1.5">${escapeText(message)}</p>
        <a href="${escapeText(retryUrl)}" target="_blank" rel="noreferrer" style="display:inline-block;border-radius:9px;background:#fff;color:#111;padding:9px 14px;text-decoration:none;font-weight:600">${escapeText(text.t("native.viewer.open"))}</a></main>
      </body></html>`)
  );
}
