// Opens the studio in a tab of its own: the skin, size and clock a picture needs.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { connect } from './cdp.mjs';

/** STUDIO=name keeps a second studio, with its own data and handle, apart from the first. */
export const SCRATCH = fileURLToPath(new URL(`../../../../.omb-scratch/studio${process.env.STUDIO ? `-${process.env.STUDIO}` : ''}/`, import.meta.url));
export const handle = () => JSON.parse(readFileSync(`${SCRATCH}handle.json`, 'utf8'));

/** `dark`, `width`, `height`, `scale`, `query` (?…), `storage` (extra localStorage), `advanced`, `url` (another page of the same site), `init` (code that runs in the page before its own). */
export async function open({ dark = false, width = 1440, height = 900, scale = 2, query = '', storage = {}, advanced = false, url, init, ready = 'document.querySelector("textarea")' } = {}) {
  const studio = handle();
  const page = await connect({ fresh: true });
  await page.size(width, height, { scale });
  await page.scheme(dark ? 'dark' : 'light');
  await page.send('Emulation.setTimezoneOverride', { timezoneId: studio.timeZone });
  await page.send('Emulation.setLocaleOverride', { locale: 'en-GB' });
  const saved = { 'omb-skin': dark ? 'midnight' : 'daylight', 'omb-advanced-mode': advanced ? '1' : '0', ...storage };
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `try{for(const [k,v] of Object.entries(${JSON.stringify(saved)}))localStorage.setItem(k,v)}catch{}` });
  if (init) await page.send('Page.addScriptToEvaluateOnNewDocument', { source: init });
  const at = url ? new URL(url, studio.page).href : `${studio.page}${query}`;
  await page.goto(at);
  await page.until(ready, 25_000);
  await page.settle(700);
  return page;
}

/** Plays steps: a selector clicks, `hover=`, `type=`, `key=`, `mod=k` (⌘K), `wait=ms`, `js=…`. */
export async function play(page, steps) {
  for (const step of steps) {
    const [, verb, value] = /^(hover|type|key|mod|wait|js|until)=([\s\S]*)$/.exec(step) ?? [];
    if (verb === 'hover') await page.hover(value);
    else if (verb === 'type') await page.type(value);
    else if (verb === 'key') await page.key(value);
    else if (verb === 'mod') await page.key(value.replace(/^shift\+/, ''), value.startsWith('shift+') ? 12 : 4);
    else if (verb === 'wait') await page.wait(Number(value));
    else if (verb === 'until') await page.until(value);
    else if (verb === 'js') { const out = await page.evaluate(value); if (out !== undefined) console.log(out); }
    else await page.click(step);
    await page.settle(220);
  }
}
