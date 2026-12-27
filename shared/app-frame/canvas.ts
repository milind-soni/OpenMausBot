// Artboards: a bot's page can hold several named designs, each an element with `data-artboard="Name"`. In a view large
// enough to work in, the host asks the page to lay them out side by side on a canvas the person pans and zooms.
//
//   host → frame  { jsonrpc: "2.0", method: "mausbot/canvas", params: { zoom?: "in" | "out" | "fit", still?: boolean } }
//   frame → host  { jsonrpc: "2.0", method: "mausbot/canvas-state", params: { artboards: number, zoom: number } }
//
// A page with no artboard, and a host that never asks, keep the page exactly as the bot wrote it. `still` lays the
// artboards out as a picture: the wheel and the pointer stay with whatever is around the page.
// An artboard's own place on the canvas is its --artboard-x and --artboard-y, in px from where the row puts it.
import { DESIGN_TOOLS_METHOD } from "./design.ts";

export const CANVAS_METHOD = "mausbot/canvas";
export const CANVAS_STATE_METHOD = "mausbot/canvas-state";

export const CANVAS_LIMITS = { artboards: 50, minZoom: 5, maxZoom: 400 } as const;

export type CanvasZoom = "in" | "out" | "fit";

export interface CanvasState {
  artboards: number;
  /** Percent. */
  zoom: number;
}

export function canvasMessage(params: { zoom?: CanvasZoom; still?: true } = {}): { jsonrpc: "2.0"; method: string; params: { zoom?: CanvasZoom; still?: true } } {
  return { jsonrpc: "2.0", method: CANVAS_METHOD, params };
}

const whole = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

/** Security: only a message whose source is the frame's own window counts, and it carries two bounded numbers. */
export function readCanvasState(event: { source: unknown; data: unknown }, frame: unknown): CanvasState | null {
  if (frame === null || frame === undefined || event.source !== frame) return null;
  const data = event.data as { jsonrpc?: unknown; method?: unknown; id?: unknown; params?: { artboards?: unknown; zoom?: unknown } } | null;
  if (!data || typeof data !== "object" || data.jsonrpc !== "2.0" || data.method !== CANVAS_STATE_METHOD || data.id !== undefined) return null;
  const { artboards, zoom } = data.params ?? {};
  return whole(artboards, 0, CANVAS_LIMITS.artboards) && whole(zoom, CANVAS_LIMITS.minZoom, CANVAS_LIMITS.maxZoom) ? { artboards, zoom } : null;
}

const CANVAS_STYLE = [
  "html[data-mausbot-canvas],html[data-mausbot-canvas] body{overflow:hidden!important;overscroll-behavior:none!important;touch-action:none!important}",
  "html[data-mausbot-canvas] body{visibility:hidden}",
  "html[data-mausbot-canvas] [data-mausbot-board]{visibility:visible;position:fixed!important;inset:0 auto auto 0!important;display:flex!important;",
  "flex-flow:row nowrap!important;align-items:flex-start!important;justify-content:flex-start!important;gap:64px!important;width:max-content!important;",
  "height:auto!important;min-width:0!important;min-height:0!important;max-width:none!important;max-height:none!important;margin:0!important;",
  "padding:0!important;border:0!important;overflow:visible!important;transform-origin:0 0!important;transition:none!important}",
  "html[data-mausbot-canvas] [data-mausbot-board]>*{flex:none!important}",
  "html[data-mausbot-canvas] :where([data-artboard]){max-width:1440px}",
  "html[data-mausbot-canvas] [data-artboard]:not([data-artboard] *){translate:var(--artboard-x,0px) var(--artboard-y,0px)}",
  "[data-mausbot-artboard-name]{position:fixed;z-index:2147483645;pointer-events:none;box-sizing:border-box;padding:0 6px;border-radius:4px;overflow:hidden;",
  "text-overflow:ellipsis;white-space:nowrap;font:500 12px/18px var(--font-sans);color:var(--color-text-secondary);background:var(--color-background-secondary)}",
].join("");

/** Plain ES2017 with no imports, run as written inside the page. It answers only its parent window. Page elements are
 * styled in place, never moved: a jsx page's React still owns them. */
