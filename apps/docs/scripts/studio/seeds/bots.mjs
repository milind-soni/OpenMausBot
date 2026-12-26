// What the pictures of the bots and automations pages need beyond the story: notes, skills, and chats in which a bot made a page, some files or an automation.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROUTINES } from '../story.mjs';

const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const BRIEF = ROUTINES.find(({ name }) => name === 'Morning brief');
const day = (ago) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);

const EVERYWHERE = `- Write prices in pounds.\n- ${day(16)} · Ada likes short answers, with the price first.\n- ${day(9)} · Every class needs a sink in the room.`;
const THIS_THREAD = `- ${day(2)} · Only lead-free glaze, delivered within a week.\n- ${day(2)} · Northfield Clay is the backup. Ask for Jo.`;

const skill = (name, description, ...steps) => ({
  name, description, source: 'written in chat', enabled: true,
  text: `---\nname: ${name}\ndescription: ${description}\n---\n\n${steps.map((step, index) => `${index + 1}. ${step}`).join('\n')}\n`,
});
const COMPARE = skill('compare-suppliers', 'Compare suppliers of studio materials. Use when asked for suppliers or prices.', 'Check the price, the delivery time, and whether each item is lead-free.', 'Put the links in one file, cheapest first.');
const VOICE = skill('studio-voice', 'Write the way the studio does: friendly, short, no hype. Use for anything customers read.', 'Say what they will make, then when, then the price.', 'Keep it under 80 words.');

const CALCULATOR = `<style>
  body { margin: 0; padding: 26px 28px 28px; font: 15px/1.45 var(--font-sans); color: var(--color-text-primary); }
  h1 { margin: 0 0 20px; font-size: 22px; line-height: 1.25; }
  main { display: grid; grid-template-columns: 1fr 1fr; gap: 28px; align-items: start; }
  label { display: flex; align-items: center; justify-content: space-between; padding: 9px 0; border-bottom: 1px solid var(--color-border-tertiary); }
  input { box-sizing: border-box; width: 92px; padding: 7px 10px; border: 1px solid var(--color-border-primary); border-radius: 9px; background: none; color: inherit; font: inherit; text-align: right; font-variant-numeric: tabular-nums; }
  section { padding: 20px 22px; border-radius: 16px; background: var(--color-background-secondary); }
  section p { margin: 0; color: var(--color-text-secondary); } output { display: block; margin: 2px 0 14px; font-size: 40px; font-weight: 600; line-height: 1.15; font-variant-numeric: tabular-nums; }
  .bar { display: flex; gap: 3px; height: 12px; margin-bottom: 14px; } .bar i { border-radius: 4px; }
  li { display: flex; align-items: center; gap: 8px; padding: 3px 0; } ul { margin: 0; padding: 0; list-style: none; } li b { margin-left: auto; font-weight: 500; font-variant-numeric: tabular-nums; } li i { width: 10px; height: 10px; border-radius: 3px; }
</style>
<h1>What should I charge?</h1>
<main><form></form><section><p>Charge</p><output></output><div class="bar"></div><ul></ul></section></main>
<script>
  const COSTS = [['Clay', 2.4, '#c2703d'], ['Glaze', 2.1, '#3f8f86'], ['Firing', 3, '#d9a441'], ['Hours at £14', 1.25, '#6b7fc4']];
  const form = document.querySelector('form'), money = (value) => '£' + value.toFixed(2);
  form.innerHTML = COSTS.map(([name, value], index) => '<label>' + name + (index < 3 ? ', £' : '') + '<input type="number" step="0.1" min="0" value="' + value + '"></label>').join('');
  const add = () => {
    const parts = [...form.querySelectorAll('input')].map((input, index) => Number(input.value) * (index === 3 ? 14 : 1));
    const cost = parts.reduce((sum, part) => sum + part, 0);
    document.querySelector('output').textContent = money(Math.ceil(cost * 1.4 * 2) / 2);
    document.querySelector('.bar').innerHTML = parts.map((part, index) => '<i style="flex:' + part + ';background:' + COSTS[index][2] + '"></i>').join('');
    document.querySelector('ul').innerHTML = parts.map((part, index) => '<li><i style="background:' + COSTS[index][2] + '"></i>' + COSTS[index][0].split(' ')[0] + '<b>' + money(part) + '</b></li>').join('') + '<li>Your cost<b>' + money(cost) + '</b></li><li>Profit, 40%<b>' + money(cost * 0.4) + '</b></li>';
  };
  form.addEventListener('input', add); add();
</script>`;

