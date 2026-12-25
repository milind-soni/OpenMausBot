// One streamed reply in the open chat, builds in turn on one server each load. Args: BOTS ROOMS THREADS CPU ROUNDS DIST...
import { fixture, open, measure, launchChrome, CHROME, sleep, log, send, quiet } from "./lib.ts";
import { existsSync, statSync, createReadStream } from "node:fs"; import { createServer, request } from "node:http"; import { join, extname } from "node:path"; import { loadavg } from "node:os";
const [bots, rooms, threads, cpu, rounds] = process.argv.slice(2, 7).map(Number); const dists = process.argv.slice(7);
const T: any = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".json": "application/json" };
const fx = await fixture({ bots: bots!, rooms, threads: threads!, messages: Number(process.env.MESSAGES ?? 200) }, { dist: dists[0]!, parts: 6 });
const serve = async (dir: string) => { const s = createServer((q, r) => { const p = q.url!.split("?")[0]!; if (p.startsWith("/api") || p.startsWith("/.well")) { const f = request(fx.url + q.url, { method: q.method, headers: { ...q.headers } }, (a) => { r.writeHead(a.statusCode!, a.headers); a.pipe(r); }); f.on("error", () => r.destroy()); q.pipe(f); return; } let f = join(dir, p); if (!existsSync(f) || !statSync(f).isFile()) f = join(dir, "index.html"); r.writeHead(200, { "content-type": T[extname(f)] ?? "application/octet-stream" }); createReadStream(f).pipe(r); }); await new Promise<void>((r) => s.listen(0, "127.0.0.1", r)); return `http://127.0.0.1:${(s.address() as any).port}`; };
const urls = await Promise.all(dists.map(serve));
const chrome = await launchChrome(CHROME); const all: any = {};
try {
  for (let round = 0; round < rounds!; round++) for (const k of round % 2 ? dists.map((_, i) => dists.length - 1 - i) : dists.map((_, i) => i)) {
    // Each sample streams into its own small conversation of the same bot-made shape, so replies do not pile up.
    const name = dists[k]!.split("/").pop()!.replace(/^dist$/, "today");
    const { page } = await open(chrome, { ...fx, url: urls[k]! } as any); await quiet(page);
    await page.evaluate(`(window.__st.dispatch({type:"select",id:"${fx.seeded.bigBotId}"}), 0)`); await sleep(1500);
    if (cpu! > 1) await page.send("Emulation.setCPUThrottlingRate", { rate: cpu });
    await page.evaluate(`(() => { window.__flips = 0; new MutationObserver((l) => { window.__flips += l.length; }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["data-chathead-faded"] }); window.__fr = []; let last = performance.now(); const s = (t) => { window.__fr.push(t - last); last = t; requestAnimationFrame(s); }; requestAnimationFrame(s); })()`);
    const m = await measure(page, async () => { await page.evaluate("window.__fr.length = 0"); await send(fx, fx.seeded.bigBotId); await sleep(6500); });
    const x = await page.evaluate<any>(`(() => { const f = window.__fr.slice(1).sort((a, b) => a - b); return { flips: window.__flips, frames: f.length, p95: Math.round(f[Math.floor(f.length * .95)]), over50: f.filter((v) => v > 50).length }; })()`);
    const row = { build: name, main: m.mainMs, style: m.RecalcStyleDuration, script: m.ScriptDuration, commits: m.commits, longTasks: m.longTasks, longTaskMs: m.longTaskMs, ...x, dom: m.dom, load: +loadavg()[0]!.toFixed(1) };
    (all[name] ??= []).push(row); log(JSON.stringify(row)); await page.close(); await sleep(1500);
  }
  const med = (a: number[]) => a.sort((x, y) => x - y)[a.length >> 1];
  for (const [n, rows] of Object.entries<any[]>(all)) log(`MEDIAN bots ${bots} cpu ${cpu}x ${n}: ` + ["main", "style", "script", "commits", "longTasks", "longTaskMs", "flips", "frames", "p95", "over50"].map((k) => `${k} ${med(rows.map((r) => r[k]))}`).join(", "));
} finally { await chrome.close(); await fx.close(); }
process.exit(0);
