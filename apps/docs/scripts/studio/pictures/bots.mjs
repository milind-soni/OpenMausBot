import { ask, rearm, release, send } from '../ask.mjs';

/** One row of a bot's settings, open in the panel beside the chat. */
export const settings = (bot, row) => [`name=${bot}`, 'wait=350', `name=Open ${bot}'s profile`, 'wait=600', 'name=Bot settings', 'wait=450', ...(row ? [`name=${row}`, 'wait=500'] : [])];

/** Opens one of a bot's other chats, and puts the bot back on its main one behind this window, where the next picture expects it. */
export const chat = (bot, title) => [`js=(${stayOnMain})()`, `name=Expand ${bot} threads`, 'wait=300', `name=${title}`, 'wait=900'];
function stayOnMain() {
  const ask = window.fetch;
  window.fetch = async (input, init) => {
    const answer = await ask(input, init);
    const [, bot] = /^\/api\/bots\/([\w-]+)\/tasks\/[\w-]+$/.exec(new URL(input.url ?? input, location.href).pathname) ?? [];
    if (bot && init?.method === 'POST') {
      const { bots } = await (await ask('/api/bots')).json();
      await ask(`/api/bots/${bot}/tasks/${bots.find(({ id }) => id === bot).mainThreadId}?seen=0`, { method: 'POST' });
    }
    return answer;
  };
}

/** Headless Chrome draws a sandboxed page at half its width when the picture is twice its size. */
const wholePage = `js=HTMLIFrameElement.prototype.setAttribute = function (name, value) { Element.prototype.setAttribute.call(this, name, name === 'sandbox' ? value + ' allow-same-origin' : value); }, undefined`;

/** Runs in the page: a microphone and a voice service that answer, so the app's own call goes live without either. */
function answerCalls(caption) {
  const ask = window.fetch;
  navigator.mediaDevices.getUserMedia = async () => Object.assign(new MediaStream(), { getAudioTracks: () => [], getTracks: () => [] });
  window.RTCPeerConnection = class extends EventTarget {
    iceGatheringState = 'complete'; connectionState = 'connected'; localDescription = { sdp: 'v=0' };
    createDataChannel() { return (this.events = { readyState: 'open', send() {}, close() {} }); }
    async createOffer() { return { type: 'offer', sdp: 'v=0' }; }
    async setLocalDescription() {}
    async setRemoteDescription() { setTimeout(() => this.events.onmessage({ data: JSON.stringify({ type: 'session.output_transcript.delta', delta: caption }) }), 300); }
    addTrack() {} close() {}
  };
  window.fetch = async (input, init) => {
    const { pathname } = new URL(input.url ?? input, location.href);
    if (!pathname.startsWith('/api/live/')) return ask(input, init);
    const { botId, threadId } = init?.body ? JSON.parse(init.body) : {};
    return new Response(JSON.stringify({ call: { callId: 'call', status: 'active', client: 'desktop', botId, threadId }, transport: { type: 'webrtc', sdp: 'v=0' } }), { headers: { 'content-type': 'application/json' } });
  };
}

/** Runs in the page: a page shared with Ada alone, which needs no account, shown as one shared by link. */
function sharedByLink() {
  const ask = window.fetch;
  window.fetch = async (input, init) => {
    const answer = await ask(input, init);
    if (!/^\/api\/(bots|threads)/.test(new URL(input.url ?? input, location.href).pathname) || !answer.headers.get('content-type')?.includes('json')) return answer;
    const text = (await answer.text()).replace(/"[^"]*\/api\/published-pages\/([\w-]+)\/?"/g, '"https://$1.mausbot.page/"').replace(/,?"visibility":"owner"/g, '');
    return new Response(text, { status: answer.status, headers: { 'content-type': 'application/json' } });
  };
}

export const PICTURES = {
  'approval-card': {
    before: async () => {
      rearm('push');
      await send('Dev', 'Push it to GitHub and open a pull request.');
      await ask('open a pull request', 'Bash', { command: 'git push origin fix/booking-email', description: 'Push the fix to GitHub' });
    },
    after: () => release('push'),
    width: 1000, height: 640, steps: ['name=Dev', 'wait=500'], crop: ['text=Approval required', '[data-tour=composer]'], pad: [26, 16, 16, 16],
  },
  'undo-line': { width: 900, height: 640, steps: ['name=Scout', 'wait=300', "name=Show Scout's conversations", 'wait=300', 'name=Glaze suppliers', 'wait=600'], crop: ['text=Good list. Do it exactly like this every time I ask for suppliers.', '[data-applied-change]', 'text=I will. From now on I check price, delivery time and lead-free, and put the links in one file.'], pad: [24, 24, 40, 30], inside: 'main' },
  memory: {
    width: 1000, height: 760, crop: '[role=dialog][aria-modal=true]', pad: -1,
    steps: [...chat('Scout', 'Glaze suppliers'), "name=Open Scout's profile", 'wait=600', 'name=Bot settings', 'wait=450', 'name=What it remembers', 'wait=600'],
  },
  skills: { width: 1000, height: 760, steps: [...settings('Scout', 'Skills'), 'js=document.activeElement.blur()'], crop: '[role=dialog][aria-modal=true]', pad: -1 },
  'live-call': { width: 1000, height: 700, steps: [`js=(${answerCalls})('It is free on 14 March. Shall I book it?')`, 'name=Scout', 'wait=600', 'name=Live call with Scout', 'wait=4600'], crop: 'main', pad: 0 },
  library: { width: 1100, height: 780, steps: ['name=Nib', 'wait=400', "name=Open Nib's profile", 'until=document.querySelector("[role=tab]")', 'wait=400', 'name=Library', 'wait=1400'], crop: ['[data-panel-card=pages]', '[data-panel-card=files] li:nth-child(3)'], pad: [44, 16, 4, 16] },
  'bot-app': { width: 1040, height: 640, steps: [wholePage, ...chat('Sigma', 'Price calculator'), 'wait=1200', 'name=Open page', 'wait=1500'], crop: 'main', pad: 0 },
  publish: { width: 1040, height: 640, steps: [wholePage, `js=(${sharedByLink})()`, ...chat('Nib', 'Workshop page'), 'wait=1200', 'name=Open page', 'wait=1500'], crop: 'main', pad: 0 },
};
