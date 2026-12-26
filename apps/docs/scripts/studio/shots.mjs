// Takes the docs' pictures: node shots.mjs [NAME…]  → docs/screenshots/site/NAME-{light,dark}.webp and content/shots.json
// The studio and Chrome must be running (restart.sh, chrome.mjs). STUDIO=name uses that studio.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { open, play, SCRATCH } from './open.mjs';
import { PICTURES } from './pictures.mjs';

const OUT = fileURLToPath(new URL('../../../../docs/screenshots/site/', import.meta.url));
const LIST = fileURLToPath(new URL('../../content/shots.json', import.meta.url));
const BIG = 190_000;

/** Lossless keeps small type crisp; a picture too heavy for that is saved near it. */
export function save(png, webp) {
  execFileSync('cwebp', ['-quiet', '-lossless', '-z', '8', '-metadata', 'none', png, '-o', webp]);
  for (const quality of ['92', '84', '76']) {
    if (statSync(webp).size <= BIG) return;
    execFileSync('cwebp', ['-quiet', '-q', quality, '-m', '6', '-sharp_yuv', '-metadata', 'none', png, '-o', webp]);
  }
}

/** Merges entries into content/shots.json, which other runs may be writing too. */
export function record(entries) {
  const known = JSON.parse(readFileSync(LIST, 'utf8'));
  const next = { ...known, ...entries };
  writeFileSync(LIST, `${JSON.stringify(Object.fromEntries(Object.entries(next).sort(([a], [b]) => a.localeCompare(b))), null, 2)}\n`);
}

/** The part of the page to keep: `window`, a selector (or several, joined) with `pad`, or an exact rectangle. `inside` keeps the padding from leaving that element. */
export async function frame(page, { crop = 'window', pad = 20, inside, width, height }) {
  if (crop === 'window') return { x: 0, y: 0, width, height };
  if (typeof crop === 'object' && !Array.isArray(crop)) return crop;
  const boxes = [];
  for (const selector of [crop].flat()) {
    const box = await page.box(selector);
    if (!box) throw new Error(`nothing matches ${selector}`);
    boxes.push(box);
  }
  const [t, r, b, l] = Array.isArray(pad) ? pad : [pad, pad, pad, pad];
  const edge = (inside && (await page.box(inside))) || { x: 0, y: 0, width, height };
  const left = Math.max(edge.x, Math.min(...boxes.map((box) => box.x)) - l), top = Math.max(edge.y, Math.min(...boxes.map((box) => box.y)) - t);
  const right = Math.min(edge.x + edge.width, Math.max(...boxes.map((box) => box.x + box.width)) + r), bottom = Math.min(edge.y + edge.height, Math.max(...boxes.map((box) => box.y + box.height)) + b);
  return { x: Math.round(left), y: Math.round(top), width: Math.round(right - left), height: Math.round(bottom - top) };
}

async function take(name, picture, look) {
  const { width = 1120, height = 700, steps = [], crop = 'window', inside, marks, note, ...rest } = picture;
  const page = await open({ dark: look === 'dark', width, height, ...rest });
  try {
    await play(page, steps);
    await page.settle(450);
    await page.evaluate('document.activeElement?.matches?.("input,textarea,[contenteditable]") && !document.querySelector("[data-keep-focus]") ? (document.activeElement.style.caretColor = "transparent", undefined) : undefined');
    await page.move(...(picture.pointer ?? [width - 2, height - 2]));
    await page.settle(200);
    const clip = await frame(page, { crop, pad: picture.pad, inside, width, height });
    const file = picture.once ? name : `${name}-${look}`;
    await page.shot(`${SCRATCH}png/${file}.png`, { clip });
    save(`${SCRATCH}png/${file}.png`, `${OUT}${file}.webp`);
    const places = {};
    for (const [mark, where] of Object.entries(marks ?? {})) {
      const box = await frame(page, { width, height, pad: 0, ...where });
      const percent = (value, whole) => Math.round((value / whole) * 10_000) / 100;
      places[mark] = [percent(box.x - clip.x, clip.width), percent(box.y - clip.y, clip.height), percent(box.width, clip.width), percent(box.height, clip.height)];
    }
    return { w: clip.width, h: clip.height, kind: crop === 'window' ? 'window' : 'piece', ...(marks ? { marks: places } : {}), ...(await note?.(page)) };
  } finally { await page.closeTab(); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  mkdirSync(`${SCRATCH}png`, { recursive: true });
  const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(PICTURES);
  const queue = [...names];
  let failed = 0;
  const work = async () => {
    for (let name = queue.shift(); name; name = queue.shift()) {
      const picture = PICTURES[name];
      if (!picture) { console.log(`?? ${name}: not in pictures.mjs`); failed += 1; continue; }
      try {
        await picture.before?.();
        const [first] = await Promise.all((picture.once ? ['light'] : ['light', 'dark']).map((look) => take(name, picture, look)));
        record({ [name]: first });
        const files = picture.once ? [name] : [`${name}-light`, `${name}-dark`];
        console.log(`ok ${name} ${first.w}x${first.h} ${files.map((file) => `${Math.round(statSync(`${OUT}${file}.webp`).size / 1024)}K`).join(' ')}`);
      } catch (error) { failed += 1; console.log(`!! ${name}: ${error.message}`); }
      try { await picture.after?.(); } catch (error) { console.log(`!! after ${name}: ${error.message}`); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, queue.length) }, work));
  await import('../sync-assets.mjs');
  process.exitCode = failed ? 1 : 0;
}
