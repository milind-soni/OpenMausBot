// A small DevTools driver for the studio: one headless Chrome (chrome.mjs starts it), driven by short scripts.
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
export const PORT = Number(process.env.CDP_PORT ?? 9377);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
export { wait };
export async function connect({ fresh = false, index = 0, focus = true } = {}) {
  let targetId, contextId, browser;
  if (fresh) {
    // Its own browser context: own storage and own connection pool, so tabs can run side by side.
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
    browser = new WebSocket(webSocketDebuggerUrl); await new Promise((ok, no) => { browser.onopen = ok; browser.onerror = no; });
    let k = 0; const waiting = new Map(); browser.onmessage = (e) => { const m = JSON.parse(e.data); const c = waiting.get(m.id); if (c) { waiting.delete(m.id); if (m.error) c.no(new Error(m.error.message)); else c.ok(m.result); } };
    browser.call = (method, params = {}) => new Promise((ok, no) => { const id = ++k; waiting.set(id, { ok, no }); browser.send(JSON.stringify({ id, method, params })); });
    contextId = (await browser.call("Target.createBrowserContext", { disposeOnDetach: true })).browserContextId;
    targetId = (await browser.call("Target.createTarget", { url: "about:blank", browserContextId: contextId, width: 1440, height: 900 })).targetId;
  } else {
    const targets = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).filter((t) => t.type === "page");
    targetId = targets[index].id;
  }
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/devtools/page/${targetId}`);
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  let n = 0; const calls = new Map(); const listeners = new Set();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id) { const c = calls.get(m.id); calls.delete(m.id); if (m.error) c.no(new Error(m.error.message)); else c.ok(m.result); } else for (const l of listeners) l(m); };
  const send = (method, params = {}, ms = 15000) => new Promise((ok, no) => { const id = ++n; const t = setTimeout(() => { calls.delete(id); no(new Error(`${method} timed out after ${ms}ms`)); }, ms); calls.set(id, { ok: (v) => { clearTimeout(t); ok(v); }, no: (e) => { clearTimeout(t); no(e); } }); ws.send(JSON.stringify({ id, method, params })); });
  if (focus) { await send("Page.bringToFront").catch(() => {}); await send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {}); }
  const evaluate = async (expression) => { const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text); return r.result.value; };
  const page = {
    send, evaluate, wait, on: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
    close: () => ws.close(), closeTab: async () => { ws.close(); if (browser) { await browser.call("Target.disposeBrowserContext", { browserContextId: contextId }).catch(() => {}); browser.close(); } },
    async size(width = 1440, height = 900, { scale = 2, mobile = false } = {}) { await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile }); },
    async scheme(value) { await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] }); },
    async goto(url, { until = "#root > *", timeout = 60000 } = {}) {
      await send("Page.enable"); await send("Page.navigate", { url }, 45000); await page.until(`document.readyState==="complete" && document.querySelector(${JSON.stringify(until)})`, timeout); await page.settle();
    },
    async until(cond, timeout = 20000) { const end = Date.now() + timeout; for (;;) { let v = false; try { v = await evaluate(`Boolean(${cond})`); } catch {} if (v) return; if (Date.now() > end) throw new Error(`never held: ${cond}`); await wait(120); } },
    async settle(ms = 250) { await evaluate("Promise.race([document.fonts.ready.then(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))), new Promise(r=>setTimeout(r,600))]).then(()=>1)"); await wait(ms); },
    // locate: css selector, or text=..., name=... (aria-label or text of a control)
    async box(sel) {
      return evaluate(`(() => {
        const s = ${JSON.stringify(sel)};
        const vis = (e) => { const r = e.getBoundingClientRect(); const cs = getComputedStyle(e); return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none"; };
        const acc = (e) => (e.getAttribute("aria-label") || e.getAttribute("title") || e.innerText || "").trim().replace(/\\s+/g, " ");
        let list;
        if (s.startsWith("name=")) { const n = s.slice(5); const all = [...document.querySelectorAll("button,a,[role=button],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox],[role=tab],[role=option],[role=switch],[role=radio],[role=checkbox],input,textarea,select,summary,label,[contenteditable=true],[tabindex]")].filter(vis); list = all.filter((e) => acc(e) === n); if (!list.length) list = all.filter((e) => acc(e).startsWith(n)); if (!list.length) list = all.filter((e) => acc(e).includes(n)); }
        else if (s.startsWith("text=")) { const n = s.slice(5); const w = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT); list = []; while (w.nextNode()) { const e = w.currentNode; if (vis(e) && (e.innerText || "").trim() === n) list.push(e); } if (!list.length) { const w2 = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT); while (w2.nextNode()) { const e = w2.currentNode; if (vis(e) && (e.innerText || "").includes(n)) list.push(e); } } list = list.slice(-1); }
        else list = [...document.querySelectorAll(s)].filter(vis);
        const e = list[0]; if (!e) return null;
        e.scrollIntoView({ block: "nearest", inline: "nearest" });
        const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, count: list.length };
      })()`);
    },
    async move(x, y) { await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }); },
    async hover(sel) { const b = await page.box(sel); if (!b) throw new Error(`no ${sel}`); await page.move(b.x + b.width / 2, b.y + b.height / 2); return b; },
    async click(sel, { button = "left", count = 1 } = {}) {
      const b = typeof sel === "string" ? await page.box(sel) : { ...sel, width: 0, height: 0 }; if (!b) throw new Error(`no ${sel}`);
      const x = b.x + b.width / 2, y = b.y + b.height / 2;
      await page.move(x, y); await wait(30);
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: count });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: count }); await wait(150); return b;
    },
    async type(text, { delay = 0 } = {}) { if (!delay) return send("Input.insertText", { text }); for (const c of text) { await send("Input.insertText", { text: c }); await wait(delay); } },
    async key(key, mods = 0) {
      const map = { Enter: [13, "\r"], Escape: [27], Tab: [9], ArrowDown: [40], ArrowUp: [38], ArrowLeft: [37], ArrowRight: [39], Backspace: [8] };
      const [code, text] = map[key] ?? [key.toUpperCase().charCodeAt(0), mods ? undefined : key];
      const base = { key, code: map[key] ? key : `Key${key.toUpperCase()}`, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, modifiers: mods };
      await send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...base, ...(text ? { text } : {}) }); await send("Input.dispatchKeyEvent", { type: "keyUp", ...base }); await wait(80);
    },
    async shot(file, { clip, sel, pad = 0 } = {}) {
      if (sel) { const b = await page.box(sel); if (!b) throw new Error(`no ${sel}`); clip = { x: Math.max(0, b.x - pad), y: Math.max(0, b.y - pad), width: b.width + pad * 2, height: b.height + pad * 2 }; }
      const { data } = await send("Page.captureScreenshot", { format: "png", ...(clip ? { clip: { ...clip, scale: 1 } } : {}) }, 45000);
      mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, Buffer.from(data, "base64")); return file;
    },
    // Everything a person could press, for exploring.
    async controls(root = "body") { return evaluate(`(() => { const out = []; for (const e of document.querySelector(${JSON.stringify(root)}).querySelectorAll("button,a[href],[role=button],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox],[role=tab],[role=option],[role=switch],[role=radio],input,textarea,select,summary,[contenteditable=true]")) { const r = e.getBoundingClientRect(); if (!r.width || !r.height) continue; const cs = getComputedStyle(e); if (cs.visibility === "hidden") continue; out.push(((e.getAttribute("role") || e.tagName.toLowerCase()) + ": " + (e.getAttribute("aria-label") || e.getAttribute("placeholder") || e.innerText || e.getAttribute("title") || "").trim().replace(/\\s+/g, " ").slice(0, 110)) + " @" + Math.round(r.x) + "," + Math.round(r.y)); } return out; })()`); },
    async text(root = "body") { return evaluate(`document.querySelector(${JSON.stringify(root)})?.innerText`); },
  };
  return page;
}
