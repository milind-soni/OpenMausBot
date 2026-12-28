// Starts the studio's own Chrome, headless and with an empty profile: node chrome.mjs   (CHROME=/path/to/chrome to choose one)
// It reaches this computer and nothing else, so no picture can touch a real site or account.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PORT, wait } from './cdp.mjs';

const answers = () => fetch(`http://127.0.0.1:${PORT}/json/version`).then((reply) => reply.ok, () => false);
const known = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', 'C:/Program Files/Google/Chrome/Application/chrome.exe'];

if (await answers()) console.log(`already running on port ${PORT}`);
else {
  const chrome = process.env.CHROME ?? known.find(existsSync);
  if (!chrome) throw new Error('No Chrome found. Set CHROME to its path.');
  const profile = fileURLToPath(new URL(`../../../../.omb-scratch/studio-chrome-${PORT}/`, import.meta.url));
  rmSync(profile, { recursive: true, force: true });
  mkdirSync(profile, { recursive: true });
  const child = spawn(chrome, [
    '--headless=new', '--force-device-scale-factor=2', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', '--use-mock-keychain',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost',
    `--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`, 'about:blank',
  ], { detached: true, stdio: 'ignore' });
  child.unref();
  for (let tries = 0; !(await answers()); tries += 1) { if (tries > 60) throw new Error('Chrome did not start'); await wait(250); }
  console.log(`running on port ${PORT}, process ${child.pid}`);
}
