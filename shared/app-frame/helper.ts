// Injected into a bot's page after the CSP meta: theme variables with light and dark defaults, a zero-specificity
// base (sans, smoothed, 1.385 line-height) that any rule of the page's own beats, and
// `window.mausbot`, a minimal MCP Apps View on the same bridge as @modelcontextprotocol/ext-apps `App`:
//
//   window.mausbot = {
//     send(text): Promise<void>,        // ui/message
//     open(url): Promise<void>,         // ui/open-link
//     setContext(text): Promise<void>,  // ui/update-model-context
//     theme: "light" | "dark",
//     room: boolean,                    // shown in a room: send and setContext resolve and do nothing
//     data: { query(sql, params?): Promise<{ columns, rows, truncated }> },          // mausbot/data/query
//     state: { get(key): Promise<value | undefined>, set(key, value?): Promise<void>, keys(): Promise<string[]> },
//     connectors: {
//       call(connectorOrServer, tool, args?): Promise<result>,         // mausbot/connectors/call: the tool's answer
//       list(): Promise<Array<{ connector | server, label, connected, tools }>>,  // mausbot/connectors/list
//     },
//   }
//
// data, state and connectors answer only for a page shown with show_html `uses` naming them; otherwise they reject with the
// reason. A connector call that changes something runs only after the person clicked in the page.
//
// Everywhere it reports the person's text selection (mausbot/notifications/selection), so the host can
// offer to cite it in the chat's composer, and whether the page, as rendered, opens with a heading
// (mausbot/notifications/heading), so the host's card knows whether to put the page's title above it.
//
// A page pasted from an SDK build runs its own App beside this one: the helper's request ids are strings
// ("mausbot:1"), never the SDK's numeric ones, and it answers no host request but teardown, so it never
// races the SDK's answer.
import { APP_PROTOCOL_VERSION } from "../app.ts";

export const APP_THEME_STYLE = [
  ":root{color-scheme:light dark;",
  "--color-text-primary:light-dark(#1d1d1f,#ececee);",
  "--color-text-secondary:light-dark(#5f5f66,#a9a9b2);",
  "--color-background-primary:light-dark(#ffffff,#1c1c1f);",
  "--color-background-secondary:light-dark(#f4f4f6,#26262a);",
  "--color-border-primary:light-dark(#d8d8de,#3a3a40);",
  "--font-sans:system-ui,-apple-system,\"Segoe UI\",Roboto,\"Helvetica Neue\",Arial,sans-serif;",
  "--font-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}",
  ":where(html){-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale}",
  ":where(body){font-family:var(--font-sans);line-height:1.385;color:var(--color-text-primary)}",
].join("");

/** What a published page's data and state calls reject with: no bot answers there. */
export const PUBLISHED_PAGE_NO_BOT = "This page is published: it cannot read the bot's data, keep state or call connected apps. Embed the data in the page instead.";

/** The page's text selection, read by the desktop host beside the bridge: { text, left, bottom }, or { text: "" } once gone. */
export const APP_SELECTION_METHOD = "mausbot/notifications/selection";
/** One past the longest quote a chat citation holds, so the host can say a longer selection is too long. */
export const APP_SELECTION_CHARS = 12_001;

/** Whether the page opens with a heading of its own, as rendered: { heading }. Sent again when that changes; null
 * once, from a page still drawing itself from a script, so the host waits for the answer instead of guessing. */
export const APP_HEADING_METHOD = "mausbot/notifications/heading";
/** Escape pressed in the page, which a host's own key handling cannot hear: {}. */
export const APP_ESCAPE_METHOD = "mausbot/notifications/escape";
/** The person clicked the page somewhere that is none of its controls (a host may open the page bigger): {}. */
export const APP_OPEN_METHOD = "mausbot/notifications/open";
/** What counts as one of the page's own controls: a click there is the page's, never the host's. */
const PAGE_CONTROLS = "a,button,input,select,textarea,label,summary,details,option,video,audio,canvas,iframe,[contenteditable],[tabindex],[onclick],[role=button],[role=link],[role=tab],[role=checkbox],[role=radio],[role=switch],[role=slider],[role=menuitem],[role=option],[data-no-open]";
/** A heading that starts lower than this is not what the page opens with (px). */
const HEADING_TOP = 96;
/** How long a page with nothing to read yet may still be drawing itself before it counts as having no heading. */
const HEADING_WAIT_MS = 600;
/** The same for a jsx page, whose libraries come over the network before it draws anything. */
const HEADING_DRAWING_MS = 8_000;

