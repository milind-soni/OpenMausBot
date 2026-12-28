// Where bots work. The studio has no Mac app, browser, private desktop or phone, so these pictures start the real app a second
// time in the same tab and answer for what is missing, with screens drawn here. Nothing real starts and nothing is saved.
import { settings } from './bots.mjs';

/**
 * Runs in the page. `mac`: as the Mac app shows it. `config` and `bots` (by name) go over what the server says. `web`: the page
 * in a bot's browser. `desktop`: the screen of a private desktop. `sent`: the part of that screen (`[x, y, width, height]`) a
 * bot's last message carries as a picture.
 */
async function again({ mac, config = {}, bots = {}, web, desktop, sent = {} }) {
  const root = Object.assign(document.createElement('div'), { id: 'root' });
  document.getElementById('root').replaceWith(root);
  const json = (body) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  /** XHTML, or a part of it, as a JPEG at twice its size. */
  const draw = async (html, width, height, [x, y, w, h] = [0, 0, width, height]) => {
    const picture = new Image();
    picture.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><foreignObject width="100%" height="100%">${html}</foreignObject></svg>`)}`;
    await picture.decode();
    const canvas = Object.assign(document.createElement('canvas'), { width: w * 2, height: h * 2 });
    canvas.getContext('2d').drawImage(picture, -x * 2, -y * 2, width * 2, height * 2);
    return canvas.toDataURL('image/jpeg', 0.95);
  };
  let size, show = () => {};
  const { fetch: ask, EventSource: Events } = window;
  window.fetch = async (input, init) => {
    const { pathname } = new URL(input?.url ?? input, location.href);
    if (pathname.endsWith('/browser/action')) {
      const { type, width, height } = JSON.parse(init.body);
      if (type === 'resize') { size = { width, height }; show(); }
    }
    if (desktop && pathname.endsWith('/local-computer/screenshot')) return json({ image: await draw(desktop, 800, 500) });
    if (desktop && pathname.endsWith('/local-computer')) return json({
      mode: 'per-bot', max_instances: 2, image: true, create_supported: true, container: 'running', imageMatches: true, managed: true, network: 'loopback', security: 'hardened',
      persistence: 'durable', desktopReady: true, ready: true, problem: null, viewer_url: 'http://desktop.example', target_key: 'bot:desktop',
    });
    if (init?.method && init.method !== 'GET') return json({});
    const answer = await ask.call(window, input, init);
    if (!answer.ok || !/^\/api\/(config|bots)$/.test(pathname)) return answer;
    const body = await answer.json();
    if (pathname === '/api/config') return json({ ...body, ...config });
    for (const bot of body.bots) Object.assign(bot, bots[bot.name]);
    return json(body);
  };
  window.EventSource = Object.assign(function (url, options) {
    const { pathname, searchParams } = new URL(url, location.href);
    if (!web || !pathname.endsWith('/browser/live')) return new Events(url, options);
    const live = Object.assign(new EventTarget(), { close() {} });
    const tell = (name, data) => live.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(data) }));
    let seq = 0;
    size = { width: Number(searchParams.get('width')), height: Number(searchParams.get('height')) };
    show = async () => {
      const { width, height } = size, turn = ++seq, picture = await draw(web.page, width, height);
      if (turn === seq) tell('frame', { data: picture.split(',')[1], seq, metadata: { deviceWidth: width, deviceHeight: height } });
    };
    setTimeout(() => {
      tell('ready', { viewerId: 'ada' });
      tell('control', { held: false, owned: false });
      tell('tabs', { tabs: [{ tabId: '1', title: web.title, url: web.url, active: true }] });
      show();
    });
    return live;
  }, Events);
  if (mac) {
    const capabilities = {
      host: { platform: 'darwin', label: 'macOS', session: 'aqua', packaged: true }, windowChrome: 'native', screenPreview: { available: true, interaction: 'none' },
      dictation: { available: false, engine: 'none', onDevice: false }, localComputer: { available: true, support: 'supported', enabled: true, status: 'ready' },
    };
    const off = () => () => {};
    window.ogb = {
      platform: 'darwin', getCapabilities: async () => capabilities, onCapabilitiesChanged: off, remoteClient: { active: false, state: async () => ({ active: false }) },
      cloudAccount: { state: async () => ({ status: 'signed-out' }), onState: off, offer: async () => null }, desktopNotices: { state: async () => ({ seen: [], cloud: false }), seen: async () => {} },
    };
  }
  for (const [name, part] of Object.entries(sent)) {
    const body = await (await ask.call(window, await draw(desktop, 800, 500, part))).blob();
    const { path, mime } = await (await ask.call(window, `/api/attachments?uploadId=${crypto.randomUUID()}`, { method: 'POST', headers: { 'content-type': body.type }, body })).json();
    bots[name].messages.at(-1).attachments = [{ kind: 'image', path, mime }];
  }
  await import(`/scripts/testing/threads-preview.tsx?again=${Date.now()}`);
}

