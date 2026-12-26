import { settings } from './settings.mjs';

const seen = (text) => `until=document.body.innerText.includes(${JSON.stringify(text)})`;
const labelled = (label) => `until=document.querySelector(${JSON.stringify(`[aria-label="${label}"]`)})`;

/** The app's own look for computers that can't blur: pop-ups are solid, so nothing behind them shows through. */
const SOLID = 'js=void document.documentElement.toggleAttribute("data-software-rendering", true)';

/** Answers some of the page's own requests with made-up data, so a picture can show accounts nobody signed in to. */
const answer = (routes) => `js=(() => {
  const routes = ${JSON.stringify(routes)}, real = window.fetch;
  window.fetch = async (input, init) => {
    const { pathname } = new URL(typeof input === 'string' ? input : input.url ?? input.href, location.href);
    if (!(pathname in routes) || (init?.method ?? 'GET') !== 'GET') return real(input, init);
    const { on, body } = routes[pathname];
    const known = on ? await (await real(input, init)).json() : {};
    return new Response(JSON.stringify({ ...known, ...body }), { headers: { 'content-type': 'application/json' } });
  };
})()`;

const account = (id, alias) => ({ connected: true, status: 'ACTIVE', accounts: [{ id, alias, status: 'ACTIVE' }] });
/** The Apps window with Ada's three apps. The page keeps its first answer for half a minute, so it is asked again. */
const apps = [
  SOLID,
  answer({
    '/api/connectors/catalog': { on: true, body: { configured: true, mode: 'managed', setup: 'ready' } },
    '/api/connectors/connected': { body: { inventoryComplete: true, services: { gmail: account('ca_8f2k', 'ada@example.com'), googlecalendar: account('ca_3m7d', 'ada@example.com'), notion: account('ca_9q1x', 'Pottery studio') } } },
    '/api/browser-sites': { body: { running: true, sites: [] } },
  }),
  'name=Vera', 'wait=300', 'name=Connect apps', labelled('Refresh connection status'), 'wait=600', 'name=Refresh connection status', seen('3 connected'), 'wait=600',
];
const there = (selector) => `until=document.querySelector(${JSON.stringify(selector)})`;
const block = (name) => `[data-settings-block=${name}]`;
/** Changes a word the fake AI chose. */
export const reword = (from, to) => `js=(() => { const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); while (walk.nextNode()) walk.currentNode.data = walk.currentNode.data.replaceAll(${JSON.stringify(from)}, ${JSON.stringify(to)}); })()`;
const DIALOG = '[role=dialog][aria-modal=true]';

export const PICTURES = {
  'connect-apps': { width: 820, height: 690, steps: apps, crop: DIALOG, pad: -6 },
  'app-access': {
    width: 1000, height: 860, crop: DIALOG, pad: -6,
    steps: [...apps, 'key=Escape', 'wait=500', 'name=Postie', labelled("Open Postie's profile"), "name=Open Postie's profile", labelled('Bot settings'), 'wait=500', 'name=Bot settings', seen('Apps it can use'), 'wait=500', 'name=Apps it can use', seen('Signed-in sites'), 'wait=700'],
  },
  mcp: {
    width: 820, height: 860, crop: '[data-mcp-editor]', pad: 14,
    steps: [SOLID, 'name=Connect apps', labelled('Refresh MCP servers'), 'name=MCP servers', 'wait=500', 'name=Add MCP server', there('textarea[aria-label^="Server link"], [role=dialog] textarea'), 'type=https://mcp.weather-desk.example/mcp', 'wait=600'],
  },
  'google-client': {
    width: 1000, height: 900, crop: { x: 130, y: 288, width: 367, height: 392 },
    steps: [
      SOLID, 'name=Connect apps', there('[data-google-own-app]'), 'wait=600',
      ...['Gmail', 'Calendar', 'Sheets'].flatMap((name) => [`[data-app-tile=google] [role=switch][aria-label="${name}"]`, 'wait=200']),
      'wait=400', '[data-google-own-app] input[type=text]', 'type=482913047725-ada.apps.googleusercontent.com', '[data-google-own-app] input[type=password]', 'type=made-up-secret-value', 'wait=300',
      'js=(() => { document.activeElement.blur(); document.querySelector("[data-app-tile=google]").scrollIntoView(); })()', 'wait=400',
    ],
  },
  github: {
    width: 820, height: 760, crop: '[data-app-tile=github-sign-in]', pad: [10, 10, -2, 10],
    steps: [
      SOLID, answer({ '/api/github/sign-in': { body: { state: 'signing-in', code: 'WDJB-MJHT', verificationUrl: 'https://github.com/login/device', expiresAt: Date.now() + 15 * 60_000 } } }),
      'name=Connect apps', there('[data-app-tile=github-sign-in]'), seen('WDJB'), 'wait=600',
    ],
  },
  'ai-settings': {
    width: 1040, height: 800, crop: block('providers'), pad: 16,
    steps: [...settings('AI', '[data-settings-search]'), seen('More providers'), 'wait=500', reword('ada@example.test', 'ada@example.com')],
  },
  'model-picker': {
    width: 900, height: 640, crop: { x: 495, y: 0, width: 405, height: 262 },
    steps: ['name=Scout', 'wait=700', 'js=void [...document.querySelectorAll("button")].find((one) => one.innerText.startsWith("Sonnet") && one.getBoundingClientRect().y < 60).click()', seen('Thinking'), 'wait=500'],
  },
  spending: { width: 1040, height: 800, crop: { x: 290, y: 122, width: 645, height: 573 }, steps: [...settings('Spending', 'svg'), seen('Daily spend'), 'wait=1200'] },
};