const BOWL = '<svg viewBox="0 0 300 190" width="100%"><circle cx="150" cy="92" r="84" fill="#f2c879"/><path d="M62 84h176c0 52-34 84-68 88v8h-40v-8c-34-4-68-36-68-88z" fill="#b5573a"/><path d="M62 84h176c0 8-1 16-3 23H65c-2-7-3-15-3-23z" fill="#8f4029"/></svg>';
const WORKSHOP = `<style>
  body { margin: 0; background: #fbf5ea; color: #33261c; font: 16px/1.55 var(--font-sans); } main { max-width: 620px; margin: 0 auto; padding: 34px 28px 38px; }
  h1 { margin: 0 0 8px; font: 600 34px/1.15 Georgia, serif; } header { display: grid; grid-template-columns: 1.5fr 1fr; gap: 24px; align-items: center; } p { margin: 0; }
  dl { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin: 26px 0; } dl div { padding: 14px 16px; border-radius: 14px; background: #fff; } dt { font-size: 13px; color: #8a7360; } dd { margin: 2px 0 0; font-weight: 600; }
  h2 { margin: 0 0 4px; font: 600 20px Georgia, serif; }
</style>
<main><header><div><h1>Make your first bowl this spring</h1><p>A relaxed two-hour class. We bring the clay, the wheels and the tea. You bring yourself.</p></div>${BOWL}</header>
<dl><div><dt>When</dt><dd>Saturdays from 14 March</dd></div><div><dt>Price</dt><dd>£45, all included</dd></div><div><dt>Class size</dt><dd>12 seats</dd></div></dl>
<h2>How to get there</h2><p>The Old Mill, Mill Lane. Twelve parking spaces, and the 14 bus stops at the gate.</p></main>`;
const CHECKLIST = `<style>body { margin: 0; padding: 22px 24px; font: 15px/1.5 var(--font-sans); color: var(--color-text-primary); } h1 { margin: 0 0 10px; font-size: 20px; } label { display: flex; gap: 10px; padding: 7px 0; border-bottom: 1px solid var(--color-border-tertiary); }</style>
<h1>Before each class</h1>${['12 kg of stoneware, wedged', 'Six wheels, checked', 'Aprons and towels', 'Glaze samples', 'Tea, milk and oat milk'].map((item, index) => `<label><input type="checkbox"${index < 2 ? ' checked' : ''}>${item}</label>`).join('')}`;

const FILES = {
  'announcement.md': '# Make your first bowl this spring\n\nJoin us at the Old Mill for a relaxed two-hour class. We bring the clay, the wheels and the tea. You bring yourself.\n\nSaturdays from 14 March · £45 · 12 seats a class\n',
  'class-plan.md': '# Two hours\n\n- 0:00 Welcome, aprons, tea\n- 0:15 Centering, one to one\n- 0:45 Your first bowl\n- 1:30 Choose a glaze\n- 1:50 When to pick it up\n',
  'guest-list.csv': 'date,name,seats\n14 March,Priya,2\n14 March,Tom,1\n21 March,Sam,2\n',
};

