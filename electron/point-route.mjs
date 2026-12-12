// Where a capture goes: the open conversation's message box in this app's own window when that window is in front and
// takes it, else the input beside the pointer. The window answers on `point:taken`; no answer in time is a no.
import { isTalkPanel } from "./talk-panel.mjs";

export const POINT_TAKEN_WAIT_MS = 400;

/** `toCard`: { capture(event, view), picture(view) }. `cardOpen()`: an open input keeps every capture. */
export function createPointRoute({ BrowserWindow, origin, cardOpen, toCard, setTimer = setTimeout, clearTimer = clearTimeout, wait = POINT_TAKEN_WAIT_MS }) {
  const routes = new Map();
  const heard = new WeakSet();

  function frontWindow() {
    const win = BrowserWindow.getFocusedWindow?.();
    if (!win || win.isDestroyed?.() || isTalkPanel(win)) return null;
    let url = "";
    try { url = win.webContents.getURL(); } catch {}
    const home = origin();
    return home && (url === home || url.startsWith(`${home}/`)) ? win : null;
  }

  function hear(win) {
    if (heard.has(win)) return;
    heard.add(win);
    win.webContents.on("ipc-message", (_event, channel, id, taken) => {
      const route = channel === "point:taken" ? routes.get(id) : null;
      if (route?.win === win && route.state === "asking") decide(id, route, taken === true);
    });
  }

  function decide(id, route, taken) {
    clearTimer(route.timer);
    route.state = taken ? "main" : "card";
    if (!taken) toCard.capture(route.event, route.view);
    if (route.picture) deliver(id, route, route.picture);
  }

  function deliver(id, route, picture) {
    routes.delete(id);
    if (route.state === "main" && !route.win.isDestroyed?.()) route.win.webContents.send("point:main", "picture", picture);
    else toCard.picture(picture);
  }

  return {
    capture(event, view) {
      const win = cardOpen() ? null : frontWindow();
      if (!win) { toCard.capture(event, view); return; }
      hear(win);
      const route = { win, event, view, state: "asking", picture: null, timer: null };
      routes.set(view.id, route);
      route.timer = setTimer(() => { if (route.state === "asking") decide(view.id, route, false); }, wait);
      win.webContents.send("point:main", "capture", view);
    },
    picture(view) {
      const route = routes.get(view.id);
      if (!route) toCard.picture(view);
      else if (route.state === "asking") route.picture = view;
      else deliver(view.id, route, view);
    },
    clear() {
      for (const route of routes.values()) clearTimer(route.timer);
      routes.clear();
    },
  };
}
