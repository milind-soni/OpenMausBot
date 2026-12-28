// Fills an empty data folder with the docs' story. Runs in its own process, with OMB_DATA_DIR on that folder.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BOTS, CHIEF, LOOK, OWNER, ROOM } from './story.mjs';

const dataDir = process.env.OMB_DATA_DIR;
if (!dataDir?.includes('openmausbot-docs-')) throw new Error('seed.mjs fills only a docs studio folder');
const { Store } = await import('../../../../server/store.ts');
const { createDefaultBot } = await import('../../../../server/default-bot.ts');
const { templates } = JSON.parse(process.env.STUDIO_TEMPLATES);

const store = new Store(() => ({ instanceId: 'claude', model: 'claude-sonnet-5-5' }));
let serial = 0;
const id = (prefix) => `${prefix}-${(serial += 1).toString(36).padStart(6, '0')}`;
const MINUTE = 60_000;

/** Rows end `ago` minutes before now; a line's `end` closes its turn as a finished answer. */
function rows(lines, ago, speakers = {}) {
  const now = Date.now() - ago * MINUTE;
  let parentId = null, turnId;
  return lines.map((entry, index) => {
    const { end, by, ...fields } = entry;
    if (fields.role === 'user') turnId = undefined; else turnId ??= id('turn');
    const at = now - (lines.length - 1 - index) * 9_000;
    const row = {
      ...fields, id: id('m'), at, parentId,
      ...(turnId ? { turnId } : {}),
      ...(end ? { turnTerminal: true, turnCompletedAt: at, turnSucceeded: true } : {}),
      ...(by ? { from: speakers[by] } : {}),
    };
    if (by) turnId = undefined;
    parentId = row.id;
    return row;
  });
}
const write = (threadId, lines, ago, speakers) => { const made = rows(lines, ago, speakers); store.importTranscript(threadId, made, made.at(-1).id); };

const chief = createDefaultBot(store, { chief: (botId) => store.setChiefOfStaff(botId), intro: () => ({ role: 'bot', kind: 'text', text: '' }) });
CHIEF.chats.forEach((chat, index) => write(store.createTask(chief.id, chat.title, index === 0).threadId, chat.lines, CHIEF.ago + index * 60 * 22));

const made = {};
for (const plan of [...BOTS].reverse()) {
  const template = templates[plan.template];
  const cwd = join(dataDir, 'Projects', plan.folder ?? 'spring-workshop');
  mkdirSync(cwd, { recursive: true });
  const bot = store.createBot({
    name: plan.name ?? template.name, title: template.title, description: template.description, soul: template.soul,
    ...LOOK, color: plan.color, section: plan.section,
    ...(plan.folder ? { cwd } : {}),
  }, { seedMessages: false });
  made[plan.template] = bot;
  plan.chats.forEach((chat, index) => {
    const threadId = index === 0 ? bot.threadId : store.createTask(bot.id, chat.title, false).threadId;
    write(threadId, chat.lines, plan.ago + index * 60 * 22);
  });
  if (plan.unread) store.patchTask(bot.id, bot.threadId, { unread: true });
}

const speakers = Object.fromEntries(Object.entries(made).map(([key, bot]) => [key, { botId: bot.id, name: bot.name, color: bot.color }]));
const room = store.createGroup(ROOM.name, ROOM.members.map((key) => made[key].id), false, ROOM.section, {
  bulletin: ROOM.bulletin, completed: true, defaultResponder: { kind: 'member', botId: made[ROOM.lead].id },
});
store.patchGroupTask(room.id, room.threadId, { title: ROOM.topic, titleMode: 'manual' });
write(room.threadId, ROOM.lines, ROOM.ago, speakers);

writeFileSync(join(dataDir, 'Projects', 'spring-workshop', 'signups.csv'), 'day,people\nMon,3\nTue,4\nWed,5\nThu,14\nFri,11\nSat,6\nSun,3\n');
process.stdout.write(`${JSON.stringify({ owner: OWNER, chief: chief.id, room: room.id, bots: Object.fromEntries(Object.entries(made).map(([key, bot]) => [key, bot.id])) })}\n`);
