// MausBot Cloud and teams. The studio is one computer with one person, so these pictures answer for the Cloud and the
// team with made-up people, from the page's first question on. Nothing real is reached.
import { OWNER } from '../story.mjs';

const TEAM = { id: 'team-ada', name: 'Ada’s Pottery', cloudPage: 'https://cloud.example/cloud' };
const PEOPLE = [
  { email: OWNER.email, name: OWNER.name, role: 'owner', you: true, here: true },
  { email: 'priya@example.com', name: 'Priya', role: 'member', here: true },
  { email: 'leo@example.com', name: 'Leo', role: 'member', here: false },
  { email: 'mina@example.com', name: 'Mina', role: 'admin', here: false },
];

/** Runs in the page before its own code. `team` and `people` make it a team's Cloud. By a bot's name, `bots` goes over what the server says of it; `work` is the team's list, `spent` its month in dollars and `limit` the most it may be; `directs` are the owner's chats with people; `noAi` signs every AI out, as on a new Cloud; `answers` are whole replies by path. */
function asCloud({ team, people = [], bots: changes = {}, work = [], spent, limit, directs = [], answers = {}, noAi }) {
  const { fetch: ask, EventSource: Live } = window;
  const json = (body) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  const you = people.find((person) => person.you)?.email ?? 'ada@example.com';
  const person = (name) => people.find((one) => one.name === name);
  const HOUR = 3_600_000, DAY = 24 * HOUR, now = Date.now();
  /** A day of the story's spring, "3-04": the next one, or for finished work the last one. */
  const spring = (date, past) => {
    const [month, day] = date.split('-').map(Number), at = new Date(new Date().getFullYear() - 1, month - 1, day, 12);
    while (at.getTime() < now) at.setFullYear(at.getFullYear() + 1);
    if (past) at.setFullYear(at.getFullYear() - 1);
    return at.getTime();
  };
  const board = async () => {
    const { bots, groups: [room] } = await (await ask.call(window, '/api/bots')).json(), botId = (name) => bots.find((bot) => bot.name === name)?.id;
    return { you, items: work.map(({ title, to, by = 'Ada', reviewer, state = 'ready', phase, due, done }, index) => {
      const who = person(to), at = done ? spring(done, true) : now - index * HOUR, waits = person(reviewer) ?? who;
      return {
        threadId: `work-${index}`, groupId: room.id, title, state, needs: [], labels: {}, attempts: 0, createdAt: at - DAY, updatedAt: at, createdBy: { kind: 'person', id: person(by).email, name: by },
        ...(waits ? { forPerson: { key: waits.email, name: waits.name } } : { forBotId: botId(to) }), ...(state === 'working' ? { holder: { botId: botId(to), since: at } } : {}),
        handoff: { phase, review: true, deliveries: phase === 'review' ? [{ by: botId(to) ?? who.name, at, text: '' }] : [], target: who ? { kind: 'person', key: who.email, name: who.name } : { kind: 'bot', id: botId(to) }, ...(due ? { dueAt: spring(due) } : {}) },
      };
    }) };
  };
  const month = () => {
    const groups = Object.entries(spent).map(([name, costUsd]) => (person(name) ? { key: `user:${person(name).email}`, label: person(name).email, costUsd } : { key: 'bot', label: name, costUsd }));
    const server = limit ? { monthlyUsd: limit } : {};
    return { groups, total: { costUsd: groups.reduce((sum, one) => sum + one.costUsd, 0), turns: 485 }, caps: { stops: 'everything', savedStops: 'everything', server, bots: {}, env: { stops: false, server: [], values: { server: {} } }, caps: [] } };
  };
  const replies = {
    '/api/auth/session': { kind: 'session', id: 'ada', label: 'Chrome on Mac', email: you, scopes: ['admin', 'client'], expiresAt: 0, cloudHome: true, ...(team ? { team: { id: team.id, name: team.name, role: 'owner' }, openedThreads: [] } : {}) },
    ...(team ? {
      '/api/team/people': { people, directMessages: true }, '/api/needs-you': { items: [] }, '/api/inbox': { rows: [] }, '/api/admin-activity': { entries: [] },
      '/api/team/direct': { chats: directs.map(({ from, text, mine = false, unread = false, ago }) => ({ email: person(from).email, at: now - ago * 60_000, unread, last: { text, mine } })) },
    } : {}),
    ...answers,
  };
  const asSeen = (bot) => {
    if (team && bot.defaultBot) bot.defaultBot = { person: you };
    else if (team) Object.assign(bot, { createdBy: you, yourAccess: 'edit', access: { everyone: 'chat', people: {} } });
    if (team && bot.tasks) {
      delete bot.section;
      const at = bot.messages?.at(-1)?.at;
      bot.tasks = bot.tasks.filter((task) => task.threadId === (bot.mainThreadId ?? bot.threadId)).map((task) => ({ ...task, private: true, ...(at ? { createdAt: at - DAY, updatedAt: at } : {}) }));
    }
    Object.assign(bot, changes[bot.name]);
  };
  window.EventSource = class extends Live {
    set onmessage(hear) {
      super.onmessage = ({ data, lastEventId }) => {
        const frame = JSON.parse(data);
        if (frame.bot) asSeen(frame.bot);
        hear({ data: JSON.stringify(frame), lastEventId });
      };
    }
  };
  window.fetch = async (input, init) => {
    const { pathname } = new URL(input?.url ?? input, location.href), reads = (init?.method ?? 'GET') === 'GET';
    if (!reads && pathname === '/api/config') return window.fetch(pathname);
    if (!reads && pathname.startsWith('/api/presence/')) return json({});
    if (reads && pathname in replies) return json(replies[pathname]);
    if (reads && team && pathname === '/api/board') return json(await board());
    if (reads && spent && pathname === '/api/usage') return json(month());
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
    if (pathname === '/api/config') return json({ ...body, cloudHome: true, ...(team ? { team, features: { ...body.features, teamLayout: true } } : {}) });
    body.bots.forEach(asSeen);
    return json({ ...body, ...answers.bots });
  };
}
const cloud = (options = {}) => ({ init: `(${asCloud})(${JSON.stringify(options)})` });
const team = (options = {}) => ({ ...cloud({ team: TEAM, people: PEOPLE, ...options }), storage: { 'omb.cloudWelcome.done': '1' }, ready: 'document.querySelector("[data-sidebar-bot-row]")' });
const shared = (everyone, people = {}) => ({ access: { everyone, people: Object.fromEntries(Object.entries(people).map(([name, level]) => [`${name}@example.com`, level])) } });
const account = (page) => ['[data-sidebar-account]', 'wait=400', `[data-menu-key=${page}]`, 'wait=1200'];