export const APP_CANVAS_SOURCE = `(function () {
  "use strict";
  var parent = window.parent;
  if (!parent || parent === window) return;
  var root = document.documentElement;
  var MIN = ${CANVAS_LIMITS.minZoom / 100};
  var MAX = ${CANVAS_LIMITS.maxZoom / 100};
  var MARGIN = 40;
  var on = false;
  var still = false;
  var tooled = false;
  var board = null;
  var artboards = [];
  var names = [];
  var x = 0;
  var y = 0;
  var k = 1;
  var baseX = 0;
  var baseY = 0;
  var moved = false;
  var editing = function () { return root.hasAttribute("data-mausbot-editing"); };
  var said = "";
  var later = function (run) {
    var queued = false;
    return function () {
      if (queued) return;
      queued = true;
      requestAnimationFrame(function () { queued = false; run(); });
    };
  };
  var post = function () {
    var state = { artboards: artboards.length, zoom: Math.round(k * 100) };
    var key = state.artboards + ":" + state.zoom;
    if (key === said) return;
    said = key;
    parent.postMessage({ jsonrpc: "2.0", method: "${CANVAS_STATE_METHOD}", params: state }, "*");
  };
  var nameArtboards = function () {
    artboards.forEach(function (artboard, index) {
      var rect = artboard.getBoundingClientRect();
      var name = names[index];
      name.style.left = rect.left + "px";
      name.style.top = rect.top - 24 + "px";
      name.style.maxWidth = Math.max(24, rect.width) + "px";
    });
  };
  var apply = function () {
    if (!board) return;
    board.style.setProperty("transform", "translate(" + (x - baseX) + "px," + (y - baseY) + "px) scale(" + k + ")", "important");
    nameArtboards();
    post();
  };
  var fit = function () {
    if (!board) return;
    // An ancestor with a transform or a filter holds a fixed element to its own box instead of the window.
    board.style.setProperty("transform", "none", "important");
    var origin = board.getBoundingClientRect();
    baseX = origin.left;
    baseY = origin.top;
    var left = 0;
    var top = 0;
    var right = board.offsetWidth || 1;
    var bottom = board.offsetHeight || 1;
    artboards.forEach(function (artboard) {
      var style = getComputedStyle(artboard);
      var dx = parseFloat(style.getPropertyValue("--artboard-x")) || 0;
      var dy = parseFloat(style.getPropertyValue("--artboard-y")) || 0;
      if (!dx && !dy) return;
      var rect = artboard.getBoundingClientRect();
      left = Math.min(left, rect.left - baseX);
      top = Math.min(top, rect.top - baseY);
      right = Math.max(right, rect.right - baseX);
      bottom = Math.max(bottom, rect.bottom - baseY);
    });
    var width = right - left;
    var height = bottom - top;
    var margin = still ? 28 : MARGIN;
    var roomX = Math.max(1, window.innerWidth - 2 * margin);
    var roomY = Math.max(1, window.innerHeight - 2 * margin);
    k = Math.min(1, Math.max(MIN, Math.min(roomX / width, roomY / height)));
    x = Math.max(margin, (window.innerWidth - width * k) / 2) - left * k;
    y = Math.max(margin, (window.innerHeight - height * k) / 2) - top * k;
    moved = false;
    apply();
  };
  var pan = function (dx, dy) {
    x += dx;
    y += dy;
    moved = true;
    apply();
  };
  var zoomAt = function (next, atX, atY) {
    next = Math.min(MAX, Math.max(MIN, next));
    x = atX - (atX - x) * next / k;
    y = atY - (atY - y) * next / k;
    k = next;
    moved = true;
    apply();
  };
  var step = function (way) {
    if (way === "fit") fit();
    else zoomAt(way === "in" ? k * 1.25 : k / 1.25, window.innerWidth / 2, window.innerHeight / 2);
  };
  var sized = typeof ResizeObserver === "function" ? new ResizeObserver(later(function () { if (moved || editing()) apply(); else fit(); })) : null;
  var find = function () {
    return Array.prototype.filter.call(document.body.querySelectorAll("[data-artboard]"), function (element) {
      return !element.parentElement.closest("[data-artboard]");
    }).slice(0, ${CANVAS_LIMITS.artboards});
  };
  var sync = function () {
    if (!on || !document.body) return;
    var found = find();
    var same = found.length === artboards.length && found.every(function (element, index) {
      return element === artboards[index] && names[index].textContent === element.getAttribute("data-artboard");
    });
    if (same) return post();
    if (sized) sized.disconnect();
    names.forEach(function (name) { name.remove(); });
    artboards = found;
    names = artboards.map(function (artboard) {
      var label = artboard.getAttribute("data-artboard");
      if (label && !artboard.hasAttribute("aria-label") && !artboard.hasAttribute("aria-labelledby")) artboard.setAttribute("aria-label", label);
      var name = document.createElement("div");
      name.setAttribute("data-mausbot-artboard-name", "");
      name.setAttribute("aria-hidden", "true");
      name.dir = "auto";
      name.textContent = label;
      name.hidden = !label;
      root.appendChild(name);
      return name;
    });
    var next = artboards.length ? artboards[0].parentElement : null;
    while (next && !artboards.every(function (artboard) { return next.contains(artboard); })) next = next.parentElement;
    if (next !== board) {
      if (board) {
        board.removeAttribute("data-mausbot-board");
        board.style.removeProperty("transform");
      }
      board = next;
      moved = false;
      if (board) board.setAttribute("data-mausbot-board", "");
    }
    root.toggleAttribute("data-mausbot-canvas", Boolean(board));
    if (sized) artboards.forEach(function (artboard) { sized.observe(artboard); });
    if (!board) k = 1;
    if (moved) apply();
    else fit();
    post();
  };
  var start = function () {
    if (on) return;
    on = true;
    var style = document.createElement("style");
    style.textContent = ${JSON.stringify(CANVAS_STYLE)};
    root.appendChild(style);
    new MutationObserver(later(sync)).observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-artboard"] });
    window.addEventListener("resize", later(function () { if (moved) apply(); else fit(); }));
    document.addEventListener("load", later(function () { if (!moved && !editing()) fit(); }), true);
  };
  var inField = function (target) {
    return Boolean(target && target.closest && (target.isContentEditable || target.closest("input, textarea, select")));
  };
  window.addEventListener("wheel", function (event) {
    if (!board || still) return;
    event.preventDefault();
    var unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerHeight : 1;
    var dx = event.deltaX * unit;
    var dy = event.deltaY * unit;
    // Chromium and Firefox report a trackpad pinch as a wheel with ctrlKey set.
    if (event.ctrlKey || event.metaKey) return zoomAt(k * Math.exp(-Math.max(-50, Math.min(50, dy)) * 0.01), event.clientX, event.clientY);
    if (event.shiftKey && !dx) return pan(-dy, 0);
    pan(-dx, -dy);
  }, { passive: false });
  var pointers = {};
  var dragged = false;
  var held = function () { return Object.keys(pointers).map(function (id) { return pointers[id]; }); };
  window.addEventListener("pointerdown", function (event) {
    if (!board || still) return;
    var touch = event.pointerType === "touch";
    var onArtboard = !root.hasAttribute("data-mausbot-hand") && Boolean(event.target.closest && event.target.closest("[data-artboard]"));
    if (!touch && event.button !== 1 && (event.button !== 0 || onArtboard)) return;
    if (touch && inField(event.target)) return;
    if (!held().length) dragged = false;
    pointers[event.pointerId] = { x: event.clientX, y: event.clientY, startX: event.clientX, startY: event.clientY };
  });
  window.addEventListener("mousedown", function (event) {
    if (!board || !held().length || event.sourceCapabilities && event.sourceCapabilities.firesTouchEvents) return;
    event.preventDefault();
    window.focus();
  });
  window.addEventListener("pointermove", function (event) {
    var pointer = pointers[event.pointerId];
    if (!board || !pointer) return;
    if (!dragged && Math.hypot(event.clientX - pointer.startX, event.clientY - pointer.startY) < 4) return;
    if (!dragged) {
      dragged = true;
      root.style.cursor = "grabbing";
      try { root.setPointerCapture(event.pointerId); } catch (error) { /* the pointer has already gone */ }
    }
    var both = held();
    if (both.length > 1) {
      var other = both[0] === pointer ? both[1] : both[0];
      var before = Math.hypot(pointer.x - other.x, pointer.y - other.y) || 1;
      var after = Math.hypot(event.clientX - other.x, event.clientY - other.y) || 1;
      zoomAt(k * after / before, (event.clientX + other.x) / 2, (event.clientY + other.y) / 2);
    }
    var share = both.length > 1 ? 2 : 1;
    pan((event.clientX - pointer.x) / share, (event.clientY - pointer.y) / share);
    pointer.x = event.clientX;
    pointer.y = event.clientY;
  });
  var release = function (event) {
    if (!pointers[event.pointerId]) return;
    delete pointers[event.pointerId];
    if (!held().length) root.style.cursor = "";
  };
  window.addEventListener("pointerup", release);
  window.addEventListener("pointercancel", release);
  window.addEventListener("click", function (event) {
    if (!dragged) return;
    dragged = false;
    event.preventDefault();
    event.stopPropagation();
  }, true);
  window.addEventListener("keydown", function (event) {
    if (!board || still || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || inField(event.target)) return;
    var ways = { "+": "in", "=": "in", "-": "out", "0": "fit" };
    var steps = { ArrowLeft: [64, 0], ArrowRight: [-64, 0], ArrowUp: [0, 64], ArrowDown: [0, -64] };
    if (ways[event.key]) step(ways[event.key]);
    else if (steps[event.key] && (event.target === document.body || event.target === root)) pan(steps[event.key][0], steps[event.key][1]);
    else return;
    event.preventDefault();
  });
  document.addEventListener("focusin", function (event) {
    var target = event.target;
    if (!board || !board.contains(target) || target === board || !target.matches(":focus-visible")) return;
    var rect = target.getBoundingClientRect();
    if (rect.left >= 0 && rect.top >= 0 && rect.right <= window.innerWidth && rect.bottom <= window.innerHeight) return;
    pan(window.innerWidth / 2 - (rect.left + rect.right) / 2, window.innerHeight / 2 - (rect.top + rect.bottom) / 2);
  });
  window.addEventListener("message", function (event) {
    if (event.source !== parent) return;
    var message = event.data;
    if (message && message.jsonrpc === "2.0" && message.method === "${DESIGN_TOOLS_METHOD}" && message.params && typeof message.params.source === "string") {
      if (tooled) return;
      tooled = true;
      var tools = document.createElement("script");
      tools.textContent = message.params.source;
      root.appendChild(tools);
      tools.remove();
      return;
    }
    if (!message || message.jsonrpc !== "2.0" || message.method !== "${CANVAS_METHOD}" || !message.params) return;
    var zoom = message.params.zoom;
    if (zoom === "in" || zoom === "out" || zoom === "fit") { if (board) step(zoom); return; }
    still = message.params.still === true;
    start();
    said = "";
    sync();
  });
})();`;
