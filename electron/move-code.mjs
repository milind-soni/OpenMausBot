// The Git project a bot works in, carried beside its move (server/routes/bot-move-code.ts at both ends): asked for what
// can go before the person agrees, packed and carried once the bot is held, and put in its place just before the switch.
// Both engines use it: place-move.mjs for one bot between the person's places, bot-move-main.mjs for bots to My Cloud.
//
// The code goes only when the step the person confirmed said so (`project` in the move's journal entry, with the name
// both ends know this carrying by). Once agreed it is never left behind quietly: a move whose code can't go any more
// stops, and says why. The parts pass through this app's memory only, so a move this computer carries for two others
// leaves none here.
import { randomUUID } from "node:crypto";

import nativeText from "./native-text.cjs";

/** @typedef {{ call(method: string, route: string, body?: unknown, options?: { timeoutMs?: number }): Promise<{ ok: boolean, status: number, body: any }>, fetch(route: string, init?: RequestInit): Promise<Response> }} CodeSource */
/** @typedef {{ call: CodeSource["call"], upload(route: string, bytes: Uint8Array, type: string): Promise<{ ok: boolean, status: number, body: any }> }} CodeTarget */

const PART_BYTES = 8 * 1024 * 1024;
const POLL_MS = 1_000;
const PATIENCE_MS = 30 * 60_000;
const ROUNDS = 3;
const nap = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const sentence = (value) => (typeof value === "string" && value.trim() ? value.trim().replace(/\s+/gu, " ").slice(0, 300) : null);
const params = (value) => Object.fromEntries(Object.entries(Object(value)).filter(([, said]) => typeof said === "string").map(([name, said]) => [name, said.slice(0, 200)]));

const REASONS = Object.freeze({
  none: "native.moveCode.stays.none", home: "native.moveCode.stays.home", shared: "native.moveCode.stays.shared", layout: "native.moveCode.stays.layout",
  submodules: "native.moveCode.stays.submodules", filters: "native.moveCode.stays.filters", busy: "native.moveCode.stays.busy", env: "native.moveCode.stays.env",
  links: "native.moveCode.stays.links", names: "native.moveCode.stays.names", tooLarge: "native.moveCode.stays.tooLarge", tooMuch: "native.moveCode.stays.tooMuch",
  tooMany: "native.moveCode.stays.tooMany", ahead: "native.moveCode.stays.ahead", git: "native.moveCode.stays.git", noRoom: "native.moveCode.stays.noRoom",
  update: "native.moveCode.stays.update", unread: "native.moveCode.stays.unread",
});

/** Whether a place takes part, by its own description. */
export const takesCode = (described) => Number(described?.capabilities?.botCode) >= 1;

/**
 * What the step says of the code, in one line. `names`: how the page calls the folder and both places; a place is null
 * when it is this computer.
 * @param {{ goes: boolean, why?: string, params?: unknown }} look
 * @param {{ folder: string, from: string | null, place: string | null }} names
 */
export function codeLine(look, { folder, from, place }, t = nativeText.englishText.t) {
  if (look.goes) return t("native.moveCode.goes", { folder });
  const at = look.why === "git" ? from : place;
  if ((look.why === "git" || look.why === "gitThere") && at === null) return t("native.moveCode.stays.gitHere", { folder });
  return t(REASONS[look.why === "gitThere" ? "git" : look.why] ?? REASONS.unread, { ...params(look.params), folder, place: at ?? t("place.local") });
}

/** One answer that can take minutes: 202 until it is ready, asked for again under the same name. */
async function answered(call, route, body, { sleep, now = Date.now }) {
  const asked = { v: 1, ask: randomUUID(), ...body }, until = now() + PATIENCE_MS;
  for (;;) {
    const said = await call("POST", route, asked, { timeoutMs: 60_000 });
    if (said.status !== 202) return said;
    if (now() > until) throw new Error("The project's code took too long to read.");
    await sleep(POLL_MS);
  }
}
const failed = (said) => Object.assign(new Error(sentence(said.body?.error) ?? "The project's code could not be moved."), { status: said.status });

/**
 * Whether the bot's code can go from `source` to a place that says `there` of itself, and if not why; null when the bot
 * works in no folder.
 * @param {{ botId: string, source: Pick<CodeSource, "call">, there: unknown, sleep?(ms: number): Promise<void> }} input
 */
export async function lookAtCode({ botId, source, there, sleep = nap }) {
  const said = await answered(source.call, `/api/bot-moves/${botId}/code/look`, { there }, { sleep });
  if (!said.ok) return { goes: false, why: "unread", params: {} };
  if (said.body?.goes === null) return null;
  return said.body?.goes === true ? { goes: true } : { goes: false, why: String(said.body?.why ?? "unread"), params: params(said.body?.params) };
}

/** What the place with this session says of itself, for a project that would go there. */
export async function codeThere(botId, target) {
  const said = await target.call("GET", `/api/bot-moves/${botId}/code/there`, undefined, { timeoutMs: 60_000 });
  // A place from before code went along knows no such route.
  if (said.status === 404) throw Object.assign(failed(said), { stays: { why: "update", params: {} } });
  if (!said.ok || !said.body?.there) throw failed(said);
  return said.body.there;
}

/** My Cloud before a move opens a session there: a Linux computer of ours with a Git that will do. Each session costs one
 * of the Admin's codes, so the step asks nothing more, and the move itself looks before it copies anything. */
