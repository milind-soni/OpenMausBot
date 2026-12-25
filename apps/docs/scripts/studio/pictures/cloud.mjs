// MausBot Cloud and teams. The studio is one computer with one person, so these pictures start the real app a second time
// in the same tab, as someone on a Cloud sees it, and answer for the Cloud and the team with made-up people. Nothing real is reached.
import { OWNER } from '../story.mjs';

const TEAM = { id: 'team-ada', name: 'Ada’s Pottery', cloudPage: 'https://cloud.example/cloud' };
const PEOPLE = [
  { email: OWNER.email, name: OWNER.name, role: 'owner', you: true, here: true },
  { email: 'priya@example.com', name: 'Priya', role: 'member', here: true },
  { email: 'leo@example.com', name: 'Leo', role: 'member', here: false },
  { email: 'mina@example.com', name: 'Mina', role: 'member', here: false },
];

/** Runs in the page. `team` and `people` make it a team's Cloud. By a bot's name, `bots` goes over what the server says of it; `work` is the team's list, `month` its spending; `noAi` signs every AI out, as on a new Cloud; `answers` are whole replies by path. */
async function asCloud({ team, people = [], bots: changes = {}, work = [], month, answers = {}, noAi }) {
  const { fetch: ask } = window;
  const json = (body) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  const you = people.find((person) => person.you)?.email ?? 'ada@example.com';
  const { bots, groups: [room] } = await (await ask('/api/bots')).json();
  const botId = (name) => bots.find((bot) => bot.name === name)?.id, person = (name) => people.find((one) => one.name === name);
  const DAY = 86_400_000, now = Date.now();
  /** A day of the story's spring, "3-04": the next one, or for finished work the last one. */
  const spring = (date, past) => {
    const [month, day] = date.split('-').map(Number), at = new Date(new Date().getFullYear() - 1, month - 1, day, 12);
    while (at.getTime() < now) at.setFullYear(at.getFullYear() + 1);
    if (past) at.setFullYear(at.getFullYear() - 1);
    return at.getTime();
  };
  const items = work.map(({ title, to, reviewer, state = 'ready', phase, due, done, decision }, index) => {
    const who = person(to), at = done ? spring(done, true) : now - index * 3_600_000, waits = person(reviewer) ?? who;
    return {
      threadId: `work-${index}`, groupId: room.id, title, state, needs: [], labels: {}, attempts: 0, createdAt: at - DAY, updatedAt: at, createdBy: { kind: 'person', id: you, name: 'Ada' },
      ...(waits ? { forPerson: { key: waits.email, name: waits.name } } : { forBotId: botId(to) }), ...(state === 'working' ? { holder: { botId: botId(to), since: at } } : {}),
      ...(decision ? { decision: true } : { handoff: { phase, review: true, deliveries: [], target: who ? { kind: 'person', key: who.email, name: who.name } : { kind: 'bot', id: botId(to) }, ...(due ? { dueAt: spring(due) } : {}) } }),
    };
  });
  const spent = (key, label, [turns, tokens, usd], more = {}) => ({ key, label, turns, input: tokens * 0.2, cachedInput: tokens * 0.72, output: tokens * 0.08, reasoning: 0, costUsd: usd, errors: 0, durationMs: turns * 41_000, timedTurns: turns, ...more });
  const insights = (from, to) => {
    const days = [];
    for (let at = Date.parse(from); at <= Date.parse(to); at += DAY) days.push(new Date(at).toISOString().slice(0, 10));
    const models = month.models.map(([key, ...use]) => spent(key, key.split('/')[1], use, { driverKind: key.slice(6).split('/')[0] }));
    const share = days.map((day, index) => ([0, 6].includes(new Date(day).getUTCDay()) ? 0.25 : 1) * (1 + 0.45 * Math.sin(index * 1.7)) * (0.7 + index / days.length)), whole = share.reduce((sum, one) => sum + one, 0);
    const all = spent('', '', [0, 1, 2].map((at) => models.reduce((sum, model) => sum + [model.turns, model.input / 0.2, model.costUsd][at], 0)));
    const totals = { ...all, unpriced: 0, tools: all.turns * 6, activeDays: days.length - 5, days: days.length };
    return {
      from, to, timeZone: 'UTC', unit: 'day', totals, previous: { ...totals, turns: Math.round(all.turns * 0.86), costUsd: all.costUsd * 0.88 }, hours: Array.from({ length: 7 }, (_, day) => Array.from({ length: 24 }, (_, hour) => (day % 6 && hour > 7 && hour < 19 ? 3 + ((day * hour) % 7) : 0))),
      buckets: days.map((start, index) => {
        const part = share[index] / whole;
        return { ...spent('', '', [Math.round(all.turns * part), all.input / 0.2 * part, all.costUsd * part]), start, unpriced: 0, models: Object.fromEntries(models.map((model) => [model.key, model.input / 0.2 * part])), modelCosts: Object.fromEntries(models.map((model) => [model.key, model.costUsd * part])) };
      }),
      models, bots: month.bots.map(([name, ...use]) => spent(`bot:${botId(name)}`, name, use)), people: month.people.map(([name, ...use]) => spent(`user:${person(name).email}`, person(name).email, use)), engines: [], routines: [], departments: [],
    };
  };
  const replies = {
    '/api/auth/session': { kind: 'session', id: 'ada', label: 'Chrome on Mac', email: you, scopes: ['admin', 'client'], expiresAt: 0, cloudHome: true, ...(team ? { team: { id: team.id, name: team.name, role: 'owner' }, openedThreads: [] } : {}) },
    ...(team ? { '/api/team/people': { people, directMessages: true }, '/api/team/direct': { chats: [] }, '/api/needs-you': { items: [] }, '/api/board': { items, you } } : {}),
    ...answers,
  };
  const asSeen = (bot) => {
    if (team && bot.defaultBot) { bot.defaultBot = { person: you }; for (const task of bot.tasks ?? []) task.private = true; }
    else if (team) { Object.assign(bot, { createdBy: you, yourAccess: 'edit', access: { everyone: 'chat', people: {} } }); for (const task of bot.tasks ?? []) Object.assign(task, task.threadId === bot.threadId ? { sharedChat: true } : { private: true }); }
    Object.assign(bot, changes[bot.name]);
  };
  window.fetch = async (input, init) => {
    const { pathname, searchParams } = new URL(input?.url ?? input, location.href), reads = (init?.method ?? 'GET') === 'GET';
    if (!reads && pathname === '/api/config') return window.fetch(pathname);
    if (!reads && pathname.startsWith('/api/presence/')) return json({});
    if (reads && pathname in replies) return json(replies[pathname]);
    if (month && pathname === '/api/usage/insights') return json(insights(searchParams.get('from'), searchParams.get('to')));
    const answer = await ask.call(window, input, init);
    const opened = /^\/api\/bots\/./.test(pathname) && /json/.test(answer.headers.get('content-type') ?? '');
    if (!answer.ok || !(opened || (reads && /^\/api\/(config|bots|instances)$/.test(pathname)))) return answer;
    const body = await answer.json();
    if (opened) { if (body.bot) asSeen(body.bot); return json(body); }
    if (pathname === '/api/instances') {
      body.claudeSignIn = 'in-app';
      if (noAi) for (const { snapshot } of body.instances ?? body) if (snapshot.state === 'available') { snapshot.authenticated = false; delete snapshot.account; }
      return json(body);
    }
    if (pathname === '/api/config') return json({ ...body, cloudHome: true, ...(team ? { team } : {}) });
    body.bots.forEach(asSeen);
    return json({ ...body, ...answers.bots });
  };
  const root = Object.assign(document.createElement('div'), { id: 'root' });
  document.getElementById('root').replaceWith(root);
  await import(`/scripts/testing/threads-preview.tsx?again=${Date.now()}`);
}
const DONE = { 'omb.cloudWelcome.done': '1' };
const cloud = (options = {}) => [`js=(${asCloud})(${JSON.stringify(options)})`, 'until=document.querySelector("[data-sidebar-bot-row]")', 'wait=900'];
const team = (options = {}) => cloud({ team: TEAM, people: PEOPLE, ...options });
const only = (...names) => ({ access: { everyone: 'none', people: Object.fromEntries(names.map((name) => [`${name}@example.com`, 'chat'])) } });
const settings = (page) => ['name=Ada', 'wait=400', 'name=Settings', 'wait=900', `name=${page}`, 'wait=900'];

