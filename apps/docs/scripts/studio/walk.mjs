// Visits many screens in one tab and saves each one's words and picture: .omb-scratch/studio/walk/NAME.{txt,png}
// node walk.mjs GROUP   (ADV=1 for Advanced mode). Used to check the docs against the app.
import { mkdirSync, writeFileSync } from 'node:fs';
import { open, play, SCRATCH } from './open.mjs';

const panel = (row) => ['name=Vera', 'wait=350', "name=Open Vera's profile", 'wait=600', 'name=Bot settings', 'wait=450', ...(row ? [`name=${row}`, 'wait=500'] : [])];
const settings = (page) => ['name=Ada', 'wait=250', 'name=Settings', 'wait=900', ...(page ? [`name=${page}`, 'wait=900'] : [])];
export const GROUPS = {
  menus: {
    'you-menu': ['name=Ada'], 'new-menu': ['name=New or share'], 'bot-menu': ['hover=name=Vera', 'name=Actions for Vera'], 'bot-menu-publish': ['hover=name=Vera', 'name=Actions for Vera', 'name=Publish'],
    'composer-menu': ['name=Vera', 'wait=300', 'name=Add'], 'thread-menu': ['name=Scout', 'wait=400', "name=Show Scout's conversations"], 'model-menu': ['name=Vera', 'wait=300', 'name=Sonnet'],
    'department-menu': ['hover=name=Studio', 'name=Actions for Studio department'], slash: ['name=Vera', 'wait=300', 'textarea', 'type=/', 'wait=500'], mention: ['name=MausBot', 'wait=300', 'textarea', 'type=@', 'wait=500'],
  },
  places: {
    palette: ['mod=k', 'wait=500'], automations: ['name=Ada', 'name=Automations', 'wait=1200'], inbox: ['name=Inbox', 'wait=900'], 'team-map': ['name=Ada', 'name=Team map', 'wait=1500'],
    'published-apps': ['name=Ada', 'name=Published apps', 'wait=1200'], 'skill-burgers': ['name=Ada', 'name=Skill Burgers', 'wait=1200'], phone: ['name=Ada', 'name=Connect your phone', 'wait=1200'], help: ['name=Ada', 'name=Help', 'wait=700'],
    'connect-apps': ['name=Connect apps', 'wait=1500'], 'skill-finder': ['name=Skill Finder', 'wait=1200'],
  },
  making: {
    'new-bot': ['name=New or share', 'name=New bot', 'wait=1000'], 'new-group': ['name=New or share', 'name=New group chat', 'wait=900'], 'new-department': ['name=New or share', 'name=Add department', 'wait=900'], import: ['name=New or share', 'name=Import', 'wait=900'],
    room: ['name=Spring workshop', 'wait=900'], library: ['name=Scout', 'wait=300', "name=Open Scout's profile", 'wait=600', 'name=Library', 'wait=700'], everyone: ['name=Everyone', 'wait=900'],
  },
  bot: Object.fromEntries([['settings', null], ['instructions', 'Instructions'], ['voice', 'Voice'], ['remembers', 'What it remembers'], ['skills', 'Skills'], ['folder', 'Working folder'], ['where', 'Where Vera works'], ['apps', 'Apps it can use'], ['vault', 'Vault'], ['access', 'Access'], ['check', 'Check before done'], ['connect', 'Connect']].map(([key, row]) => [`bot-${key}`, panel(row)])),
  settings1: Object.fromEntries([['overview', null], ['devices', 'Devices'], ['ai', 'AI'], ['vault', 'Vault'], ['spending', 'Spending'], ['import', 'Import & export']].map(([key, page]) => [`settings-${key}`, settings(page)])),
  settings2: Object.fromEntries([['people', 'People'], ['features', 'Features'], ['account', 'Your account'], ['plan', 'Plan & billing'], ['this-app', 'This app'], ['appearance', 'Appearance'], ['privacy', 'Privacy']].map(([key, page]) => [`settings-${key}`, settings(page)])),
  advanced: Object.fromEntries([['bots', 'You and your bots'], ['desktops', 'Desktops & browser'], ['data', 'Data'], ['general', 'General']].map(([key, page]) => [`settings-${key}`, settings(page)])),
};

const group = process.argv[2];
const out = `${SCRATCH}walk/`;
mkdirSync(out, { recursive: true });
const only = process.argv.slice(3);
const advanced = Boolean(process.env.ADV) || group === 'advanced';
for (const [name, steps] of Object.entries(GROUPS[group]).filter(([name]) => !only.length || only.includes(name))) {
  const page = await open({ scale: 1, height: 1000, advanced });
  try {
    await play(page, steps);
    const words = await page.evaluate('(document.querySelector("[role=dialog],[role=menu]") ? [...document.querySelectorAll("[role=dialog],[role=menu]")].map((e) => e.innerText).join("\\n---\\n") : document.body.innerText)');
    const controls = await page.controls();
    writeFileSync(`${out}${name}${process.env.ADV ? '-adv' : ''}.txt`, `# ${name}\n${words}\n\n## Controls\n${controls.join('\n')}\n`);
    await page.shot(`${out}${name}${process.env.ADV ? '-adv' : ''}.png`);
    console.log('ok', name);
  } catch (error) { console.log('!!', name, error.message); await page.shot(`${out}${name}-failed.png`).catch(() => {}); }
  await page.closeTab();
}
