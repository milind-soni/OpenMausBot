// The Git project a bot works in, carried beside its move (server/routes/bot-move-code.ts at both ends): asked for what
// can go before the person agrees, packed and carried once the bot is held, and put in its place just before the switch.
// Both engines use it: place-move.mjs for one bot between the person's places, bot-move-main.mjs for bots to My Cloud.
//
// The code goes only when the step the person confirmed said so (`project` in the move's journal entry, with the name
// both ends know this carrying by). Once agreed it is never left behind quietly: a move whose code can't go any more
// stops, and says why. So does one whose bot has since come to work on something the step did not say (`agreed`). One
// whose carrying fails by itself is tried TRIES times and then stops too, and one that both ends keep breaking off
// after they answered is tried QUIET_TRIES times; the step says from then on that the code stays, so the bot can go
// without it. The parts pass through this app's memory only, so a move this computer carries for two others leaves none
// here.
import { createHash, randomUUID } from "node:crypto";

import nativeText from "./native-text.cjs";

/** @typedef {{ call(method: string, route: string, body?: unknown, options?: { timeoutMs?: number }): Promise<{ ok: boolean, status: number, body: any }>, fetch(route: string, init?: RequestInit): Promise<Response> }} CodeSource */
/** @typedef {{ call: CodeSource["call"], upload(route: string, bytes: Uint8Array, type: string): Promise<{ ok: boolean, status: number, body: any }> }} CodeTarget */

const PART_BYTES = 8 * 1024 * 1024;
const POLL_MS = 1_000;
const PATIENCE_MS = 30 * 60_000;
/** The most a step reads projects for while the person waits. */
const LOOK_MS = 2 * 60_000;
const ROUNDS = 3;
const TRIES = 2;
const QUIET_TRIES = 5;
const ENVIRONMENT = "/.well-known/openmausbot/environment";
const nap = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const sentence = (value) => (typeof value === "string" && value.trim() ? value.trim().replace(/\s+/gu, " ").slice(0, 300) : null);
const params = (value) => Object.fromEntries(Object.entries(Object(value)).filter(([, said]) => typeof said === "string").map(([name, said]) => [name, said.slice(0, 200)]));

const REASONS = Object.freeze({
  none: "native.moveCode.stays.none", home: "native.moveCode.stays.home", shared: "native.moveCode.stays.shared", layout: "native.moveCode.stays.layout",
  submodules: "native.moveCode.stays.submodules", filters: "native.moveCode.stays.filters", busy: "native.moveCode.stays.busy", env: "native.moveCode.stays.env",
  links: "native.moveCode.stays.links", names: "native.moveCode.stays.names", tooLarge: "native.moveCode.stays.tooLarge", tooMuch: "native.moveCode.stays.tooMuch",
  tooMany: "native.moveCode.stays.tooMany", ahead: "native.moveCode.stays.ahead", git: "native.moveCode.stays.git", noRoom: "native.moveCode.stays.noRoom",
  update: "native.moveCode.stays.update", homeComputer: "native.moveCode.stays.homeComputer", unread: "native.moveCode.stays.unread", failed: "native.moveCode.stays.failed",
});

/** Whether a place takes part, by its own description. */
export const takesCode = (described) => Number(described?.capabilities?.botCode) >= 1;

/** What the step says of code that goes: that it does, and what its older commits hold that would otherwise stay behind. */
export const codeLines = (look, names, t = nativeText.englishText.t) => [codeLine(look, names, t),
  ...(look.goes && look.history ? [t("native.moveCode.history", { folder: names.folder, file: look.history })] : look.goes && look.unchecked ? [t("native.moveCode.unchecked", { folder: names.folder })] : [])];

/** A working folder as a yes keeps it beside the lines, never shown: another folder can have the same name. */
const MARK = /^folder:[0-9a-f]{64}$/u;
const folderMark = (cwd) => `folder:${createHash("sha256").update(cwd).digest("hex")}`;