export const PICTURES = {
  'cloud-setup': { width: 1000, height: 740, crop: '[data-cloud-welcome]', pad: -6, steps: [...cloud({ noAi: true }), 'name=Continue', 'wait=700'] },
  'who-can-see': {
    width: 1000, height: 940, storage: DONE, crop: '[data-share-bot]', pad: -6,
    steps: [...team({ bots: { Scout: only('priya', 'leo') } }), 'name=Team', 'wait=900', 'name=Scout', 'wait=900', 'name=Share', 'wait=700',
      'until=document.querySelector("[data-share-bot]").innerText.startsWith("Share Scout")'],
  },
  'team-work': {
    width: 1100, height: 620, storage: DONE, crop: '[data-inbox-panel]', pad: 0,
    steps: [...team({ work: [
      { title: 'Write the workshop announcement', to: 'Nib', reviewer: 'Ada', phase: 'review', due: '3-03' },
      { title: 'Ask the Old Mill about parking', to: 'Priya', phase: 'accepted', due: '3-04' },
      { title: 'Find a supplier for 24 aprons', to: 'Scout', state: 'working', phase: 'assigned', due: '3-05' },
      { title: 'Load the wheels into the van', to: 'Leo', phase: 'assigned', due: '3-13' },
      { title: 'Price table for April', to: 'Sigma', state: 'done', phase: 'approved', done: '2-26' },
      { title: 'Keep classes to 12 seats', state: 'done', decision: true, done: '2-25' },
    ] }), 'name=Inbox', 'wait=700', '[data-inbox-view-tab=team]', 'wait=500', 'name=Wider', 'wait=700'],
  },
  'team-people': {
    width: 1000, height: 880, storage: DONE, crop: '[data-access-overview]', pad: [16, 16, -28, 16],
    steps: [...team({ bots: { Postie: only('priya'), Scout: only('priya', 'leo'), Vera: only('mina') } }), ...settings('People'), 'js=void document.querySelector("[data-access-overview]").scrollIntoView({ block: "end" })', 'wait=300'],
  },
  'team-usage': {
    width: 1000, height: 900, storage: DONE, crop: 'section:has(> [data-testid=insight-breakdown])', pad: 0,
    steps: [...team({ month: {
      people: [['Ada', 212, 9_400_000, 18.6], ['Priya', 164, 6_900_000, 12.4], ['Leo', 71, 2_800_000, 5.2], ['Mina', 38, 1_500_000, 2.9]],
      models: [['model:claudeAgent/claude-sonnet-5-5', 402, 17_800_000, 35.8], ['model:claudeAgent/claude-haiku-4-5', 83, 2_800_000, 3.3]],
      bots: [['Scout', 170, 8_200_000, 15.9], ['Nib', 121, 4_700_000, 9.2], ['Sigma', 88, 3_600_000, 7.1], ['Postie', 106, 4_100_000, 6.9]],
    } }), ...settings('Spending'), 'wait=600',
      'js=(() => { const list = document.querySelector("section:has([data-testid=insight-breakdown]) select"); list.value = "people"; list.dispatchEvent(new Event("change", { bubbles: true })); })()', 'wait=500'],
  },
};
