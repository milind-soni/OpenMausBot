// The examples' pictures: each chat is played for its picture, through the app's own tools, and deleted afterwards.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { api } from '../ask.mjs';
import { handle } from '../open.mjs';

/** What the fake AI knows, changed in one step: it may be reading. */
function rewrite(file, change) {
  const path = join(handle().dataDir, file);
  writeFileSync(`${path}.new`, JSON.stringify(change(JSON.parse(readFileSync(path, 'utf8')))));
  renameSync(`${path}.new`, path);
}

/** Runs `work` while the fake AI knows `lines`. A later prompt quotes earlier ones, so the last line is looked for first. */
async function scripted(lines, work) {
  const parts = { 'replies.json': (line) => line.reply, 'tool-calls.json': (line) => line.calls ?? [] };
  const forget = (known) => Object.fromEntries(Object.entries(known).filter(([says]) => !lines.some((line) => line.says === says)));
  for (const [file, part] of Object.entries(parts)) rewrite(file, (known) => ({ ...Object.fromEntries(lines.map((line) => [line.says, part(line)]).reverse()), ...forget(known) }));
  try { await work(); } finally { for (const file of Object.keys(parts)) rewrite(file, forget); }
}

/** Waits for an answer. A busy computer may drop one of the many questions this takes, so a failed one is asked again. */
async function said(threadId, reply) {
  for (const end = Date.now() + 90_000; Date.now() < end; await new Promise((done) => setTimeout(done, 300))) {
    const { messages } = await api('GET', `/api/threads/${threadId}/messages`).catch(() => ({ messages: [] }));
    if (messages.some((row) => row.text === reply && (row.turnTerminal || row.automation))) return;
  }
  throw new Error(`never said "${reply.slice(0, 40)}"`);
}

async function attach({ name, text }) {
  const { url } = handle();
  const saved = await fetch(`${url}/api/files?name=${name}`, { method: 'POST', headers: { origin: url, 'content-type': 'text/markdown' }, body: text });
  return `\n\n<attached-file path="${(await saved.json()).path}" name="${name}" />`;
}

/** Deletes a chat with everything it started: its automations, their runs, and the work it handed to other bots. */
async function clear(threadId) {
  const { routines, runs } = await api('GET', '/api/routines');
  const mine = routines.filter((routine) => routine.sourceThreadId === threadId).map(({ id }) => id);
  for (const id of mine) await api('DELETE', `/api/routines/${id}`);
  const threads = [threadId, ...runs.filter((run) => mine.includes(run.routineId)).map((run) => run.threadId)];
  for (const { id, tasks } of (await api('GET', '/api/bots')).bots) {
    const threadIds = tasks.filter((task) => threads.includes(task.threadId) || task.openedBy?.threadId === threadId).map((task) => task.threadId);
    if (threadIds.length) await api('POST', `/api/bots/${id}/tasks/delete`, { threadIds });
  }
}

/** Starts the app again in its tab with `change` made to each chat it loads, for what a chat played a moment ago can't hold. */
const again = (change) => [`js=(async () => {
  const ask = window.fetch;
  window.fetch = async (...call) => {
    const answer = await ask(...call);
    if (!answer.headers.get('content-type')?.includes('json')) return answer;
    const body = await answer.json();
    for (const chat of [body, body?.bot, ...(body?.bots ?? [])]) if (chat?.messages) (${change})(chat);
    return new Response(JSON.stringify(body), answer);
  };
  document.getElementById('root').replaceWith(Object.assign(document.createElement('div'), { id: 'root' }));
  await import('/scripts/testing/threads-preview.tsx?again=' + Date.now());
})()`, 'until=document.querySelector("#root textarea")', 'wait=700'];

/**
 * A chat of its own with `bot`. Lines with `you` are sent in turn, the others answer what the app itself sends; `next` comes between the last one sent and the last answer.
 * `first` opens the bot on this chat, which leaves the unread mark on its main one. `steps` come before the chat is opened.
 */