/** `(window, document) => true | false | null`: whether the first text the page shows sits in a heading near its top;
 * null while it shows no text at all. Text counts when no ancestor is `display: none`, `hidden` or at no opacity, it is not
 * `visibility: hidden`, and, where there is a layout to ask, its element is more than a pixel in size. */
export const APP_OPENS_WITH_HEADING_SOURCE = `function (window, document) {
  var body = document.body;
  if (!body) return null;
  var skipped = { SCRIPT: 1, STYLE: 1, TEMPLATE: 1, NOSCRIPT: 1, TITLE: 1 };
  var laidOut = document.documentElement.getBoundingClientRect().width > 0;
  var budget = 2000;
  var first = function (element) {
    if (skipped[element.tagName] || element.hasAttribute("hidden")) return null;
    var style = window.getComputedStyle(element);
    if (style.display === "none" || parseFloat(style.opacity) === 0) return null;
    var shown = style.visibility !== "hidden" && style.visibility !== "collapse";
    for (var child = element.firstChild; child; child = child.nextSibling) {
      if ((budget -= 1) < 0) return null;
      if (child.nodeType === 3) {
        if (!shown || !/\\S/.test(child.nodeValue || "")) continue;
        if (!laidOut) return element;
        var box = element.getBoundingClientRect();
        if (box.width > 1 && box.height > 1) return element;
      } else if (child.nodeType === 1) {
        var found = first(child);
        if (found) return found;
      }
    }
    return null;
  };
  var holder = first(body);
  if (!holder) return null;
  var heading = holder.closest("h1, h2, h3, h4, h5, h6, [role=heading]");
  if (!heading) return false;
  return !laidOut || heading.getBoundingClientRect().top + (window.scrollY || 0) <= ${HEADING_TOP};
}`;

