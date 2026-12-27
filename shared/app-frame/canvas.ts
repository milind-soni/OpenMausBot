// Artboards: a bot's page can hold several named designs, each an element with `data-artboard="Name"`. In a view large
// enough to work in, the host asks the page to lay them out side by side on a canvas the person pans and zooms.
//
//   host → frame  { jsonrpc: "2.0", method: "mausbot/canvas", params: CanvasRequest }
//   frame → host  { jsonrpc: "2.0", method: "mausbot/canvas-state", params: CanvasState }
//                 { jsonrpc: "2.0", method: "mausbot/canvas-ask", params: CanvasAsk }   a button or key inside the page
//
// A page with no artboard, and a host that never asks, keep the page exactly as the bot wrote it. `still` lays the
// artboards out as a picture: the wheel and the pointer stay with whatever is around the page. `play` shows one artboard
// at a time, as the person would use it.
//
// An element with `data-section="Name"` around artboards is a row with that heading, and one with `data-page="Name"` is a
// page of the canvas; only one page shows at a time. `<aside data-note>` and `<svg data-drawing>` lie on the canvas beside
// the artboards, and nowhere else. An artboard links to another with href="#its-id" or href="#Its name"; "#back" goes back.
// Whatever lies on the canvas has its place in --artboard-x and --artboard-y, in px from where the row puts it.
import { DESIGN_TOOLS_METHOD } from "./design.ts";
import { CANVAS_REVEAL_EVENT } from "./draw.ts";

export const CANVAS_METHOD = "mausbot/canvas";
export const CANVAS_STATE_METHOD = "mausbot/canvas-state";
export const CANVAS_ASK_METHOD = "mausbot/canvas-ask";

export const CANVAS_LIMITS = { artboards: 200, pages: 40, name: 60, minZoom: 2, maxZoom: 400 } as const;

export type CanvasZoom = "in" | "out" | "fit";
export type CanvasPlay = { board: number } | "next" | "previous" | "back";

/** Where the person has moved the canvas to, so a page that reloads opens where they were. */
export interface CanvasView {
  x: number;
  y: number;
  k: number;
}

export interface CanvasBoard {
  name: string;
  /** Which of `pages` it is on; 0 when the canvas has none. */
  page: number;
  /** Whether there is anything in it to click or fill in. */
  live: boolean;
}

export interface CanvasState {
  artboards: number;
  /** Percent. */
  zoom: number;
  /** null while the canvas still fits itself to the window. */
  view: CanvasView | null;
  pages: string[];
  page: number;
  boards: CanvasBoard[];
  play: { board: number; back: boolean } | null;
}

export interface CanvasRequest {
  zoom?: CanvasZoom;
  still?: true;
  view?: CanvasView;
  page?: number;
  play?: CanvasPlay;
  /** What the buttons above an artboard are called; without it there are none. */
  labels?: { play: string; closer: string; export: string };
}

/** `x` and `y`: where in the frame it was asked. */
export interface CanvasAsk {
  what: "play" | "export" | "close" | "panel" | "comment";
  board: number;
  x: number;
  y: number;
}

export function canvasMessage(params: CanvasRequest = {}): { jsonrpc: "2.0"; method: string; params: CanvasRequest } {
  return { jsonrpc: "2.0", method: CANVAS_METHOD, params };
}

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const whole = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
const within = (value: unknown, limit: number): number => (typeof value === "number" && Number.isFinite(value) ? Math.min(limit, Math.max(-limit, value)) : 0);
const named = (value: unknown): string => (typeof value === "string" ? value.slice(0, 400).replace(/\s+/g, " ").trim().slice(0, CANVAS_LIMITS.name) : "");
const FAR = 1e7;

function heardFrom(event: { source: unknown; data: unknown }, frame: unknown, method: string): Json | null {
  if (frame === null || frame === undefined || event.source !== frame) return null;
  const { data } = event;
  return isRecord(data) && data.jsonrpc === "2.0" && data.method === method && data.id === undefined && isRecord(data.params) ? data.params : null;
}