function played({ bot, title, lines, next, change, first = false, steps = [], from, top = 24, height }) {
  let threadId;
  const known = lines.map((line) => ({ says: line.you, ...line }));
  return {
    width: 1000, height, crop: [from, '[data-turn-tail]'], pad: [top, 720, -20, 720], inside: 'main',
    steps: [
      ...steps, ...(change ? again(change) : []), `name=${bot}`, 'wait=400',
      `name=Show ${bot}'s conversations`, 'wait=300', `name=${title}`, `until=document.querySelector('${from.startsWith('text=') ? '[data-turn-tail]' : from}')`, 'wait=1200',
    ],
    before: async () => {
      const { id } = (await api('GET', '/api/bots')).bots.find(({ name }) => name === bot);
      ({ task: { threadId } } = await api('POST', `/api/bots/${id}/tasks`, { title, select: first, quiet: true }));
      await scripted(known, async () => {
        for (const { you, file, reply } of known) {
          if (!you) continue;
          await api('POST', `/api/bots/${id}/messages`, { text: file ? you + await attach(file) : you, threadId });
          await said(threadId, reply);
        }
        await next?.(threadId);
        await said(threadId, known.at(-1).reply);
      });
      await api('POST', `/api/bots/${id}/read`, { threadId });
    },
    after: () => clear(threadId),
  };
}

const automation = (name, instructions, schedule) => ({ name: 'trigger', server: 'agents', input: { action: 'create', when: 'schedule', name, instructions, schedule } });
/** Runs the automation a chat set up, with its answer in that chat, as it is when it was set up in the bot's main one. */
async function runNow(threadId) {
  const { id } = (await api('GET', '/api/routines')).routines.find((routine) => routine.sourceThreadId === threadId);
  await api('PATCH', `/api/routines/${id}`, { resultsThreadId: threadId });
  await api('POST', `/api/routines/${id}/run`, {});
}

const BRIEF = 'ead my unread email and today’s calendar. Send me five lines or fewer: who needs a reply, what I have to prepare, and anything that clashes.';
const GLAZE = 'https://northfield-clay.example/clear-glaze';

/** At scale 2, Chrome without a window draws a sandboxed page at half its size, unless it counts as part of the app. */
const REAL_SIZE = `js=(() => {
  const set = Element.prototype.setAttribute;
  HTMLIFrameElement.prototype.setAttribute = function (name, value) { set.call(this, name, name === 'sandbox' ? value + ' allow-same-origin' : value); };
})()`;

const CLAY = `<style>
  body { margin: 0; padding: 18px; font: 15px/1.35 var(--font-sans); color: var(--color-text-primary); }
  form { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  label { display: flex; align-items: center; padding: 10px 10px 10px 16px; border: 1px solid var(--color-border-primary); border-radius: 14px; }
  input { width: 44px; margin-left: auto; border: 0; background: none; color: inherit; font: 600 20px var(--font-sans); text-align: center; }
  button { width: 34px; height: 34px; border: 0; border-radius: 50%; background: #b5573a24; color: inherit; font: 500 20px/1 var(--font-sans); }
  output { display: grid; grid-template-columns: repeat(3, 1fr); margin-top: 12px; padding: 16px 0; border-radius: 14px; background: #a94f34; color: #fff; text-align: center; }
  b { display: block; font-size: 28px; line-height: 1.2; }
</style>
<form>
  <label>People <input id="people" value="12" inputmode="numeric"><button type="button" value="-1">−</button>&nbsp;<button type="button" value="1">+</button></label>
  <label>Bowls each <input id="bowls" value="2" inputmode="numeric"><button type="button" value="-1">−</button>&nbsp;<button type="button" value="1">+</button></label>
</form>
<output></output>
<script>
  const show = () => {
    const kilos = people.value * bowls.value * 0.75, bags = Math.ceil(kilos / 12.5);
    document.querySelector('output').innerHTML = [[kilos + ' kg', 'of clay'], [bags, bags === 1 ? 'bag to buy' : 'bags to buy'], ['£' + bags * 14, 'to pay']].map(([big, small]) => '<span><b>' + big + '</b>' + small + '</span>').join('');
  };
  document.addEventListener('click', ({ target }) => {
    if (target.tagName !== 'BUTTON') return;
    const input = target.parentElement.querySelector('input');
    input.value = Math.max(1, Number(input.value) + Number(target.value));
    show();
  });
  document.addEventListener('input', show);
  show();
</script>`;