export const PICTURES = {
  'cloud-setup': { width: 1000, height: 740, crop: '[data-cloud-welcome]', pad: -6, ...cloud({ noAi: true }), ready: 'document.querySelector("[data-cloud-welcome]")', steps: ['wait=900', 'name=Continue', 'wait=700'] },
  'team-home': {
    width: 1080, height: 720,
    ...team({ directs: [{ from: 'Priya', text: 'I can bring the glazes on Thursday', unread: true, ago: 12 }] }),
    steps: ['wait=1500'],
  },
  'who-can-see': {
    width: 900, height: 760, crop: '[role=dialog][aria-modal=true]', pad: 24,
    ...team({ bots: { Scout: shared('none', { priya: 'chat', leo: 'edit' }) } }),
    steps: ['text=Scout', 'wait=900', 'name=Share', 'wait=700'],
  },
  'team-work': {
    width: 1080, height: 520, crop: '[data-work-panel]', pad: 0,
    ...team({ work: [
      { title: 'Write the workshop announcement', to: 'Nib', reviewer: 'Ada', phase: 'review', due: '3-03' },
      { title: 'Choose the glazes for spring', to: 'Ada', by: 'Priya', phase: 'accepted', due: '3-06' },
      { title: 'Ask the Old Mill about parking', to: 'Priya', phase: 'accepted', due: '3-04' },
      { title: 'Find a supplier for 24 aprons', to: 'Scout', state: 'working', phase: 'assigned', due: '3-05' },
      { title: 'Load the wheels into the van', to: 'Leo', phase: 'assigned', due: '3-13' },
      { title: 'Price table for April', to: 'Sigma', state: 'done', phase: 'approved', done: '2-26' },
    ] }),
    steps: account('work'),
  },
  'team-people': {
    width: 1080, height: 700, crop: 'main', pad: 0,
    ...team({ spent: { Ada: 18.6, Priya: 12.4, Leo: 5.2, Mina: 2.9, bots: 4.3 }, limit: 100, bots: { Scout: shared('none', { priya: 'chat', leo: 'edit' }), Postie: shared('none') } }),
    steps: account('team'),
  },
  'team-apps': {
    width: 1080, height: 560, crop: 'main', pad: 0,
    ...team({ answers: {
      '/api/team/my-connections': {
        team: { id: TEAM.id, name: TEAM.name }, canAddApps: true, shared: { apps: [{ slug: 'notion', name: 'Notion' }], mcp: ['kiln-bookings'] }, mcp: [],
        apps: [{ slug: 'gmail', name: 'Gmail', connected: true, accounts: [{ id: 'one', alias: OWNER.email, status: 'ACTIVE' }] }, { slug: 'googlecalendar', name: 'Google Calendar', connected: true, accounts: [{ id: 'two', alias: OWNER.email, status: 'ACTIVE' }] }],
      },
      '/api/connectors/connected': { services: { notion: { connected: true, accounts: [{ id: 'three', alias: TEAM.name, status: 'ACTIVE' }] }, gmail: { connected: true, own: true }, googlecalendar: { connected: true, own: true } } },
      '/api/mcp/servers': { servers: [{ name: 'kiln-bookings', type: 'http', url: 'https://kiln.example/mcp', headerKeys: [], enabled: true, scope: 'team' }] },
    } }),
    steps: ['[data-sidebar-nav=apps]', 'wait=1200'],
  },
};
