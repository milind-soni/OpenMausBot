// Key to next frame while typing in an open chat. Args: BOTS MESSAGES ROUNDS DIST...
import { fixture, open, launchChrome, CHROME, sleep, log, quiet } from "./lib.ts";
import { existsSync, statSync, createReadStream } from "node:fs"; import { createServer, request } from "node:http"; import { join, extname } from "node:path"; import { loadavg } from "node:os";
const [bots, messages, rounds] = process.argv.slice(2, 5).map(Number); const dists = process.argv.slice(5);
const fx = await fixture({ bots: bots!, rooms: 2, threads: bots! * 2, messages: messages! }, { dist: dists[0]!, parts: 6 });
const T: any = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".json": "application/json" };
const serve = async (dir: string) => { const s = createServer((q, r) => { const p = q.url!.split("?")[0]!; if (p.startsWith("/api") || p.startsWith("/.well")) { const f = request(fx.url + q.url, { method: q.method, headers: { ...q.headers } }, (a) => { r.writeHead(a.statusCode!, a.headers); a.pipe(r); }); f.on("error", () => r.destroy()); q.pipe(f); return; } let f = join(dir, p); if (!existsSync(f) || !statSync(f).isFile()) f = join(dir, "index.html"); r.writeHead(200, { "content-type": T[extname(f)] ?? "application/octet-stream" }); createReadStream(f).pipe(r); }); await new Promise<void>((r) => s.listen(0, "127.0.0.1", r)); return `http://127.0.0.1:${(s.address() as any).port}`; };

const urls = await Promise.all(dists.map(serve)); const chrome = await launchChrome(CHROME); const all: Record<string, number[]> = {}; const st: Record<string, number[]> = {};
try {
  for (let r = 0; r < rounds!; r++) for (const k of r % 2 ? [1, 0] : [0, 1]) {
    const { page } = await open(chrome, { ...fx, url: urls[k]! } as any); await quiet(page);
    await page.evaluate(`(window.__st.dispatch({type:"select",id:"${fx.seeded.bigBotId}"}), 0)`); await sleep(1500);
    await page.evaluate(`(() => { window.__k = []; document.addEventListener("keydown", () => { const t = performance.now(); requestAnimationFrame(() => { const c = new MessageChannel(); c.port1.onmessage = () => window.__k.push(performance.now() - t); c.port2.postMessage(0); }); }, true); document.querySelector('[role=textbox], textarea, [contenteditable=true]')?.focus(); })()`);
    for (const cpu of [1, 4, 6]) {
      await page.send("Emulation.setCPUThrottlingRate", { rate: cpu }); await sleep(300); await page.evaluate("window.__k.length = 0"); const a = await page.metrics();
      for (let n = 0; n < 30; n++) { const c = "abcdefghij"[n % 10]!; await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: c, text: c, code: "Key" + c.toUpperCase() }); await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: c, code: "Key" + c.toUpperCase() }); await sleep(60 + (n * 7) % 16); }
      await sleep(300); const b = await page.metrics(); const key = `${dists[k]!.split("/").pop()} cpu ${cpu}x`;
      (all[key] ??= []).push(...await page.evaluate<number[]>("window.__k")); (st[key] ??= []).push((b.RecalcStyleDuration! - a.RecalcStyleDuration!) * 1000);
    }
    await page.close();
  }
  const q = (a: number[], p: number) => [...a].sort((x, y) => x - y)[Math.floor(a.length * p)]!.toFixed(1);
  for (const k of Object.keys(all).sort((a, b) => a.slice(-2).localeCompare(b.slice(-2)))) log(`TYPE messages ${messages} bots ${bots} ${k}: keys ${all[k]!.length} median ${q(all[k]!, .5)} p95 ${q(all[k]!, .95)} ms; style per key ${(st[k]!.reduce((x, y) => x + y, 0) / all[k]!.length).toFixed(2)} ms; load ${loadavg()[0]!.toFixed(1)}`);
} finally { await chrome.close(); await fx.close(); }
process.exit(0);
