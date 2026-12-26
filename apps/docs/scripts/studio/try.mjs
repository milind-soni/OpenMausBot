// Look around the studio: node try.mjs NAME STEP… → .omb-scratch/studio/try/NAME.png and what can be pressed there.
// Env: DARK=1 W H S(cale) Q(uery) ADV=1 TEXT=1|selector ALL=1 URL_ READY SEL(ector to crop to) PAD
import { open, play, SCRATCH } from './open.mjs';
const [name, ...steps] = process.argv.slice(2);
const e = process.env;
const page = await open({ dark: Boolean(e.DARK), width: Number(e.W ?? 1440), height: Number(e.H ?? 900), scale: Number(e.S ?? 1), query: e.Q ?? '', advanced: Boolean(e.ADV), url: e.URL_, ...(e.READY ? { ready: e.READY } : {}) });
const file = `${SCRATCH}try/${name}.png`;
try {
  const before = new Set((await page.controls()).map((line) => line.replace(/ @.*$/, '')));
  await play(page, steps);
  await page.settle(400);
  await page.shot(file, e.SEL ? { sel: e.SEL, pad: Number(e.PAD ?? 0) } : {});
  console.log(e.TEXT ? await page.text(e.TEXT === '1' ? 'body' : e.TEXT) : (await page.controls()).filter((line) => e.ALL || !before.has(line.replace(/ @.*$/, ''))).join('\n'));
} catch (error) { console.log(`!! ${name}: ${error.message}`); await page.shot(file).catch(() => {}); process.exitCode = 1; }
await page.closeTab();
