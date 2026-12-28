// Takes the pictures of the terminal: node terminal.mjs [NAME…]  → docs/screenshots/site/NAME-{light,dark}.webp and content/shots.json
// The studio must be running (restart.sh), and vhs installed: https://github.com/charmbracelet/vhs. STUDIO=name uses that studio.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { handle, SCRATCH } from './open.mjs';
import { record, save } from './shots.mjs';

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const THEMES = { light: 'Builtin Light', dark: 'Builtin Dark' };

/** `run` is the command, `until` a text that says the picture is ready, `keys` what vhs presses after that. */
const TERMINALS = {
  'terminal-chat': { width: 752, height: 476, run: 'openmausbot chat Scout', until: 'booking email', keys: ['Type "Yes please. Ask if we can start at 9."'] },
};

function take(name, { width, height, run, until, keys = [] }, look) {
  const { url, timeZone, dataDir } = handle();
  mkdirSync(`${dataDir}/terminal`, { recursive: true });
  writeFileSync(`${SCRATCH}${name}.tape`, [
    'Output frames/', 'Set Shell bash', 'Set FontFamily "Menlo"', 'Set FontSize 26', 'Set LineHeight 1.0', 'Set Padding 0', 'Set TypingSpeed 0ms',
    `Set Width ${width * 2}`, `Set Height ${height * 2}`, `Set Theme "${THEMES[look]}"`,
    ...Object.entries({ HOME: `${dataDir}/terminal`, OPENMAUSBOT_URL: url, TZ: timeZone, LANG: 'en_GB.UTF-8' }).map(([key, value]) => `Env ${key} "${value}"`),
    'Hide', `Type \`openmausbot() { node ${at('../../../../server/openmausbot.ts')} "$@"; }; clear; ${run}\``, 'Enter', `Wait+Screen@60s /${until}/`, 'Show',
    ...keys, 'Sleep 500ms', `Screenshot ${name}-${look}.png`,
  ].join('\n'));
  execFileSync('vhs', ['-q', `${name}.tape`], { cwd: SCRATCH, stdio: ['ignore', 'ignore', 'inherit'] });
  save(`${SCRATCH}${name}-${look}.png`, at(`../../../../docs/screenshots/site/${name}-${look}.webp`));
}

const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(TERMINALS);
for (const name of names) {
  for (const look of ['light', 'dark']) take(name, TERMINALS[name], look);
  record({ [name]: { w: TERMINALS[name].width, h: TERMINALS[name].height, kind: 'window' } });
  console.log(`ok ${name}`);
}
await import('../sync-assets.mjs');
