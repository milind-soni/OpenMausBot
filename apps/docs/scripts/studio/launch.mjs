// The docs studio: the real app on made-up data, with the fake AI, for the docs' pictures and recordings.
//   node apps/docs/scripts/studio/launch.mjs        prints a handle and stays until Ctrl-C
//   DEV=1 serves the page unbundled, for faces.mjs, which imports the app's own modules in it
// It never reads ~/.openmausbot, signs in to nothing and calls no AI.
import { spawn, execFileSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { verificationServerArgs, verificationServerEnvironment } from '../../../../scripts/control-omb.ts';
import { fixtureApi, mountPreview, parkUntilSignal } from '../../../../scripts/testing/preview-fixture.ts';
import { freePortBlock } from '../../../../server/testing/ports.ts';
import { serveApp } from './app.mjs';
import { SCRATCH } from './open.mjs';
import { OWNER, ROUTINES } from './story.mjs';
import { SCENES } from './script.mjs';

// Pictures show a working morning, whatever the clock here says: the studio lives in a city where it is now 9 or 10.
const CITIES = ['Europe/London', 'Europe/Paris', 'Europe/Athens', 'Europe/Istanbul', 'Asia/Dubai', 'Asia/Karachi', 'Asia/Dhaka', 'Asia/Bangkok', 'Asia/Singapore', 'Asia/Tokyo', 'Australia/Brisbane', 'Pacific/Noumea', 'Pacific/Auckland', 'Pacific/Honolulu', 'America/Anchorage', 'America/Los_Angeles', 'America/Denver', 'America/Chicago', 'America/New_York', 'America/Halifax', 'America/Sao_Paulo', 'Atlantic/Azores'];
const hourIn = (timeZone) => Number(new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hour12: false }).format(new Date()));
const TZ = CITIES.find((city) => hourIn(city) === 9) ?? CITIES.find((city) => hourIn(city) === 10) ?? 'Europe/London';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const HERE = fileURLToPath(new URL('./', import.meta.url));
const OUT = SCRATCH;
const note = (text) => process.stderr.write(`studio: ${text}\n`);
mkdirSync(OUT, { recursive: true });

async function readyBots() {
  const { createServer } = await import(pathToFileURL(createRequire(join(ROOT, 'package.json')).resolve('vite')).href);
  const vite = await createServer({ root: ROOT, server: { middlewareMode: true, hmr: false, ws: false }, appType: 'custom', logLevel: 'error', optimizeDeps: { noDiscovery: true, include: [] } });
  try { return (await vite.ssrLoadModule('/src/lib/ready-bots.ts')).READY_BOTS; } finally { await vite.close(); }
}

const dataDir = mkdtempSync('/tmp/openmausbot-docs-');
const fake = (name) => join(ROOT, 'server', 'testing', name);
mkdirSync(join(dataDir, 'tmp'), { recursive: true });
const scenes = Object.entries(SCENES);
writeFileSync(join(dataDir, 'stream.json'), JSON.stringify(Object.fromEntries(scenes.filter(([, scene]) => !scene.calls).map(([, scene]) => [scene.says, [{ say: scene.reply }]]))));
writeFileSync(join(dataDir, 'replies.json'), JSON.stringify(Object.fromEntries(scenes.map(([, scene]) => [scene.says, scene.reply]))));
writeFileSync(join(dataDir, 'tool-calls.json'), JSON.stringify(Object.fromEntries(scenes.map(([name, scene]) => [scene.says, (scene.calls ?? []).map(({ gate = name, ...call }) => (call.hold ? { ...call, release: join(dataDir, 'gates', gate) } : call))]))));
writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
  language: 'en', profile: { name: OWNER.name, email: OWNER.email },
  features: { promotions: false, suggestedReplies: false },
  instances: {
    claude: { driver: 'claudeAgent', displayName: 'Claude', config: { cli: fake('fake-claude-cli.ts') } },
    codex: { driver: 'codex', displayName: 'ChatGPT', config: { cli: fake('fake-codex-app-server.ts') } },
  },
}, null, 2));