/** Runs in the page: phones side by side, each with the app in it and one bot's chat open. */
async function phones(screens, start) {
  const dark = matchMedia('(prefers-color-scheme: dark)').matches;
  document.body.innerHTML = `<div id="phones" style="display: flex; gap: 44px; width: max-content; padding: 32px 48px; background: ${dark ? '#1b1b1b' : '#efeeea'}"></div>`;
  const found = async (look) => { for (;;) { const one = look(); if (one) return one; await new Promise((next) => setTimeout(next, 120)); } };
  await Promise.all(screens.map(async ({ bot, ...options }) => {
    const phone = Object.assign(document.createElement('iframe'), { src: location.href });
    phone.style = `width: 390px; height: 690px; box-sizing: content-box; border: 9px solid ${dark ? '#303033' : '#1c1c1e'}; border-radius: 46px; box-shadow: 0 18px 40px #0000002e`;
    document.getElementById('phones').append(phone);
    await found(() => phone.contentDocument?.querySelector('#root textarea'));
    phone.contentWindow.eval(`(${start})(${JSON.stringify(options)})`);
    (await found(() => [...phone.contentDocument.querySelectorAll('#root [role=button]')].find((one) => one.innerText.startsWith(`${bot}\n`)))).click();
  }));
  document.body.dataset.ready = 'yes';
}

const BROWSER = { browserEngine: { kind: 'engine', engine: 'agent-browser', myChrome: true, serverSites: false } };
const anew = (options) => [`js=void (${again})(${JSON.stringify({ config: BROWSER, ...options })})`, 'until=document.querySelector("#root textarea")', 'wait=700'];

/** A conversation in place of a bot's main chat: what Ada says and what the bot answers, in turn. A line can also be a card. */
const chat = (...lines) => {
  const start = Date.now() - 4 * 60_000;
  const messages = lines.map((line, index) => {
    const at = start + index * 48_000;
    return {
      id: `place-${index}`, parentId: index ? `place-${index - 1}` : null, at, role: index % 2 ? 'bot' : 'user', kind: 'text', ...(typeof line === 'string' ? { text: line } : line),
      ...(index % 2 && typeof line === 'string' ? { turnId: `place-turn-${index}`, turnTerminal: true, turnSucceeded: true, turnCompletedAt: at } : {}),
    };
  });
  return { messages, activeLeafId: messages.at(-1).id, hasMore: false, unread: false };
};

const DAYS = [...Array(6).fill(''), ...Array.from({ length: 31 }, (_, day) => day + 1)];
const TAKEN = [1, 4, 7, 8, 11, 18, 21, 22, 25, 28];
const OLD_MILL = `<div xmlns="http://www.w3.org/1999/xhtml" class="mill"><style>
  .mill { box-sizing: border-box; height: 100%; padding: 22px 30px; background: #fbf7ef; color: #2c332d; font: 14px/1.45 "Avenir Next", "Segoe UI", sans-serif; }
  .mill header { display: flex; align-items: baseline; gap: 20px; padding-bottom: 14px; border-bottom: 1px solid #ddd3c0; font-size: 13px; color: #6d6a5c; }
  .mill header b { margin-right: auto; font: 600 21px Georgia, serif; color: #2f4a3a; }
  .mill h1 { margin: 20px 0 3px; font: 600 25px/1.2 Georgia, serif; } .mill p { margin: 0 0 16px; color: #6d6a5c; }
  .mill h2 { margin: 0 0 8px; font: 600 16px Georgia, serif; }
  .mill .days { display: grid; grid-template-columns: repeat(7, 1fr); gap: 5px; text-align: center; }
  .mill .days span { padding: 6px 0; border-radius: 8px; background: #fff; box-shadow: inset 0 0 0 1px #e6dece; font-weight: 500; }
  .mill .days i { font-style: normal; font-size: 11.5px; color: #8a8676; } .mill .days .none { background: none; box-shadow: none; }
  .mill .days .taken { background: #efe8da; box-shadow: none; color: #b0a996; text-decoration: line-through; } .mill .days .on { background: #2f6b4a; box-shadow: none; color: #fff; }
  .mill footer { display: flex; align-items: center; justify-content: space-between; margin-top: 16px; } .mill footer b { padding: 9px 16px; border-radius: 9px; background: #b5573a; color: #fff; font-weight: 600; }
</style>
  <header><b>The Old Mill</b><span>The room</span><span>Bookings</span><span>Find us</span></header>
  <h1>Book the mill room</h1><p>£240 a day · 30 seats · sink in the room · 12 parking spaces</p>
  <h2>March</h2>
  <div class="days">${['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((day) => `<i>${day}</i>`).join('')}${DAYS.map((day) => `<span class="${day === '' ? 'none' : TAKEN.includes(day) ? 'taken' : day === 14 ? 'on' : ''}">${day}</span>`).join('')}</div>
  <footer><span>Saturday 14 March is free.</span><b>Hold this day</b></footer>
</div>`;

