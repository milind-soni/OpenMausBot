// First steps: the first screen, moving from Grok Bot, making a bot, chatting, and a group chat.
// A picture that needs a bot at work plays it in a conversation of its own and deletes it afterwards. Those stay in the
// middle of the list: pictures are taken three at a time, and the ones at both ends don't mind what the sidebar says.
import { api, ask, rearm, release, turn } from '../ask.mjs';
import { LOOK } from '../story.mjs';

const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const there = (selector) => `until=document.querySelector(${JSON.stringify(selector)})`;
const bots = async () => (await api('GET', '/api/bots')).bots;

/** Answers some of the page's own requests with whole replies, by path. */
const answer = (routes) => `js=(() => { const real = window.fetch.bind(window), routes = ${JSON.stringify(routes)};
  window.fetch = async (input, init) => { const { pathname } = new URL(typeof input === 'string' ? input : input.url ?? input.href, location.href); return pathname in routes ? Response.json(routes[pathname]) : real(input, init); }; })()`;

/** Opens one of a bot's conversations from the menu under its name. */
const conversation = (bot, title) => [`name=${bot}`, there(`[aria-label^="Show ${bot}'s conversations"]`), 'wait=400', `name=Show ${bot}'s conversations`, 'wait=500', ...(title ? [`name=${title}`, 'wait=900'] : [])];

/** Deletes a bot's conversations with this title, once nothing runs in them. */
async function clear(name, title) {
  for (const end = Date.now() + 60_000; ; await wait(300)) {
    const { id, tasks } = (await bots()).find((bot) => bot.name === name);
    const mine = tasks.filter((task) => task.title === title);
    if (!mine.length) return;
    if (!mine.some((task) => task.busy) || Date.now() > end) return api('POST', `/api/bots/${id}/tasks/delete`, { threadIds: mine.map((task) => task.threadId) });
  }
}

/** Starts a conversation of its own with a first message; answers with a way to write more in it. */
async function start(name, title, text) {
  await clear(name, title);
  const { id } = (await bots()).find((bot) => bot.name === name);
  const { task: { threadId } } = await api('POST', `/api/bots/${id}/tasks`, { title, select: false });
  const write = (more) => api('POST', `/api/bots/${id}/messages`, { threadId, text: more });
  await write(text);
  return write;
}

const removePoppy = async () => { for (const { id, name } of await bots()) if (name === 'Poppy') await api('DELETE', `/api/bots/${id}`); };

// A computer with no AI and no Node.js on it, which is how most people start.
const NONE = { access: 'subscription', capabilities: {}, models: { default: '', options: [] }, snapshot: { state: 'unavailable', authenticated: false } };
const OTHERS = [
  { ...NONE, instanceId: 'opencodeGo', driverKind: 'opencodeGo', displayName: 'OpenCode', install: { platform: 'darwin', command: { darwin: 'npm install -g @opencode/cli' }, docsUrl: 'https://opencode.ai/docs/', signInCommand: 'opencode auth login', needsNode: true, server: { standalone: { version: '1.18.27', downloadBytes: 48_000_000 } } } },
  { ...NONE, instanceId: 'antigravity', driverKind: 'antigravityAgent', displayName: 'Google Antigravity', install: { platform: 'darwin', managed: { label: 'Install official Antigravity', downloadBytes: 0, sizeUnknown: true } } },
];
let firstRun = [];
const fresh = {
  url: '/onboarding-preview.html?skin=daylight&w=760&h=640', ready: 'document.querySelector("[data-welcome=connect]")', width: 900, height: 900,
  before: async () => {
    const { instances } = await api('GET', '/api/instances');
    const bare = instances.map(({ cli: _cli, cliCandidates: _candidates, claudeAccount: _account, ...one }) => ({ ...one, models: NONE.models, snapshot: NONE.snapshot, install: { ...one.install, server: undefined } }));
    firstRun = [
      'js=void (document.documentElement.dataset.skin = matchMedia("(prefers-color-scheme: dark)").matches ? "midnight" : "daylight")',
      'js=void (window.ogb = { platform: "darwin", openInstallTerminal: async () => true, remoteClient: { active: false } })',
      answer({ '/api/instances': { instances: [...bare, ...OTHERS], claudeSignIn: 'terminal' } }),
      'name=Other ways to connect', 'until=document.querySelectorAll("[data-connect-ai] [data-ai-recommended]").length === 3', 'wait=600',
    ];
  },
};