/** The lines of code that goes in one language, whichever the step shows them in: what a yes agreed to, so that what would
 * be said later is held against it. After them the mark of the whole folder (`cwd`). Nothing for code that stays. */
export const codeSaid = (look, names, cwd = null) => (look.goes ? [...codeLines(look, names), ...(cwd ? [folderMark(cwd)] : [])] : []);

/** The mark among what a yes keeps, for a card to carry beside the lines it shows. */
export const folderOf = (said) => (Array.isArray(said) ? said.find((line) => MARK.test(line)) : undefined);

/** The lines of what would go now (`lines`, and `said` as `codeSaid` keeps them) that a yes (`agreed`) said nothing of. A
 * folder of the same name elsewhere is new, unless the yes is from before folders were marked. A yes to older commits nobody
 * had time to check holds for what a longer look finds in them. `folder`: as the lines call it. `room`: the most of a line
 * a card kept. */
export function codeFresh({ lines, said, folder }, agreed, room = Infinity) {
  const unread = codeLines({ goes: true, unchecked: true }, { folder })[1].slice(0, room);
  const mark = said.find((line) => MARK.test(line)), elsewhere = mark !== undefined && agreed.some((line) => MARK.test(line)) && !agreed.includes(mark);
  return lines.filter((_line, at) => (elsewhere && at === 0) || !(agreed.includes(said[at].slice(0, room)) || (at === 1 && !elsewhere && agreed.includes(unread))));
}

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
async function answered(call, route, body, { sleep, until = Date.now() + PATIENCE_MS }) {
  const asked = { v: 1, ask: randomUUID(), ...body };
  for (;;) {
    const said = await call("POST", route, asked, { timeoutMs: 60_000 });
    if (said.status !== 202) return said;
    if (Date.now() > until) throw own(new Error("The project's code took too long to read."));
    await sleep(POLL_MS);
  }
}
/** A place that gave no answer of its own: out of reach, asleep, busy, or signed out of. */
const silent = (status) => !status || [401, 403, 408, 429, 502, 503, 504].includes(status);
/** A failure of the carrying itself, which would most likely fail again. */
const own = (error) => Object.assign(error, { own: true });
function failed(said) {
  const error = Object.assign(new Error(sentence(said.body?.error) ?? "The project's code could not be moved."), { status: said.status });
  return silent(said.status) || said.body?.held === false ? error : own(error);
}

/**
 * Whether the bot's code can go from `source` to a place that says `there` of itself, and if not why; null when the bot
 * works in no folder. `until`: when the one who asks stops waiting. `moving`: asked by a move, with nobody waiting.
 * @param {{ botId: string, source: Pick<CodeSource, "call">, there: unknown, until?: number, moving?: boolean, sleep?(ms: number): Promise<void> }} input
 */
export async function lookAtCode({ botId, source, there, until, moving = false, sleep = nap }) {
  const said = await answered(source.call, `/api/bot-moves/${botId}/code/look`, { there, ...(moving ? { moving } : {}) }, { sleep, ...(until ? { until } : {}) });
  if (!said.ok && silent(said.status)) throw failed(said);
  if (!said.ok) return { goes: false, why: "unread", params: {} };
  if (said.body?.goes === null) return null;
  return said.body?.goes === true ? goesWith(said.body) : { goes: false, why: String(said.body?.why ?? "unread"), params: params(said.body?.params) };
}

/** Code that goes, with what is said of its older commits. */
const goesWith = (body) => ({ goes: true, ...(typeof body.history === "string" ? { history: body.history.slice(0, 200) } : body.unchecked === true ? { unchecked: true } : {}) });

/** What the place with this session says of itself, for a project that would go there. */
export async function codeThere(botId, target) {
  const said = await target.call("GET", `/api/bot-moves/${botId}/code/there`, undefined, { timeoutMs: 60_000 });
  // A place from before code went along knows no such route.
  if (said.status === 404) throw Object.assign(failed(said), { stays: { why: "update", params: {} } });
  if (!said.ok || !said.body?.there) throw failed(said);
  return said.body.there;
}