export const PICTURES = {
  'example-brief': played({
    bot: 'Postie', title: 'Today’s brief', first: true, height: 900, from: '[data-trigger-card]', next: runNow,
    lines: [
      {
        you: `Every weekday at 8, r${BRIEF}`,
        calls: [automation('Morning brief', `R${BRIEF}`, { type: 'weekly', time: '08:00', weekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'] })],
        reply: 'Done. Say “run it now” if you’d like today’s straight away.',
      },
      { you: 'Run it now.', reply: 'On it. Give me a minute.' },
      { says: `R${BRIEF}`, reply: 'Three people need a reply today.\n\n- **Tom**: can he hold 14 March until Friday?\n- **Priya**: are complete beginners welcome?\n- **Your accountant**: where are February’s receipts?\n\n**To prepare**: the accountant’s call at 11:30. Nothing clashes.' },
    ],
  }),
  'example-triage': played({
    bot: 'Postie', title: 'Sort my inbox', first: true, height: 1200, from: '[data-look=message-bot]',
    change: (chat) => {
      const list = chat.messages.find(({ text }) => text?.startsWith('I went through 43'));
      if (!list) return;
      chat.messages.push({
        id: 'draft', parentId: chat.activeLeafId, at: list.at, turnId: list.turnId, role: 'bot', kind: 'text', serverCard: true, text: 'Draft saved in Gmail',
        emailDraft: { app: 'gmail', draftId: 'draft', botId: chat.id, to: ['tom@old-mill.example'], cc: [], bcc: [], subject: 'Re: 14 March', body: 'Hi Tom,\n\nYes please, keep 14 March for us. I’ll confirm by Friday.\n\nAda' },
      });
      chat.activeLeafId = 'draft';
    },
    lines: [{
      you: 'Go through my unread mail. Sort it into needs a reply, worth knowing, and noise, with one line for each email and only a count for the noise. Draft a reply to everything that needs one, in my tone. Don’t send, delete or archive anything.',
      reply: 'I went through 43 unread emails. Nothing was sent, deleted or archived.\n\n**Needs a reply (3)**\n- **Tom, the Old Mill**: can he hold 14 March until Friday?\n- **Priya**: are complete beginners welcome?\n- **Your accountant**: where are February’s receipts?\n\n**Worth knowing (5)**\n- Jo Lane booked two seats for 14 March\n- Sam Reid booked one for 21 March\n- The clay arrives on Thursday, not Wednesday\n- The kiln is due its yearly check in April\n- Your website address renews on 2 April, £12\n\n**Noise (35)**\n\nTom is the urgent one, so his draft is first:',
    }],
  }),
  'example-watch': played({
    bot: 'Scout', title: 'Glaze price', height: 900, from: '[data-message-row]', next: runNow,
    change: ({ messages }) => {
      const found = messages.findIndex((row) => row.automation);
      for (const row of messages.slice(0, Math.max(found, 0))) row.at -= 3 * 86_400_000;
    },
    lines: [
      {
        you: `Every three hours, check the price of the 5 kg clear glaze on this page: ${GLAZE}. Tell me the price now, and after that only when it changes, with the old price and the new one.`,
        calls: [automation('Glaze price', `Check the price of the 5 kg clear glaze. The page is ${GLAZE}. If it changed since the last check, say so with the old price and the new one. If it did not, send nothing.`, { type: 'interval', every_minutes: 180 })],
        reply: 'It costs **£26.40** now. You’ll hear from me when that changes.',
      },
      { says: 'Check the price of the 5 kg clear glaze. The page is', reply: 'The clear glaze is down to £21.90. It was £26.40.' },
    ],
  }),
  'example-trip': played({
    bot: 'Atlas', title: 'Lisbon in May', height: 1100, from: 'text=£450. Never before 10. Tiles!', top: 28,
    lines: [
      {
        you: 'Plan three easy days in Lisbon around the ceramics fair in May. I like tiles, good food and not rushing. Ask me what you need to know first. Then give me a plan for each day with travel times, the total cost, and links for everything I have to book.',
        reply: 'The fair is on **Saturday 16 May**, so I’d go from Friday to Sunday. Three questions:\n\n1. What’s your budget, without the flight?\n2. How early do you like to start?\n3. Is there anything you must see?',
      },
      {
        you: '£450. Never before 10. Tiles!',
        reply: '**Friday 15 May** · Tiles\n- 11:00 Tile museum, 15 min by bus\n- 14:00 Lunch and tile shops in Alfama, on foot\n- 19:30 Dinner, 5 min from your room\n\n**Saturday 16 May** · The fair\n- 11:00 to 15:00 The fair, 20 min by tram\n- Nothing booked after\n\n**Sunday 17 May** · Slow\n- 12:30 Long lunch by the river, 10 min on foot\n- 18:40 Flight home. Leave at 15:45, 25 min by metro\n\n**About £410**: room £240, food £120, tickets and travel £50.\n\n**Book this week**: [the guesthouse](https://casa-do-largo.example), because rooms go fast when the fair is on. The [tile museum](https://tile-museum.example) can wait.',
      },
    ],
  }),
  'example-report': played({
    bot: 'Scout', title: 'Is £45 right?', height: 1000, from: '[data-look=message-bot]',
    lines: [{
      you: 'What do studios within 30 miles of the Old Mill charge for a two-hour beginners’ class, and is £45 right for ours? Give me one page: the answer first, then a table with a link for every price, then what you couldn’t confirm.',
      reply: '**£45 is about right.** Five studios show a price, from £38 to £52, and the middle one is £45.\n\n| Studio | Price | Length | Seats |\n|---|---:|---|---:|\n| [Harbour Lane](https://harbour-lane.example) | £38 | 2 h | 14 |\n| [Riverside](https://riverside.example) | £42 | 2 h | 12 |\n| [Old Bakery](https://old-bakery.example) | £45 | 2 h | 10 |\n| [The Barn](https://the-barn.example) | £48 | 2.5 h | 10 |\n| [Station Road](https://station-road.example) | £52 | 3 h | 8 |\n\nThe two that cost more also run longer.\n\n**Couldn’t confirm**: two more studios, Mudlark and Slip Room, show no price, so I left them out.',
    }],
  }),
  'example-writer': played({
    bot: 'Nib', title: 'Reminder email', height: 1000, from: '[data-exchange-chip]',
    lines: [
      {
        you: 'Turn these notes into a reminder email for everyone who booked. Friendly, under 100 words. Keep every date, time and price exactly as in the notes.',
        file: { name: 'notes.md', text: '# Reminder\n\n- Saturday 14 March, 10 to 12, the Old Mill\n- Wear old clothes\n- Tea is included\n' },
        calls: [{ name: 'coordinate_bots', server: 'agents', input: { bot_ids: ['Vera'], message: 'Compare this reminder with the notes. List every date, time or price that differs.' } }],
        reply: 'The email is written. Vera is checking it against your notes.',
      },
      { says: 'Compare this reminder with the notes', reply: 'One mistake: the email says the class ends at 1. The notes say 12. Everything else matches.' },
      { says: 'The notes say 12', reply: '> **See you on Saturday**\n>\n> Hi all,\n>\n> Your first bowl is nearly here. See you on **Saturday 14 March, 10 to 12**, at the Old Mill.\n>\n> Wear something you don’t mind getting muddy. Tea is on us.\n>\n> Ada\n\nVera caught one mistake: I had the class ending at 1. Your notes say 12, and now the email does too.' },
    ],
  }),
  'example-numbers': { width: 1000, height: 900, steps: ['name=Sigma', 'wait=1200'], crop: ['[data-message-row]', '[data-turn-tail]'], pad: [24, 720, -20, 720], inside: 'main' },
  'example-meeting': played({
    bot: 'MausBot', title: 'Call with Tom', height: 900, from: '[data-message-row]',
    lines: [{
      you: 'Turn these notes into decisions and to-dos. For each to-do, say who, what and by when. Mark anything unclear, and don’t make up names or dates.\n\ntom ok w 14 mar, 10–12\ndeposit £60 by fri, me\nhe opens up 9.15\npriya tea urn??',
      reply: '**Decided**\n- The workshop is on Saturday 14 March, 10 to 12.\n\n**To do**\n\n| Who | What | By when |\n|---|---|---|\n| Ada | Pay the £60 deposit | Friday |\n| Tom | Open the Old Mill | 14 March, 9:15 |\n| Priya | Bring the tea urn | **Unclear** |\n\nYour notes don’t say whether Priya agreed to the urn. Ask her before you count on it.',
    }],
  }),
  'example-app': played({
    bot: 'MausBot', title: 'Clay calculator', height: 760, from: '[data-app]', steps: [REAL_SIZE],
    lines: [{
      you: 'Make me a small app that says how much clay to buy. I put in how many people are coming and how many bowls each one makes. Count 750 g a bowl. Clay comes in 12.5 kg bags at £14. Show the bags and the cost.',
      calls: [{ name: 'show_html', server: 'agents', input: { title: 'Clay calculator', html: CLAY } }],
      reply: 'It’s ready, try it. I round up to whole bags.',
    }],
  }),
  'example-bug': played({
    bot: 'Dev', title: 'Double booking', height: 900, from: '[data-look=message-bot]',
    lines: [{
      you: 'I clicked Book twice and got two bookings. It should book once. Find out why, fix it, and add a test that would have caught it. Run all the tests and show me the change. Don’t push anything yet.',
      reply: '**Why:** the button kept working while the first booking was being saved, so a second click sent a second booking.\n\n**Fix:** it switches off until the first one is saved.\n\n```diff\n- <button type="submit">Book</button>\n+ <button type="submit" disabled={saving}>Book</button>\n```\n\nI added a test that clicks twice and expects one booking. **All 49 tests pass.** Nothing is pushed yet.',
    }],
  }),
};