/** A Linux desktop with the workshop's sign-up page in a phone-sized window, where one menu is wider than the screen. */
const DESKTOP = `<div xmlns="http://www.w3.org/1999/xhtml" class="desk"><style>
  .desk { position: relative; box-sizing: border-box; height: 100%; overflow: hidden; background: linear-gradient(160deg, #2b5876, #4e7f8f 55%, #8fb3a5); color: #23303a; font: 13px/1.4 "Avenir Next", "Segoe UI", sans-serif; }
  .desk .bar { display: flex; gap: 18px; height: 26px; align-items: center; padding: 0 14px; background: #1d2730; color: #e8eef2; font-size: 12.5px; }
  .desk .win { position: absolute; box-sizing: border-box; overflow: hidden; border-radius: 8px; background: #fff; box-shadow: 0 14px 36px #0b1a2466, 0 0 0 1px #0b1a2433; }
  .desk .win > b { display: flex; height: 28px; align-items: center; padding: 0 12px; background: #e9edf0; font-size: 12px; font-weight: 600; } .desk .win > b i { margin-left: auto; font-style: normal; letter-spacing: 7px; color: #7b8790; }
  .desk .files { display: grid; grid-template-columns: repeat(2, 1fr); gap: 16px 8px; padding: 18px 14px; text-align: center; font-size: 12px; } .desk .files span::before { content: ""; display: block; width: 50px; height: 40px; margin: 0 auto 6px; border-radius: 6px; background: #cfdde4; } .desk .files .folder::before { background: #e0a64e; } .desk .files .shot::before { background: linear-gradient(#fbf7ef 62%, #b5573a 62%); box-shadow: 0 0 0 1px #d6cbb6; }
  .desk .page { padding: 16px 18px; background: #fbf7ef; height: 100%; } .desk .page h1 { margin: 0 0 2px; font: 600 21px/1.2 Georgia, serif; } .desk .page p { margin: 0 0 12px; color: #6d6a5c; }
  .desk .page label { display: block; margin: 0 0 3px; font-size: 12px; font-weight: 600; } .desk .page em { display: block; margin: 0 0 11px; padding: 8px 11px; border-radius: 8px; background: #fff; box-shadow: inset 0 0 0 1px #d9cdb6; font-style: normal; white-space: nowrap; }
  .desk .page .wide { width: 330px; box-shadow: inset 0 0 0 2px #c2452d; } .desk .page strong { display: block; margin-top: 15px; padding: 10px; border-radius: 9px; background: #b5573a; color: #fff; text-align: center; }
</style>
  <div class="bar"><span>Applications</span><span>Browser</span><span>Files</span></div>
  <div class="win" style="left: 392px; top: 74px; width: 300px; height: 236px"><b>workspace<i>–□×</i></b><div class="files"><span class="folder">pictures</span><span class="shot">sign-up-phone.png</span><span>made-up-people.csv</span><span>notes.txt</span></div></div>
  <div class="win" style="left: 78px; top: 44px; width: 270px; height: 434px"><b>Sign up · Ada’s pottery<i>–□×</i></b><div class="page">
    <h1>Make your first bowl</h1><p>Saturdays from 14 March · £45</p>
    <label>Name</label><em>Rosa Field</em><label>Email</label><em>rosa@example.com</em>
    <label>Class</label><em class="wide">Beginners, Saturday 14 March, 10 am</em><label>How many seats?</label><em>1</em>
    <strong>Save my seat</strong>
  </div></div>
</div>`;

