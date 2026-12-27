/* global getComputedStyle, requestAnimationFrame */
// Runs inside a bot's sandboxed page, as text the host sends. It answers only its parent window and imports nothing.
(function () {
  "use strict";
  const parent = window.parent;
  const root = document.documentElement;
  if (!parent || parent === window) return;

  const HANDLE = 8;
  const SNAP = 6;
  const LAYERS = 400;
  const BLUE = "#3b82f6";
  const post = (method, params) => parent.postMessage({ jsonrpc: "2.0", method, params }, "*");
  const px = (value) => `${Math.round(value * 100) / 100}px`;
  const num = (value) => parseFloat(value) || 0;
  const css = (element) => getComputedStyle(element);
  const isElement = (node) => Boolean(node) && node.nodeType === 1;

  let on = false;
  let tool = "select";
  let selection = [];
  let hovered = null;
  let drag = null;
  let typing = null;
  let clipboard = [];
  let undone = [];
  let done = [];
  let guides = false;
  let groupsBefore = [];
  let tweaksBefore = new Map();
  let families = { at: -1, names: [] };
  let revision = 0;
  let boardsBefore = [];
  let sayQueued = false;

  // ---- what there is -------------------------------------------------------------------------------------------

  const SKIP = /^(script|style|link|meta|template|noscript|br|wbr|source|track|option|optgroup)$/i;
  /** What lies on the canvas itself: the artboards, and the notes and drawings beside them. */
  const PIECE = "[data-artboard],[data-note],[data-drawing]";
  const pieces = () => Array.from(document.querySelectorAll(PIECE)).filter((element) => !element.parentElement.closest(PIECE));
  const boards = () => pieces().filter((element) => element.hasAttribute("data-artboard"));
  const shown = (element) => !element.closest("[data-mausbot-away]");
  const groups = () => Array.from(document.querySelectorAll("[data-page],[data-section]")).filter((element) => !element.closest("[data-artboard]"));
  const boardOf = (element) => {
    let board = null;
    for (let node = element; isElement(node); node = node.parentElement) if (node.matches(PIECE)) board = node;
    return board;
  };
  const isBoard = (element) => isElement(element) && boardOf(element) === element;
  const pieceKind = (element) => (element.hasAttribute("data-artboard") ? "artboard" : element.hasAttribute("data-note") ? "note" : "drawing");
  const isArtboard = (element) => isBoard(element) && pieceKind(element) === "artboard";
  /** Where a note, a drawing or a new artboard goes: the page of the canvas on screen. */
  const ground = () => Array.from(document.querySelectorAll("[data-page]")).find(shown) || document.querySelector("[data-mausbot-board]");
  /** The layer a point in the page belongs to: an svg is one layer, and nothing outside an artboard is any. */
  const layerAt = (target) => {
    let node = isElement(target) ? target : target && target.parentElement;
    if (!node || node.closest("[data-mausbot-design]")) return null;
    const drawing = node.closest("svg");
    if (drawing) {
      node = drawing;
      while (node.parentElement && node.parentElement.closest("svg")) node = node.parentElement.closest("svg");
    }
    while (node && SKIP.test(node.tagName)) node = node.parentElement;
    return node && boardOf(node) ? node : null;
  };
  const childLayers = (element) => (element.tagName.toLowerCase() === "svg" ? [] : Array.from(element.children).filter((child) => !SKIP.test(child.tagName)));
  const isImage = (element) => /^(img|svg|canvas|video|picture)$/i.test(element.tagName);
  const INLINE = /^(a|abbr|b|bdi|bdo|br|cite|code|del|em|i|ins|kbd|mark|q|s|small|span|strong|sub|sup|time|u|var|wbr)$/i;
  const holdsWords = (element) => !isImage(element) && !/^(input|textarea|select)$/i.test(element.tagName)
    && Array.from(element.childNodes).some((node) => node.nodeType === 3 && node.data.trim())
    && Array.from(element.querySelectorAll("*")).every((node) => INLINE.test(node.tagName) && css(node).display.startsWith("inline"));
  const onlyText = (element) => holdsWords(element) && element.children.length === 0;
  const isFree = (element) => !isBoard(element) && /^(absolute|fixed)$/.test(css(element).position);
  const kindOf = (element) => (isBoard(element) ? pieceKind(element) : isImage(element) ? "image" : holdsWords(element) ? "text" : "box");
  const scaleOf = () => {
    const board = boards()[0];
    return board && board.offsetWidth ? board.getBoundingClientRect().width / board.offsetWidth : 1;
  };
  const clip = (text, limit) => {
    const flat = String(text || "").replace(/\s+/g, " ").trim();
    return flat.length > limit ? `${flat.slice(0, limit - 1)}\u2026` : flat;
  };
  const nameOf = (element) => {
    if (isArtboard(element)) return element.getAttribute("data-artboard") || "Artboard";
    if (isBoard(element) && pieceKind(element) === "drawing") return element.getAttribute("data-name") || "Drawing";
    const given = element.getAttribute("data-name") || element.getAttribute("aria-label") || element.getAttribute("alt");
    return clip(given || (holdsWords(element) ? element.textContent : "") || element.tagName.toLowerCase(), 40);
  };
  /** The artboard a note or a drawing lies on or beside. */
  const nearTo = (element) => {
    const own = element.getBoundingClientRect();
    const x = (own.left + own.right) / 2, y = (own.top + own.bottom) / 2;
    let nearest = null;
    const page = element.closest("[data-page]");
    for (const board of boards().filter((each) => each.closest("[data-page]") === page)) {
      const rect = board.getBoundingClientRect();
      // A note is written beside its screen: one in the same row counts as nearer than one above.
      const distance = Math.max(rect.left - x, 0, x - rect.right) + 3 * Math.max(rect.top - y, 0, y - rect.bottom);
      if (!nearest || distance < nearest.distance) nearest = { board, distance };
    }
    if (!nearest) return "";
    if (nearest.distance) return ` beside "${nameOf(nearest.board)}"`;
    const under = document.elementsFromPoint(x, y).map(layerAt).find((found) => found && nearest.board.contains(found) && found !== nearest.board);
    return ` on "${nameOf(nearest.board)}"${under ? ` over <${under.tagName.toLowerCase()}> "${clip(under.textContent, 40)}"` : ""}`;
  };
  /** How the change list names a layer, so the bot can find it in the page's source. */
  const described = (element) => {
    if (isBoard(element)) return isArtboard(element) ? `artboard "${nameOf(element)}"` : `${pieceKind(element)}${pieceKind(element) === "note" ? ` "${clip(element.textContent, 160)}"` : ""}${nearTo(element)}`;
    if (element.hasAttribute("data-page")) return `page "${element.getAttribute("data-page")}"`;
    if (element.hasAttribute("data-section")) return `section "${element.getAttribute("data-section")}"`;
    if (element.hasAttribute("data-mausbot-board")) return "the canvas";
    const words = clip(element.textContent, 40);
    const id = element.id ? `#${element.id}` : "";
    const classes = typeof element.className === "string" && element.className.trim() ? `.${clip(element.className, 60).split(" ").slice(0, 3).join(".")}` : "";
    const board = boardOf(element);
    return `<${element.tagName.toLowerCase()}${id}${classes}>${words ? ` "${words}"` : ""}${board ? ` in "${nameOf(board)}"` : ""}`;
  };

  // ---- colours -------------------------------------------------------------------------------------------------

  const paint = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const painted = new Map();
  /** Any CSS colour as [r, g, b, a], whatever space it is written in. */
  const rgba = (color) => {
    const known = painted.get(color);
    if (known) return known;
    let value = [0, 0, 0, 0];
    if (paint) {
      paint.clearRect(0, 0, 1, 1);
      paint.fillStyle = "rgba(0,0,0,0)";
      paint.fillStyle = color;
      paint.fillRect(0, 0, 1, 1);
      value = Array.from(paint.getImageData(0, 0, 1, 1).data);
    }
    if (painted.size > 500) painted.clear();
    painted.set(color, value);
    return value;
  };
  const hex = (color) => {
    const [r, g, b, a] = rgba(color);
    return a === 0 ? "" : `#${[r, g, b].map((part) => part.toString(16).padStart(2, "0")).join("")}`;
  };
  const luminance = ([r, g, b]) => {
    const [x, y, z] = [r, g, b].map((part) => {
      const share = part / 255;
      return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * x + 0.7152 * y + 0.0722 * z;
  };
  const over = (top, under) => {
    const share = top[3] / 255;
    return [0, 1, 2].map((index) => Math.round(top[index] * share + under[index] * (1 - share))).concat(255);
  };
  const contrastOf = (element) => {
    const layers = [];
    for (let node = element; isElement(node); node = node.parentElement) {
      const style = css(node);
      if (style.backgroundImage !== "none") return null;
      const fill = rgba(style.backgroundColor);
      if (fill[3]) layers.push(fill);
      if (fill[3] === 255) break;
    }
    const behind = layers.reduceRight((under, layer) => over(layer, under), [255, 255, 255, 255]);
    const light = luminance(over(rgba(css(element).color), behind));
    const dark = luminance(behind);
    return Math.round(((Math.max(light, dark) + 0.05) / (Math.min(light, dark) + 0.05)) * 10) / 10;
  };

  // ---- steps: every change goes through one, so each can be taken back -----------------------------------------

  const place = (element, spot) => {
    if (!spot) return element.remove();
    spot.parent.insertBefore(element, spot.next && spot.next.parentNode === spot.parent ? spot.next : null);
  };
  const apply = (step, forward) => {
    const value = forward ? step.after : step.before;
    if (step.kind === "attribute") {
      if (value === null) step.element.removeAttribute(step.name);
      else step.element.setAttribute(step.name, value);
    } else if (step.kind === "place") place(step.element, value);
    else step.element.replaceChildren(...value);
  };
  const spotOf = (element) => (element.parentNode ? { parent: element.parentNode, next: element.nextSibling } : null);
  let gathering = null;
  const record = (step) => { if (gathering) gathering.push(step); };

  /** Runs `make`, whose changes become one step to undo. Quick repeats under one `key` stay one step. */
  const change = (make, key) => {
    gathering = [];
    try { make(); } finally {
      const steps = gathering.filter((step) => step.kind !== "attribute" || step.before !== step.after);
      gathering = null;
      const last = done[done.length - 1];
      if (steps.length) {
        if (key && last && last.key === key && Date.now() - last.at < 900) {
          last.steps.push(...steps);
          last.at = Date.now();
        } else done.push({ key, at: Date.now(), steps });
        if (done.length > 300) done.shift();
        undone = [];
        revision += 1;
      }
    }
    draw();
  };
  const setAttribute = (element, name, after, was) => {
    const before = element.getAttribute(name);
    if (after === null) element.removeAttribute(name);
    else element.setAttribute(name, after);
    record({ kind: "attribute", element, name, before, after: element.getAttribute(name), ...was });
  };
  const setStyle = (element, props) => {
    const computed = css(element);
    const was = {};
    for (const name of Object.keys(props)) was[name] = computed.getPropertyValue(name).trim();
    const before = element.getAttribute("style");
    for (const [name, value] of Object.entries(props)) {
      if (value === null) element.style.removeProperty(name);
      else element.style.setProperty(name, value);
    }
    record({ kind: "attribute", element, name: "style", before, after: element.getAttribute("style"), was, set: props });
  };
  const putAt = (element, parentNode, next) => {
    const before = spotOf(element);
    parentNode.insertBefore(element, next || null);
    record({ kind: "place", element, before, after: spotOf(element) });
  };
  const take = (element) => {
    const before = spotOf(element);
    element.remove();
    record({ kind: "place", element, before, after: null });
  };
  const setNodes = (element, before, after) => record({ kind: "nodes", element, before, after });

  const step = (from, to, forward) => {
    finishTyping();
    const entry = from.pop();
    if (!entry) return;
    for (const each of forward ? entry.steps : entry.steps.slice().reverse()) apply(each, forward);
    entry.key = undefined;
    to.push(entry);
    revision += 1;
    selection = selection.filter((element) => element.isConnected && boardOf(element));
    draw();
  };
  const undo = () => step(done, undone, false);
  const redo = () => step(undone, done, true);

  /** What the person changed since editing began, a line for each layer. */
  const changesMade = () => {
    const touched = new Map();
    const note = (element) => {
      if (!touched.has(element)) touched.set(element, { styles: new Map(), words: null, first: undefined, attributes: new Map() });
      return touched.get(element);
    };
    for (const entry of done) for (const each of entry.steps) {
      const about = note(each.element);
      if (each.kind === "place") {
        if (about.first === undefined) about.first = each.before;
      } else if (each.kind === "nodes") {
        const text = (nodes) => clip(nodes.map((node) => node.textContent).join(""), 160);
        about.words = { before: about.words ? about.words.before : text(each.before), after: text(each.after) };
      } else if (each.set) {
        for (const [name, value] of Object.entries(each.set)) {
          const earlier = about.styles.get(name);
          about.styles.set(name, { before: earlier ? earlier.before : each.was[name], after: value });
        }
      } else if (!each.name.startsWith("data-mausbot")) {
        const earlier = about.attributes.get(each.name);
        about.attributes.set(each.name, { before: earlier ? earlier.before : each.before, after: each.after });
      }
    }
    const lines = [];
    for (const tweak of tweaks()) if (tweaksBefore.has(tweak.name) && tweaksBefore.get(tweak.name) !== tweak.value) lines.push(`tweak "${tweak.label}": ${tweak.name} ${tweaksBefore.get(tweak.name)} \u2192 ${tweak.value}`);
    for (const [element, about] of touched) {
      if (element.tagName === "STYLE") continue;
      const added = about.first === null;
      if (!element.isConnected) {
        if (!added && about.first) lines.push(`removed <${element.tagName.toLowerCase()}> "${clip(element.textContent, 60)}"`);
        continue;
      }
      if (added) {
        if (isBoard(element) || !element.parentElement || !touched.get(element.parentElement) || touched.get(element.parentElement).first !== null) lines.push(`added ${described(element)}`);
        continue;
      }
      const parts = [];
      // A canvas that gets its first page moves everything onto it, which changes nothing the person sees.
      if (about.first && !(isBoard(element) && element.closest("[data-page]")) && !element.hasAttribute("data-section")) parts.push(`moved into ${described(element.parentElement)}`);
      if (about.words && about.words.before !== about.words.after) parts.push(`text "${about.words.before}" \u2192 "${about.words.after}"`);
      for (const [name, value] of about.attributes) if (value.before !== value.after) parts.push(`${name} "${clip(value.before, 40)}" \u2192 "${clip(value.after, 40)}"`);
      for (const [name, value] of about.styles) {
        if (name.startsWith("--artboard")) continue;
        const after = value.after === null ? "removed" : value.after;
        if (value.before !== after) parts.push(`${name} ${clip(value.before, 40) || "none"} \u2192 ${clip(after, 60)}`);
      }
      if (parts.length) lines.push(`${described(element)}: ${parts.join("; ")}`);
    }
    return lines.slice(0, 60);
  };

  // ---- the state the host's panel shows ------------------------------------------------------------------------

  const ids = new WeakMap();
  const byId = new Map();
  let nextId = 1;
  const idOf = (element) => {
    if (!ids.has(element)) ids.set(element, nextId++);
    const id = ids.get(element);
    byId.set(id, element);
    return id;
  };
  const layerList = () => {
    byId.clear();
    const list = [];
    const open = new Set(selection.map(boardOf));
    const walk = (element, depth) => {
      if (list.length >= LAYERS) return;
      list.push({ id: idOf(element), depth, name: nameOf(element), kind: kindOf(element), selected: selection.includes(element) });
      if (isBoard(element) && !open.has(element)) return;
      if (!holdsWords(element)) for (const child of childLayers(element)) walk(child, depth + 1);
    };
    for (const piece of pieces().filter(shown)) walk(piece, 0);
    return list;
  };
  const firstFamily = (family) => family.split(",")[0].replace(/["']/g, "").trim();
  const familiesUsed = () => {
    if (families.at === revision) return families.names;
    const found = new Set();
    for (const board of boards().slice(0, 40)) for (const element of [board, ...board.querySelectorAll("*")].slice(0, 80)) found.add(firstFamily(css(element).fontFamily));
    for (const face of document.fonts || []) found.add(face.family.replace(/["']/g, ""));
    families = { at: revision, names: Array.from(found).filter(Boolean).slice(0, 24) };
    return families.names;
  };

  // ---- tweaks: controls the bot declared, each a CSS variable ----
  const SAFE = /^[^;{}<>\\]{1,120}$/;
  const tweakSheet = () => document.querySelector("style[data-tweaks]");
  const tweaks = () => {
    const declared = document.querySelector("script[type='application/json'][data-tweaks]");
    let list = [];
    try { list = JSON.parse(declared ? declared.textContent : "[]"); } catch { /* a list the bot wrote wrongly is none */ }
    const now = css(root);
    return (Array.isArray(list) ? list : []).filter((each) => each && typeof each === "object" && /^--[a-zA-Z][\w-]{0,60}$/.test(each.var)).slice(0, 24).map((each) => {
      const raw = now.getPropertyValue(each.var).trim();
      const type = ["color", "range", "switch"].includes(each.type) ? each.type : "choice";
      const options = (Array.isArray(each.options) ? each.options : []).map((option) => (option && typeof option === "object" ? { label: String(option.label || option.value), value: String(option.value) } : { label: String(option), value: String(option) }));
      return { name: each.var, label: String(each.label || each.var), type, options, value: type === "color" ? hex(raw) || raw : raw, min: num(each.min), max: num(each.max) || 100, step: num(each.step) || 1, unit: typeof each.unit === "string" ? each.unit : "" };
    });
  };
  const facts = (element) => {
    const style = css(element);
    const board = isBoard(element);
    const free = isFree(element);
    const inner = onlyText(element) ? element.textContent.replace(/\s+/g, " ").trim() : null;
    return {
      kind: kindOf(element), name: board ? nameOf(element) : "", text: inner, free, group: element.hasAttribute("data-group"),
      layout: /flex|grid/.test(style.display),
      x: board ? num(style.getPropertyValue("--artboard-x")) : free ? num(style.left) : element.offsetLeft || 0,
      y: board ? num(style.getPropertyValue("--artboard-y")) : free ? num(style.top) : element.offsetTop || 0,
      width: Math.round(element.offsetWidth || element.getBoundingClientRect().width / scaleOf(element)),
      height: Math.round(element.offsetHeight || element.getBoundingClientRect().height / scaleOf(element)),
      color: hex(style.color), fill: hex(style.backgroundColor), borderColor: hex(style.borderTopColor), contrast: holdsWords(element) ? contrastOf(element) : null,
      fontFamily: firstFamily(style.fontFamily), fontSize: num(style.fontSize), fontWeight: num(style.fontWeight), italic: style.fontStyle === "italic",
      underline: style.textDecorationLine.includes("underline"),
      lineHeight: style.lineHeight === "normal" ? 1.2 : Math.round((num(style.lineHeight) / (num(style.fontSize) || 1)) * 100) / 100,
      textAlign: { start: "left", end: "right" }[style.textAlign] || style.textAlign,
      padding: num(style.paddingTop), gap: num(style.rowGap), radius: num(style.borderTopLeftRadius), borderWidth: num(style.borderTopWidth), opacity: num(style.opacity),
    };
  };
  const say = () => {
    if (sayQueued || !on) return;
    sayQueued = true;
    requestAnimationFrame(() => {
      sayQueued = false;
      if (!on) return;
      post("mausbot/design-state", { tool, guides, tweaks: tweaks(), layers: layerList(), count: selection.length, selection: selection.length ? facts(selection[selection.length - 1]) : null,
        fonts: familiesUsed(), undo: done.length > 0, redo: undone.length > 0, revision });
    });
  };

  // ---- drawing over the page -----------------------------------------------------------------------------------

  const layer = document.createElement("div");
  layer.setAttribute("data-mausbot-design", "");
  layer.setAttribute("aria-hidden", "true");
  layer.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;overflow:hidden";
  const sheet = document.createElement("style");
  sheet.setAttribute("data-mausbot-design", "");
  sheet.textContent = "html[data-mausbot-editing] [data-artboard],html[data-mausbot-editing] [data-artboard] *{user-select:none!important;-webkit-user-select:none!important;cursor:default!important}"
    + "html[data-mausbot-editing][data-mausbot-hand] *{cursor:grab!important}"
    + "html[data-mausbot-editing][data-mausbot-drawing] *{cursor:crosshair!important}"
    + "html[data-mausbot-editing] [data-mausbot-artboard-name]{pointer-events:auto!important;cursor:grab}"
    + `html[data-mausbot-editing] [data-mausbot-typing],html[data-mausbot-editing] [data-mausbot-typing] *{user-select:text!important;-webkit-user-select:text!important;cursor:text!important}`
    + `[data-mausbot-typing]{outline:2px solid ${BLUE}!important;outline-offset:2px}`;
  const boxAt = (rect, look) => {
    const box = document.createElement("div");
    box.style.cssText = `position:absolute;box-sizing:border-box;left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;${look}`;
    layer.appendChild(box);
    return box;
  };
  const INK = "#ef4444";
  const svg = (name, attributes) => {
    const element = document.createElementNS("http://www.w3.org/2000/svg", name);
    for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
    return element;
  };
  /** The rows, columns and grids of the artboard at hand, each with its padding and the boxes it lays out. */
  const drawGuides = () => {
    const board = selection[0] && isArtboard(boardOf(selection[0])) ? boardOf(selection[0]) : null;
    for (const each of board ? [board] : boards().filter(shown).slice(0, 12)) {
      for (const box of [each, ...each.querySelectorAll("*")].filter((element) => /flex|grid/.test(css(element).display)).slice(0, 120)) {
        const rect = box.getBoundingClientRect(), style = css(box), k = scaleOf();
        const [top, right, bottom, left] = ["top", "right", "bottom", "left"].map((side) => num(style.getPropertyValue(`padding-${side}`)) * k);
        boxAt({ left: rect.left + left, top: rect.top + top, width: Math.max(0, rect.width - left - right), height: Math.max(0, rect.height - top - bottom) }, "border:1px dashed #ec4899;opacity:.8");
        for (const child of childLayers(box).slice(0, 40)) boxAt(child.getBoundingClientRect(), "border:1px solid rgba(236,72,153,.35)");
      }
    }
  };
  const sidesOf = (element) => (isBoard(element) || !isFree(element) ? ["e", "s", "se"] : ["n", "s", "e", "w", "nw", "ne", "sw", "se"]);
  const draw = () => {
    if (!on) return;
    layer.replaceChildren();
    selection = selection.filter((element) => element.isConnected);
    const thin = (element, look) => boxAt(element.getBoundingClientRect(), look);
    if (hovered && hovered.isConnected && !selection.includes(hovered) && !drag && !typing) thin(hovered, `border:1px solid ${BLUE};opacity:.7`);
    for (const element of selection) if (element !== typing) thin(element, `border:${selection.length > 1 ? 1 : 1.5}px solid ${BLUE}`);
    if (selection.length === 1 && !typing && !(drag && drag.kind !== "resize")) {
      const rect = selection[0].getBoundingClientRect();
      for (const side of sidesOf(selection[0])) {
        const x = side.includes("w") ? rect.left : side.includes("e") ? rect.right : (rect.left + rect.right) / 2;
        const y = side.includes("n") ? rect.top : side.includes("s") ? rect.bottom : (rect.top + rect.bottom) / 2;
        const cursor = { n: "ns", s: "ns", e: "ew", w: "ew", nw: "nwse", se: "nwse", ne: "nesw", sw: "nesw" }[side];
        const grip = boxAt({ left: x - HANDLE / 2, top: y - HANDLE / 2, width: HANDLE, height: HANDLE },
          `background:#fff;border:1.5px solid ${BLUE};border-radius:2px;pointer-events:auto;cursor:${cursor}-resize;touch-action:none`);
        grip.setAttribute("data-side", side);
      }
      const size = boxAt({ left: rect.left, top: rect.bottom + 6, width: 0, height: 0 }, "white-space:nowrap;overflow:visible");
      const label = document.createElement("span");
      const shown = facts(selection[0]);
      label.textContent = `${shown.width} \u00d7 ${shown.height}`;
      label.style.cssText = `display:inline-block;font:500 11px/16px system-ui,sans-serif;color:#fff;background:${BLUE};padding:0 5px;border-radius:4px`;
      size.appendChild(label);
    }
    if (guides) drawGuides();
    if (drag && drag.points) {
      const trace = svg("svg", { style: "position:absolute;inset:0;width:100%;height:100%;overflow:visible" });
      trace.appendChild(svg("polyline", { points: drag.points.map(([x, y]) => `${x},${y}`).join(" "), fill: "none", stroke: INK, "stroke-width": String(3 * scaleOf()), "stroke-linecap": "round", "stroke-linejoin": "round" }));
      layer.appendChild(trace);
    } else if (drag && drag.box) boxAt(drag.box, `border:1px solid ${BLUE};background:rgba(59,130,246,.1)`);
    if (drag && drag.line) boxAt(drag.line, `background:${BLUE};border-radius:2px`);
    for (const guide of (drag && drag.guides) || []) boxAt(guide, "background:#ec4899");
    say();
  };
  let drawQueued = false;
  const drawSoon = () => {
    if (drawQueued || !on) return;
    drawQueued = true;
    requestAnimationFrame(() => { drawQueued = false; draw(); });
  };

  const select = (elements) => {
    finishTyping();
    // A layer inside another selected one is selected with it.
    selection = elements.filter((element, index) => elements.indexOf(element) === index && !elements.some((other) => other !== element && other.contains(element)));
    draw();
  };

  // ---- typing in place -----------------------------------------------------------------------------------------

  const startTyping = (element) => {
    if (!holdsWords(element) && element.childNodes.length) return false;
    finishTyping();
    const before = Array.from(element.childNodes);
    element.replaceChildren(...before.map((node) => node.cloneNode(true)));
    selection = [element];
    typing = element;
    typing.mausbotBefore = before;
    element.setAttribute("data-mausbot-typing", "");
    element.contentEditable = "plaintext-only";
    if (element.contentEditable !== "plaintext-only") element.contentEditable = "true";
    element.focus({ preventScroll: true });
    const range = document.createRange();
    range.selectNodeContents(element);
    const picked = document.getSelection();
    picked.removeAllRanges();
    picked.addRange(range);
    draw();
    return true;
  };
  function finishTyping() {
    if (!typing) return;
    const element = typing;
    const before = element.mausbotBefore;
    typing = null;
    delete element.mausbotBefore;
    element.removeAttribute("contenteditable");
    element.removeAttribute("data-mausbot-typing");
    element.blur();
    document.getSelection().removeAllRanges();
    const html = (nodes) => nodes.map((node) => node.outerHTML || node.data || "").join("");
    const after = Array.from(element.childNodes);
    if (html(before) === html(after)) {
      element.replaceChildren(...before);
      return draw();
    }
    if (!element.textContent.trim() && !isArtboard(element)) return change(() => { setNodes(element, before, after); take(element); });
    change(() => setNodes(element, before, after));
  }

  // ---- commands ------------------------------------------------------------------------------------------------

  const parentLayer = (element) => (isBoard(element) ? null : layerAt(element.parentElement));
  const siblings = (element) => childLayers(element.parentElement).filter((child) => !isFree(child) && css(child).display !== "none");
  const runsAcross = (container) => {
    const style = css(container);
    if (style.display.includes("flex")) return style.flexDirection.startsWith("row");
    return style.display.includes("grid") && style.gridTemplateColumns.trim().split(/\s+/).length > 1;
  };
  const hold = (board) => { if (css(board).position === "static") setStyle(board, { position: "relative" }); };
  const freed = (element) => {
    const board = boardOf(element);
    hold(board);
    const container = element.offsetParent && board.contains(element.offsetParent) ? element.offsetParent : board;
    const k = scaleOf(element);
    const rect = element.getBoundingClientRect();
    const around = container.getBoundingClientRect();
    return { position: "absolute", left: px((rect.left - around.left) / k - container.clientLeft), top: px((rect.top - around.top) / k - container.clientTop), right: "auto", bottom: "auto",
      width: px(rect.width / k), margin: "0px", "box-sizing": "border-box" };
  };
  const nudge = (dx, dy) => {
    change(() => {
      for (const element of selection) {
        if (isBoard(element)) {
          const style = css(element);
          setStyle(element, { "--artboard-x": px(num(style.getPropertyValue("--artboard-x")) + dx), "--artboard-y": px(num(style.getPropertyValue("--artboard-y")) + dy) });
        } else if (isFree(element)) setStyle(element, { left: px(num(css(element).left) + dx), top: px(num(css(element).top) + dy), right: "auto", bottom: "auto" });
        else {
          const list = siblings(element);
          const at = list.indexOf(element);
          const forward = dx > 0 || dy > 0;
          const other = list[at + (forward ? 1 : -1)];
          if (other) putAt(element, element.parentNode, forward ? other.nextSibling : other);
        }
      }
    }, `nudge:${selection.map(idOf).join()}`);
  };
  const plainCopy = (element) => {
    const copy = element.cloneNode(true);
    for (const node of [copy, ...copy.querySelectorAll("*")]) {
      node.removeAttribute("id");
      for (const name of node.getAttributeNames()) if (name.startsWith("data-mausbot") || name === "contenteditable") node.removeAttribute(name);
    }
    return copy;
  };
  const freshName = (wanted) => {
    const taken = new Set([...boards().map((board) => board.getAttribute("data-artboard")), ...groups().map((group) => group.getAttribute("data-page"))]);
    if (!taken.has(wanted)) return wanted;
    const stem = wanted.replace(/ \d+$/, "");
    let index = 2;
    while (taken.has(`${stem} ${index}`)) index += 1;
    return `${stem} ${index}`;
  };
  const addCopy = (copy, beside) => {
    if (copy.hasAttribute("data-artboard")) {
      copy.setAttribute("data-artboard", freshName(copy.getAttribute("data-artboard")));
      copy.setAttribute("aria-label", copy.getAttribute("data-artboard"));
      const last = beside && isArtboard(boardOf(beside)) ? boardOf(beside) : boards().filter(shown).pop() || boards().pop();
      return putAt(copy, last.parentNode, last.nextSibling);
    }
    if (copy.matches(PIECE)) {
      putAt(copy, ground(), null);
      return moveBy(copy, startOf(copy), 24, 24);
    }
    const shift = (element) => { if (isFree(element)) setStyle(element, { left: px(num(css(element).left) + 16), top: px(num(css(element).top) + 16) }); };
    if (!beside || isBoard(beside)) putAt(copy, beside && isArtboard(beside) ? beside : boards().find(shown), null);
    else putAt(copy, beside.parentNode, beside.nextSibling);
    shift(copy);
  };
  const duplicate = () => {
    const copies = selection.map((element) => [plainCopy(element), element]);
    change(() => { for (const [copy, element] of copies) addCopy(copy, element); });
    select(copies.map(([copy]) => copy));
  };
  const remove = () => {
    let left = boards().length;
    const gone = selection.filter((element) => !isArtboard(element) || left-- > 1);
    const next = gone.length ? parentLayer(gone[0]) : null;
    change(() => { for (const element of gone) take(element); });
    select(next ? [next] : []);
  };
  const paste = () => {
    if (!clipboard.length) return;
    const beside = selection[selection.length - 1];
    const copies = clipboard.map((element) => element.cloneNode(true));
    change(() => { for (const copy of copies) addCopy(copy, beside); });
    select(copies);
  };
  const group = () => {
    const picked = selection.filter((element) => !isBoard(element));
    if (!picked.length || picked.some((element) => element.parentNode !== picked[0].parentNode)) return;
    const container = picked[0].parentNode;
    const ordered = Array.from(container.children).filter((child) => picked.includes(child));
    const box = document.createElement("div");
    box.setAttribute("data-group", "");
    const allFree = ordered.every(isFree);
    const spots = ordered.map((element) => ({ left: num(css(element).left), top: num(css(element).top), width: element.offsetWidth, height: element.offsetHeight }));
    const left = Math.min(...spots.map((spot) => spot.left));
    const top = Math.min(...spots.map((spot) => spot.top));
    const flow = css(container);
    change(() => {
      if (allFree) {
        box.style.cssText = `position:absolute;left:${px(left)};top:${px(top)};width:${px(Math.max(...spots.map((spot) => spot.left + spot.width)) - left)};height:${px(Math.max(...spots.map((spot) => spot.top + spot.height)) - top)}`;
      } else if (/flex|grid/.test(flow.display)) box.style.cssText = `display:flex;flex-direction:${runsAcross(container) ? "row" : "column"};gap:${flow.rowGap === "normal" ? "0px" : flow.rowGap};align-items:${flow.alignItems}`;
      putAt(box, container, ordered[0]);
      ordered.forEach((element, index) => {
        putAt(element, box, null);
        if (allFree) setStyle(element, { left: px(spots[index].left - left), top: px(spots[index].top - top) });
      });
    });
    select([box]);
  };
  const ungroup = () => {
    const groups = selection.filter((element) => element.hasAttribute("data-group"));
    const freeChildren = [];
    change(() => {
      for (const box of groups) {
        const left = num(css(box).left);
        const top = num(css(box).top);
        const wasFree = isFree(box);
        for (const child of Array.from(box.children)) {
          const spot = isFree(child) && wasFree ? { left: px(num(css(child).left) + left), top: px(num(css(child).top) + top) } : null;
          putAt(child, box.parentNode, box);
          if (spot) setStyle(child, spot);
          freeChildren.push(child);
        }
        take(box);
      }
    });
    if (freeChildren.length) select(freeChildren);
  };
  const flip = (axis) => change(() => {
    for (const element of selection) {
      if (isBoard(element)) continue;
      const parts = css(element).scale === "none" ? [1, 1] : css(element).scale.split(" ").map(Number);
      const [x, y = x] = parts;
      const next = axis === "x" ? [-x, y] : [x, -y];
      setStyle(element, { scale: next[0] === 1 && next[1] === 1 ? null : next.join(" ") });
    }
  });
  const align = (to) => {
    const movable = selection.filter((element) => isFree(element) || isBoard(element));
    if (!movable.length) return;
    const k = scaleOf(movable[0]);
    const rects = movable.map((element) => element.getBoundingClientRect());
    const single = movable.length === 1 && !isBoard(movable[0]);
    const around = single ? [(movable[0].offsetParent || boardOf(movable[0])).getBoundingClientRect()] : rects;
    const left = Math.min(...around.map((rect) => rect.left)), right = Math.max(...around.map((rect) => rect.right));
    const top = Math.min(...around.map((rect) => rect.top)), bottom = Math.max(...around.map((rect) => rect.bottom));
    change(() => movable.forEach((element, index) => {
      const rect = rects[index];
      const dx = { left: left - rect.left, center: (left + right) / 2 - (rect.left + rect.right) / 2, right: right - rect.right }[to] || 0;
      const dy = { top: top - rect.top, middle: (top + bottom) / 2 - (rect.top + rect.bottom) / 2, bottom: bottom - rect.bottom }[to] || 0;
      moveBy(element, startOf(element), dx / k, dy / k);
    }));
  };
  const setFree = (free) => change(() => {
    for (const element of selection) {
      if (isBoard(element) || isFree(element) === free) continue;
      if (free) setStyle(element, freed(element));
      else setStyle(element, { position: null, left: null, top: null, right: null, bottom: null, margin: null });
    }
  });
  const startOf = (element) => {
    const style = css(element);
    return isBoard(element) ? { x: num(style.getPropertyValue("--artboard-x")), y: num(style.getPropertyValue("--artboard-y")) } : { x: num(style.left), y: num(style.top) };
  };
  const moveBy = (element, start, dx, dy) => (isBoard(element)
    ? setStyle(element, { "--artboard-x": px(start.x + dx), "--artboard-y": px(start.y + dy) })
    : setStyle(element, { left: px(start.x + dx), top: px(start.y + dy), right: "auto", bottom: "auto" }));

  /** Sets a size so that it holds: a flex row, a max or a min would otherwise win over it. */
  const sized = (element, width, height) => {
    const style = css(element);
    const props = { "box-sizing": "border-box" };
    const flex = element.parentElement && css(element.parentElement).display.includes("flex") ? css(element.parentElement).flexDirection : "";
    if (style.display === "inline" && !isImage(element)) props.display = "inline-block";
    if (width !== null) {
      props.width = px(Math.max(1, width));
      if (style.maxWidth !== "none" && num(style.maxWidth) < width) props["max-width"] = "none";
      if (num(style.minWidth) > width) props["min-width"] = "0px";
      if (flex.startsWith("row")) props.flex = "none";
    }
    if (height !== null) {
      props.height = px(Math.max(1, height));
      if (style.maxHeight !== "none" && num(style.maxHeight) < height) props["max-height"] = "none";
      if (num(style.minHeight) > height) props["min-height"] = "0px";
      if (flex.startsWith("column")) props.flex = "none";
    }
    return props;
  };
  const PROPS = new Set(["color", "background-color", "font-family", "font-size", "font-weight", "font-style", "line-height", "letter-spacing", "text-align", "text-decoration-line", "width", "height",
    "padding", "gap", "border-radius", "border-width", "border-color", "border-style", "opacity"]);
  const style = (props) => {
    const asked = Object.entries(props).filter(([name, value]) => PROPS.has(name) && typeof value === "string" && value.length < 300);
    if (!asked.length) return;
    change(() => {
      for (const element of selection) {
        const given = Object.fromEntries(asked);
        if (given.width !== undefined || given.height !== undefined) {
          Object.assign(given, sized(element, given.width === undefined ? null : num(given.width), given.height === undefined ? null : num(given.height)));
        }
        // A line height in px would clip larger words and gape under smaller ones: it keeps its share of the size.
        const now = css(element);
        if (given["font-size"] && !given["line-height"] && now.lineHeight !== "normal") given["line-height"] = String(Math.round((num(now.lineHeight) / (num(now.fontSize) || 1)) * 100) / 100);
        if (given["border-width"] && num(given["border-width"]) > 0 && css(element).borderTopStyle === "none") given["border-style"] = "solid";
        setStyle(element, given);
      }
    }, `style:${asked.map(([name]) => name).join()}:${selection.map(idOf).join()}`);
  };
  const setText = (value) => {
    const element = selection[0];
    if (!element || !onlyText(element) || typeof value !== "string" || !value.trim()) return;
    change(() => {
      const before = Array.from(element.childNodes);
      element.textContent = value;
      setNodes(element, before, Array.from(element.childNodes));
    }, `text:${idOf(element)}`);
  };
  const rename = (value) => {
    const board = selection[0];
    const name = clip(value, 60);
    if (!isBoard(board) || !isArtboard(board) || !name) return;
    change(() => { setAttribute(board, "data-artboard", name); setAttribute(board, "aria-label", name); }, `name:${idOf(board)}`);
  };
  const setPlace = (x, y) => change(() => {
    for (const element of selection) {
      if (!isBoard(element) && !isFree(element)) continue;
      const start = startOf(element);
      moveBy(element, start, Number.isFinite(x) ? x - start.x : 0, Number.isFinite(y) ? y - start.y : 0);
    }
  }, `place:${selection.map(idOf).join()}`);

  const addShape = (kind, board, x, y, width, height) => {
    const element = document.createElement(kind === "text" ? "p" : "div");
    if (kind === "text") {
      element.textContent = "Text";
      element.style.cssText = `position:absolute;left:${px(x)};top:${px(y)};margin:0;font-size:18px;line-height:1.4;white-space:pre-wrap`;
    } else {
      element.setAttribute("data-name", kind === "ellipse" ? "Ellipse" : "Rectangle");
      element.style.cssText = `position:absolute;left:${px(x)};top:${px(y)};width:${px(width)};height:${px(height)};background-color:#d4d4d8;border-radius:${kind === "ellipse" ? "50%" : "0px"}`;
    }
    change(() => { hold(board); putAt(element, board, null); });
    select([element]);
    return element;
  };
  const blankLike = (last, width, height) => {
    const board = document.createElement("section");
    const like = css(last);
    const name = freshName("Artboard");
    board.setAttribute("data-artboard", name);
    board.setAttribute("aria-label", name);
    board.style.cssText = `position:relative;box-sizing:border-box;width:${px(width || last.offsetWidth)};min-height:${px(height || Math.min(900, last.offsetHeight))};background-color:${rgba(like.backgroundColor)[3] ? like.backgroundColor : "#ffffff"};color:${like.color};overflow:hidden`;
    return board;
  };
  /** Beside the artboard at hand, or where `box` was drawn. */
  const addArtboard = (box) => {
    const chosen = selection.length ? boardOf(selection[selection.length - 1]) : null;
    const last = chosen && isArtboard(chosen) ? chosen : boards().filter(shown).pop() || boards().pop();
    const k = scaleOf();
    const board = blankLike(last, box && box.width / k, box && box.height / k);
    change(() => {
      putAt(board, last.parentNode, last.nextSibling);
      if (!box) return;
      const rect = board.getBoundingClientRect();
      moveBy(board, { x: 0, y: 0 }, (box.left - rect.left) / k, (box.top - rect.top) / k);
    });
    select([board]);
  };
  const onGround = (clientX, clientY) => {
    const rect = document.querySelector("[data-mausbot-board]").getBoundingClientRect();
    const k = scaleOf();
    return { x: (clientX - rect.left) / k, y: (clientY - rect.top) / k };
  };
  /** Out of sight wherever the page is shown without its canvas, such as a published link. */
  const lying = (at) => `display:none;--artboard-x:${px(at.x)};--artboard-y:${px(at.y)}`;
  const addNote = (clientX, clientY) => {
    const note = document.createElement("aside");
    note.setAttribute("data-note", "");
    note.textContent = "Note";
    note.style.cssText = `${lying(onGround(clientX, clientY))};width:220px`;
    change(() => putAt(note, ground(), null));
    startTyping(note);
  };
  /** A pencil's trace, a line or an arrow: on an artboard a layer of it, elsewhere a drawing on the canvas. */
  const addStroke = (kind, trace, board) => {
    const points = trace.map(([x, y]) => (board ? inBoard(board, x, y) : onGround(x, y)));
    const pad = kind === "arrow" ? 14 : 4;
    const left = Math.min(...points.map((point) => point.x)) - pad, top = Math.min(...points.map((point) => point.y)) - pad;
    const width = Math.max(...points.map((point) => point.x)) + pad - left, height = Math.max(...points.map((point) => point.y)) + pad - top;
    const at = points.map((point) => [Math.round((point.x - left) * 10) / 10, Math.round((point.y - top) * 10) / 10]);
    const [start, end] = [at[0], at[at.length - 1]];
    let path = `M${start.join(" ")}`;
    if (kind === "pencil") {
      for (let index = 1; index < at.length - 1; index += 1) path += `Q${at[index].join(" ")} ${(at[index][0] + at[index + 1][0]) / 2} ${(at[index][1] + at[index + 1][1]) / 2}`;
      path += `L${end.join(" ")}`;
    } else {
      path += `L${end.join(" ")}`;
      const turn = Math.atan2(end[1] - start[1], end[0] - start[0]);
      const wing = (by) => `${Math.round((end[0] - 12 * Math.cos(turn + by)) * 10) / 10} ${Math.round((end[1] - 12 * Math.sin(turn + by)) * 10) / 10}`;
      if (kind === "arrow") path += `M${wing(0.5)}L${end.join(" ")}L${wing(-0.5)}`;
    }
    const drawing = svg("svg", { viewBox: `0 0 ${Math.round(width)} ${Math.round(height)}`, "data-name": { pencil: "Drawing", line: "Line", arrow: "Arrow" }[kind], fill: "none", stroke: "currentColor", "stroke-width": "3", "stroke-linecap": "round", "stroke-linejoin": "round" });
    drawing.appendChild(svg("path", { d: path, "pointer-events": "stroke" }));
    // A line this thin is hard to take hold of: a wide one nobody sees lies over it.
    drawing.appendChild(svg("path", { d: path, stroke: "transparent", "stroke-width": "16", "pointer-events": "stroke" }));
    const size = `width:${px(width)};height:${px(height)}`;
    drawing.style.cssText = board ? `position:absolute;left:${px(left)};top:${px(top)};${size};overflow:visible;pointer-events:none;color:${css(board).color}` : `${lying({ x: left, y: top })};${size};color:${INK}`;
    if (!board) drawing.setAttribute("data-drawing", "");
    change(() => { if (board) hold(board); putAt(drawing, board || ground(), null); });
    if (kind === "pencil") return;
    select([drawing]);
  };
  const newPage = () => {
    const canvas = document.querySelector("[data-mausbot-board]");
    const last = boards().filter(shown).pop() || boards().pop();
    const page = (name) => {
      const element = document.createElement("div");
      element.setAttribute("data-page", name);
      return element;
    };
    select([]);
    change(() => {
      if (!document.querySelector("[data-page]")) {
        const first = page("Page 1");
        const inside = Array.from(canvas.children).filter((child) => !SKIP.test(child.tagName));
        putAt(first, canvas, inside[0]);
        for (const child of inside) putAt(child, first, null);
      }
      const next = page(freshName(`Page ${document.querySelectorAll("[data-page]").length + 1}`));
      next.appendChild(blankLike(last));
      putAt(next, canvas, null);
    });
  };
  const removePage = () => {
    const all = Array.from(document.querySelectorAll("[data-page]"));
    if (all.length < 2) return;
    select([]);
    change(() => take(all.find(shown)));
  };
  const tweak = (name, value) => {
    if (typeof value !== "string" || !SAFE.test(value) || !tweaks().some((each) => each.name === name)) return;
    change(() => {
      let sheet = tweakSheet();
      if (!sheet) {
        sheet = document.createElement("style");
        sheet.setAttribute("data-tweaks", "");
        putAt(sheet, document.head, null);
      }
      const before = Array.from(sheet.childNodes);
      const own = new RegExp(`(${name}\\s*:\\s*)[^;}]+`);
      const rules = sheet.textContent;
      sheet.textContent = own.test(rules) ? rules.replace(own, (_, start) => start + value) : `${rules}:root:root{${name}:${value}}`;
      setNodes(sheet, before, Array.from(sheet.childNodes));
    }, `tweak:${name}`);
  };
  const addImage = (src, width, height) => {
    if (typeof src !== "string" || !/^data:image\/(?:png|jpeg|webp|gif);base64,/.test(src)) return;
    const picked = selection[selection.length - 1];
    if (picked && picked.tagName === "IMG") return change(() => { setAttribute(picked, "src", src); setAttribute(picked, "srcset", null); });
    const board = picked ? boardOf(picked) : boards()[0];
    const fit = Math.min(1, (board.clientWidth * 0.6) / (width || 1), (board.clientHeight * 0.6) / (height || 1));
    const image = document.createElement("img");
    image.alt = "";
    image.src = src;
    image.setAttribute("data-name", "Image");
    const w = (width || 200) * fit, h = (height || 200) * fit;
    image.style.cssText = `position:absolute;left:${px((board.clientWidth - w) / 2)};top:${px((board.clientHeight - h) / 2)};width:${px(w)};height:${px(h)};object-fit:cover`;
    change(() => { hold(board); putAt(image, board, null); });
    select([image]);
  };
  const toggleGuides = () => { guides = !guides; draw(); };
  const setTool = (next) => {
    finishTyping();
    tool = ["hand", "text", "artboard", "note", "pencil", "rectangle", "ellipse", "line", "arrow"].includes(next) ? next : "select";
    root.toggleAttribute("data-mausbot-hand", tool === "hand");
    root.toggleAttribute("data-mausbot-drawing", tool !== "select" && tool !== "hand");
    draw();
  };

  // ---- the pointer ---------------------------------------------------------------------------------------------

  const stop = (event) => { event.stopPropagation(); event.stopImmediatePropagation(); };
  const panning = (event) => event.button === 1 || root.hasAttribute("data-mausbot-hand") || (event.pointerType === "touch" && !layerAt(event.target) && !event.target.closest("[data-side]"));
  let letThrough = false;

  const snapTargets = (moving) => {
    const container = moving[0].offsetParent;
    if (!container || moving.some(isBoard)) return pieces().filter((board) => shown(board) && !moving.includes(board)).map((board) => board.getBoundingClientRect());
    return [container, ...childLayers(container).filter((child) => !moving.includes(child))].map((element) => element.getBoundingClientRect()).filter((rect) => rect.width && rect.height);
  };
  /** How far to shift a box so that an edge or its middle meets another's, and the lines that say so. */
  const snapped = (box, targets) => {
    const guides = [];
    const best = (own, theirs) => {
      let found = null;
      for (const mine of own) for (const [at, rect] of theirs) {
        const distance = at - mine;
        if (Math.abs(distance) <= SNAP && (!found || Math.abs(distance) < Math.abs(found.distance))) found = { distance, at, rect };
      }
      return found;
    };
    const across = best([box.left, (box.left + box.right) / 2, box.right], targets.flatMap((rect) => [[rect.left, rect], [(rect.left + rect.right) / 2, rect], [rect.right, rect]]));
    const down = best([box.top, (box.top + box.bottom) / 2, box.bottom], targets.flatMap((rect) => [[rect.top, rect], [(rect.top + rect.bottom) / 2, rect], [rect.bottom, rect]]));
    if (across) guides.push({ left: across.at, top: Math.min(box.top, across.rect.top), width: 1, height: Math.max(box.bottom, across.rect.bottom) - Math.min(box.top, across.rect.top) });
    if (down) guides.push({ left: Math.min(box.left, down.rect.left), top: down.at, width: Math.max(box.right, down.rect.right) - Math.min(box.left, down.rect.left), height: 1 });
    return { dx: across ? across.distance : 0, dy: down ? down.distance : 0, guides };
  };
  const alike = (one, other) => one.tagName === other.tagName && one.getAttribute("class") === other.getAttribute("class");
  /** Whether a layer dropped here goes beside `box` rather than into it: always for one of its own kind (rows of a list),
   * otherwise near the edges it would pass. */
  const besideNotInside = (element, box, x, y) => {
    if (isBoard(box)) return false;
    if (alike(element, box)) return true;
    const rect = box.getBoundingClientRect();
    const [at, size] = runsAcross(box.parentElement) ? [x - rect.left, rect.width] : [y - rect.top, rect.height];
    const edge = Math.min(size * 0.25, 24);
    return at < edge || at > size - edge;
  };
  /** Where a dragged layer would land: the container under the pointer and the sibling it goes before. */
  const landing = (element, x, y) => {
    let container = document.elementsFromPoint(x, y).map(layerAt).find((found) => found && !element.contains(found));
    if (container && (isImage(container) || holdsWords(container) || /^(input|textarea|select|button)$/i.test(container.tagName))) container = parentLayer(container);
    // A row inside a row: the outermost one the layer would pass beside decides.
    for (let box = container; box && !isBoard(box) && !box.contains(element); box = parentLayer(box)) if (besideNotInside(element, box, x, y)) container = parentLayer(box);
    if (!container || element.contains(container)) return null;
    const list = childLayers(container).filter((child) => child !== element && !isFree(child) && css(child).display !== "none");
    const across = runsAcross(container);
    const around = container.getBoundingClientRect();
    if (!list.length) return { container, next: null, line: { left: around.left + 4, top: around.top + 4, width: Math.max(8, around.width - 8), height: 3 } };
    let nearest = null;
    for (const child of list) {
      const rect = child.getBoundingClientRect();
      const distance = Math.hypot(Math.max(rect.left - x, 0, x - rect.right), Math.max(rect.top - y, 0, y - rect.bottom));
      if (!nearest || distance < nearest.distance) nearest = { child, rect, distance };
    }
    const { child, rect } = nearest;
    const after = across ? x > (rect.left + rect.right) / 2 : y > (rect.top + rect.bottom) / 2;
    const line = across
      ? { left: (after ? rect.right : rect.left) - 1.5, top: rect.top, width: 3, height: rect.height }
      : { left: rect.left, top: (after ? rect.bottom : rect.top) - 1.5, width: rect.width, height: 3 };
    return { container, next: after ? child.nextElementSibling === element ? element.nextSibling : child.nextSibling : child, line };
  };

  const inBoard = (board, clientX, clientY) => {
    const rect = board.getBoundingClientRect();
    const k = scaleOf(board);
    return { x: (clientX - rect.left) / k - board.clientLeft, y: (clientY - rect.top) / k - board.clientTop };
  };

  const ownTool = (event) => Boolean(event.target.closest && event.target.closest("[data-mausbot-tool]"));
  const down = (event) => {
    if (!on || ownTool(event)) return;
    letThrough = panning(event);
    if (letThrough) return finishTyping();
    if (typing && typing.contains(event.target)) return stop(event);
    stop(event);
    if (event.button !== 0) return;
    finishTyping();
    const start = { x: event.clientX, y: event.clientY, id: event.pointerId };
    const side = event.target.getAttribute && event.target.getAttribute("data-side");
    if (side && selection[0]) {
      const element = selection[0];
      drag = { kind: "resize", start, side, element, rect: element.getBoundingClientRect(), k: scaleOf(element), from: startOf(element), free: isFree(element), style: element.getAttribute("style") };
      return;
    }
    if (tool !== "select") {
      const found = layerAt(event.target);
      const board = found ? boardOf(found) : null;
      drag = { kind: "draw", start, board: board && isArtboard(board) ? board : null, points: ["pencil", "line", "arrow"].includes(tool) ? [[event.clientX, event.clientY]] : null };
      return;
    }
    const names = Array.from(document.querySelectorAll("[data-mausbot-artboard-name]"));
    const label = event.target.closest && event.target.closest("[data-mausbot-artboard-name]");
    const found = label ? boards()[names.indexOf(label)] : layerAt(event.target);
    if (!found) {
      if (!event.shiftKey) select([]);
      drag = { kind: "marquee", start, had: selection.slice() };
      return;
    }
    const inside = selection.find((element) => element.contains(found));
    if (event.shiftKey) {
      select(selection.includes(found) ? selection.filter((element) => element !== found) : [...selection, found]);
      return;
    }
    if (!inside || isBoard(inside)) select([found]);
    drag = { kind: "ready", start, found, click: inside && inside !== found && !isBoard(inside) ? found : null, onName: Boolean(label) };
  };

  const begin = () => {
    const moving = selection.slice();
    if (moving.length && moving.every((element) => isFree(element) || isBoard(element))) {
      // An artboard is moved by its name; dragging its empty ground marks out layers instead.
      if (isArtboard(moving[0]) && !drag.onName) return { ...drag, kind: "marquee", had: [], within: moving[0] };
      const rects = moving.map((element) => element.getBoundingClientRect());
      return { ...drag, kind: "move", moving, from: moving.map(startOf), styles: moving.map((element) => element.getAttribute("style")), k: scaleOf(moving[0]), targets: snapTargets(moving),
        around: { left: Math.min(...rects.map((rect) => rect.left)), right: Math.max(...rects.map((rect) => rect.right)), top: Math.min(...rects.map((rect) => rect.top)), bottom: Math.max(...rects.map((rect) => rect.bottom)) } };
    }
    if (moving.length === 1) return { ...drag, kind: "reorder", element: moving[0], rect: moving[0].getBoundingClientRect() };
    return { ...drag, kind: "none" };
  };

  const resized = (event) => {
    const { side, rect, k, from } = drag;
    let dx = (event.clientX - drag.start.x) / k, dy = (event.clientY - drag.start.y) / k;
    const w = rect.width / k, h = rect.height / k;
    let width = side.includes("e") ? w + dx : side.includes("w") ? w - dx : w;
    let height = side.includes("s") ? h + dy : side.includes("n") ? h - dy : h;
    if ((event.shiftKey || drag.element.tagName === "IMG") && side.length === 2 && h) {
      if (Math.abs(dx) / w > Math.abs(dy) / h) height = width * (h / w);
      else width = height * (w / h);
    }
    width = Math.max(1, width);
    height = Math.max(1, height);
    const props = sized(drag.element, /[ew]/.test(side) || side.length === 2 ? width : null, /[ns]/.test(side) || side.length === 2 ? height : null);
    if (drag.free) {
      if (side.includes("w")) Object.assign(props, { left: px(from.x + w - width), right: "auto" });
      if (side.includes("n")) Object.assign(props, { top: px(from.y + h - height), bottom: "auto" });
    }
    return props;
  };
  const restore = (element, style) => (style === null ? element.removeAttribute("style") : element.setAttribute("style", style));

  const move = (event) => {
    if (!on || letThrough || (!drag && ownTool(event))) return;
    if (typing && !drag) return stop(event);
    stop(event);
    if (!drag) {
      const found = layerAt(event.target);
      if (found !== hovered) { hovered = found; drawSoon(); }
      return;
    }
    if (event.pointerId !== drag.start.id) return;
    if (!drag.going) {
      if (Math.hypot(event.clientX - drag.start.x, event.clientY - drag.start.y) < 4) return;
      if (drag.kind === "ready") drag = begin();
      drag.going = true;
      try { root.setPointerCapture(event.pointerId); } catch { /* the pointer has already gone */ }
    }
    drag.last = event;
    if (drag.kind === "move") {
      let dx = event.clientX - drag.start.x, dy = event.clientY - drag.start.y;
      if (event.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }
      const { around } = drag;
      const found = event.metaKey || event.ctrlKey ? { dx: 0, dy: 0, guides: [] }
        : snapped({ left: around.left + dx, right: around.right + dx, top: around.top + dy, bottom: around.bottom + dy }, drag.targets);
      drag.guides = found.guides;
      drag.moving.forEach((element, index) => moveBy(element, drag.from[index], (dx + found.dx) / drag.k, (dy + found.dy) / drag.k));
    } else if (drag.kind === "resize") {
      restore(drag.element, drag.style);
      for (const [name, value] of Object.entries(resized(event))) drag.element.style.setProperty(name, value);
    } else if (drag.kind === "reorder") {
      const { rect } = drag;
      drag.box = { left: rect.left + event.clientX - drag.start.x, top: rect.top + event.clientY - drag.start.y, width: rect.width, height: rect.height };
      drag.spot = landing(drag.element, event.clientX, event.clientY);
      drag.line = drag.spot && drag.spot.line;
    } else if (drag.kind === "marquee" || drag.kind === "draw") {
      if (drag.points) {
        const last = drag.points[drag.points.length - 1];
        if (tool !== "pencil") {
          let [x, y] = [event.clientX, event.clientY];
          if (event.shiftKey) { if (Math.abs(x - drag.start.x) > Math.abs(y - drag.start.y)) y = drag.start.y; else x = drag.start.x; }
          drag.points = [drag.points[0], [x, y]];
        } else if (drag.points.length < 2000 && Math.hypot(event.clientX - last[0], event.clientY - last[1]) > 2) drag.points.push([event.clientX, event.clientY]);
      }
      drag.box = { left: Math.min(event.clientX, drag.start.x), top: Math.min(event.clientY, drag.start.y), width: Math.abs(event.clientX - drag.start.x), height: Math.abs(event.clientY - drag.start.y) };
    }
    drawSoon();
  };

  const up = (event) => {
    if (!on || letThrough || (!drag && ownTool(event))) return;
    stop(event);
    if (!drag || event.pointerId !== drag.start.id) return;
    const ended = drag;
    drag = null;
    if (event.type === "pointercancel") {
      if (ended.kind === "move") ended.moving.forEach((element, index) => restore(element, ended.styles[index]));
      if (ended.kind === "resize") restore(ended.element, ended.style);
      return draw();
    }
    if (ended.kind === "ready" && ended.click) select([ended.click]);
    else if (ended.kind === "move") {
      const ends = ended.moving.map(startOf);
      ended.moving.forEach((element, index) => restore(element, ended.styles[index]));
      change(() => ended.moving.forEach((element, index) => moveBy(element, ends[index], 0, 0)));
    } else if (ended.kind === "resize" && ended.going) {
      restore(ended.element, ended.style);
      drag = ended;
      const props = resized(event);
      drag = null;
      change(() => setStyle(ended.element, props));
    } else if (ended.kind === "reorder" && ended.spot) {
      const { container, next } = ended.spot;
      if (next !== ended.element && !(container === ended.element.parentNode && next === ended.element.nextSibling)) change(() => putAt(ended.element, container, next));
    } else if (ended.kind === "marquee" && ended.box) {
      const { left, top, width, height } = ended.box;
      const touches = (element) => {
        const rect = element.getBoundingClientRect();
        return rect.left < left + width && rect.right > left && rect.top < top + height && rect.bottom > top;
      };
      const boardsHit = ended.within ? [ended.within] : pieces().filter((piece) => shown(piece) && touches(piece));
      const found = !ended.within && boardsHit.length > 1 ? boardsHit : boardsHit.flatMap((board) => (isArtboard(board) ? childLayers(board).filter(touches) : [board]));
      select([...ended.had, ...found]);
    } else if (ended.kind === "draw") {
      const kind = tool;
      if (ended.points) {
        if (kind !== "pencil") setTool("select");
        if (ended.points.length > 1) addStroke(kind, ended.points, kind === "pencil" ? null : ended.board);
        return draw();
      }
      if (kind === "note" || kind === "artboard") {
        setTool("select");
        if (kind === "note") addNote(ended.start.x, ended.start.y);
        else addArtboard(ended.box && ended.box.width > 24 && ended.box.height > 24 ? ended.box : null);
        return draw();
      }
      const board = ended.board || boards().filter(shown).find((each) => {
        const rect = each.getBoundingClientRect();
        return ended.box && rect.left < ended.box.left + ended.box.width && rect.right > ended.box.left && rect.top < ended.box.top + ended.box.height && rect.bottom > ended.box.top;
      });
      setTool("select");
      if (board) {
        const drawn = ended.box && ended.box.width > 4 && ended.box.height > 4;
        const at = inBoard(board, drawn ? ended.box.left : ended.start.x, drawn ? ended.box.top : ended.start.y);
        const k = scaleOf(board);
        const added = addShape(kind, board, at.x, at.y, drawn ? ended.box.width / k : 120, drawn ? ended.box.height / k : kind === "ellipse" ? 120 : 80);
        if (kind === "text") startTyping(added);
      }
    }
    draw();
  };

  window.addEventListener("pointerdown", down, true);
  window.addEventListener("pointermove", move, true);
  window.addEventListener("pointerup", up, true);
  window.addEventListener("pointercancel", up, true);
  window.addEventListener("mousedown", (event) => {
    if (!on || letThrough || ownTool(event)) return;
    stop(event);
    if (typing && typing.contains(event.target)) return;
    event.preventDefault();
    window.focus();
  }, true);
  for (const type of ["mouseup", "click", "auxclick", "submit", "dragstart", "touchstart", "touchend", "contextmenu"]) {
    window.addEventListener(type, (event) => {
      if (!on || ownTool(event) || (letThrough && type !== "click" && type !== "submit")) return;
      stop(event);
      if (!(typing && typing.contains(event.target) && /^(mouseup|touch)/.test(type))) event.preventDefault();
    }, { capture: true, passive: false });
  }
  window.addEventListener("dblclick", (event) => {
    if (!on || letThrough || ownTool(event)) return;
    stop(event);
    if (typing) return;
    event.preventDefault();
    const found = layerAt(event.target);
    if (found && holdsWords(found)) startTyping(found);
    else if (found) select([found]);
  }, true);

  // ---- the keyboard --------------------------------------------------------------------------------------------

  const walk = (back) => {
    const list = layerList().map((entry) => byId.get(entry.id));
    if (!list.length) return;
    const at = list.indexOf(selection[selection.length - 1]);
    const next = list[at < 0 ? (back ? list.length - 1 : 0) : at + (back ? -1 : 1)];
    if (!next) return false;
    select([next]);
    return true;
  };
  const shortcut = (event) => {
    const key = event.key.toLowerCase();
    if (key === "z") return event.shiftKey ? redo : undo;
    if (key === "y") return redo;
    if (key === "d") return duplicate;
    if (key === "g") return event.shiftKey ? ungroup : group;
    if (key === "a") return () => select(selection[0] && isArtboard(boardOf(selection[0])) ? childLayers(boardOf(selection[0])) : pieces().filter(shown));
    if (key === "c" || key === "x") return () => {
      if (!selection.length) return;
      clipboard = selection.map(plainCopy);
      if (key === "x") remove();
    };
    return key === "v" ? paste : null;
  };
  window.addEventListener("keydown", (event) => {
    if (!on) return;
    if (typing) {
      stop(event);
      const enter = event.key === "Enter" && !event.shiftKey && !event.isComposing;
      if (event.key === "Escape" || event.key === "Tab" || enter) { event.preventDefault(); finishTyping(); }
      // A button takes the space bar as a press, so the space never reaches its words.
      else if (event.key === " " && typing.closest("button, summary")) { event.preventDefault(); document.execCommand("insertText", false, " "); }
      return;
    }
    if (ownTool(event)) return;
    if (event.metaKey || event.ctrlKey) {
      const run = shortcut(event);
      if (!run) return;
      stop(event);
      event.preventDefault();
      return run();
    }
    const arrows = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const letters = { v: "select", h: "hand", t: "text", a: "artboard", n: "note", p: "pencil", r: "rectangle", o: "ellipse", l: "line" };
    const letter = event.altKey ? "" : event.key.toLowerCase();
    let run = null;
    if (event.shiftKey && letter === "g") run = toggleGuides;
    else if (event.shiftKey && letter === "l") run = () => setTool("arrow");
    else if (!event.shiftKey && letters[letter]) run = () => setTool(letters[letter]);
    else if (!event.shiftKey && letter === "c") run = () => post("mausbot/canvas-ask", { what: "comment", board: 0, x: 0, y: 0 });
    else if (event.key === " ") run = () => root.setAttribute("data-mausbot-hand", "");
    else if (event.key === "Escape") run = () => {
      if (drag) { up({ type: "pointercancel", pointerId: drag.start.id, stopPropagation() {}, stopImmediatePropagation() {} }); return; }
      if (tool !== "select") return setTool("select");
      if (!selection.length) return post("mausbot/design-ended", {});
      const above = parentLayer(selection[0]);
      select(above ? [above] : []);
    };
    else if (event.key === "Tab") {
      if (!selection.length || walk(event.shiftKey) === false) return stop(event);
      run = () => {};
    } else if (selection.length) {
      if (event.key === "Enter") run = () => {
        if (holdsWords(selection[0])) return startTyping(selection[0]);
        const first = childLayers(selection[0])[0];
        if (first) select([first]);
      };
      else if (event.key === "Delete" || event.key === "Backspace") run = remove;
      else if (arrows[event.key]) run = () => nudge(...arrows[event.key].map((way) => way * (event.shiftKey ? 10 : 1)));
      else if (event.shiftKey && event.key.toLowerCase() === "h") run = () => flip("x");
      else if (event.shiftKey && event.key.toLowerCase() === "v") run = () => flip("y");
    } else if (event.key === "Enter") run = () => walk(false);
    // The canvas keeps its own keys: plus, minus, 0 and the arrows with nothing selected.
    if (!run) return;
    stop(event);
    event.preventDefault();
    run();
  }, true);
  window.addEventListener("keyup", (event) => {
    if (!on || ownTool(event)) return;
    if (event.key === " " && tool !== "hand") root.removeAttribute("data-mausbot-hand");
    stop(event);
  }, true);
  window.addEventListener("blur", () => { if (tool !== "hand") root.removeAttribute("data-mausbot-hand"); });
  window.addEventListener("paste", (event) => {
    if (!on) return;
    stop(event);
    if (!typing) return;
    event.preventDefault();
    document.execCommand("insertText", false, event.clipboardData.getData("text/plain"));
  }, true);
  window.addEventListener("beforeinput", (event) => { if (on) event.stopPropagation(); }, true);
  window.addEventListener("resize", drawSoon);
  window.addEventListener("scroll", drawSoon, true);

  // ---- reading it back -----------------------------------------------------------------------------------------

  const cleaned = (element) => {
    const copy = element.cloneNode(true);
    for (const node of [copy, ...copy.querySelectorAll("*")]) {
      if (node.hasAttribute("data-mausbot-away")) node.removeAttribute("inert");
      for (const name of node.getAttributeNames()) if (name.startsWith("data-mausbot")) node.removeAttribute(name);
      node.removeAttribute("contenteditable");
      if (node.getAttribute("style") === "") node.removeAttribute("style");
    }
    return copy;
  };
  const orNull = (index) => (index < 0 ? null : index);
  const boardsNow = () => {
    const all = groups();
    return {
      boards: pieces().map((piece) => ({ kind: pieceKind(piece), name: nameOf(piece), from: orNull(boardsBefore.indexOf(piece)), in: orNull(all.indexOf(piece.parentElement.closest("[data-page],[data-section]"))), html: cleaned(piece).outerHTML })),
      groups: all.map((group) => ({ kind: group.hasAttribute("data-page") ? "page" : "section", name: group.getAttribute("data-page") || group.getAttribute("data-section") || "", from: orNull(groupsBefore.indexOf(group)),
        in: orNull(all.indexOf(group.parentElement.closest("[data-page],[data-section]"))) })),
      tweaks: tweakSheet() ? tweakSheet().textContent : "",
    };
  };
  /** The selected layers as Point describes a part, so the bot can find each in the page. */
  const partsNow = () => selection.slice(0, 12).map((element) => {
    const steps = [];
    const piece = boardOf(element);
    for (let node = element; node !== piece; node = node.parentElement) steps.unshift(`${node.tagName.toLowerCase()}:nth-of-type(${Array.from(node.parentElement.children).filter((each) => each.tagName === node.tagName).indexOf(node) + 1})`);
    const top = isArtboard(piece) ? `[data-artboard="${piece.getAttribute("data-artboard").replace(/["\\]/g, "\\$&")}"]` : `[data-${pieceKind(piece)}]`;
    return { tag: element.tagName.toLowerCase(), role: "", text: clip(isArtboard(element) ? nameOf(element) : element.textContent, 200), selector: clip([top, ...steps].join(" > "), 300), html: clip(cleaned(element).outerHTML, 600) };
  });
  /** The whole page as it stands, for one whose scripts drew its artboards: they would draw over the edits again. */
  const pageNow = () => {
    const page = root.cloneNode(true);
    page.querySelectorAll("script:not([type='application/json']), [data-mausbot-design], [data-mausbot-artboard-name], [data-mausbot-section-name], [data-mausbot-point], meta[http-equiv], base").forEach((node) => node.remove());
    page.querySelectorAll("style").forEach((node) => { if (node.textContent.includes("data-mausbot-canvas")) node.remove(); });
    const copy = cleaned(page);
    copy.querySelectorAll("[data-artboard]").forEach((board) => board.parentElement && board.parentElement.style.removeProperty("transform"));
    return `<!DOCTYPE html>${copy.outerHTML}`;
  };

  const fontsUsed = () => {
    const sheets = Array.from(document.querySelectorAll("link[rel~=stylesheet][href]"), (link) => link.href);
    for (const own of document.querySelectorAll("style")) for (const match of own.textContent.matchAll(/@import\s+(?:url\()?["']?(https:[^"')\s]+)/g)) sheets.push(match[1]);
    const faces = Array.from(document.fonts || []).filter((face) => face.status === "loaded")
      .map((face) => ({ family: face.family.replace(/["']/g, ""), weight: face.weight, style: face.style, range: face.unicodeRange }));
    return { sheets: Array.from(new Set(sheets)), faces };
  };

  /** A still copy of an artboard that needs none of the page's stylesheets: each element carries what it computes to
   * wherever that is not what its tag starts with. */
  const still = async (board) => {
    const shelf = document.createElement("div");
    shelf.style.cssText = "all:initial;position:fixed;left:-9999px;top:0;width:100px;visibility:hidden";
    const shade = shelf.attachShadow({ mode: "open" });
    root.appendChild(shelf);
    const plain = new Map();
    const plainOf = (tag) => {
      if (!plain.has(tag)) {
        const sample = shade.appendChild(document.createElement(tag));
        plain.set(tag, Object.fromEntries(Array.from(css(sample), (name) => [name, css(sample).getPropertyValue(name)])));
        sample.remove();
      }
      return plain.get(tag);
    };
    const NEVER = /^(transition|animation|cursor|user-select|-webkit-user|inline-size|block-size|min-inline|min-block|max-inline|max-block|perspective-origin|transform-origin|(margin|padding|border|inset)-(block|inline))/;
    const looks = new Map();
    const look = (text) => {
      if (!looks.has(text)) looks.set(text, `m${looks.size}`);
      return looks.get(text);
    };
    const rules = (style, usual, above) => Array.from(style).filter((name) => !NEVER.test(name) && !name.startsWith("--")).map((name) => [name, style.getPropertyValue(name)])
      .filter(([name, value]) => value !== usual[name] || (above && value !== above.getPropertyValue(name))).map(([name, value]) => `${name}:${value}`).join(";");
    const pseudo = [];
    const copyOf = async (node, above) => {
      if (node.nodeType === 3) return node.cloneNode();
      if (!isElement(node) || /^(script|style|noscript|template)$/i.test(node.tagName)) return null;
      const style = css(node);
      if (style.display === "none") return null;
      const tag = node.tagName.toLowerCase();
      let copy = node.cloneNode(false);
      if (tag === "canvas") {
        copy = document.createElement("img");
        try { copy.src = node.toDataURL(); } catch { /* a picture from elsewhere in it: left blank */ }
      } else if (tag === "img" && node.currentSrc && !node.currentSrc.startsWith("data:")) {
        copy.removeAttribute("srcset");
        copy.src = await dataUrl(node.currentSrc).catch(() => "");
      }
      if (tag === "input" && node.type !== "password") copy.setAttribute("value", node.value);
      if (tag === "textarea") copy.textContent = node.value;
      copy.removeAttribute("id");
      const drawing = node.namespaceURI === "http://www.w3.org/2000/svg";
      const name = look(`${rules(style, drawing ? {} : plainOf(tag), above)}${node === board ? ";margin:0;translate:none;position:relative;left:0;top:0" : ""}`);
      copy.setAttribute("class", name);
      copy.removeAttribute("style");
      for (const part of ["::before", "::after"]) {
        const own = css(node, part);
        const shown = getComputedStyle(node, part);
        if (!shown.content || shown.content === "none" || shown.content === "normal" || !own) continue;
        const extra = `p${pseudo.length}`;
        copy.classList.add(extra);
        pseudo.push(`.${extra}${part}{${Array.from(shown).filter((each) => !each.startsWith("--") && !NEVER.test(each)).map((each) => `${each}:${shown.getPropertyValue(each)}`).join(";")}}`);
      }
      if (tag !== "textarea") for (const child of node.childNodes) {
        const inner = await copyOf(child, style);
        if (inner) copy.appendChild(inner);
      }
      return copy;
    };
    try {
      const copy = await copyOf(board, null);
      return { copy, rules: Array.from(looks, ([text, name]) => `.${name}{${text}}`).concat(pseudo).join("\n") };
    } finally {
      shelf.remove();
    }
  };
  const dataUrl = async (address) => {
    const blob = await (await fetch(address)).blob();
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  };
  const picture = async (board, type, fontCss) => {
    const width = Math.ceil(board.offsetWidth), height = Math.ceil(board.offsetHeight);
    const { copy, rules } = await still(board);
    const page = document.createElementNS("http://www.w3.org/1999/xhtml", "div");
    const own = document.createElement("style");
    own.textContent = `${fontCss || ""}\n${rules}`;
    page.append(own, copy);
    const body = new XMLSerializer().serializeToString(page);
    const ratio = Math.min(2, 8192 / width, 8192 / height);
    const source = `<svg xmlns="http://www.w3.org/2000/svg" width="${width * ratio}" height="${height * ratio}" viewBox="0 0 ${width} ${height}"><foreignObject width="${width}" height="${height}">${body}</foreignObject></svg>`;
    const image = new Image();
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error("the artboard could not be drawn"));
      image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`;
    });
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const context = canvas.getContext("2d");
    if (type === "image/jpeg") {
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, canvas.width, canvas.height);
    }
    // A picture's own fonts and images can arrive a moment after it says it has loaded.
    if (fontCss) await new Promise((resolve) => setTimeout(resolve, 150));
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return { url: canvas.toDataURL(type, 0.92), width, height, pixels: { width: canvas.width, height: canvas.height } };
  };

  const read = async (params) => {
    finishTyping();
    if (params.what === "boards") return { what: "boards", ...boardsNow(), changes: changesMade(), revision, ...(params.whole ? { page: pageNow() } : {}) };
    if (params.what === "fonts") return { what: "fonts", ...fontsUsed() };
    if (params.what === "parts") return { what: "parts", parts: partsNow() };
    const board = boards()[params.board];
    if (params.what !== "picture" || !board) return { what: "failed" };
    return { what: "picture", ...(await picture(board, params.type === "image/jpeg" ? "image/jpeg" : "image/png", typeof params.fontCss === "string" ? params.fontCss : "")) };
  };

  // ---- the host ------------------------------------------------------------------------------------------------

  const edit = (next) => {
    if (next === on) return;
    if (next) {
      boardsBefore = pieces();
      groupsBefore = groups();
      tweaksBefore = new Map(tweaks().map((each) => [each.name, each.value]));
      families = { at: -1, names: [] };
      done = [];
      undone = [];
      revision = 0;
      on = true;
      root.append(sheet, layer);
      root.setAttribute("data-mausbot-editing", "");
      return draw();
    }
    finishTyping();
    on = false;
    selection = [];
    hovered = null;
    drag = null;
    tool = "select";
    sheet.remove();
    layer.remove();
    for (const name of ["data-mausbot-editing", "data-mausbot-hand", "data-mausbot-drawing"]) root.removeAttribute(name);
  };
  const COMMANDS = {
    undo, redo, duplicate, remove, group, ungroup, newPage, removePage, guides: toggleGuides,
    tweak: (command) => tweak(command.name, command.value),
    style: (command) => command.props && typeof command.props === "object" && style(command.props),
    text: (command) => setText(command.value),
    name: (command) => rename(command.value),
    place: (command) => setPlace(command.x, command.y),
    free: (command) => setFree(command.on === true),
    flip: (command) => flip(command.axis === "y" ? "y" : "x"),
    align: (command) => align(command.to),
    tool: (command) => setTool(command.tool),
    image: (command) => addImage(command.src, command.width, command.height),
    select: (command) => {
      const element = byId.get(command.layer);
      if (!element || !element.isConnected) return;
      select(!command.add ? [element] : selection.includes(element) ? selection.filter((each) => each !== element) : [...selection, element]);
    },
  };
  window.addEventListener("message", (event) => {
    if (event.source !== parent) return;
    const message = event.data;
    if (!message || message.jsonrpc !== "2.0" || !message.params) return;
    const { params } = message;
    if (message.method === "mausbot/design-edit") edit(params.on === true);
    else if (message.method === "mausbot/design-do" && on && Object.hasOwn(COMMANDS, params.do)) {
      if (params.do !== "undo" && params.do !== "redo") finishTyping();
      COMMANDS[params.do](params);
    } else if (message.method === "mausbot/design-read" && typeof params.id === "string") {
      read(params).catch(() => ({ what: "failed" })).then((answer) => post("mausbot/design-answer", { id: params.id, ...answer }));
    }
  });
  new MutationObserver((records) => {
    if (on && records.some((entry) => !layer.contains(entry.target) && entry.target !== layer)) drawSoon();
  }).observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
})();
