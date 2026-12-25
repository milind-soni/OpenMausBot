// Plays the AI's side of an approval or a question while a scene holds the bot at work.
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { connect as dial } from 'node:net';
import { join } from 'node:path';
import { handle, open, play } from './open.mjs';
import { SCENES } from './script.mjs';

const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const gate = (name) => join(handle().dataDir, 'gates', name);

/** Lets a scene's held call finish. `rearm` before playing the scene again. */
export const release = (name) => { mkdirSync(join(handle().dataDir, 'gates'), { recursive: true }); writeFileSync(gate(name), ''); };
export const rearm = (name) => rmSync(gate(name), { force: true });

const PARTS = ['stream.json', 'replies.json', 'tool-calls.json'];
const part = (name) => join(handle().dataDir, name);
/** Before a clip: closes the scene's gates, forgets the turn before it, and sets every other scene aside until `strike`.
 * The fake AI answers to a phrase anywhere in its prompt, and a prompt quotes the bot's other recent chats. */
export function stage(name) {
  const { says, calls = [] } = SCENES[name];
  for (const { hold, gate = name } of calls) if (hold) rearm(gate);
  rmSync(part('fake-claude-dump.json'), { force: true });
  for (const file of PARTS) {
    if (!existsSync(part(`${file}.all`))) copyFileSync(part(file), part(`${file}.all`));
    const scene = JSON.parse(readFileSync(part(`${file}.all`), 'utf8'))[says];
    writeFileSync(part(file), JSON.stringify(scene ? { [says]: scene } : {}));
  }
}
export const strike = () => PARTS.forEach((file) => { if (existsSync(part(`${file}.all`))) renameSync(part(`${file}.all`), part(file)); });

/** The turn whose message contains `says`, once the AI has it: `cwd` is the folder it works in. */
export async function turn(says) {
  const dump = join(handle().dataDir, 'fake-claude-dump.json');
  for (const end = Date.now() + 15_000; ;) {
    let now;
    try { now = JSON.parse(readFileSync(dump, 'utf8')); } catch { /* being written */ }
    if (now?.askSocket && existsSync(now.askSocket) && JSON.stringify(now.prompt ?? '').includes(says)) return now;
    if (Date.now() > end) throw new Error(`no turn is working on "${says}"`);
    await wait(80);
  }
}

/** Asks for `tool` in the turn whose message contains `says`; resolves once the card can be on screen. */
export async function ask(says, tool, input) {
  const { askSocket } = await turn(says);
  const socket = dial(askSocket);
  await new Promise((ready, fail) => { socket.once('connect', ready); socket.once('error', fail); });
  socket.write(`${JSON.stringify({ t: 'ask', id: `ask-${Date.now()}`, tool, input })}\n`);
  socket.unref();
  await wait(500);
}

/** Sends one message to a bot (or room) from a tab nobody pictures. */
export async function send(chat, text) {
  const page = await open({ scale: 1 });
  try { await play(page, [`name=${chat}`, 'wait=300', 'textarea', `type=${text}`, 'key=Enter', 'wait=900']); } finally { await page.closeTab(); }
}

/** The studio's own API, as its page calls it. */
export async function api(method, path, body) {
  const { url } = handle();
  const reply = await fetch(url + path, { method, headers: { origin: url, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  if (!reply.ok) throw new Error(`${method} ${path}: ${reply.status} ${await reply.text()}`);
  return reply.status === 204 ? undefined : reply.json();
}