const CLOUD = Object.freeze({ git: "ok", ignoresCase: false, pathRoom: 3_900, freeBytes: null, tip: null, branch: null });
/** A choice of more bots with a folder than this is not read one by one while the person waits: their code stays. */
const READ_AT_MOST = 10;

/**
 * What the step says of the code of the bots about to go to My Cloud: `lines` for the page, and the folder of each bot
 * whose code goes, by its id. `described`: My Cloud's own description; null when it did not answer in time.
 * @param {{ bots: Array<{ id: string, folder: string | null }>, source: Pick<CodeSource, "call">, described: unknown, name: string, t?(key: string, params?: Record<string, string | number>): string }} input
 */
export async function codeForCloud({ bots, source, described, name, t = nativeText.englishText.t }) {
  const working = bots.filter((bot) => bot.folder), goes = {}, stays = [];
  if (!working.length || working.length > READ_AT_MOST) return { goes, lines: [] };
  for (const { id, folder } of working) {
    const look = described && !takesCode(described) ? { goes: false, why: "update" } : await lookAtCode({ botId: id, source, there: CLOUD }).catch(() => ({ goes: false, why: "unread" }));
    if (look?.goes) goes[id] = folder;
    else if (look) stays.push(codeLine(look, { folder, from: null, place: name }, t));
  }
  const folders = Object.values(goes);
  return { goes, lines: [...(folders.length ? [codeLine({ goes: true }, { folder: folders.join(", "), from: null, place: name }, t)] : []), ...stays] };
}

/**
 * One bot's code on one move. `source` and `target` answer that end's session, proved for this run. `refuse(look)`: the
 * error a move stops for good with, when code that was agreed to can't go any more.
 * @param {{ botId: string, id: string, source(): Promise<CodeSource>, target(): Promise<CodeTarget>, refuse(look: { why: string, params: Record<string, string> }): Error, sleep?(ms: number): Promise<void>, log?(line: string): void }} deps
 */
export function createCodeCarrier({ botId, id, source, target, refuse, sleep = nap, log = () => {} }) {
  const route = `/api/bot-moves/${botId}/code`;
  const thereOf = (to) => codeThere(botId, to).catch((error) => { throw error?.stays ? refuse(error.stays) : error; });
  return {
    /** Read before anything is copied: code that can't go stops the move while nothing has changed. */
    async prepare() {
      const from = await source(), look = await lookAtCode({ botId, source: from, there: await thereOf(await target()), sleep });
      if (look?.goes === false) throw refuse(look);
    },
    /** Packs the code of the held bot and brings it to the other side, unpacked and checked there; what is there whole
     * already is not carried again. */
    async carry() {
      const from = await source(), to = await target();
      const made = await answered(from.call, `${route}/pack`, { id, there: await thereOf(to) }, { sleep });
      if (!made.ok) throw failed(made);
      // The bot was taken out of its folder since: there is no code to carry.
      if (made.body?.goes === null) throw refuse({ why: "none", params: {} });
      if (made.body?.goes !== true) throw refuse({ why: String(made.body?.why), params: params(made.body?.params) });
      const { manifest, pack } = made.body;
      for (let round = 0; ; round++) {
        const said = await answered(to.call, `${route}/stage`, { id, manifest, pack }, { sleep });
        if (!said.ok) throw failed(said);
        if (said.body?.staged === true) return;
        if (said.body?.goes === false) throw refuse({ why: String(said.body.why), params: params(said.body.params) });
        if (round >= ROUNDS || !Number.isSafeInteger(said.body?.received)) throw new Error("The project's code did not arrive whole.");
        await parts(from, to, pack, said.body.received);
      }
    },
    /** Whether it is there whole, ready for its place; changes nothing. One that is not starts the move again from the copy. */
    async ready() {
      const said = await answered((await target()).call, `${route}/place`, { id, ready: true }, { sleep });
      if (!said.ok || said.body?.ready !== true) throw Object.assign(failed(said), { restart: true });
    },
    /** Puts it in its place, and the bot there works in it. Asked again, the same answer. A copy that is no longer there
     * starts the move again from the copy. */
    async place() {
      const said = await answered((await target()).call, `${route}/place`, { id }, { sleep });
      if (!said.ok || !said.body?.placed) throw Object.assign(failed(said), { restart: true, held: said.body?.held, gone: said.body?.gone });
      const { how, folder, left } = said.body.placed;
      return { how: String(how), folder: String(folder), ...(typeof left === "string" ? { left } : {}) };
    },
    /** Removes what the carrying left at both ends. A folder it can't remove now goes by itself within a day or so. */
    async drop(ends = [source, target]) {
      for (const end of ends) {
        try { await (await end()).call("DELETE", `${route}?id=${id}`, undefined, { timeoutMs: 60_000 }); } catch (error) { log(`move code: tidied later (${error?.message ?? error})`); }
      }
    },
  };

  async function parts(from, to, { size, sha256 }, start) {
    for (let offset = start; offset < size;) {
      const got = await from.fetch(`${route}/part?id=${id}&offset=${offset}&length=${Math.min(PART_BYTES, size - offset)}`);
      const bytes = got.ok ? new Uint8Array(await got.arrayBuffer()) : null;
      if (!bytes?.length) throw new Error("The project's code could not be read.");
      const said = await to.upload(`${route}/part?id=${id}&sha256=${sha256}&offset=${offset}`, bytes, "application/octet-stream");
      if (!Number.isSafeInteger(said.body?.received) || (!said.ok && said.status !== 409)) throw failed(said);
      if (said.body.received === offset) throw new Error("The project's code did not arrive.");
      offset = said.body.received;
    }
  }
}
