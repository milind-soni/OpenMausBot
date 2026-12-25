// WebKit: key to next frame, wrong header fades in one reply, and the faded look. Args: ROUNDS DIST...
import { fixture, storage, sleep, log, send } from "./lib.ts"; import { createRequire } from "node:module"; import { loadavg } from "node:os";
const { webkit } = createRequire("/home/user/wk/")("playwright-core"); const rounds = Number(process.argv[2]), dists = process.argv.slice(3); const keys: Record<string, number[]> = {};
const fx = []; for (const d of dists) fx.push(await fixture({ bots: 50, rooms: 10, threads: 100, messages: 200 }, { dist: d, parts: 6 }));
const b = await webkit.launch(); log("WebKit " + b.version());
const STORE = `(() => { const root = document.getElementById("root"); const key = Object.keys(root).find((k) => k.startsWith("__reactContainer$")); const st = [root[key]]; while (st.length) { const f = st.pop(); if (!f) continue; const v = f.memoizedProps && f.memoizedProps.value; if (v && typeof v === "object" && v.getState && v.subscribe && v.dispatch) { window.__st = v; return true; } st.push(f.sibling, f.child); } return false; })()`;
for (let r = 0; r < rounds; r++) for (const k of r % 2 ? [1, 0] : [0, 1]) {
  const name = dists[k]!.split("/").pop()!, f = fx[k]!; const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
  await page.addInitScript((s: any) => { for (const [a, v] of Object.entries(s)) localStorage.setItem(a, v as string); }, storage(false));
  await page.goto(f.url); await page.waitForSelector("[data-sidebar-bot-row]"); await sleep(2000); await page.evaluate(STORE);
  await page.evaluate(`(window.__st.dispatch({type:"select",id:"${f.seeded.bigBotId}"}), 0)`); await sleep(2000);
  await page.evaluate(`(() => { window.__k = []; document.addEventListener("keydown", () => { const t = performance.now(); requestAnimationFrame(() => { const c = new MessageChannel(); c.port1.onmessage = () => window.__k.push(performance.now() - t); c.port2.postMessage(0); }); }, true); document.querySelector('[role=textbox], textarea, [contenteditable=true]').focus(); })()`);
  for (let n = 0; n < 40; n++) { await page.keyboard.press("abcdefghij"[n % 10]!); await sleep(60 + (n * 7) % 16); }
  await sleep(300); (keys[name] ??= []).push(...await page.evaluate("window.__k") as number[]);
  if (r === 0) {
    const look = () => page.evaluate(`(() => { const s = document.querySelector('[data-look="chat"] .glass-scroller'); return { rows: document.querySelectorAll("[data-mid]").length, header: getComputedStyle(document.querySelector('[data-look="chat-header"]')).opacity, mask: getComputedStyle(s).maskImage || getComputedStyle(s).webkitMaskImage }; })()`);
    const at = await look(); await page.mouse.move(800, 450); await page.mouse.wheel(0, -900); await sleep(1200); const up = await look();
    await page.mouse.wheel(0, 9000); await sleep(1200); const back = await look(); log(JSON.stringify({ name, at, up, back }));
    await page.evaluate(`(() => { window.__f = 0; new MutationObserver((l) => l.forEach((m) => { if (m.target.hasAttribute("data-chathead-faded")) window.__f++; })).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["data-chathead-faded"] }); })()`);
    await send(f, f.seeded.bigBotId); await sleep(7500); log(`${name}: wrong fades in one reply ${await page.evaluate("window.__f")}`);
  }
  await page.close();
}
for (const [n, a] of Object.entries(keys)) { a.sort((x, y) => x - y); log(`${n}: keys ${a.length} median ${a[a.length >> 1]!.toFixed(1)} p95 ${a[Math.floor(a.length * .95)]!.toFixed(1)} ms, load ${loadavg()[0]!.toFixed(1)}`); }
await b.close(); for (const f of fx) await f.close(); process.exit(0);
