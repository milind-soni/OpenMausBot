// The same steps on two builds: header opacity, top mask and pixels after each. Args: MODE CPU DIST...
import { fixture, open, launchChrome, CHROME, sleep, log, send, quiet } from "./lib.ts"; import { createHash } from "node:crypto";
import { existsSync, statSync, createReadStream, writeFileSync, mkdirSync } from "node:fs"; import { createServer, request } from "node:http"; import { join, extname } from "node:path";
const mode = process.argv[2]!, cpu = Number(process.argv[3]), dists = process.argv.slice(4); const OUT = "/home/user/bench/look"; mkdirSync(OUT, { recursive: true });
const skin = process.env.SKIN ?? "midnight"; const seen: any[] = [];
await Promise.all(dists.map(async (dist, k) => {
  const fx = await fixture({ bots: 5, rooms: 2, threads: 10, messages: 200 }, { dist, parts: 6 }); const chrome = await launchChrome(CHROME);
  if (mode === "tabs") await fx.api("PUT", "/api/config", { features: { threadTabs: true } });
  try {
    const name = dist.split("/").pop()!; const rows: Record<string, unknown> = {}; seen[k] = rows;
    const phone = mode === "phone"; const { page } = await open(chrome, fx, { advanced: mode === "advanced", width: phone ? 390 : 1440, height: phone ? 844 : 900 }); await quiet(page); await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: skin === "daylight" ? "light" : "dark" }, { name: "prefers-reduced-motion", value: mode === "reduced" ? "reduce" : "no-preference" }] });
    await page.evaluate(`(localStorage.setItem("omb-skin", "${skin}"), document.documentElement.dataset.skin = "${skin}", 0)`);
    const room = mode === "room" ? await page.evaluate<string>("window.__st.getState().groups[0].id") : "";
    await page.evaluate(`(window.__st.dispatch({type:"select",id:"${room || fx.seeded.bigBotId}"}), 0)`); await sleep(1800);
    if (mode === "fork") { await page.evaluate(`(window.__st.dispatch({type:"forkMessage",kind:"bot",ownerId:"${fx.seeded.bigBotId}",threadId:"${fx.seeded.bigThreadId}",messageId:"${fx.seeded.bigLastMessageId}"}), 0)`); await sleep(2500); rows.panelOpen = await page.evaluate("Boolean(window.__st.getState().forkPanel)"); }
    if (cpu > 1) await page.send("Emulation.setCPUThrottlingRate", { rate: cpu });
    const read = async (label: string, shot = false) => {
      const v = await page.evaluate<any>(`(() => [...document.querySelectorAll('[data-look="chat"]')].map((m) => { const e = m.querySelector(".glass-scroller"), h = m.querySelector('[data-look="chat-header"]'), s = getComputedStyle(e); return { header: h ? getComputedStyle(h).opacity : null, mask: s.maskImage.slice(0, 70), marked: Boolean(m.querySelector("[data-chathead-faded]")), latest: e.scrollHeight - e.scrollTop - e.clientHeight < 8 }; }))()`);
      let px; if (shot) { await page.evaluate(`document.activeElement?.blur()`); await sleep(200); const { data } = await page.send("Page.captureScreenshot", { format: "png" }) as any; const b = Buffer.from(data, "base64"); px = createHash("sha256").update(b).digest("hex").slice(0, 12); writeFileSync(`${OUT}/${name}-${mode}-${skin}-${label.replace(/\W+/g, "-")}.png`, b); }
      rows[label] = { v, px };
    };
    const box = await page.evaluate<any>(`(() => { const b = document.querySelector('[data-look="chat"] .glass-scroller').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + 420, right: b.right, top: b.top, h: b.height }; })()`);
    const wheel = (dy: number) => page.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: box.x, y: box.y, deltaX: 0, deltaY: dy });
    const key = async (key: string, code: number, modifiers = 0) => { await page.send("Input.dispatchKeyEvent", { type: key === " " ? "keyDown" : "rawKeyDown", key, code: key === " " ? "Space" : key, windowsVirtualKeyCode: code, modifiers, ...(key === " " ? { text: " " } : {}) }); await page.send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode: code }); };
    const move = (x: number, y: number) => page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    const bottom = async () => { for (let i = 0; i < 12; i++) { await wheel(4000); await sleep(60); } await page.evaluate(`(() => { const e = document.querySelector('[data-look="chat"] .glass-scroller'); e.scrollTop = e.scrollHeight; })()`); await sleep(900); };
    await move(box.x, box.y); await bottom(); await read("latest", true);
    await wheel(-120); await sleep(900); await read("one notch up");
    await bottom(); await read("back at latest");
    for (let i = 0; i < 4; i++) { await wheel(-300); await sleep(60); } await sleep(1200); await read("scrolled up", true);
    await move(box.x, box.top + 25); await sleep(600); await read("cursor on header"); await move(box.x, box.y); await sleep(200); await wheel(-120); await sleep(800); await read("scroll again");
    await bottom();
    await page.evaluate(`(() => { const e = document.querySelector('[data-look="chat"] .glass-scroller'); e.tabIndex = -1; e.focus({ preventScroll: true }); })()`); await key("PageUp", 33); await sleep(1200); await read("PageUp"); await bottom();
    await page.evaluate(`(() => { const e = document.querySelector('[data-look="chat"] .glass-scroller'); e.tabIndex = -1; e.focus({ preventScroll: true }); })()`); await key(" ", 32, 8); await sleep(1200); await read("Shift+Space"); await page.evaluate(`document.querySelector('[data-look="chat"] .glass-scroller').removeAttribute("tabindex")`); await bottom();
    if (mode !== "room" && mode !== "phone") { await wheel(-600); await sleep(700); const click = (id: string) => page.evaluate(`document.querySelector('[data-sidebar-bot-row="${id}"]')?.click()`); await click(fx.seeded.botIds[0]!); await sleep(1200); await read("another chat"); await click(fx.seeded.bigBotId); await sleep(1500); await read("back where they were"); await bottom(); }
    if (mode !== "room") { const busy = () => page.evaluate<boolean>("Boolean(window.__st.getState().bots.find((b) => b.id === '" + fx.seeded.bigBotId + "').busy)");
      await send(fx, fx.seeded.bigBotId); for (let i = 0; i < 60 && !await busy(); i++) await sleep(50); await sleep(1500); await read("reply running, not touched"); const s0 = await busy();
      await wheel(-120); await sleep(cpu > 1 ? 1500 : 700); await read("reply running, one notch up"); (rows["reply running, one notch up"] as any).busy = s0;
      await page.evaluate(`[...document.querySelectorAll('[data-look="chat"] button')].find((b) => /latest/i.test(b.getAttribute("aria-label") ?? b.title ?? b.textContent))?.click()`); await sleep(900); const v = await page.evaluate(`getComputedStyle(document.querySelector('[data-look="chat-header"]')).opacity`); rows["reply running, latest pressed"] = { v }; await sleep(5000); await read("reply done"); }
    await page.close();
  } finally { await chrome.close(); await fx.close(); }
}));
{
  for (const label of Object.keys(seen[0])) { const [a, b] = seen.map((s) => JSON.stringify(s[label])); log(`${mode} ${skin} ${cpu}x | ${label} | ${a === b ? "SAME " + a : "DIFF\n    main " + a + "\n    fix  " + b}`); }
}
process.exit(0);
