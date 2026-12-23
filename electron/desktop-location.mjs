import { randomUUID } from "node:crypto";
import { locationPermission } from "./app-permissions.mjs";

const page = new URL("./location.html", import.meta.url).href;
const read = `new Promise(resolve => navigator.geolocation.getCurrentPosition(
  ({ coords: { latitude, longitude, accuracy } }) => resolve({ latitude, longitude, accuracy }),
  () => resolve(null), { maximumAge: 0, timeout: 15000 }
))`;

export async function readDesktopLocation(bot, { current, t, ask, createView, signal }) {
  if (!current()) return null;
  const name = bot.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim();
  if (!name) return null;
  const { response } = await ask({
    type: "question", signal, buttons: [t("native.common.cancel"), t("native.location.once")],
    cancelId: 0, defaultId: 0, message: t("native.location.title", { name }),
    detail: t("native.location.detail"),
  });
  if (response !== 1 || !current()) return null;

  // A grant belongs to one private, script-free document. No app renderer shares its session.
  const view = createView({ webPreferences: {
    partition: "location-" + randomUUID(), sandbox: true, contextIsolation: true, nodeIntegration: false,
  } });
  const contents = view.webContents;
  try {
    const allowed = locationPermission(contents, page, current);
    contents.session.setPermissionCheckHandler(allowed);
    contents.session.setPermissionRequestHandler((sender, permission, callback, details) =>
      callback(allowed(sender, permission, details.requestingUrl, details)));
    await contents.loadURL(page);
    if (!current() || contents.getURL() !== page) return null;
    const point = await contents.executeJavaScript(read);
    return current() ? point : null;
  } finally {
    contents.close();
  }
}

export function receiveLocation(proc, message, deps) {
  if (message?.type !== "desktop-location" || typeof message.id !== "string" || typeof message.botName !== "string") return false;
  const deadline = AbortSignal.timeout(60000);
  const current = () => !deadline.aborted && deps.current();
  void readDesktopLocation(message.botName, { ...deps, current, signal: deadline }).catch(() => null).then(point => {
    if (current()) proc.postMessage({ type: "desktop-location-result", id: message.id, point });
  });
  return true;
}
