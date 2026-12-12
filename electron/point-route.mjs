// Where a capture goes. The open conversation's message box in this app's own window takes it when that window is in
// front and says, on `point:taken`, that a single bot's message box it shows took it. Anything else (no window in front,
// another page, a room, Settings, no answer in time) opens the input beside the pointer: a capture never vanishes.
import { isTalkPanel } from "./talk-panel.mjs";

export const POINT_TAKEN_WAIT_MS = 400;

/**
 * `toCard`: { capture(event, view), picture(view) }. `cardOpen()`: an open input keeps every capture. `onMain(id)`: the
 * window took it. `log(line)`: one line per capture saying where it went and why, nothing of what it holds.
 */
export function createPointRoute({ BrowserWindow, origin, cardOpen, toCard, onMain = () => {}, log = () => {}, setTimer = setTimeout, clearTimer = clearTimeout, wait = POINT_TAKEN_WAIT_MS }) {
  const routes = new Map();
  const heard = new WeakSet();

  const local = (win) => {
    let url = "";
    try { url = win.webContents.getURL(); } catch {}
    const home = origin();
    return Boolean(home) && (url === home || url.startsWith(`${home}/`));
  };

  /** This app's own window in front, on this computer's page, or why not. */
  function frontWindow() {
    const win = BrowserWindow.getFocusedWindow?.();
    if (!win || win.isDestroyed?.() || isTalkPanel(win)) return { why: "no app window in front" };
    if (!local(win)) return { why: "the window in front shows another server's page" };
    return { win };
  }

  function hear(win) {
    if (heard.has(win)) return;
    heard.add(win);
    win.webContents.on("ipc-message", (_event, channel, id, taken) => {
      if (channel !== "point:taken") return;
      const route = routes.get(id);
      if (route?.win !== win) return;
      if (route.state === "asking") decide(id, route, taken === true, taken === true ? "the window's message box took it" : "the window has no single bot's message box showing");
      // Too late: the input has it already, so the window drops the chip it added.
      else if (route.state === "card" && taken === true && !win.isDestroyed?.()) win.webContents.send("point:main", "drop", { id });
    });
  }

  function decide(id, route, taken, why) {
    clearTimer(route.timer);
    route.state = taken ? "main" : "card";
    log(`point capture ${id}: ${taken ? "the app's window" : "the input"} (${why})`);
    if (taken) onMain(id);
    else toCard.capture(route.event, route.view);
    if (route.picture) deliver(id, route, route.picture);
    else if (!taken) setTimer(() => { if (routes.get(id) === route && route.state === "card" && !route.picture) routes.delete(id); }, wait * 25);
  }

  function deliver(id, route, picture) {
    if (route.state === "card") { routes.delete(id); toCard.picture(picture); return; }
    routes.delete(id);
    // The window may have gone to another page since it took the capture: the picture goes nowhere then.
    if (!route.win.isDestroyed?.() && local(route.win)) route.win.webContents.send("point:main", "picture", picture);
  }

  return {
    capture(event, view) {
      if (cardOpen()) {
        log(`point capture ${view.id}: the input (it is open)`);
        toCard.capture(event, view);
        return;
      }
      const front = frontWindow();
      if (!front.win) {
        log(`point capture ${view.id}: the input (${front.why})`);
        toCard.capture(event, view);
        return;
      }
      hear(front.win);
      const route = { win: front.win, event, view, state: "asking", picture: null, timer: null };
      routes.set(view.id, route);
      route.timer = setTimer(() => { if (route.state === "asking") decide(view.id, route, false, `no answer in ${wait} ms`); }, wait);
      front.win.webContents.send("point:main", "capture", view);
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