/** When a step that asks now stops waiting for what it says of the code. */
export const lookUntil = () => Date.now() + LOOK_MS;

/** My Cloud before a move opens a session there: a Linux computer of ours with a Git that will do. Each session costs one
 * of the Admin's codes, so the step asks nothing more, and the move itself looks before it copies anything. Once it did and
 * the code could not go, the step knows better: what My Cloud said of itself then. */
const CLOUD = Object.freeze({ git: "ok", ignoresCase: false, pathRoom: 3_900, freeBytes: null, tip: null, branch: null, roots: [] });
/** A choice of more bots with a folder than this is not read one by one while the person waits: their code stays. */
const READ_AT_MOST = 10;

/**
 * What the step says of the code of the bots about to go to My Cloud: `lines` for the page, `goes`: of each bot whose
 * code goes, by its id, its folder and what a yes agrees to of it (`codeSaid`), and `said`: the lines of what goes,
 * which come first, as `codeSaid` keeps them. `described`: My Cloud's own description; null when it did not answer in
 * time. `stuck(id)`: why a bot's code could not be carried there just now. `there(id)`: what My Cloud said of itself
 * when that code last could not go there. `moving`: a move asks, so nobody waits at a step.
 * @param {{ bots: Array<{ id: string, folder: string | null, cwd?: string | null }>, source: Pick<CodeSource, "call">, described: unknown, name: string, stuck?(id: string): { why: string, params: Record<string, string> } | null, there?(id: string): unknown, moving?: boolean, t?(key: string, params?: Record<string, string | number>): string }} input
 */
export async function codeForCloud({ bots, source, described, name, stuck = () => null, there = () => null, moving = false, t = nativeText.englishText.t }) {
  const working = bots.filter((bot) => bot.folder), goes = {}, stays = [], history = [], older = [], marks = [], until = moving ? undefined : lookUntil();
  if (!working.length || working.length > READ_AT_MOST) return { goes, lines: [], said: [] };
  for (const { id, folder, cwd } of working) {
    const look = described && !takesCode(described) ? { goes: false, why: "update" } : await lookAtCode({ botId: id, source, there: there(id) ?? CLOUD, until, moving }).catch(() => ({ goes: false, why: "unread" }));
    const names = { folder, from: null, place: name }, kept = look?.goes ? stuck(id) : null;
    if (look?.goes && !kept) {
      goes[id] = { folder, said: codeSaid(look, names, cwd) };
      history.push(...codeLines(look, names, t).slice(1));
      for (const line of goes[id].said.slice(1)) (MARK.test(line) ? marks : older).push(line);
    } else if (look) stays.push(codeLine(kept ? { goes: false, ...kept } : look, names, t));
  }
  const folder = Object.values(goes).map((code) => code.folder).join(", "), line = (words) => (folder ? [codeLine({ goes: true }, { folder, from: null, place: name }, words)] : []);
  return { goes, lines: [...line(t), ...history, ...stays], said: [...line(), ...older, ...marks] };
}

/** What a move's journal keeps of the tries that failed: how many, by themselves (`failures`, and the last one's why) or
 * for want of an answer from places that had answered (`quiet`). */
export const stuckCode = (project) => (Number(project?.failures) >= TRIES || Number(project?.quiet) >= QUIET_TRIES ? { why: String(project.why ?? "failed"), params: params(project.params) } : null);

/**
 * One bot's code on one move. `source` and `target` answer that end's session, proved for this run. `refuse(look)`: the
 * error a move stops for good with, when code that was agreed to can't go any more; with `now`, the lines that say what would
 * go instead; `folder`: the one the bot works in now, as the step calls it, when it was read. `called(folder)`: a working
 * folder there, as the step calls it. `kept`: the project's entry in the move's journal, which counts the tries that
 * failed, and holds the lines agreed to (`agreed`; none in one from before they were).
 * @param {{ botId: string, id: string, source(): Promise<CodeSource>, target(): Promise<CodeTarget>, refuse(look: { why: string, params: Record<string, string>, folder?: string } | { now: string[] }): Error, called?(folder: string): string | null, t?(key: string, params?: Record<string, string | number>): string, kept: { read(): any, write(change: Record<string, unknown>): void }, sleep?(ms: number): Promise<void>, log?(line: string): void }} deps
 */
