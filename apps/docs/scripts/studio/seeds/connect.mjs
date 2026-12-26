// What the pictures of apps and spending need beyond the story: which bots use which apps, and a month of use.
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const USES = { inbox: ['gmail', 'googlecalendar'], travel: ['googlecalendar'], editor: ['notion'], research: ['notion'], checker: [], coder: [], analyst: [] };

const HOUR = 3_600_000, DAY = 24 * HOUR;
const CLAUDE = { instanceId: 'claude', driverKind: 'claudeAgent', model: 'claude-sonnet-5-5' };
const CHATGPT = { instanceId: 'codex', driverKind: 'codex', model: 'gpt-5.6-sol' };
/** A usual week: on which days (0 is Sunday) a bot works, how many turns, what one turn is worth in dollars, and what starts it. */
const WEEK = [
  { bot: 'inbox', on: [1, 2, 3, 4, 5], turns: [1, 1], worth: [0.07, 0.12], routine: 'Morning brief', at: 0 },
  { bot: 'inbox', on: [1, 2, 3, 4, 5], turns: [1, 3], worth: [0.05, 0.14] },
  { bot: 'chief', on: [1, 2, 3, 4, 5, 6], turns: [2, 5], worth: [0.05, 0.18] },
  { bot: 'research', on: [0, 1, 2, 3, 4, 5, 6], turns: [3, 3], worth: [0.02, 0.03], routine: 'Glaze price watch', at: 1 },
  { bot: 'research', on: [1, 3, 4], turns: [1, 3], worth: [0.16, 0.42] },
  { bot: 'editor', on: [1, 2, 4], turns: [1, 3], worth: [0.05, 0.13] },
  { bot: 'checker', on: [1, 2, 4], turns: [1, 1], worth: [0.03, 0.07] },
  { bot: 'analyst', on: [5], turns: [2, 3], worth: [0.12, 0.26], ai: CHATGPT },
  { bot: 'coder', on: [2, 3], turns: [2, 5], worth: [0.24, 0.62] },
  { bot: 'travel', on: [0, 6], turns: [1, 2], worth: [0.08, 0.2] },
];

export async function fill({ api, bots, chief, dataDir }) {
  for (const [bot, apps] of Object.entries(USES)) {
    await api('PATCH', `/api/bots/${bots[bot]}`, { connectorScopes: { apps: Object.fromEntries(apps.map((app) => [app, 'write'])) } });
  }

  const known = new Map((await api('GET', '/api/bots')).bots.map((bot) => [bot.id, bot]));
  let seed = 20260314;
  const between = ([low, high]) => { seed = (seed * 48271) % 2147483647; return low + (seed / 2147483647) * (high - low); };
  const now = Date.now(), files = {};
  mkdirSync(join(dataDir, 'usage'), { recursive: true });
  for (let ago = 30; ago >= 0; ago -= 1) {
    // The studio's clock says nine or ten in the morning, so a day of work is the nine hours after this time of day.
    const day = now - ago * DAY, busy = ago < 9 ? 1.35 : 1;
    for (const { bot, on, turns, worth, routine, at, ai = CLAUDE } of WEEK) {
      if (!on.includes(new Date(day).getDay())) continue;
      const { id, name, threadId, section } = known.get(bot === 'chief' ? chief : bots[bot]);
      for (let turn = Math.round(between(turns) * (routine ? 1 : busy)); turn > 0; turn -= 1) {
        const time = day + (at === undefined ? between([0.2, 8.5]) : at + 3 * (turn - 1) - 1) * HOUR;
        if (time > now) continue;
        const costUsd = Number(between(worth).toFixed(4)), input = Math.round(costUsd * 410_000);
        const row = {
          at: new Date(time).toISOString(), botId: id, botName: name, threadId, ...ai, input, cachedInput: Math.round(input * between([0.72, 0.9])), output: Math.round(costUsd * 13_000),
          costUsd, costSource: 'estimated', billing: 'subscription', trigger: routine ? { kind: 'routine', routineId: routine.toLowerCase().replaceAll(' ', '-'), label: routine } : { kind: 'owner' }, ...(section ? { section } : {}),
        };
        (files[row.at.slice(0, 7)] ??= []).push(row);
      }
    }
  }
  for (const [month, rows] of Object.entries(files)) {
    appendFileSync(join(dataDir, 'usage', `${month}.jsonl`), rows.sort((a, b) => a.at.localeCompare(b.at)).map((row) => `${JSON.stringify(row)}\n`).join(''), { mode: 0o600 });
  }
}
