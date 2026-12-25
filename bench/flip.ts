import { fixture, open, launchChrome, CHROME, sleep, log, send, quiet } from "./lib.ts";
const fx = await fixture({ bots: 5, rooms: 2, threads: 10, messages: 200 }, { dist: process.argv[2]!, parts: 6 }); const chrome = await launchChrome(CHROME);
try {
  const { page } = await open(chrome, fx); await quiet(page);
  await page.evaluate(`(() => { const L = window.__log = []; const t0 = performance.now(); const at = (e, k) => L.push([Math.round(performance.now() - t0), k, Math.round(e.scrollTop * 10) / 10, e.scrollHeight, Math.round(e.scrollHeight - e.scrollTop - e.clientHeight), e.clientHeight]); let cur = null; document.addEventListener("scroll", (v) => { const e = v.target; if (e.matches && e.matches("main .glass-scroller")) { cur = e; at(e, "scroll"); } }, { passive: true, capture: true }); new MutationObserver((l) => l.forEach((m) => at(cur, m.target.hasAttribute("data-chathead-faded") ? "FADED" : "shown"))).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["data-chathead-faded"] }); })()`);
  await page.evaluate(`(window.__st.dispatch({type:"select",id:"${fx.seeded.bigBotId}"}), 0)`); await sleep(1500);
  const phase = async (name: string, run: () => Promise<unknown>) => { await page.evaluate("window.__log.length = 0"); await run(); const l = await page.evaluate<any[]>("window.__log"); const f = l.filter((x) => x[1] === "FADED"); const k = l.findIndex((x) => x[1] === "FADED"); const back = l.find((x, n) => n > k && x[1] === "shown"); log(`${name}: fades ${f.length}` + (f.length ? ` first ${JSON.stringify(l[k])} for ${back ? back[0] - l[k][0] : "?"} ms` : "")); };
  const l = await page.evaluate<any[]>("window.__log"); log(`open: fades ${l.filter((x) => x[1] === "FADED").length} ${JSON.stringify(l.slice(0, 5))}`);
  const say = async () => { await send(fx, fx.seeded.bigBotId); await sleep(7500); };
  await phase("reply1", say); await phase("reply2", say);
  const click = (id: string) => page.evaluate(`document.querySelector('[data-sidebar-bot-row="${id}"]')?.click()`);
  await phase("switch", async () => { for (let n = 0; n < 4; n++) { await click(fx.seeded.botIds[n % 3]!); await sleep(500); await click(fx.seeded.bigBotId); await sleep(900); } });
} finally { await chrome.close(); await fx.close(); }
process.exit(0);