const templates = Object.fromEntries((await readyBots()).map(({ id, name, title, description, soul, look }) => [id, { name, title, description, soul, look }]));
const port = await freePortBlock([0, 1]);
const env = {
  ...verificationServerEnvironment({
    PATH: process.env.PATH, LANG: 'en_GB.UTF-8', TZ,
    FAKE_CLAUDE_VERSION: '2.1.360', FAKE_CODEX_VERSION: 'codex-cli 0.163.0',
    FAKE_CLAUDE_MARKER_REPLIES: join(dataDir, 'replies.json'), FAKE_CLAUDE_MARKERS_LATEST: '1',
    FAKE_CLAUDE_TOOL_CALLS_FILE: join(dataDir, 'tool-calls.json'),
    FAKE_STREAM_SCRIPT: join(dataDir, 'stream.json'), FAKE_STREAM_CADENCE: '5:24',
  }, dataDir, port),
  OMB_SERVER_NAME: 'Studio Mac mini',
};
const seeded = JSON.parse(execFileSync(process.execPath, ['--experimental-strip-types', join(HERE, 'seed.mjs')], {
  cwd: ROOT, env: { ...env, STUDIO_TEMPLATES: JSON.stringify({ templates }) }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
}).trim().split('\n').at(-1));
note('story written');

const logPath = join(OUT, 'server.log');
const log = openSync(logPath, 'w', 0o600);
const server = spawn(process.execPath, verificationServerArgs(env), { cwd: ROOT, env, stdio: ['ignore', log, log] });
closeSync(log);
const url = `http://127.0.0.1:${port}`;
for (const end = Date.now() + 120_000; ;) {
  if (server.exitCode !== null || Date.now() > end) throw new Error(`the server did not start; see ${logPath}`);
  try { if ((await (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1000) })).json()).app === 'openmausbot') break; } catch { /* not listening yet */ }
  await new Promise((done) => setTimeout(done, 100));
}
const api = fixtureApi(url, { headers: { origin: url } });
await api('PATCH', `/api/bots/${seeded.chief}`, { welcomed: true });
// These two ask first, so their cards can be pictured; every other bot is as the app makes it.
for (const id of [seeded.bots.coder, seeded.bots.inbox]) await api('PATCH', `/api/bots/${id}`, { approvalMode: 'ask', applyToAllThreads: true });
await api('PATCH', `/api/bots/${seeded.bots.inbox}`, { outbound: { policy: 'ask' } });
for (const { bot, ...routine } of ROUTINES) {
  const schedule = routine.schedule.type === 'interval' ? { ...routine.schedule, anchorAt: Date.now() } : routine.schedule;
  await api('POST', '/api/routines', { ...routine, schedule, botId: seeded.bots[bot], target: 'bot', enabled: true, durationMinutes: 15 }).catch((error) => note(`${routine.name}: ${error.message}`));
}
// Everything else a picture needs, one file per area: seeds/AREA.mjs exports fill({ api, bots, chief, room, dataDir, note }).
for (const file of readdirSync(join(HERE, 'seeds')).filter((name) => name.endsWith('.mjs')).sort()) {
  const { fill } = await import(pathToFileURL(join(HERE, 'seeds', file)).href);
  await fill({ api, dataDir, note, ...seeded }).catch((error) => note(`${file}: ${error.message}`));
}
const preview = process.env.DEV
  ? await mountPreview({ info: { url } }, { entry: '/scripts/testing/threads-preview.tsx', route: '/__docs.html', title: 'MausBot', logLevel: 'warn' })
  : await serveApp({ api: url });
const handle = { url, timeZone: TZ, page: preview.previewUrl ?? preview.page, dataDir, logPath, pid: process.pid, serverPid: server.pid, ...seeded };
writeFileSync(join(OUT, 'handle.json'), `${JSON.stringify(handle, null, 2)}\n`);
console.log(JSON.stringify(handle, null, 2));

await Promise.race([parkUntilSignal(), new Promise((done) => server.once('exit', done))]);
await preview.close();
server.kill();
