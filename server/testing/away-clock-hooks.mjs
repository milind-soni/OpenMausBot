// Loaded with --import by a Team Cloud fixture when OMB_TEST_AWAY_CLOCK=1: writing a number of milliseconds to
// <data dir>/away-clock-ms moves the clock the "when you are away" emails go by (server/host/team-away.ts) on by that
// much, and nothing else, and runs what fell due in the same step, so a fixture need not sit through the ten minutes.
// Who is told, of what and after how long do not change.
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join, sep } from 'node:path';

const home = process.env.HOME;
const dataDir = process.env.OMB_DATA_DIR;
if (!home || !dataDir || !dataDir.startsWith(home + sep) || process.env.OMB_TEST_AWAY_CLOCK !== '1') {
  throw new Error('The away clock requires an explicitly isolated fixture');
}
const marker = join(dataDir, 'away-clock-ms');
const timers = new Set();
let ahead = 0;
const now = () => Date.now() + ahead;
globalThis.ombAwayClock = {
  now,
  set(run, ms) { const timer = { run, at: now() + ms }; timers.add(timer); return timer; },
  clear(timer) { timers.delete(timer); },
};
setInterval(() => {
  try { ahead = Math.max(ahead, Number(readFileSync(marker, 'utf8')) || 0); } catch { /* not moved yet */ }
  for (const timer of [...timers].sort((a, b) => a.at - b.at)) if (timer.at <= now() && timers.delete(timer)) timer.run();
}, 20).unref();

const away = new URL('../host/team-away.ts', import.meta.url).href;
const seams = [
  ['const now = deps.now ?? Date.now,', 'const now = deps.now ?? globalThis.ombAwayClock.now,'],
  ['deps.setTimer ?? ((run, ms) => setTimeout(run, ms))', 'deps.setTimer ?? globalThis.ombAwayClock.set'],
  ['deps.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>))', 'deps.clearTimer ?? globalThis.ombAwayClock.clear'],
];
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (url !== away) return result;
    let source = String(result.source);
    for (const [from, to] of seams) {
      if (source.split(from).length !== 2) throw new Error(`Away clock seam changed: ${from}`);
      source = source.replace(from, to);
    }
    return { ...result, source };
  },
});