export function createCodeCarrier({ botId, id, source, target, refuse, called = (folder) => folder, kept, sleep = nap, log = () => {}, t = nativeText.englishText.t }) {
  const route = `/api/bot-moves/${botId}/code`;
  const refused = (look) => Object.assign(refuse(look), { refused: true });
  /** The folder the bot works in now, whole; null when it has none. */
  const worksIn = async (from) => {
    const bots = await from.call("GET", "/api/bots?messages=0", undefined, { timeoutMs: 60_000 });
    if (!bots.ok || !Array.isArray(bots.body?.bots)) throw failed(bots);
    const at = bots.body.bots.find((bot) => bot?.id === botId)?.cwd;
    return typeof at === "string" && at ? at : null;
  };
  /** The same, as the step calls it, for a sentence that is said either way. */
  const folderNow = async (from) => { const at = await worksIn(from).catch(() => null), folder = at && called(at); return folder ? { folder } : {}; };
  const thereOf = (to, from) => codeThere(botId, to).catch(async (error) => {
    if (!error?.stays) throw error;
    // It says nothing of itself that a later step could go by, only that it takes no code.
    kept.write({ failures: TRIES, ...error.stays });
    throw refused({ ...error.stays, ...await folderNow(from) });
  });
  const stays = (look) => Object.assign(refuse(look), { own: true, look });
  /** One step, with each end it needs asked first whether it is there at all. A failure of its own is written down, and so
   * is an answer that did not come from an end that was there a moment before: it may be what is asked of it that breaks it.
   * Neither goes on failing for good. */
  const counted = (ends, work, restart = {}) => async () => {
    let up = false;
    try {
      const sides = await Promise.all(ends.map((end) => end()));
      for (const side of sides) { const said = await side.call("GET", ENVIRONMENT, undefined, { timeoutMs: 60_000 }); if (silent(said.status)) throw Object.assign(failed(said), restart); }
      up = true;
      return await work(...sides);
    } catch (error) {
      const add = (name, more) => { log(`move code: ${error.message}`); kept.write({ [name]: (Number(kept.read()?.[name]) || 0) + 1, ...more }); };
      if (error?.own) add("failures", { why: error.look?.why ?? "failed", params: error.look?.params ?? {} });
      else if (up && !error?.refused && !error?.cancelled && !error?.farther && error?.held !== false && error?.status !== 401) add("quiet");
      throw error;
    }
  };
  /** The bot goes on until it is held, and may work elsewhere by now, or in a project that holds more. What would go is
   * said again, and has to be what the person agreed to; less than that is fine. */
  const asAgreed = async (from, look, cwd) => {
    const agreed = kept.read()?.agreed;
    if (!look?.goes || !Array.isArray(agreed)) return;
    const at = cwd ?? await worksIn(from), names = { folder: (at && called(at)) || "" };
    const now = codeFresh({ lines: codeLines(look, names, t), said: codeSaid(look, names, at), folder: names.folder }, agreed);
    if (now.length) throw refused({ now });
  };
  const looked = counted([source, target], async (from, to) => {
    const there = await thereOf(to, from), look = await lookAtCode({ botId, source: from, there, moving: true, sleep });
    if (look?.goes !== false) return asAgreed(from, look);
    kept.write({ there });
    throw refused({ ...look, ...await folderNow(from) });
  });
  return {
    /** Read before anything is copied: code that can't go, or could not be carried, stops the move while nothing has
     * changed. What the other end said of itself is kept, for a step that can't ask it. */
    async prepare() {
      const stuck = stuckCode(kept.read());
      if (stuck) throw refused({ ...stuck, ...await source().then(folderNow, () => ({})) });
      await looked();
    },
    /** Packs the code of the held bot and, if what was packed is what was agreed to, brings it to the other side,
     * unpacked and checked there; what is there whole already is not carried again. */
    carry: counted([source, target], async (from, to) => {
      const there = await thereOf(to, from);
      const made = await answered(from.call, `${route}/pack`, { id, there }, { sleep });
      if (!made.ok) throw failed(made);
      // The bot was taken out of its folder since: there is no code to carry.
      if (made.body?.goes === null) throw stays({ why: "none", params: {} });
      if (made.body?.goes !== true) throw stays({ why: String(made.body?.why), params: params(made.body?.params), ...await folderNow(from) });
      const { manifest, pack, folder: packed } = made.body;
      // Held against the yes by what the pack itself holds. A server from before it said so is asked once more.
      if (typeof packed === "string") await asAgreed(from, goesWith(made.body), packed);
      else if (Array.isArray(kept.read()?.agreed)) await asAgreed(from, await lookAtCode({ botId, source: from, there, moving: true, sleep }));
      for (let round = 0; ; round++) {
        const said = await answered(to.call, `${route}/stage`, { id, manifest, pack }, { sleep });
        if (!said.ok) throw failed(said);
        if (said.body?.staged === true) return;
        if (said.body?.goes === false) throw stays({ why: String(said.body.why), params: params(said.body.params), ...await folderNow(from) });
        if (round >= ROUNDS || !Number.isSafeInteger(said.body?.received)) throw own(new Error("The project's code did not arrive whole."));
        await parts(from, to, pack, said.body.received);
      }
    }),
    /** Whether it is there whole, ready for its place; changes nothing. One that is not starts the move again from the copy. */
    ready: counted([target], async (to) => {
      const said = await answered(to.call, `${route}/place`, { id, ready: true }, { sleep });
      if (!said.ok || said.body?.ready !== true) throw Object.assign(failed(said), { restart: true });
    }, { restart: true }),
    /** Puts it in its place, and the bot there works in it. Asked again, the same answer. A copy that is no longer there
     * starts the move again from the copy. */
    place: counted([target], async (to) => {
      const said = await answered(to.call, `${route}/place`, { id }, { sleep });
      if (!said.ok || !said.body?.placed) throw Object.assign(failed(said), { restart: true, held: said.body?.held, gone: said.body?.gone });
      const { how, folder, left, partly } = said.body.placed;
      return { how: String(how), folder: String(folder), ...(typeof left === "string" ? { left, ...(partly === true ? { partly } : {}) } : {}) };
    }, { restart: true }),
    /** Removes what the carrying left at both ends. A folder it can't remove now stays until a later look at the code of a
     * bot there finds it more than a day old. */
    async drop(ends = [source, target]) {
      for (const end of ends) {
        try { await (await end()).call("DELETE", `${route}?id=${id}`, undefined, { timeoutMs: 60_000 }); } catch (error) { log(`move code: tidied later (${error?.message ?? error})`); }
      }
    },
  };

  /** The parts still missing there. One that breaks off after some arrived is `farther` than before. */
  async function parts(from, to, { size, sha256 }, start) {
    let offset = start;
    try {
      while (offset < size) {
        const got = await from.fetch(`${route}/part?id=${id}&offset=${offset}&length=${Math.min(PART_BYTES, size - offset)}`);
        if (!got.ok) throw failed({ status: got.status });
        const bytes = new Uint8Array(await got.arrayBuffer());
        if (!bytes.length) throw own(new Error("The project's code could not be read."));
        const said = await to.upload(`${route}/part?id=${id}&sha256=${sha256}&offset=${offset}`, bytes, "application/octet-stream");
        if (!Number.isSafeInteger(said.body?.received) || (!said.ok && said.status !== 409)) throw failed(said);
        if (said.body.received === offset) throw own(new Error("The project's code did not arrive."));
        offset = said.body.received;
      }
    } catch (error) { throw offset > start ? Object.assign(error, { farther: true }) : error; }
  }
}
