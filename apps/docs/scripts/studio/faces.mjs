// Draws the maus in every bot colour, as the app does: docs/screenshots/site/faces/COLOUR.webp, COLOUR-s.webp for small
// places, and COLOUR-bare.webp without its face, for the row that draws moving ones (components/flock.tsx).
// MausBot's own steel face is the app's picture. app/og/faces gets each once more as a PNG, for the share pictures.
// Chrome must be running, and a studio started with DEV=1.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { open, SCRATCH } from './open.mjs';

const repo = (path) => fileURLToPath(new URL(`../../../../${path}`, import.meta.url));
const OUT = repo('docs/screenshots/site/faces/'), PNG = `${SCRATCH}png/faces.png`, RAW = `${SCRATCH}png/face.pam`;
const COLOURS = ['green', 'blue', 'red', 'orange', 'purple', 'cyan', 'pink', 'yellow', 'teal', 'coral'];
const SIZES = [['', 192], ['-s', 48]], SCALE = 2;
const encode = (from, to, ...more) => execFileSync('cwebp', ['-quiet', '-q', '90', '-alpha_q', '100', '-m', '6', '-sharp_yuv', '-metadata', 'none', ...more, from, '-o', to]);

/** Fills the face with the colours around it: every pixel of it becomes the mean of its neighbours until it is smooth. */
function wipe(file) {
  const raw = readFileSync(file), start = raw.indexOf('ENDHDR\n') + 7, head = raw.toString('latin1', 0, start);
  const size = Number(/WIDTH (\d+)/.exec(head)[1]), px = raw.subarray(start);
  const [left, right, top, bottom] = [0.225, 0.505, 0.36, 0.62].map((part) => Math.round(part * size));
  const face = new Float32Array(px);
  for (let y = top; y < bottom; y += 1) for (let x = left; x < right; x += 1) {
    const across = (x - left) / (right - left), down = (y - top) / (bottom - top);
    for (let c = 0; c < 3; c += 1) {
      const at = (px_, py) => px[(py * size + px_) * 4 + c];
      face[(y * size + x) * 4 + c] = ((at(left - 1, y) * (1 - across) + at(right, y) * across) + (at(x, top - 1) * (1 - down) + at(x, bottom) * down)) / 2;
    }
  }
  for (let turn = 0; turn < 900; turn += 1) for (let y = top; y < bottom; y += 1) for (let x = left; x < right; x += 1) for (let c = 0; c < 3; c += 1) {
    const i = (y * size + x) * 4 + c;
    face[i] = (face[i - 4] + face[i + 4] + face[i - size * 4] + face[i + size * 4]) / 4;
  }
  for (let i = 0; i < px.length; i += 1) px[i] = Math.round(face[i]);
  writeFileSync(file, raw);
}

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
const page = await open({ width: COLOURS.length * 192, height: 240, scale: SCALE });
try {
  await page.evaluate(`(async () => {
    const [{ mountAvatar }, { engineBody }, { MAUS_COLORS }, { vivid }] = await Promise.all(['/packages/phone-protocol/src/open-bot-avatar/dom/index.ts', '/packages/phone-protocol/src/object-bodies.ts', '/src/lib/mascot.ts', '/src/components/CarvedAvatar.tsx'].map((path) => import(path)));
    document.documentElement.style.background = 'none';
    document.body.style.cssText = 'margin:0;background:none;overflow:hidden';
    document.body.innerHTML = ${JSON.stringify(SIZES)}.map(([, size]) => '<div style="display:flex">' + ${JSON.stringify(COLOURS)}.map((name) => '<div data-face="' + name + '" style="width:' + size + 'px;height:' + size + 'px"></div>').join('') + '</div>').join('');
    for (const el of document.querySelectorAll('[data-face]')) mountAvatar(el, { definition: engineBody('cursor'), color: vivid(MAUS_COLORS[el.dataset.face]), material: 'matte', still: true, label: '' });
  })()`);
  await page.wait(1500);
  await page.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
  await page.shot(PNG);
} finally { await page.closeTab(); }
COLOURS.forEach((colour, index) => {
  let top = 0;
  for (const [end, size] of SIZES) {
    encode(PNG, `${OUT}${colour}${end}.webp`, '-crop', ...[index * size, top, size, size].map((value) => String(value * SCALE)));
    top += size;
  }
  execFileSync('dwebp', ['-quiet', `${OUT}${colour}.webp`, '-pam', '-o', RAW]);
  wipe(RAW);
  encode(RAW, `${OUT}${colour}-bare.webp`);
});
copyFileSync(repo('src/assets/mausbot-steel/cursor-256.webp'), `${OUT}mausbot.webp`);
copyFileSync(repo('src/assets/mausbot-steel/cursor-88.webp'), `${OUT}mausbot-s.webp`);
for (const name of [...COLOURS, 'mausbot']) execFileSync('dwebp', ['-quiet', '-scale', '290', '290', `${OUT}${name}.webp`, '-o', repo(`apps/docs/app/og/faces/${name}.png`)]);