// Two bots that came over the link, so the page shows them as it does for real. Nothing is sent to Grok Bot or to the link.
const moved = (name, title, instructions, memories, skills, routine) => ({
  name, title, instructions, memories, user_facts: [], handover: '', apps: [],
  skills: skills.map((skill) => ({ name: skill, description: `When Ada asks for ${skill}`, instructions: `Do ${skill}.` })),
  routines: [{ name: routine, instruction: `${routine}.`, trigger: 'schedule', schedule_cron: '0 9 * * 1', schedule_text: '', timezone: 'Europe/London', paused: false, skills: [], trigger_details: '' }],
});
const ARRIVED = {
  '/api/setup-import/grok': { files: [], skipped: [], bots: ['Clay', 'Ledger'] },
  '/api/setup-import/grok/connector': {
    available: true, link: { url: 'https://link.mausbot.example/mcp/move/ada', reach: 'connected' }, handoffs: [],
    assets: [{ kind: 'page', bot: 'Clay', name: 'Glaze chart' }, { kind: 'file', bot: 'Clay', name: 'stock.csv' }, { kind: 'file', bot: 'Ledger', name: 'march.csv' }],
    arrived: [{ seq: 1, at: Date.now(), text: JSON.stringify({ format: 'grok-bot-export', version: 1, bots: [
      moved('Clay', 'Stock keeper', 'Keep the studio’s stock list up to date.', ['12 kg of stoneware a class', 'Northfield Clay delivers on Tuesdays', 'Reorder at 25 kg'], ['count-stock'], 'Stock check'),
      moved('Ledger', 'Bookkeeper', 'Match payments to classes.', ['Receipts go to Priya'], ['match-payments', 'chase-invoices'], 'Friday totals'),
    ] }) }],
  },
};

const STAY = 'Book me somewhere to stay for the ceramics fair. Quiet, near Alfama, under £110 a night.';
const PLACES = { questions: [{ question: 'Three quiet places are free on those dates. Which one should I book?', header: 'Guesthouse', multiSelect: false, options: [
  { label: 'Casa do Pátio', description: '£98 a night. Small garden, 8 minutes from the fair' },
  { label: 'Alfama Rooms', description: '£86 a night. Third floor, no lift' },
  { label: 'Miradouro House', description: '£109 a night. River view, breakfast included' },
] }] };
const JOB = ['job-1', 'job-2', 'job-3', 'job-4'];

export const PICTURES = {
  threads: { width: 1010, height: 640, steps: conversation('Scout'), crop: { x: 280, y: 0, width: 730, height: 345 } },
  palette: { width: 1000, height: 640, steps: ['mod=k', 'wait=500', 'type=workshop', 'wait=1200'], crop: '[role=dialog]', pad: -5 },
  room: { width: 840, height: 640, steps: ['name=Spring workshop', 'wait=900', 'text=3 replies', 'wait=900'], crop: { x: 68, y: 0, width: 772, height: 478 } },
  'question-card': {
    before: async () => {
      rearm('choose');
      await start('Atlas', 'Where to stay', STAY);
      await ask('Book me somewhere to stay', 'AskUserQuestion', PLACES);
    },
    after: () => { release('choose'); return clear('Atlas', 'Where to stay'); },
    width: 1000, height: 760, steps: [...conversation('Atlas', 'Where to stay'), there('[data-ask-card=pending]'), 'wait=600'],
    crop: [`text=${STAY}`, '[data-ask-card=pending]'], pad: [24, 720, 24, 720], inside: 'main',
  },
  steer: {
    before: async () => {
      JOB.forEach(rearm);
      const write = await start('Scout', 'Class prices', 'What do other studios charge for a beginner class? Compare five and save a spreadsheet.');
      await turn('What do other studios charge');
      await wait(800);
      release('job-1');
      await wait(1200);
      await write('Leave out The Barn. It closed last month.');
    },
    after: () => { JOB.forEach(release); return clear('Scout', 'Class prices'); },
    width: 1000, height: 540, crop: { x: 280, y: 0, width: 720, height: 540 },
    steps: [...conversation('Scout', 'Class prices'), 'textarea', 'type=Add a column for what they make in class.', 'wait=400', 'name=Choose how to send this message', 'wait=700'],
  },
  'new-bot': {
    before: async () => {
      await removePoppy();
      await api('POST', '/api/bots', { name: 'Poppy' });
      await api('PATCH', `/api/bots/${(await bots()).find((bot) => bot.name === 'Poppy').id}`, { ...LOOK, color: 'green' });
    },
    after: removePoppy,
    width: 1000, height: 640, steps: ['name=Poppy', 'wait=900'], crop: { x: 280, y: 0, width: 720, height: 530 },
  },
  'bot-settings': {
    width: 1000, height: 800, crop: { x: 632, y: 0, width: 368, height: 652 },
    steps: ['name=Scout', there("[aria-label=\"Open Scout's profile\"]"), 'wait=500', "name=Open Scout's profile", there('[aria-label="Bot settings"]'), 'wait=600', 'name=Bot settings', 'until=document.body.innerText.includes("Check before done")', 'wait=900'],
  },
  welcome: { ...fresh, get steps() { return [...firstRun, 'name=Close', 'wait=900']; }, crop: { x: 84, y: 160, width: 640, height: 474 } },
  'connect-ai': { ...fresh, get steps() { return firstRun; }, crop: '[data-connect-ai]', pad: -5 },
  move: {
    width: 1100, height: 900, crop: '[data-grok-move-connect]', pad: 14,
    steps: [
      'js=void (window.ogb = { remoteClient: { active: false } })', answer(ARRIVED), 'name=Ada', 'wait=600', 'name=Settings', there('[data-settings-search]'), 'wait=600', 'name=Import & export',
      there('[data-grok-move-open]'), 'wait=600', '[data-grok-move-open]', there('[data-grok-move-use-arrived]'), 'wait=600', 'js=void document.querySelector("[data-grok-move-connect]").scrollIntoView({ block: "center" })', 'wait=300',
    ],
  },
};