/** Plain ES2017 with no imports: it runs as written in every browser engine the apps ship in. */
const helperSource = (room: boolean) => `(function () {
  "use strict";
  var room = ${room};
  var parent = window.parent;
  if (!parent || parent === window) return;
  var root = document.documentElement;
  var seq = 0;
  var pending = {};
  var post = function (message) { parent.postMessage(message, "*"); };
  var request = function (method, params) {
    return new Promise(function (resolve, reject) {
      var id = "mausbot:" + (++seq);
      pending[id] = { resolve: resolve, reject: reject };
      post({ jsonrpc: "2.0", id: id, method: method, params: params });
    });
  };
  var notify = function (method, params) { post({ jsonrpc: "2.0", method: method, params: params || {} }); };
  var api = { theme: "light", room: room };
  var applied = {};
  var apply = function (context) {
    if (!context || typeof context !== "object") return;
    if (context.theme === "light" || context.theme === "dark") {
      api.theme = context.theme;
      root.style.colorScheme = context.theme;
      root.setAttribute("data-theme", context.theme);
    }
    var vars = context.styles && context.styles.variables;
    if (vars && typeof vars === "object") {
      // The host sends the whole set each time: one the new theme no longer sets goes, rather than keep the old value.
      Object.keys(applied).forEach(function (key) {
        if (typeof vars[key] !== "string") { root.style.removeProperty(key); delete applied[key]; }
      });
      Object.keys(vars).forEach(function (key) {
        if (key.indexOf("--") === 0 && typeof vars[key] === "string") { root.style.setProperty(key, vars[key]); applied[key] = true; }
      });
    }
  };
  window.addEventListener("message", function (event) {
    if (event.source !== parent) return;
    var message = event.data;
    if (!message || message.jsonrpc !== "2.0") return;
    if (message.method === undefined) {
      var waiting = typeof message.id === "string" ? pending[message.id] : undefined;
      if (!waiting) return;
      delete pending[message.id];
      if (message.error) waiting.reject(new Error(String(message.error.message || "The host refused this.")));
      else waiting.resolve(message.result);
      return;
    }
    if (message.method === "ui/notifications/host-context-changed") apply(message.params);
    else if (message.method === "ui/resource-teardown" && message.id !== undefined) post({ jsonrpc: "2.0", id: message.id, result: {} });
  });
  // The page's own height, not the frame's: many pages pin html or body to
  // the viewport (height: 100vh, min-height: 100vh) and centre their content
  // in it, which in a frame that sizes to its content only ever reports the
  // frame's current height while the content spills out above and below.
  // Both are freed for the measurement and put back before the next paint.
  var freedHeights = function (elements) {
    var body = document.body;
    var boxes = body ? [root, body] : [root];
    var saved = boxes.map(function (box) { return [box.style.height, box.style.minHeight, box.style.maxHeight]; });
    boxes.forEach(function (box) {
      box.style.setProperty("height", "max-content", "important");
      box.style.setProperty("min-height", "0", "important");
      box.style.setProperty("max-height", "none", "important");
    });
    var heights = elements.map(function (element) { return element.getBoundingClientRect().height; });
    boxes.forEach(function (box, index) {
      box.style.removeProperty("height");
      box.style.removeProperty("min-height");
      box.style.removeProperty("max-height");
      if (saved[index][0]) box.style.height = saved[index][0];
      if (saved[index][1]) box.style.minHeight = saved[index][1];
      if (saved[index][2]) box.style.maxHeight = saved[index][2];
    });
    return heights;
  };
  var isLayer = function (element) {
    var position = window.getComputedStyle(element).position;
    return position === "absolute" || position === "fixed";
  };
  // What the page draws to its window, once drawsToWindow has found it.
  var covers = [];
  var drawsToWindow = function () {
    var width = window.innerWidth;
    var height = window.innerHeight;
    if (!width || !height || typeof document.elementsFromPoint !== "function") return false;
    var large = document.elementsFromPoint(width / 2, height / 2).filter(function (element) {
      var box = element.getBoundingClientRect();
      return element !== root && element !== document.body && box.width >= width / 2 && box.height >= height / 2;
    });
    covers = large.filter(isLayer);
    if (!covers.length) {
      // Sized from the window with no flow of its own: a map in html, body, #map { height: 100% }.
      var heights = freedHeights(large);
      covers = large.filter(function (element, index) { return heights[index] < 1; });
    }
    return covers.length > 0;
  };
  // A page drawn to its window keeps the frame's starting height until its
  // flow needs more, or until it takes away what it drew there (a loading
  // screen): its layers follow the frame, so what it reports must not.
  var SHORT_FLOW = 120;
  var start = 0;
  var filling = false;
  var heightToReport = function () {
    var flow = Math.ceil(freedHeights([root])[0]);
    if (!start) start = Math.round(window.innerHeight) || 0;
    var covered = filling && covers.some(function (element) { return element.getBoundingClientRect().height > 0; });
    if (covered && flow < Math.max(start, SHORT_FLOW)) return start;
    filling = start > 0 && flow < SHORT_FLOW && drawsToWindow();
    return filling ? start : flow;
  };
  var watchSize = function (heading) {
    var last = -1;
    var queued = false;
    // The next frame, or 50ms on, whichever comes first: a browser draws no frames in a frame kept out of sight (a page
    // in the reply waits unseen for its size), so a frame alone would hold the size back until the page is shown.
    var later = function (fn) {
      var done = false;
      var go = function () { if (!done) { done = true; fn(); } };
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(go);
      setTimeout(go, 50);
    };
    // The first size goes as soon as the page is laid out with its styles, images and fonts in (not waiting for load),
    // so the host can show the page as early as it is drawn.
    var fontsIn = !document.fonts;
    if (document.fonts) document.fonts.ready.then(function () { fontsIn = true; report(); });
    var laidOut = function () {
      if (document.readyState === "complete") return true;
      if (document.readyState === "loading" || !fontsIn) return false;
      var sheets = document.querySelectorAll('link[rel~="stylesheet"]');
      for (var i = 0; i < sheets.length; i++) if (!sheets[i].sheet) return false;
      for (var j = 0; j < document.images.length; j++) if (!document.images[j].complete) return false;
      return true;
    };
    var report = function () {
      if (queued || !laidOut()) return;
      queued = true;
      later(function () {
        queued = false;
        var height = heightToReport();
        if (height === last) return;
        last = height;
        var opens = heading();
        notify("ui/notifications/size-changed", opens === undefined ? { height: height } : { height: height, heading: opens });
      });
    };
    if (typeof ResizeObserver === "function") {
      var observer = new ResizeObserver(report);
      observer.observe(root);
      if (document.body) observer.observe(document.body);
      else document.addEventListener("DOMContentLoaded", function () { if (document.body) observer.observe(document.body); });
    }
    window.addEventListener("load", report);
    document.addEventListener("DOMContentLoaded", report);
    report();
  };
  // Escape and a click on the page itself, for the host: it cannot hear keys or clicks inside the frame. Said once every
  // handler of the page's has had the event, also one added after this: what the page takes for itself is not the host's.
  var watchKeysAndClicks = function () {
    var notifyUnlessTaken = function (event, method) {
      setTimeout(function () { if (!event.defaultPrevented) notify(method, {}); }, 0);
    };
    window.addEventListener("keydown", function (event) {
      if (event.key === "Escape") notifyUnlessTaken(event, "${APP_ESCAPE_METHOD}");
    });
    window.addEventListener("click", function (event) {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      // The path, not the target: a control inside an open shadow root is named by its host outside it.
      var path = event.composedPath().filter(function (node) { return node.nodeType === 1; });
      if (!path.length || path.some(function (element) { return element.matches(${JSON.stringify(PAGE_CONTROLS)}); })) return;
      if (window.getComputedStyle(path[0]).cursor === "pointer") return;
      var selection = document.getSelection && document.getSelection();
      if (selection && !selection.isCollapsed) return;
      notifyUnlessTaken(event, "${APP_OPEN_METHOD}");
    });
  };
  // Whether the page opens with a heading, looked at again whenever the page changes: a page that draws itself from a
  // script has nothing to read at first, so "no text yet" waits a moment before it counts as "no heading".
  var opensWithHeading = ${APP_OPENS_WITH_HEADING_SOURCE};
  var watchHeading = function () {
    var last;
    var queued = false;
    var waiting = null;
    var later = typeof requestAnimationFrame === "function" ? requestAnimationFrame : function (fn) { return setTimeout(fn, 16); };
    var send = function (heading) {
      if (waiting !== null) { clearTimeout(waiting); waiting = null; }
      if (heading !== last) { last = heading; notify("${APP_HEADING_METHOD}", { heading: heading }); }
    };
    var look = function () {
      if (queued || document.readyState !== "complete") return;
      queued = true;
      later(function () {
        queued = false;
        var found = opensWithHeading(window, document);
        if (found !== null || last !== undefined) return send(found === true);
        if (waiting !== null) return;
        var mount = document.getElementById("mausbot-root");
        var drawing = Boolean(mount) && !mount.firstChild;
        if (drawing) notify("${APP_HEADING_METHOD}", { heading: null });
        waiting = setTimeout(function () { waiting = null; send(false); }, drawing ? ${HEADING_DRAWING_MS} : ${HEADING_WAIT_MS});
      });
    };
    if (typeof MutationObserver === "function") {
      new MutationObserver(look).observe(root, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["class", "style", "hidden"] });
    }
    window.addEventListener("load", look);
    window.addEventListener("resize", look);
    // A fade moves no attribute: only its end says the text is there now.
    document.addEventListener("animationend", look, true);
    document.addEventListener("transitionend", look, true);
    look();
    return function () {
      if (last !== undefined || waiting !== null) return undefined;
      var found = opensWithHeading(window, document);
      if (found === null) return undefined;
      last = found === true;
      return last;
    };
  };
  // What the person selects, and where it ends, so the host can offer to cite it as chat does.
  var watchSelection = function () {
    if (typeof document.getSelection !== "function") return;
    var shown = false;
    var timer = null;
    var report = function () {
      timer = null;
      var selection = document.getSelection();
      var text = selection && selection.rangeCount && !selection.isCollapsed ? String(selection) : "";
      if (!text.trim()) {
        if (shown) notify("${APP_SELECTION_METHOD}", { text: "" });
        shown = false;
        return;
      }
      var range = selection.getRangeAt(selection.rangeCount - 1);
      var rects = range.getClientRects();
      var end = rects.length ? rects[rects.length - 1] : range.getBoundingClientRect();
      shown = true;
      notify("${APP_SELECTION_METHOD}", { text: text.slice(0, ${APP_SELECTION_CHARS}), left: end.left, bottom: end.bottom });
    };
    document.addEventListener("selectionchange", function () {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(report, 100);
    });
  };
  var ready = request("ui/initialize", {
    appInfo: { name: "mausbot-page", version: "1.0.0" },
    appCapabilities: {},
    protocolVersion: "${APP_PROTOCOL_VERSION}"
  }).then(function (result) {
    apply(result && result.hostContext);
    notify("ui/notifications/initialized");
    // The size report looks first and takes the page's first answer on its heading along, so the host lays the card
    // out once: two messages could land either side of a frame.
    var opening;
    watchSize(function () { return opening ? opening() : undefined; });
    opening = watchHeading();
    watchSelection();
    watchKeysAndClicks();
  });
  var checked = function (result) {
    if (result && result.isError) throw new Error("The host could not do that.");
  };
  api.send = function (text) {
    if (room) return Promise.resolve();
    return ready.then(function () {
      return request("ui/message", { role: "user", content: [{ type: "text", text: String(text) }] });
    }).then(checked);
  };
  api.open = function (url) {
    return ready.then(function () { return request("ui/open-link", { url: String(url) }); }).then(checked);
  };
  api.setContext = function (text) {
    if (room) return Promise.resolve();
    return ready.then(function () {
      return request("ui/update-model-context", { content: [{ type: "text", text: String(text) }] });
    }).then(function () {});
  };
  var call = function (method, params) {
    return ready.then(function () { return request(method, params); });
  };
  api.data = {
    query: function (sql, params) {
      return call("mausbot/data/query", params === undefined ? { sql: String(sql) } : { sql: String(sql), params: params });
    }
  };
  api.state = {
    get: function (key) {
      return call("mausbot/state/get", { key: String(key) }).then(function (result) { return result ? result.value : undefined; });
    },
    set: function (key, value) {
      return call("mausbot/state/set", value === undefined ? { key: String(key) } : { key: String(key), value: value }).then(function () {});
    },
    keys: function () {
      return call("mausbot/state/keys", {}).then(function (result) { return result && Array.isArray(result.keys) ? result.keys : []; });
    }
  };
  api.connectors = {
    call: function (name, tool, args) {
      return call("mausbot/connectors/call", { name: String(name), tool: String(tool), arguments: args === undefined ? {} : args })
        .then(function (answer) { return answer ? answer.result : undefined; });
    },
    list: function () {
      return call("mausbot/connectors/list", {}).then(function (answer) { return answer && Array.isArray(answer.connectors) ? answer.connectors : []; });
    }
  };
  Object.defineProperty(window, "mausbot", { value: api, enumerable: true });
})();`;

export const APP_HELPER_SOURCE = helperSource(false);
/** A room's page: everyone in the room sees it, and it speaks for none of them. */
export const APP_ROOM_HELPER_SOURCE = helperSource(true);