const PANEL = 'omb-computer-panel-width';
/** True in the page once a button with this label is there. */
const button = (label) => `[...document.querySelectorAll("button")].some((one) => one.innerText.startsWith(${JSON.stringify(label)}))`;

export const PICTURES = {
  'where-it-works': {
    width: 1000, height: 760, crop: ['[role=dialog][aria-modal=true] h2', '[role=dialog][aria-modal=true] [role=radiogroup]'], pad: [20, 23, 23, 23],
    steps: [...anew({ mac: true }), ...settings('Vera'), `until=${button('Where Vera works')}`, 'name=Where Vera works', 'wait=700', 'js=void (document.querySelector("[role=dialog][aria-modal=true]").style.borderRadius = 0)'],
  },
  browser: {
    width: 1128, height: 700, storage: { [PANEL]: '600' }, crop: ['main', '[data-computer-panel]'], pad: 0,
    steps: [
      ...anew({
        web: { title: 'Bookings · The Old Mill', url: 'https://old-mill.example/bookings', page: OLD_MILL },
        bots: { Scout: chat('Look at the websites of the Old Mill, Harbour Hall and The Annex. Which is free on Saturday 14 March, and what does each charge for the day?',
          '**The Old Mill and The Annex are free on the 14th.** Harbour Hall is taken.\n\n| Venue | 14 March | Per day |\n|---|---|---:|\n| **The Old Mill** | Free | £240 |\n| Harbour Hall | Taken | £190 |\n| The Annex | Free | £120 |\n\nThe Old Mill’s calendar is open in my browser. Shall I ask Tom to hold the day?') },
      }),
      'name=Scout', 'wait=500', "name=Bot's screen", 'wait=600', 'name=Browser', 'wait=1500',
    ],
  },
  'computer-panel': {
    width: 1128, height: 727, storage: { [PANEL]: '560' }, crop: ['main', '[data-computer-panel]'], pad: 0,
    steps: [
      ...anew({
        mac: true, desktop: DESKTOP, sent: { Dev: [78, 203, 270, 203] },
        bots: { Dev: { computer: 'vm', ...chat('On your desktop, open our sign-up page in a browser window the size of a phone. Fill it in with made-up details and send me a picture of anything that looks broken.',
          '**One thing looks broken.** On a phone, the **Class** menu is wider than the screen, so people can’t see its arrow.\n\nThe rest works. I signed up as Rosa Field and got the confirmation page. Want me to fix the menu?') } },
      }),
      'name=Dev', 'wait=500', "name=Bot's screen", 'wait=1800',
    ],
  },
  'add-server': {
    width: 1000, height: 760, crop: ['text=Your own server (SSH)', '[data-vps-connection] div:has(> input[placeholder=my-vps])'], pad: [20, 14, 20, 58],
    steps: [...anew({ mac: true }), 'name=Ada', 'wait=400', 'name=Settings', 'wait=900', 'name=AI', 'wait=900', 'name=Other services', 'wait=700', 'name=Computers and browser', 'wait=700',
      'input[placeholder=my-vps]', 'type=my-vps', 'js=void document.querySelector("input[placeholder=my-vps]").scrollIntoView({ block: "center" })', 'wait=300'],
  },
  'connect-phone': {
    url: '/devices-preview.html?devices=none&skin=midnight', ready: button('Add a phone'), width: 1000, height: 820, crop: '[data-add-card]', pad: 0,
    steps: ['js=void (matchMedia("(prefers-color-scheme: dark)").matches || location.replace(location.href.replace("midnight", "daylight")))', 'wait=400',
      `until=${button('Add a phone')}`, 'wait=400', 'name=Add a phone', `until=${button('Turn on and show code')}`, 'name=Turn on and show code', 'wait=1200'],
  },
  phone: {
    width: 960, height: 780, crop: '#phones', pad: 0,
    steps: [
      `js=void (${phones})(${JSON.stringify([
        { bot: 'Postie' },
        { bot: 'Dev', bots: { Dev: { busy: true, activity: 'waiting-on-you', ...chat('The booking form accepts an empty email. Fix it and show me the change.',
          'Fixed. The form now asks for a valid email before it sends, and all 48 tests pass. Want me to open a pull request?', 'Push it to GitHub and open a pull request.',
          { kind: 'options', card: { title: 'Approval needed', subtitle: 'git push origin fix/booking-email', options: ['Allow', 'Deny'], requestId: 'place-ask', requestType: 'permission', tool: 'Bash', allowSession: true } }) } } },
      ])}, ${again})`,
      'until=document.body.dataset.ready', 'wait=1500',
    ],
  },
};
