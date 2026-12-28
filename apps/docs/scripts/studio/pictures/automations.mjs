// The automations pages. Postie's morning brief is set up for real in seeds/bots.mjs.
import { chat } from './bots.mjs';

/** Starts the app again in the same tab, so it asks for everything anew. */
async function startAgain() {
  const root = Object.assign(document.createElement('div'), { id: 'root' });
  document.getElementById('root').replaceWith(root);
  await import(`/scripts/testing/threads-preview.tsx?again=${Date.now()}`);
}
/** `answer` runs in the page and changes what the server says; the app then starts again with it. */
const told = (answer, data) => [`js=(${answer})(${JSON.stringify(data)})`, `js=(${startAgain})()`, 'until=document.querySelector("#root textarea")', 'wait=700'];

/** Runs in the page. What waits in the Inbox is only shown: bots really held at work would show in every other picture. */
function waiting(lines) {
  const ask = window.fetch;
  window.fetch = async (input, init) => {
    if (new URL(input.url ?? input, location.href).pathname !== '/api/inbox') return ask(input, init);
    const { bots } = await (await ask('/api/bots')).json();
    const rows = lines.map(({ bot, title, ago, ...line }, index) => {
      const { id, mainThreadId } = bots.find(({ name }) => name === bot);
      return { id: `line-${index}`, unread: true, from: { name: bot, botId: id }, origin: { botId: id, threadId: title ? `chat-${index}` : mainThreadId, title: title ?? 'Main', messageId: `line-${index}` }, at: Date.now() - ago * 60_000, ...line };
    });
    return new Response(JSON.stringify({ botId: null, threadId: null, rows, anchor: null }), { headers: { 'content-type': 'application/json' } });
  };
}
const QUESTION = 'Both Saturdays are free. Which one should I book?', DATES = ['21 March', '28 March'];
const LINES = [
  { bot: 'Dev', title: 'Booking form', ago: 2, kind: 'ask', tab: 'needs-you', text: 'git push origin fix/booking-email',
    card: { title: 'Approval needed', subtitle: 'git push origin fix/booking-email', options: ['Allow', 'Deny'], requestId: 'ask-1', requestType: 'permission', tool: 'Bash' } },
  { bot: 'Scout', title: 'Second class', ago: 6, kind: 'ask', tab: 'needs-you', text: QUESTION,
    card: { title: 'Your bot has a question', subtitle: QUESTION, options: DATES, requestId: 'ask-2', requestType: 'question', questionRequest: { version: 1, questions: [{ question: QUESTION, header: 'Which Saturday', options: DATES.map((label) => ({ label })) }] } } },
  { bot: 'Sigma', ago: 24, kind: 'result', tab: 'info', text: '46 sign-ups, up from 31' },
];

/** Runs in the page: a history of runs, which a studio that began a minute ago cannot have. */
function ranBefore(said) {
  const ask = window.fetch;
  /** The last `count` times a daily or weekly schedule came due. */
  const due = ({ time, weekdays }, count) => {
    const [hours, minutes] = time.split(':').map(Number), times = [];
    for (let back = 0; times.length < count; back += 1) {
      const day = new Date();
      day.setDate(day.getDate() - back);
      day.setHours(hours, minutes, 0, 0);
      if (day < Date.now() && weekdays.includes(day.getDay())) times.push(day.getTime());
    }
    return times;
  };
  window.fetch = async (input, init) => {
    const answer = await ask(input, init);
    if (new URL(input.url ?? input, location.href).pathname !== '/api/routines' || (init?.method ?? 'GET') !== 'GET') return answer;
    const body = await answer.json();
    body.runs = body.routines.flatMap(({ id, name, prompt, botId, schedule }) => {
      const lines = said[name] ?? [];
      const times = schedule.type === 'interval' ? lines.map((_, index) => Date.now() - (0.6 + index * 3) * 3_600_000) : due(schedule, lines.length);
      return lines.map((output, index) => ({
        id: `${id}-${index}`, routineId: id, routineName: name, prompt, botId, target: 'bot', runOn: 'maus', attachments: [], durationMinutes: 15, status: 'completed', threadId: `${id}-run-${index}`,
        scheduledFor: times[index], createdAt: times[index], startedAt: times[index], finishedAt: times[index] + 50_000, output, report: { state: output ? 'posted' : 'quiet' },
      }));
    });
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  };
}
const RUNS = {
  'Morning brief': ['Three need a reply.', 'One needs you today.', '', 'Two need a reply.'],
  'Weekly numbers': ['46 sign-ups, up from 31 last week.'],
  'Glaze price watch': [''],
  'Newsletter draft': ['Tuesday’s newsletter is ready to read.'],
};
const page = ['name=Ada', 'wait=400', 'name=Automations', 'until=document.querySelector("[data-automation]")', 'wait=500'];

export const PICTURES = {
  automations: {
    width: 1120, height: 660, crop: 'main', pad: 0,
    steps: [...told(ranBefore, RUNS), ...page, `js=[...document.querySelectorAll('[data-automation] button')].find((one) => one.innerText === 'Morning brief').click()`, 'wait=700'],
  },
  'automation-card': {
    width: 1000, height: 640, steps: chat('Postie', 'Morning brief'), inside: 'main', pad: [24, 24, 40, 24],
    crop: ['text=Every weekday at 8, tell me which emails need me. Five lines at most.', '[data-trigger-card]', 'text=Done. Say “run it now” if you want to see the first one today.'],
  },
  'automation-event': {
    width: 1000, height: 820, crop: '[role=dialog][aria-modal=true]', pad: -1,
    steps: [...page, 'name=New', 'wait=700', 'name=Set it up yourself', 'wait=500', 'name=When another app sends something', 'wait=300', 'name=Continue', 'wait=700',
      `js=[...document.querySelectorAll('[role=dialog] button')].find((one) => one.innerText.trim() === 'Nib').click()`, '[role=dialog] textarea', 'type=Thank the customer for the order and tell them when it will be ready. Show me the email first.'],
  },
  inbox: { width: 1100, height: 560, steps: [...told(waiting, LINES), 'name=Inbox', 'until=document.querySelector("[data-tab=needs-you]")', 'wait=900'], crop: { x: 780, y: 0, width: 320, height: 500 } },
};
