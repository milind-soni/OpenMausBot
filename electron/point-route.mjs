// Where a capture goes. The open conversation's message box in this app's own window takes it when that window is in
// front and says, on `point:taken`, that a single bot's message box it shows took it. Anything else (no window in front,
// another page, a room, Settings, no answer in time) opens the input beside the pointer: a capture never vanishes.
import { isTalkPanel } from "./talk-panel.mjs";
import { pageOf } from "./place-page.mjs";

export const POINT_TAKEN_WAIT_MS = 400;

/**
 * `toCard`: { capture(event, view, kind), picture(view) }; `kind` is "capture" or "recording". `cardOpen()`: an open input keeps every capture. `onMain(id)`: the
 * window took it. `log(line)`: one line per capture saying where it went and why, nothing of what it holds.
 */
export function createPointRoute({ BrowserWindow, origin, cardOpen, toCard, onMain = () => {}, log = () => {}, setTimer = setTimeout, clearTimer = clearTimeout, wait = POINT_TAKEN_WAIT_MS }) {
  const routes = new Map();
  const heard = new WeakSet();
  /** Where each recent capture went, for the words heard after it: "card", or the window that took it. */
  const went = new Map();
  const fallbacks = new Map();
  const sent = (id, where) => {
    went.set(id, where);
    for (const old of [...went.keys()].slice(0, -32)) went.delete(old);
  };

  const local = (win) => {
    let url = "";
    try { url = pageOf(win).getURL(); } catch {}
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
    pageOf(win).on("ipc-message", (_event, channel, id, taken) => {
      if (channel !== "point:taken") return;
      const route = routes.get(id);
      if (taken === true && fallbacks.get(id) === win) {
        if (!win.isDestroyed?.()) pageOf(win).send("point:main", "drop", { id });
        return;
      }
      if (route?.win !== win) return;
      if (route.state === "asking") decide(id, route, taken === true, taken === true ? "the window's message box took it" : "the window has no single bot's message box showing");
      // Too late: the input has it already, so the window drops the chip it added.
      else if (route.state === "card" && taken === true && !win.isDestroyed?.()) pageOf(win).send("point:main", "drop", { id });
    });
  }

  /** What was said during a capture follows it to where it went, once that is known. */
  function words(view) {
    const route = routes.get(view.id);
    if (route?.state === "asking") { route.words = view; return; }
    const where = went.get(view.id);
    if (where === "card") toCard.words?.(view);
    else if (where && !where.isDestroyed?.() && local(where)) pageOf(where).send("point:main", "words", view);
  }

  function decide(id, route, taken, why) {
    clearTimer(route.timer);
    route.state = taken ? "main" : "card";
    sent(id, taken ? route.win : "card");
    log(`point ${route.kind} ${id}: ${taken ? "the app's window" : "the input"} (${why})`);
    if (taken) onMain(id);
    else {
      fallbacks.set(id, route.win);
      for (const old of [...fallbacks.keys()].slice(0, -32)) fallbacks.delete(old);
      toCard.capture(route.event, route.view, route.kind);
    }
    if (route.words) words(route.words);
    if (route.picture) deliver(id, route, route.picture);
    else if (!taken || route.kind !== "capture") routes.delete(id);
  }

  function deliver(id, route, picture) {
    if (route.state === "card") { routes.delete(id); toCard.picture(picture); return; }
    routes.delete(id);
    // The window may have gone to another page since it took the capture: the picture goes nowhere then.
    if (!route.win.isDestroyed?.() && local(route.win)) pageOf(route.win).send("point:main", "picture", picture);
  }

  return {
    /** A capture, or a finished recording (`kind` "recording"), which has no picture or words to follow. */
    capture(event, view, kind = "capture") {
      if (cardOpen()) {
        log(`point ${kind} ${view.id}: the input (it is open)`);
        sent(view.id, "card");
        toCard.capture(event, view, kind);
        return;
      }
      const front = frontWindow();
      if (!front.win) {
        log(`point ${kind} ${view.id}: the input (${front.why})`);
        sent(view.id, "card");
        toCard.capture(event, view, kind);
        return;
      }
      hear(front.win);
      const route = { win: front.win, event, view, kind, state: "asking", picture: null, timer: null };
      if (routes.size >= 32) {
        const [oldId, old] = routes.entries().next().value;
        if (old.state === "asking") decide(oldId, old, false, "capture queue full");
        clearTimer(old.timer);
        routes.delete(oldId);
      }
      routes.set(view.id, route);
      route.timer = setTimer(() => { if (route.state === "asking") decide(view.id, route, false, `no answer in ${wait} ms`); }, wait);
      pageOf(front.win).send("point:main", kind, view);
    },
    picture(view) {
      const route = routes.get(view.id);
      if (!route) {
        const where = went.get(view.id);
        if (where === "card") toCard.picture(view);
        else if (where && !where.isDestroyed?.() && local(where)) pageOf(where).send("point:main", "picture", view);
      }
      else if (route.state === "asking") route.picture = view;
      else deliver(view.id, route, view);
    },
    words,
    clear() {
      for (const route of routes.values()) clearTimer(route.timer);
      routes.clear();
      went.clear();
      fallbacks.clear();
    },
  };
}