/** Chats played for real: the fake AI makes these calls of the app's own tools, and the app does what they ask. */
const CHATS = [
  { bot: 'analyst', title: 'Price calculator', lines: [{
    you: 'Make a price calculator: clay, glaze, firing and hours in, price out.',
    calls: [['show_html', { title: 'Price calculator', html: CALCULATOR }]],
    reply: 'Here it is, filled in with your usual mug: it costs you **£25** to make, so charge **£35**. Change any number and the price follows.',
  }] },
  { bot: 'editor', title: 'Studio voice', lines: [{
    you: 'Whatever we write for customers: friendly, short, no hype. Teach that to all my bots.',
    calls: [['skill_manage', { action: 'create', source: 'conversation', skill_md: VOICE.text, gist: 'How the studio writes: friendly, short, no hype.', person_rules: true, all_bots: true }]],
    reply: 'Done. All your bots write that way now, and new ones will too.',
  }] },
  { bot: 'editor', title: 'Workshop page', lines: [{
    you: 'Make a page for the spring workshop with the date, the price and how to get there.',
    calls: [['show_html', { title: 'Spring workshop', html: WORKSHOP }]],
    reply: 'Here it is. The date, price and class size come from your notes.',
  }] },
  { bot: 'editor', title: 'Workshop files', files: FILES, lines: [{
    you: 'Write a class plan and a guest list for the workshop. And make a checklist I can tick before each class.',
    calls: [['show_html', { title: 'Class checklist', html: CHECKLIST }], ...['class-plan.md', 'guest-list.csv', 'announcement.md'].map((path) => ['attach_file', { path }])],
    reply: 'All of it is here, with the final announcement. I ticked what is already done.',
  }] },
  { bot: 'inbox', title: 'Morning brief', lines: [{
    you: 'Every weekday at 8, tell me which emails need me. Five lines at most.',
    calls: [['trigger', { action: 'create', when: 'schedule', name: BRIEF.name, instructions: BRIEF.prompt, schedule: { type: 'weekly', time: BRIEF.schedule.time, weekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'] } }]],
    reply: 'Done. Say “run it now” if you want to see the first one today.',
  }] },
];

export async function fill({ api, dataDir, bots }) {
  const { research: scout, editor: nib } = bots;
  const glaze = (await api('GET', '/api/bots')).bots.find(({ id }) => id === scout).tasks.find(({ title }) => title === 'Glaze suppliers').threadId;
  await api('PUT', `/api/bots/${scout}/memory/file`, { path: 'MEMORY.md', text: EVERYWHERE });
  await api('PUT', `/api/bots/${scout}/memory/thread/${glaze}`, { text: THIS_THREAD });
  await api('POST', `/api/bots/${scout}/skill-template`, COMPARE);
  // Postie sets this one up again in its chat, where its card is pictured.
  for (const { id, name } of (await api('GET', '/api/routines')).routines) if (name === BRIEF.name) await api('DELETE', `/api/routines/${id}`);

  const PARTS = ['tool-calls.json', 'replies.json', 'stream.json'].map((name) => join(dataDir, name));
  const story = PARTS.map((part) => readFileSync(part, 'utf8'));
  const lines = CHATS.flatMap((chat) => chat.lines).reverse();
  const known = (part) => JSON.stringify(Object.fromEntries(lines.map((line) => [line.you, part(line)])));
  try {
    writeFileSync(PARTS[0], known(({ calls }) => calls.map(([name, input]) => ({ name, server: 'agents', input }))));
    writeFileSync(PARTS[1], known(({ reply }) => reply));
    writeFileSync(PARTS[2], '{}');
    for (const { bot, title, files, lines: said } of CHATS) {
      const botId = bots[bot], { task: { threadId } } = await api('POST', `/api/bots/${botId}/tasks`, { title, select: false });
      if (files) {
        const folder = join(dataDir, 'task-workspaces', botId, threadId);
        mkdirSync(folder, { recursive: true });
        for (const [name, body] of Object.entries(files)) writeFileSync(join(folder, name), body);
      }
      for (const { you } of said) {
        await api('POST', `/api/bots/${botId}/messages`, { threadId, text: you });
        for (const end = Date.now() + 60_000; ; await wait(150)) {
          const { thread } = await api('GET', `/api/bots/${botId}/threads/${threadId}`);
          if (!thread.busy && thread.unread) break;
          if (Date.now() > end) throw new Error(`no answer to "${you}"`);
        }
        await api('POST', `/api/bots/${botId}/read`, { threadId });
      }
    }
  } finally { PARTS.forEach((part, index) => writeFileSync(part, story[index])); }

  // Shared with Ada alone, which needs no account.
  const page = (await api('GET', `/api/bots/${nib}/library`)).apps.find(({ title }) => title === 'Spring workshop');
  await api('POST', `/api/threads/${page.threadId}/messages/${page.messageId}/app/publish`, { visibility: 'owner' });
}
