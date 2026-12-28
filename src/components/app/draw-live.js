// Runs inside a page's frame, handed over as text: draws the page as its bot writes it, with the bot's cursor where the
// writing is. The canvas around it (shared/app-frame/canvas.ts) lays the designs out.
(() => {
  const OWN = /^data-mausbot-/;
  const root = document.documentElement;
  const calm = matchMedia("(prefers-reduced-motion: reduce)");
  const parse = (html) => new DOMParser().parseFromString(html, "text/html");
  const element = (node) => (node && node.nodeType === 1 ? node : null);
  const nameOf = (node) => ["data-artboard", "data-section", "data-page", "id"].map((name) => node.getAttribute(name)).find(Boolean) || "";
  const alike = (one, other) => one.nodeType === other.nodeType && one.nodeName === other.nodeName && (one.nodeType !== 1 || nameOf(one) === nameOf(other));
  const inert = (node) => node.nodeType === 8 || node.nodeName === "SCRIPT";

  let touched = null;
  const touch = (node) => {
    let at = element(node) || node.parentElement;
    while (at && at.lastElementChild) at = at.lastElementChild;
    if (at) touched = at;
  };
  const copy = (node) => {
    const made = document.importNode(node, true);
    if (element(made)) for (const script of made.querySelectorAll("script")) script.remove();
    return made;
  };

  const dress = (into, from) => {
    let changed = false;
    const held = into.hasAttribute("data-mausbot-board") ? "style" : "";
    for (const { name } of Array.from(into.attributes)) {
      if (from.hasAttribute(name) || OWN.test(name) || name === held || name === "inert" || name === "aria-label") continue;
      into.removeAttribute(name);
      changed = true;
    }
    for (const { name, value } of Array.from(from.attributes)) {
      if (name === held || into.getAttribute(name) === value) continue;
      into.setAttribute(name, value);
      changed = true;
    }
    if (changed) touched = into;
  };

  /** Makes `into` hold what `from` holds. `open`: more of `from` is still to come, so what follows in `into` stays. */
  const lay = (into, from, open) => {
    const wanted = Array.from(from.childNodes).filter((node) => !inert(node));
    let at = into.firstChild;
    wanted.forEach((node, index) => {
      const last = open && index === wanted.length - 1;
      while (at && inert(at)) at = at.nextSibling;
      let found = at && alike(at, node) ? at : null;
      if (!found && element(node) && nameOf(node)) found = Array.from(into.children).find((child) => alike(child, node)) || null;
      if (!found) {
        const made = copy(node);
        into.insertBefore(made, at);
        if (node.nodeType === 1 || node.nodeValue.trim()) touch(made);
        return;
      }
      if (found === at) at = at.nextSibling;
      else into.insertBefore(found, at);
      if (element(found)) {
        dress(found, node);
        lay(found, node, last);
      } else if (found.nodeValue !== node.nodeValue && !(last && found.nodeValue.startsWith(node.nodeValue))) {
        found.nodeValue = node.nodeValue;
        if (node.nodeValue.trim()) touch(found);
      }
    });
    while (!open && at) {
      const gone = at;
      at = at.nextSibling;
      if (!inert(gone)) gone.remove();
    }
  };

  let sheets = [];
  /** The page's own styles, once each is whole: half a rule would undress what is already drawn. */
  const dressPage = (page, html, { add, whole }) => {
    const given = Array.from(page.querySelectorAll("style,link[rel=stylesheet]")).filter((sheet) => !sheet.closest("[data-artboard]"));
    for (const sheet of given) sheet.remove();
    if (html.lastIndexOf("<style") > html.lastIndexOf("</style")) given.pop();
    const wear = (sheet, was) => {
      const text = sheet.outerHTML;
      if (was && was.text === text) return was;
      const node = document.importNode(sheet, true);
      if (was) was.node.replaceWith(node);
      else document.head.append(node);
      return { node, text };
    };
    if (add) {
      for (const sheet of given) if (!sheets.some((each) => each.text === sheet.outerHTML)) sheets.push(wear(sheet));
      return;
    }
    const left = sheets.slice(given.length);
    if (whole) for (const sheet of left) sheet.node.remove();
    sheets = given.map((sheet, index) => wear(sheet, sheets[index])).concat(whole ? [] : left);
  };

  const boardsIn = (scope) => Array.from(scope.querySelectorAll("[data-artboard]")).filter((board) => !board.parentElement.closest("[data-artboard]"));
  const addTo = (page, open) => {
    const boards = boardsIn(page.body);
    boards.forEach((board, index) => {
      const last = open && index === boards.length - 1;
      const here = boardsIn(document.body);
      const old = here.find((each) => alike(each, board));
      if (old) {
        dress(old, board);
        return lay(old, board, last);
      }
      const section = board.closest("[data-section]");
      const home = section && Array.from(document.querySelectorAll("[data-section]")).find((each) => alike(each, section));
      const made = copy(board);
      if (home) home.append(made);
      else {
        const tail = here[here.length - 1];
        const after = tail && (tail.closest("[data-section]") || tail);
        const row = section ? section.cloneNode(false) : null;
        if (row) row.append(made);
        if (after) after.after(document.adoptNode(row || made));
        else document.body.append(document.adoptNode(row || made));
      }
      touch(made);
    });
  };

  // ---- the cursor ----
  let pointer = null;
  let framed = null;
  let running = false;
  let leaving = 0;
  const show = (by) => {
    clearTimeout(leaving);
    if (!pointer) {
      const style = document.createElement("style");
      style.textContent = "[data-mausbot-cursor]{all:initial;position:fixed;left:0;top:0;z-index:2147483646;pointer-events:none;display:flex;align-items:flex-start;opacity:0;transition:opacity .16s ease-out,transform .26s cubic-bezier(.22,1,.36,1)}"
        + "[data-mausbot-cursor][data-on]{opacity:1}[data-mausbot-cursor] svg{width:18px;height:18px;flex:none;filter:drop-shadow(0 1px 2px rgb(0 0 0/.35))}"
        + "[data-mausbot-cursor] span{margin:14px 0 0 -4px;max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:2px 8px;border-radius:10px;background:#2563eb;color:#fff;font:600 12px/16px system-ui,sans-serif}"
        + "[data-mausbot-drawn]{outline:calc(2px*var(--mausbot-drawn,1)) solid #2563eb!important;outline-offset:calc(1px*var(--mausbot-drawn,1))!important}"
        + "@media (prefers-reduced-motion:reduce){[data-mausbot-cursor]{transition:none}}";
      root.append(style);
      pointer = document.createElement("div");
      pointer.setAttribute("data-mausbot-cursor", "");
      pointer.setAttribute("aria-hidden", "true");
      pointer.innerHTML = "<svg viewBox='0 0 18 18'><path d='M2 2l5.2 13.4 2-5.6 5.8-2z' fill='#2563eb' stroke='#fff' stroke-width='1.4' stroke-linejoin='round'/></svg><span dir='auto'></span>";
      root.append(pointer);
    }
    pointer.lastChild.textContent = by;
    if (running) return;
    running = true;
    requestAnimationFrame(follow);
  };
  /** Outlines one design; what the canvas scales down is drawn that much thicker. */
  const frameOf = (board) => {
    if (framed !== board) {
      if (framed) framed.removeAttribute("data-mausbot-drawn");
      if (board) board.setAttribute("data-mausbot-drawn", "");
      framed = board;
    }
    if (!board) return root.style.removeProperty("--mausbot-drawn");
    const scale = String(Math.round((100 * board.offsetWidth) / (board.getBoundingClientRect().width || 1)) / 100);
    if (root.style.getPropertyValue("--mausbot-drawn") !== scale) root.style.setProperty("--mausbot-drawn", scale);
  };
  const hide = () => {
    running = false;
    if (pointer) pointer.removeAttribute("data-on");
    frameOf(null);
  };
  const put = (left, top) => {
    const next = `translate(${Math.round(left)}px,${Math.round(top)}px)`;
    if (pointer.style.transform !== next) pointer.style.transform = next;
  };
  function follow() {
    if (!running) return;
    requestAnimationFrame(follow);
    const board = touched && touched.isConnected ? touched.closest("[data-artboard]") : null;
    const on = Boolean(board && !board.closest("[data-mausbot-away]"));
    pointer.toggleAttribute("data-on", on);
    frameOf(on ? board : null);
    if (!on) return;
    const frame = board.getBoundingClientRect();
    const spot = calm.matches ? frame : touched.getBoundingClientRect();
    const inside = (value, low, high) => Math.min(Math.max(value, low), high);
    put(inside(inside(spot.right, frame.left, frame.right), 4, innerWidth - pointer.offsetWidth - 4), inside(inside(spot.bottom, frame.top, frame.bottom), 4, innerHeight - pointer.offsetHeight - 4));
  }

  const reveal = () => {
    const board = touched && touched.isConnected && touched.closest("[data-artboard]");
    if (board) board.dispatchEvent(new CustomEvent("mausbot-reveal", { bubbles: true }));
  };
  const draw = ({ html, add = false, base = false, done = false, by }) => {
    const page = parse(html);
    const whole = done || base;
    dressPage(page, html, { add, whole });
    if (add) addTo(page, !whole);
    else lay(document.body, page.body, !whole);
    if (base) {
      touched = null;
      return;
    }
    show(by);
    // The canvas makes room for a new design in the frame after it arrives.
    requestAnimationFrame(() => requestAnimationFrame(reveal));
    if (done) leaving = setTimeout(hide, 1_200);
  };
  const visit = async (boards, by) => {
    for (const index of boards) {
      const board = boardsIn(document.body)[index];
      if (!board || board.closest("[data-mausbot-away]")) continue;
      touched = board;
      show(by);
      reveal();
      await new Promise((resolve) => { setTimeout(resolve, 900); });
    }
    hide();
  };

  window.addEventListener("message", ({ source, data }) => {
    if (source !== window.parent || !data || data.jsonrpc !== "2.0" || data.method !== "mausbot/draw" || !data.params) return;
    const { params } = data;
    const by = String(params.by || "").slice(0, 60);
    if (typeof params.html === "string") draw({ ...params, by });
    else if (Array.isArray(params.visit)) void visit(params.visit.filter(Number.isInteger).slice(0, 6), by);
  });
})();
