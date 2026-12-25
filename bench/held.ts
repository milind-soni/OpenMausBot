// The header while the person scrolls up without the view ceasing to follow, during a reply. Args: CADENCE DIST
import { fixture, open, launchChrome, CHROME, sleep, send, quiet } from "./lib.ts";
const [cadence, dist] = process.argv.slice(2) as [string, string], name = dist.split("/").pop()!;
const fx = await fixture({ bots: 5, rooms: 2, threads: 10, messages: 200 }, { dist, parts: 14, cadence }); const chrome = await launchChrome(CHROME);
try {
  const { page } = await open(chrome, fx, { width: 1440, height: 900 }); await quiet(page); await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await page.evaluate(`(window.__st.dispatch({type:"select",id:"${fx.seeded.bigBotId}"}), 0)`); await sleep(1800);
  const S = `document.querySelector('[data-look="chat"] .glass-scroller')`;
  await page.evaluate(`(() => { window.__s = []; const f = () => { const e = ${S}, h = document.querySelector('[data-look="chat-header"]'); if (e && h) window.__s.push([Math.round(e.scrollHeight - e.scrollTop - e.clientHeight), h.classList.contains("opacity-0") ? 1 : 0]); requestAnimationFrame(f); }; f(); return 0; })()`);
  const box = await page.evaluate<any>(`(() => { const b = ${S}.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + 420, top: b.top }; })()`);
  const mouse = (type: string, x: number, y: number, extra = {}) => page.send("Input.dispatchMouseEvent", { type, x, y, ...extra });
  const shiftSpace = async () => { await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", windowsVirtualKeyCode: 32, modifiers: 8, text: " " }); await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32 }); };
  const busy = () => page.evaluate<boolean>(`Boolean(window.__st.getState().bots.find((b) => b.id === '${fx.seeded.bigBotId}').busy)`);
  const phase = async (label: string, run: () => Promise<unknown>, ms: number) => {
    await page.evaluate("(window.__s.length = 0, 0)"); await run(); await sleep(ms); const still = await busy();
    const s = await page.evaluate<[number, number][]>("window.__s"); let flips = 0; s.forEach((v, i) => { if (i && v[1] !== s[i - 1]![1]) flips += 1; });
    const far = s.filter((v) => v[0] > 150);
    console.log(`${cadence} ${name.padEnd(10)} ${label.padEnd(24)} busy ${still} frames ${s.length} far-from-end ${far.length} of-those-faded ${far.filter((v) => v[1]).length} at-end-faded ${s.filter((v) => v[0] < 8 && v[1]).length} flips ${flips} last ${s.at(-1)}`);
  };
  const toEnd = async () => { await page.evaluate(`(() => { const e = ${S}; e.scrollTop = e.scrollHeight; })()`); await sleep(500); };
  await mouse("mouseMoved", box.x, box.y); await toEnd();
  await send(fx, fx.seeded.bigBotId); for (let i = 0; i < 60 && !await busy(); i++) await sleep(50); await sleep(1200);
  await phase("untouched", async () => {}, 2500);
  await page.evaluate(`(() => { const t = document.querySelector('[data-look="chat"] textarea, [data-look="chat"] [contenteditable]'); t.focus(); return 0; })()`);
  await phase("Shift+Space in composer", shiftSpace, 2000);
  await page.evaluate(`(() => { const e = ${S}; e.tabIndex = -1; e.focus({ preventScroll: true }); return 0; })()`);
  await phase("Shift+Space", shiftSpace, 2500); await toEnd();
  await phase("selection dragged up", async () => {
    await mouse("mousePressed", box.x - 150, box.y, { button: "left", buttons: 1, clickCount: 1 });
    for (let i = 0; i < 25; i++) { await mouse("mouseMoved", box.x - 150 - i % 2, Math.max(box.top - 25, box.y - i * 60), { button: "left", buttons: 1 }); await sleep(80); }
    await mouse("mouseReleased", box.x - 150, box.top - 25, { button: "left", clickCount: 1 });
  }, 500);
  await page.close();
} finally { await chrome.close(); await fx.close(); }
process.exit(0);
