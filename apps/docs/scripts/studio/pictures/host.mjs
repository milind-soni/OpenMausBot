// The two pictures for people who run a server or write code.
import { api } from '../ask.mjs';
import { handle } from '../open.mjs';
import { settings } from './bots.mjs';

export const PICTURES = {
  devices: {
    url: '/devices-preview.html?devices=full&place=cloud&skin=midnight', ready: 'document.body.innerText.includes("Phones and tablets")', width: 1000, height: 860,
    crop: ['text=Phones and tablets', 'text=Studio Mac mini'], pad: [18, 46, 36, 24],
    steps: ['js=void (matchMedia("(prefers-color-scheme: dark)").matches || location.replace(location.href.replace("midnight", "daylight")))', 'wait=600', 'until=document.body.innerText.includes("Phones and tablets")', 'wait=700'],
  },
  'bot-api': {
    before: () => api('POST', `/api/bots/${handle().bots.checker}/bot-api`, { enabled: false }),
    after: () => api('POST', `/api/bots/${handle().bots.checker}/bot-api`, { enabled: false }),
    width: 1000, height: 760, crop: '[role=dialog][aria-modal=true]', pad: -6,
    steps: [...settings('Vera', 'Connect'), 'wait=700', 'name=Let apps talk to this bot', 'until=document.body.innerText.includes("curl -X POST")', 'wait=500',
      `js=(() => { const code = [...document.querySelectorAll('[role=dialog] *')].filter((one) => one.innerText?.startsWith('curl -X POST')).at(-1); code.innerHTML = code.innerHTML.replace(/127\\.0\\.0\\.1:\\d+/, '127.0.0.1:8800'); })()`],
  },
};
