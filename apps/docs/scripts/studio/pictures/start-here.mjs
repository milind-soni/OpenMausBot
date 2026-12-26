import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { api, release, stage, strike, turn } from '../ask.mjs';

export const PICTURES = {
  window: {
    width: 1240, height: 780, steps: ['name=Scout', 'wait=700'],
    // Where the "How MausBot works" map puts its numbers.
    marks: {
      bots: { crop: ['text=Home', 'text=Checker'], pad: [10, 160, 18, 20] },
      chat: { crop: ['text=Compare the three venue quotes in this folder. We need 24 seats, a sink, and parking.', '[data-tour=composer]'], pad: [20, 12, 12, 12] },
      ai: { crop: '[data-tour=model]', pad: 4 },
      computer: { crop: '[data-tour=computer]', pad: 4 },
      apps: { crop: 'name=Connect apps', pad: 2 },
      automations: { crop: 'name=Ada', pad: 5 },
      approvals: { crop: 'name=Inbox', pad: 5 },
    },
  },
};

const newChat = ['name=MausBot', 'wait=300', "name=Show MausBot's conversations", 'wait=400', 'name=New conversation', 'wait=900'];
const STUDIOS = 'Studio,Price,Length,Seats,Page\nHarbour Lane,38,2 h,14,https://harbour-lane.example\nRiverside,42,2 h,12,https://riverside.example\nOld Bakery,45,2 h,10,https://old-bakery.example\nThe Barn,48,2.5 h,10,https://the-barn.example\nStation Road,52,3 h,8,https://station-road.example\n';

const quiet = (on) => api('PUT', '/api/config', { features: { skillBurger: !on } });

export const CLIPS = {
  'first-message': {
    width: 1000, height: 580, crop: 'main', pad: 0, setup: newChat,
    steps: ['rest=700', 'press=textarea', 'write=I’m starting a pottery class for beginners. Give me three name ideas.', 'rest=450', 'key=Enter', 'away', 'rest=7500'],
  },
  'real-job': {
    before: () => { stage('job'); return quiet(true); },
    after: () => { strike(); return quiet(false); },
    width: 1000, height: 704, crop: 'main', pad: 0, setup: [...newChat, 'textarea', 'type=What do other studios charge for a beginner class? Compare five'],
    steps: [
      'rest=500', 'write= and save a spreadsheet.', 'rest=500', 'key=Enter', 'away',
      async () => writeFileSync(join((await turn('What do other studios charge')).cwd, 'class-prices.csv'), STUDIOS),
      'rest=2200', () => release('job-1'), 'rest=1900', () => release('job-2'), 'rest=1500', () => release('job-3'), 'rest=1500', () => release('job-4'), 'rest=6500',
    ],
  },
  'schedule-it': {
    before: () => stage('weekly'),
    after: async () => {
      strike();
      const { routines } = await api('GET', '/api/routines');
      for (const { id, name } of routines) if (name === 'Class price check') await api('DELETE', `/api/routines/${id}`);
      const { bots } = await api('GET', '/api/bots');
      const { id, tasks } = bots.find((bot) => bot.name === 'MausBot');
      const [used] = tasks.filter(({ title }) => title === 'Class prices').sort((one, other) => other.lastThreadOrderAt - one.lastThreadOrderAt);
      await api('POST', `/api/bots/${id}/tasks/delete`, { threadIds: [used.threadId] });
    },
    width: 1000, height: 640, crop: 'main', pad: 0, setup: ['name=MausBot', 'wait=300', "name=Show MausBot's conversations", 'wait=400', 'name=Class prices', 'wait=900'],
    steps: ['rest=900', 'press=textarea', 'write=Check these every Monday at 9. Tell me only if a price changed.', 'rest=400', 'key=Enter', 'away', 'rest=1800', () => release('weekly'), 'rest=6000'],
  },
  'add-bot': {
    before: () => stage('addBot'),
    after: async () => {
      strike();
      const { bots } = await api('GET', '/api/bots');
      for (const { id, name } of bots) if (name === 'Clay') await api('DELETE', `/api/bots/${id}`);
    },
    width: 1060, height: 680, setup: newChat,
    steps: ['rest=500', 'press=textarea', 'write=Make me a bot that keeps track of our clay and glaze stock. Call it Clay.', 'rest=400', 'key=Enter', 'away', 'rest=1800', () => release('addBot'), 'rest=4200', 'press=name=Clay', 'rest=2600'],
  },
};