/** Security: only a message whose source is the frame's own window counts, and every field is bounded and typed. */
export function readCanvasState(event: { source: unknown; data: unknown }, frame: unknown): CanvasState | null {
  const state = heardFrom(event, frame, CANVAS_STATE_METHOD);
  if (!state) return null;
  const { artboards, zoom } = state;
  if (!whole(artboards, 0, CANVAS_LIMITS.artboards) || !whole(zoom, CANVAS_LIMITS.minZoom, CANVAS_LIMITS.maxZoom)) return null;
  const pages = (Array.isArray(state.pages) ? state.pages : []).slice(0, CANVAS_LIMITS.pages).map(named);
  const last = Math.max(0, pages.length - 1);
  const boards = (Array.isArray(state.boards) ? state.boards : []).slice(0, artboards).filter(isRecord)
    .map((board): CanvasBoard => ({ name: named(board.name), page: whole(board.page, 0, last) ? board.page : 0, live: board.live === true }));
  const view = isRecord(state.view) ? { x: within(state.view.x, FAR), y: within(state.view.y, FAR), k: Math.min(CANVAS_LIMITS.maxZoom / 100, Math.max(CANVAS_LIMITS.minZoom / 100, within(state.view.k, FAR))) } : null;
  const play = isRecord(state.play) && whole(state.play.board, 0, Math.max(0, artboards - 1)) ? { board: state.play.board, back: state.play.back === true } : null;
  return { artboards, zoom, view, pages, page: whole(state.page, 0, last) ? state.page : 0, boards, play };
}

const ASKS: ReadonlyArray<CanvasAsk["what"]> = ["play", "export", "close", "panel", "comment"];

export function readCanvasAsk(event: { source: unknown; data: unknown }, frame: unknown): CanvasAsk | null {
  const ask = heardFrom(event, frame, CANVAS_ASK_METHOD);
  if (!ask || !ASKS.includes(ask.what as CanvasAsk["what"])) return null;
  return { what: ask.what as CanvasAsk["what"], board: whole(ask.board, 0, CANVAS_LIMITS.artboards - 1) ? ask.board : 0, x: within(ask.x, 20_000), y: within(ask.y, 20_000) };
}

const ROW = "display:flex!important;flex-flow:row nowrap!important;align-items:flex-start!important;justify-content:flex-start!important;gap:64px!important;width:max-content!important;"
  + "height:auto!important;min-width:0!important;min-height:0!important;max-width:none!important;max-height:none!important;margin:0!important;"
  + "padding:0!important;border:0!important;overflow:visible!important;";
/** Room between two sections for the lower one's heading and its artboards' names, at a zoom where they can be read. */
const ROW_GAP = 280;
const LYING = ":is([data-note],[data-drawing]):not([data-artboard] *)";

