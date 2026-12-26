// Records the docs' clips: node clips.mjs [NAME…]  → docs/screenshots/site/NAME-{light,dark}.{mp4,webp} and content/shots.json
// The studio and Chrome must be running (restart.sh, chrome.mjs), and ffmpeg installed. STUDIO=name uses that studio.
import { execFile } from 'node:child_process';
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CLIPS } from './pictures.mjs';
import { open, play, SCRATCH } from './open.mjs';
import { frame, record, save } from './shots.mjs';

const run = promisify(execFile);
const OUT = fileURLToPath(new URL('../../../../docs/screenshots/site/', import.meta.url));
const SCALE = 2;
const FPS = 30;

// Headless Chrome draws no pointer, so the clip draws one and moves it before each real press.
const POINTER = `(() => {
  const draw = () => {
    const at = document.createElement('div');
    at.id = 'studio-pointer';
    at.style.cssText = 'position:fixed;left:0;top:0;width:26px;height:26px;z-index:2147483647;pointer-events:none;opacity:0;transition:transform 620ms cubic-bezier(.3,.7,.2,1),opacity 260ms;will-change:transform';
    at.innerHTML = '<svg viewBox="0 0 26 26" width="26" height="26" style="display:block;transform-origin:5px 3px;transition:transform 110ms ease-out;filter:drop-shadow(0 1px 2px rgb(0 0 0/.35))"><path d="M5 3v17.2l4.6-4.1 2.9 6.5 3.2-1.4-2.9-6.4h6.3z" fill="#111" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>';
    document.documentElement.append(at);
  };
  document.readyState === 'loading' ? addEventListener('DOMContentLoaded', draw, { once: true }) : draw();
  window.__pointer = {
    to(x, y) { const at = document.getElementById('studio-pointer'); at.style.opacity = 1; at.style.transform = 'translate(' + (x - 5) + 'px,' + (y - 3) + 'px)'; },
    press(down) { document.querySelector('#studio-pointer svg').style.transform = down ? 'scale(.82)' : ''; },
    hide() { document.getElementById('studio-pointer').style.opacity = 0; },
  };
})()`;

/** A scene's steps, at a person's pace: `press=SEL` moves there and clicks, `point=SEL` only moves, `write=TEXT` types by hand, `rest=ms` waits, `away` hides the pointer. A step can also be a function; anything else is a step from open.mjs. */
async function act(page, steps) {
  const move = async (selector) => {
    const box = await page.box(selector);
    if (!box) throw new Error(`nothing matches ${selector}`);
    const x = box.x + Math.min(box.width / 2, 220), y = box.y + box.height / 2;
    await page.evaluate(`__pointer.to(${x}, ${y})`);
    await page.wait(640);
    await page.move(x, y);
    return { x, y };
  };
  for (const step of steps) {
    if (typeof step === 'function') { await step(page); continue; }
    const [, verb, value] = /^(press|point|write|rest)=([\s\S]*)$/.exec(step) ?? [];
    if (step === 'away') { await page.evaluate('__pointer.hide()'); await page.move(1, 1); }
    else if (verb === 'point') await move(value);
    else if (verb === 'press') {
      const { x, y } = await move(value);
      await page.wait(180);
      await page.evaluate('__pointer.press(true)');
      await page.wait(90);
      for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
      await page.evaluate('__pointer.press(false)');
      await page.wait(160);
    } else if (verb === 'write') {
      for (const [index, letter] of [...value].entries()) {
        await page.type(letter);
        await page.wait(letter === ' ' ? 62 : 30 + ((index * 17) % 26));
      }
    } else if (verb === 'rest') await page.wait(Number(value));
    else await play(page, [step]);
  }
}

async function film(name, clip, look) {
  const { width = 940, height = 620, setup = [], steps, crop = 'window', pad, inside, ...rest } = clip;
  const folder = `${SCRATCH}clips/${name}-${look}/`;
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  const page = await open({ dark: look === 'dark', width, height, scale: SCALE, ...rest });
  const frames = [];
  try {
    await page.evaluate(POINTER);
    await play(page, setup);
    await page.move(1, 1);
    await page.settle(500);
    const box = await frame(page, { crop, pad, inside, width, height });
    const stop = page.on(({ method, params }) => {
      if (method !== 'Page.screencastFrame') return;
      void page.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
      const file = `${String(frames.length).padStart(5, '0')}.jpg`;
      writeFileSync(folder + file, Buffer.from(params.data, 'base64'));
      frames.push({ file, at: params.metadata.timestamp });
    });
    await page.send('Page.startScreencast', { format: 'jpeg', quality: 96, everyNthFrame: 1 });
    const from = Date.now() / 1000;
    await act(page, steps);
    const to = Date.now() / 1000;
    await page.send('Page.stopScreencast');
    stop();
    const poster = `${SCRATCH}png/${name}-${look}.png`;
    await page.evaluate('__pointer.hide()');
    await page.settle(350);
    await page.shot(poster, { clip: box });
    save(poster, `${OUT}${name}-${look}.webp`);

    // A frame arrives only when something changed, so each is held until the next one.
    const kept = frames.filter((shot, index) => shot.at >= from || (frames[index + 1]?.at ?? to) > from);
    const list = kept.flatMap((shot, index) => [`file '${shot.file}'`, `duration ${Math.max(0.001, (kept[index + 1]?.at ?? to) - Math.max(shot.at, from)).toFixed(4)}`]);
    writeFileSync(`${folder}list.txt`, `${list.join('\n')}\nfile '${kept.at(-1).file}'\n`);
    const even = (value) => Math.floor((value * SCALE) / 2) * 2;
    const filter = `crop=${even(box.width)}:${even(box.height)}:${even(box.x)}:${even(box.y)},fps=${FPS},format=yuv420p`;
    const encoded = run('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', `${folder}list.txt`, '-vf', filter, '-an',
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '22', '-tune', 'animation', '-movflags', '+faststart', `${OUT}${name}-${look}.mp4`,
    ]);
    return { w: box.width, h: box.height, kind: crop === 'window' ? 'window' : 'piece', clip: true, seconds: Math.round((to - from) * 10) / 10, frames: kept.length, encoded };
  } finally { await page.closeTab(); }
}

mkdirSync(`${SCRATCH}png`, { recursive: true });
let failed = 0;
for (const name of process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(CLIPS)) {
  const clip = CLIPS[name];
  if (!clip) { console.log(`?? ${name}: not in pictures.mjs`); failed += 1; continue; }
  try {
    const looks = ['light', 'dark'];
    // A scene with a `before` holds one bot at one moment, so its two looks are filmed one after the other.
    const shots = [];
    if (clip.before) for (const look of looks) { await clip.before(); shots.push(await film(name, clip, look)); await clip.after?.(); }
    else shots.push(...await Promise.all(looks.map((look) => film(name, clip, look))));
    await Promise.all(shots.map((shot) => shot.encoded));
    const { frames, seconds, encoded: _encoded, ...entry } = shots[0];
    record({ [name]: entry });
    console.log(`ok ${name} ${entry.w}x${entry.h} ${seconds}s ${frames} frames ${['light', 'dark'].flatMap((look) => ['mp4', 'webp'].map((type) => `${look}.${type} ${Math.round(statSync(`${OUT}${name}-${look}.${type}`).size / 1024)}K`)).join(' ')}`);
  } catch (error) { failed += 1; console.log(`!! ${name}: ${error.message}`); }
}
await import('../sync-assets.mjs');
process.exitCode = failed ? 1 : 0;
