// COUNTS ONLY (no lock needed): elements restyled during one reply, chat switches, typing, scrolling; builds in turn on one server each load. Args: BOTS ROOMS THREADS CPU ROUNDS DIST...
import { fixture, open, measure, launchChrome, CHROME, sleep, log, send, quiet, trace } from "./lib.ts";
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
    const row: any = { build: name, bots };
    await page.evaluate(`(() => { window.__flips = 0; new MutationObserver((l) => { window.__flips += l.length; }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["data-chathead-faded"] }); })()`);
    const step = async (label: string, run: () => Promise<unknown>) => { const ev = await trace(page, async () => { await run(); await sleep(500); }); const u = ev.filter((e) => e.name === "UpdateLayoutTree" && e.ph === "X").map((e) => e.args?.elementCount ?? 0).sort((x, y) => y - x); row[label] = { elements: u.reduce((x, y) => x + y, 0), over2000: u.filter((n) => n > 2000).length, max: u[0] ?? 0 }; };
    const click = (id: string) => page.evaluate(`document.querySelector('[data-sidebar-bot-row="${id}"]')?.click()`);
    await step("stream", async () => { await send(fx, fx.seeded.bigBotId); await sleep(6500); }); row.flips = await page.evaluate("window.__flips");
    await step("switch2", async () => { await click(fx.seeded.botIds[0]!); await sleep(700); await click(fx.seeded.bigBotId); await sleep(1000); });
    await step("type20", async () => { await page.evaluate(`document.querySelector('[role=textbox], textarea, [contenteditable=true]')?.focus()`); for (const c of "typing twenty letters") { await page.send("Input.insertText", { text: c }); await sleep(30); } });
    await step("scroll120", async () => { for (let i = 0; i < 120; i++) { await page.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 800, y: 350, deltaX: 0, deltaY: -500 }); await sleep(12); } });
    row.dom = await page.evaluate("document.getElementsByTagName('*').length"); log(JSON.stringify(row)); await page.close(); await sleep(800);
  }
} finally { await chrome.close(); await fx.close(); }
process.exit(0);