const CANVAS_STYLE = [
  "html[data-mausbot-canvas],html[data-mausbot-canvas] body{overflow:hidden!important;overscroll-behavior:none!important;touch-action:none!important}",
  "html[data-mausbot-canvas] body{visibility:hidden}",
  "html[data-mausbot-canvas]{background:color-mix(in srgb,var(--color-text-primary) 8%,var(--color-background-primary))!important}",
  `html[data-mausbot-canvas] [data-mausbot-board]{visibility:visible;position:fixed!important;inset:0 auto auto 0!important;${ROW}transform-origin:0 0!important;transition:none!important}`,
  `html[data-mausbot-canvas] :is([data-page],[data-section]):not([data-artboard] *){${ROW}position:static!important;background:none!important;transform:none!important}`,
  `html[data-mausbot-canvas] [data-mausbot-rows][data-mausbot-rows][data-mausbot-rows]{flex-flow:column nowrap!important;gap:${ROW_GAP}px!important}`,
  "html[data-mausbot-canvas] [data-mausbot-away][data-mausbot-away][data-mausbot-away]{position:absolute!important;left:-200000px!important;top:0!important}",
  "html[data-mausbot-canvas] :is([data-mausbot-board],[data-page],[data-section])>*{flex:none!important}",
  "html[data-mausbot-canvas] :where([data-artboard]){max-width:1440px}",
  "html[data-mausbot-canvas] [data-artboard]:not([data-artboard] *){translate:var(--artboard-x,0px) var(--artboard-y,0px)}",
  `html[data-mausbot-canvas] ${LYING}{display:block!important;position:absolute!important;left:0!important;top:0!important;margin:0!important;z-index:1;translate:var(--artboard-x,0px) var(--artboard-y,0px)}`,
  "html[data-mausbot-canvas] :where([data-note]){box-sizing:border-box;width:220px;padding:14px 16px;border-radius:4px;background:#fde68a;color:#422006;font:500 15px/21px system-ui,sans-serif;white-space:pre-wrap;overflow-wrap:anywhere}",
  "html[data-mausbot-canvas] [data-drawing]{overflow:visible;pointer-events:none}",
  `html[data-mausbot-canvas]:is([data-mausbot-play],[data-mausbot-still]) ${LYING}{display:none!important}`,
  "html[data-mausbot-play] [data-artboard]:not([data-mausbot-now]):not([data-artboard] *){display:none!important}",
  "html[data-mausbot-play] [data-mausbot-now][data-mausbot-now]{translate:none!important}",
  "html[data-mausbot-play][data-mausbot-canvas] :is([data-mausbot-board],[data-page],[data-section]):is([data-mausbot-board],[data-page],[data-section]):not([data-artboard] *){gap:0!important}",
  "[data-mausbot-artboard-name],[data-mausbot-section-name]{position:fixed;z-index:2147483645;pointer-events:none;box-sizing:border-box;display:flex;align-items:center;gap:2px;height:22px;white-space:nowrap;",
  "font:500 12px/18px var(--font-sans);color:var(--color-text-secondary)}",
  "[data-mausbot-artboard-name][hidden],[data-mausbot-section-name][hidden],html[data-mausbot-play] :is([data-mausbot-artboard-name],[data-mausbot-section-name]){display:none}",
  "[data-mausbot-section-name]{font-weight:600;font-size:14px;color:var(--color-text-primary)}",
  "[data-mausbot-artboard-name]>span,[data-mausbot-section-name]>span{min-width:0;overflow:hidden;text-overflow:ellipsis;padding:1px 6px;border-radius:4px;background:var(--color-background-secondary)}",
  "[data-mausbot-artboard-name]>span{margin-inline-end:auto}",
  "[data-mausbot-tool]{all:unset;box-sizing:border-box;flex:none;display:grid;place-items:center;width:22px;height:22px;border-radius:6px;pointer-events:auto;cursor:pointer!important;color:var(--color-text-secondary)}",
  "[data-mausbot-tool]:hover{color:var(--color-text-primary);background:var(--color-background-secondary)}[data-mausbot-tool]:focus-visible{outline:2px solid #3b82f6}",
  "[data-mausbot-tool] svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}",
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
  var whole = false;
  var on = false;
  var still = false;
  var tooled = {};
  var steered = false;
  var following = false;
  var sliding = 0;
  var board = null;
  var artboards = [];
  var names = [];
  var sections = [];
  var titles = [];
  var pages = [];
  var pageAt = 0;
  var facts = [];
  var labels = null;
  var wanted = null;
  var playing = -1;
  var trail = [];
  var playTop = 0;
  var x = 0;
  var y = 0;
  var k = 1;
  var baseX = 0;
  var baseY = 0;
  var moved = false;
  var editing = function () { return root.hasAttribute("data-mausbot-editing"); };
  var said = "";
  var saidView = "";
  var viewTimer = 0;
  var later = function (run) {
    var queued = false;
    return function () {
      if (queued) return;
      queued = true;
      requestAnimationFrame(function () { queued = false; run(); });
    };
  };
  var send = function (method, params) { parent.postMessage({ jsonrpc: "2.0", method: method, params: params }, "*"); };
  var ask = function (what, index, event) { send("${CANVAS_ASK_METHOD}", { what: what, board: index, x: event ? event.clientX : 0, y: event ? event.clientY : 0 }); };
  var stateNow = function () {
    return { artboards: artboards.length, zoom: Math.round(k * 100), view: moved && playing < 0 ? { x: x, y: y, k: k } : null,
      pages: pages.map(function (page) { return page.getAttribute("data-page") || ""; }), page: pageAt, boards: facts, play: playing < 0 ? null : { board: playing, back: trail.length > 0 } };
  };
  var post = function () {
    var state = stateNow();
    var view = JSON.stringify(state.view);
    var key = JSON.stringify([state.artboards, state.zoom, state.pages, state.page, state.boards, state.play]);
    if (key !== said) {
      said = key;
      saidView = view;
      send("${CANVAS_STATE_METHOD}", state);
    } else if (view !== saidView) {
      clearTimeout(viewTimer);
      viewTimer = setTimeout(function () {
        saidView = JSON.stringify(stateNow().view);
        send("${CANVAS_STATE_METHOD}", stateNow());
      }, 200);
    }
  };
  var away = function (element) { return Boolean(element.closest("[data-mausbot-away]")); };
  var nameArtboards = function () {
    if (playing >= 0) return;
    var rects = artboards.map(function (artboard) { return away(artboard) ? null : artboard.getBoundingClientRect(); });
    var rows = sections.map(function (section) { return away(section) ? null : section.getBoundingClientRect(); });
    // Zoomed far out there is room between the rows for one line, or none.
    var room = sections.length ? ${ROW_GAP} * k : Infinity;
    var crowded = room < 52;
    rects.forEach(function (rect, index) {
      var name = names[index];
      name.hidden = !rect || crowded;
      if (!rect) return;
      name.style.left = rect.left + "px";
      name.style.top = rect.top - 26 + "px";
      name.style.width = Math.max(24, rect.width) + "px";
      for (var tool = name.firstChild.nextSibling; tool; tool = tool.nextSibling) tool.style.display = rect.width >= 130 || (rect.width >= 84 && tool.getAttribute("data-mausbot-tool") === "play") ? "" : "none";
    });
    rows.forEach(function (rect, index) {
      var title = titles[index];
      title.hidden = !rect || room < 24;
      if (!rect) return;
      title.style.left = rect.left + "px";
      title.style.top = rect.top - (crowded ? 24 : 54) + "px";
      title.style.maxWidth = Math.max(160, rect.width) + "px";
    });
  };
  var apply = function () {
    if (!board) return;
    board.style.setProperty("transform", "translate(" + (x - baseX) + "px," + (y - baseY) + "px) scale(" + k + ")", "important");
    nameArtboards();
    post();
  };
  var measure = function () {
    // An ancestor with a transform or a filter holds a fixed element to its own box instead of the window.
    board.style.setProperty("transform", "none", "important");
    var origin = board.getBoundingClientRect();
    baseX = origin.left;
    baseY = origin.top;
  };
  var fit = function () {
    if (!board) return;
    if (playing >= 0) return stage(true);
    cancelAnimationFrame(sliding);
    var was = { x: x, y: y, k: k };
    measure();
    var left = 0;
    var top = 0;
    var right = board.offsetWidth || 1;
    var bottom = board.offsetHeight || 1;
    var lying = still ? [] : Array.prototype.filter.call(board.querySelectorAll("[data-note],[data-drawing]"), function (each) { return !each.closest("[data-artboard]"); });
    artboards.concat(lying).forEach(function (each) {
      var style = getComputedStyle(each);
      var offset = parseFloat(style.getPropertyValue("--artboard-x")) || parseFloat(style.getPropertyValue("--artboard-y"));
      if (!offset && lying.indexOf(each) < 0 || away(each)) return;
      var rect = each.getBoundingClientRect();
      left = Math.min(left, rect.left - baseX);
      top = Math.min(top, rect.top - baseY);
      right = Math.max(right, rect.right - baseX);
      bottom = Math.max(bottom, rect.bottom - baseY);
    });
    var width = right - left;
    var height = bottom - top;
    var margin = still ? 28 : MARGIN;
    var roomX = Math.max(1, window.innerWidth - 2 * margin);
    // Headings stand above the first row, and the host's tools float over the foot.
    var head = margin + (sections.length ? 28 : 0);
    var foot = labels ? 64 : margin;
    var roomY = Math.max(1, window.innerHeight - head - foot);
    k = Math.min(1, Math.max(MIN, Math.min(roomX / width, roomY / height)));
    // Many screens open at a size that can be read, from the first; Fit shows them all.
    var first = artboards.find(function (each) { return !away(each); });
    var across = first ? first.offsetWidth : 0;
    var readable = still || whole || !across ? 0 : Math.min(1, Math.min(260, Math.max(120, across / 5)) / across);
    k = Math.max(k, readable);
    x = Math.max(margin, (window.innerWidth - width * k) / 2) - left * k;
    y = Math.max(head, (window.innerHeight - foot + head - height * k) / 2) - top * k;
    // Already as small as can be read: another design leaves the canvas where the drawing has got to.
    if (following && Math.abs(k - was.k) < 0.001 && k === readable) { x = was.x; y = was.y; }
    moved = false;
    apply();
  };
  var fitTo = function (element) {
    var rect = element.getBoundingClientRect();
    var origin = board.getBoundingClientRect();
    var width = rect.width / k;
    var height = rect.height / k;
    var left = (rect.left - origin.left) / k;
    var top = (rect.top - origin.top) / k;
    k = Math.max(MIN, Math.min(1, (window.innerWidth - 2 * MARGIN) / width));
    x = (window.innerWidth - width * k) / 2 - left * k;
    y = Math.max(MARGIN, (window.innerHeight - height * k) / 2) - top * k;
    moved = true;
    apply();
  };
  // ---- one artboard at a time, as its reader would use it ----
  var stage = function (stay) {
    var now = artboards[playing];
    if (!now) return;
    measure();
    var width = now.offsetWidth || 1;
    var height = now.offsetHeight || 1;
    k = Math.max(MIN, Math.min(1, window.innerWidth / width));
    x = (window.innerWidth - width * k) / 2;
    playTop = Math.max(0, (window.innerHeight - height * k) / 2);
    y = stay ? heldAt(y, height) : playTop;
    apply();
  };
  var heldAt = function (at, height) { return Math.min(playTop, Math.max(Math.min(playTop, window.innerHeight - height * k), at)); };
  var show = function (index, keep) {
    index = Math.min(artboards.length - 1, Math.max(0, index));
    if (index < 0 || index === playing) return;
    if (keep && playing >= 0) trail.push(playing);
    playing = index;
    root.setAttribute("data-mausbot-play", "");
    artboards.forEach(function (artboard, each) { artboard.toggleAttribute("data-mausbot-now", each === index); });
    stage(false);
    if (artboards[index].animate && !matchMedia("(prefers-reduced-motion: reduce)").matches) artboards[index].animate([{ opacity: 0 }, { opacity: 1 }], { duration: 140, easing: "ease-out" });
  };
  var goBack = function () { if (trail.length) show(trail.pop(), false); };
  var plain = function (text) { return String(text).toLowerCase().replace(/[^0-9a-z\\u00a0-\\uffff]+/g, "-").replace(/^-|-$/g, ""); };
  var targetOf = function (address) {
    var ref = address;
    try { ref = decodeURIComponent(address); } catch (error) { /* an address that is not encoded */ }
    var element = document.getElementById(ref);
    var index = element ? artboards.findIndex(function (artboard) { return artboard.contains(element); }) : -1;
    if (index < 0) index = artboards.findIndex(function (artboard) { return plain(artboard.getAttribute("data-artboard")) === plain(ref); });
    return { index: index, element: element };
  };
  var follow = function (address) {
    if (address === "back") return goBack();
    var target = targetOf(address);
    if (target.index < 0) return;
    if (playing < 0) return fitTo(artboards[target.index]);
    if (target.index !== playing) return show(target.index, true);
    if (target.element) { y -= target.element.getBoundingClientRect().top; pan(0, 0); }
  };
  var pan = function (dx, dy) {
    if (playing >= 0) {
      y = heldAt(y + dy, artboards[playing].offsetHeight);
      return apply();
    }
    x += dx;
    y += dy;
    moved = true;
    apply();
  };
  /** Brings an artboard into view, a little at a time, unless the person has taken the canvas somewhere themselves. */
  var reveal = function (element) {
    if (!board || still || playing >= 0 || steered || away(element)) return;
    var rect = element.getBoundingClientRect();
    var low = MARGIN;
    var gap = function (start, size, room) {
      if (start >= low && start + size <= room - low) return 0;
      return size > room - 2 * low ? low - start : start < low ? low - start : room - low - start - size;
    };
    var dx = gap(rect.left, rect.width, window.innerWidth);
    var dy = gap(rect.top, rect.height, window.innerHeight - (labels ? 24 : 0));
    if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
    cancelAnimationFrame(sliding);
    following = true;
    var glide = function (stepX, stepY) { x += stepX; y += stepY; apply(); };
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return glide(dx, dy);
    var slide = function () {
      if (steered) return;
      var last = Math.abs(dx) < 1 && Math.abs(dy) < 1;
      var stepX = last ? dx : dx * 0.22;
      var stepY = last ? dy : dy * 0.22;
      dx -= stepX;
      dy -= stepY;
      glide(stepX, stepY);
      if (!last) sliding = requestAnimationFrame(slide);
    };
    slide();
  };
  root.addEventListener("${CANVAS_REVEAL_EVENT}", function (event) { if (event.target.nodeType === 1) reveal(event.target); });
  var zoomAt = function (next, atX, atY) {
    if (playing >= 0) return;
    next = Math.min(MAX, Math.max(MIN, next));
    x = atX - (atX - x) * next / k;
    y = atY - (atY - y) * next / k;
    k = next;
    moved = true;
    apply();
  };
  var step = function (way) {
    if (way === "fit") { whole = true; fit(); }
    else zoomAt(way === "in" ? k * 1.25 : k / 1.25, window.innerWidth / 2, window.innerHeight / 2);
  };
  var refit = function () { if (moved || editing()) apply(); else fit(); };
  var sized = typeof ResizeObserver === "function" ? new ResizeObserver(later(function () { if (playing >= 0) stage(true); else refit(); })) : null;
  var outer = function (selector, limit) {
    return Array.prototype.filter.call(document.body.querySelectorAll(selector), function (element) {
      return !element.parentElement.closest("[data-artboard]");
    }).slice(0, limit);
  };
  var alike = function (one, other) { return one.length === other.length && one.every(function (element, index) { return element === other[index]; }); };
  var ICONS = {
    play: "<path d='M6 3l14 9-14 9z'/>",
    closer: "<path d='M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3'/>",
    export: "<path d='M12 15V3M7 10l5 5 5-5M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4'/>"
  };
  var LIVE = "a[href^='#'],button,input,select,textarea,summary,[onclick]";
  var titled = function (kind, text) {
    var name = document.createElement("div");
    name.setAttribute(kind, "");
    name.dir = "auto";
    var words = document.createElement("span");
    words.setAttribute("aria-hidden", "true");
    words.textContent = text;
    words.hidden = !text;
    name.appendChild(words);
    root.appendChild(name);
    return name;
  };
  var toolFor = function (what, artboard) {
    var tool = document.createElement("button");
    tool.type = "button";
    tool.setAttribute("data-mausbot-tool", what);
    tool.title = labels[what];
    tool.setAttribute("aria-label", labels[what] + ": " + (artboard.getAttribute("data-artboard") || ""));
    tool.innerHTML = "<svg viewBox='0 0 24 24' aria-hidden='true'>" + ICONS[what] + "</svg>";
    tool.addEventListener("click", function (event) {
      event.stopPropagation();
      if (what === "closer") fitTo(artboard);
      else ask(what, artboards.indexOf(artboard), event);
    });
    return tool;
  };
  var turnTo = function (index) {
    pageAt = Math.min(Math.max(0, pages.length - 1), Math.max(0, index));
    pages.forEach(function (page, each) {
      var hide = playing < 0 && each !== pageAt;
      page.toggleAttribute("data-mausbot-away", hide);
      page.inert = hide;
    });
  };
  var sync = function () {
    if (!on || !document.body) return;
    var found = outer("[data-artboard]", ${CANVAS_LIMITS.artboards});
    var rows = outer("[data-section]", 200);
    var leaves = outer("[data-page]", ${CANVAS_LIMITS.pages});
    var said = function (list, attribute) { return function (element, index) { return list[index].firstChild.textContent === (element.getAttribute(attribute) || ""); }; };
    if (alike(found, artboards) && alike(rows, sections) && alike(leaves, pages) && found.every(said(names, "data-artboard")) && rows.every(said(titles, "data-section"))) return post();
    if (sized) sized.disconnect();
    names.concat(titles).forEach(function (name) { name.remove(); });
    var grew = pages.length < leaves.length && editing();
    artboards = found;
    sections = rows;
    pages = leaves;
    facts = artboards.map(function (artboard) {
      var page = artboard.closest("[data-page]");
      return { name: artboard.getAttribute("data-artboard") || "", page: Math.max(0, pages.indexOf(page)), live: Boolean(artboard.querySelector(LIVE)) };
    });
    names = artboards.map(function (artboard, index) {
      var label = artboard.getAttribute("data-artboard");
      if (label && !artboard.hasAttribute("aria-label") && !artboard.hasAttribute("aria-labelledby")) artboard.setAttribute("aria-label", label);
      var name = titled("data-mausbot-artboard-name", label || "");
      if (labels && !still) (facts[index].live ? ["export", "play", "closer"] : ["export", "closer"]).forEach(function (what) { name.appendChild(toolFor(what, artboard)); });
      return name;
    });
    titles = sections.map(function (section) { return titled("data-mausbot-section-name", section.getAttribute("data-section") || ""); });
    var next = artboards.length ? artboards[0].parentElement : null;
    while (next && (!artboards.every(function (artboard) { return next.contains(artboard); }) || next.matches("[data-section],[data-page]"))) next = next.parentElement;
    if (next !== board) {
      if (board) {
        board.removeAttribute("data-mausbot-board");
        board.style.removeProperty("transform");
      }
      board = next;
      moved = false;
      if (board) board.setAttribute("data-mausbot-board", "");
    }
    [board].concat(pages).forEach(function (each) { if (each) each.toggleAttribute("data-mausbot-rows", Boolean(each.querySelector("[data-section]"))); });
    root.toggleAttribute("data-mausbot-canvas", Boolean(board));
    turnTo(grew ? pages.length - 1 : pageAt);
    if (sized) artboards.forEach(function (artboard) { sized.observe(artboard); });
    if (!board) k = 1;
    if (playing >= 0) stage(true);
    else if (moved && !grew) apply();
    else fit();
    arrive();
    post();
  };
  /** Goes where the host asked, once every artboard is there to go to. */
  var arrive = function () {
    if (!board || !wanted || document.readyState === "loading") return;
    var to = wanted;
    wanted = null;
    turnTo(to.page || 0);
    fit();
    if (to.view) {
      x = to.view.x;
      y = to.view.y;
      k = Math.min(MAX, Math.max(MIN, to.view.k));
      moved = true;
      apply();
    }
    if (to.play) show(to.play.board, false);
  };
  var start = function () {
    if (on) return;
    on = true;
    var style = document.createElement("style");
    style.textContent = ${JSON.stringify(CANVAS_STYLE)};
    root.appendChild(style);
    new MutationObserver(later(sync)).observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-artboard", "data-section", "data-page"] });
    document.addEventListener("DOMContentLoaded", later(function () { sync(); arrive(); }));
    window.addEventListener("resize", later(function () { if (playing >= 0) stage(true); else if (moved) apply(); else fit(); }));
    document.addEventListener("load", later(function () { if (playing >= 0) stage(true); else if (!moved && !editing()) fit(); }), true);
  };
  var inField = function (target) {
    return Boolean(target && target.closest && (target.isContentEditable || target.closest("input, textarea, select")));
  };
  var scrolls = function (target, dx, dy) {
    for (var node = target; node && node !== board && node.nodeType === 1; node = node.parentElement) {
      var style = getComputedStyle(node);
      if (/auto|scroll/.test(style.overflowY) && (dy < 0 ? node.scrollTop > 0 : dy > 0 && node.scrollTop + node.clientHeight < node.scrollHeight - 1)) return true;
      if (/auto|scroll/.test(style.overflowX) && (dx < 0 ? node.scrollLeft > 0 : dx > 0 && node.scrollLeft + node.clientWidth < node.scrollWidth - 1)) return true;
    }
    return false;
  };
  window.addEventListener("wheel", function (event) {
    if (!board || still) return;
    if (playing >= 0 && !event.ctrlKey && scrolls(event.target, event.deltaX, event.deltaY)) return;
    event.preventDefault();
    steered = true;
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
  var onTool = function (target) { return Boolean(target && target.closest && target.closest("[data-mausbot-tool]")); };
  window.addEventListener("pointerdown", function (event) {
    if (!board || still || onTool(event.target)) return;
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
      dragged = steered = true;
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
  window.addEventListener("click", function (event) {
    if (!board || still || event.defaultPrevented || !event.target.closest) return;
    var link = event.target.closest("a[href]");
    var address = link && link.getAttribute("href");
    if (!address || address.charAt(0) !== "#") return;
    event.preventDefault();
    if (address.length > 1) follow(address.slice(1));
  });
  window.addEventListener("keydown", function (event) {
    if (!board || still || event.defaultPrevented || event.altKey) return;
    var ways = { "+": "in", "=": "in", "-": "out", "0": "fit" };
    var command = event.ctrlKey || event.metaKey;
    if (command && event.key === "\\\\" && playing < 0) ask("panel", 0);
    else if (command && playing < 0 && ways[event.key]) step(ways[event.key]);
    else if (command || inField(event.target)) return;
    else if (playing >= 0) {
      if (event.key === "ArrowRight" || event.key === "PageDown") show(playing + 1, true);
      else if (event.key === "ArrowLeft" || event.key === "PageUp") show(playing - 1, true);
      else if (event.key === "ArrowDown") pan(0, -64);
      else if (event.key === "ArrowUp") pan(0, 64);
      else if (event.key === "Escape") ask("close", 0);
      else return;
    } else {
      var steps = { ArrowLeft: [64, 0], ArrowRight: [-64, 0], ArrowUp: [0, 64], ArrowDown: [0, -64] };
      if (ways[event.key]) step(ways[event.key]);
      else if (steps[event.key] && (event.target === document.body || event.target === root)) pan(steps[event.key][0], steps[event.key][1]);
      else return;
    }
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
      var kit = message.params.name === "draw" ? "draw" : "design";
      if (tooled[kit]) return;
      tooled[kit] = true;
      var tools = document.createElement("script");
      tools.textContent = message.params.source;
      root.appendChild(tools);
      tools.remove();
      return;
    }
    if (!message || message.jsonrpc !== "2.0" || message.method !== "${CANVAS_METHOD}" || !message.params) return;
    var params = message.params;
    if (params.zoom === "in" || params.zoom === "out" || params.zoom === "fit") { steered = params.zoom !== "fit"; following = false; if (board) step(params.zoom); return; }
    if (on && board && params.play) {
      if (params.play === "next") show(playing + 1, true);
      else if (params.play === "previous") show(playing - 1, true);
      else if (params.play === "back") goBack();
      else show(params.play.board, playing >= 0);
      return;
    }
    if (on && board && typeof params.page === "number" && !params.view) { turnTo(params.page); return fit(); }
    still = params.still === true;
    root.toggleAttribute("data-mausbot-still", still);
    if (params.labels) labels = params.labels;
    if (!board && (params.view || params.page || params.play)) wanted = params;
    start();
    said = "";
    sync();
  });
})();`;
