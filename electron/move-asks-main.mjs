// Main's side of a move a bot asked for in its chat (server/host/move-asks-host.ts keeps the card): the person's click
// on this computer's page, or on the phone paired with it, is taken from there through the move "Move to" starts, to the
// bot going on where it arrived. No second move engine: `start` and `move` below only start and watch the ones there are.
//
// One entry per card in the journal, written before each step acts, so a step cut short is done again. Each is safe
// twice: the card's own state decides (a second `go` finds it moving, a second `arrived` finds the bot went on already),
// and where the bot lives, by this computer's own line for it, says whether a move happened.
//
// Several computers can show one card. The one whose person pressed Move writes it down on the card (`by`), and only its
// journal goes on with it: a place's key is that computer's own word. A phone's yes is this computer's only when the phone
// is paired with it (`phone`).
//
// Security: the page names a card, its bot and a place's key. Where the bot lives is this computer's own word; where it
// goes is a place main lists; and the card's own place refuses a card that no longer asks.
import { codeFresh, folderOf } from "./move-code.mjs";
import nativeText from "./native-text.cjs";

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const list = (value) => (Array.isArray(value) ? value : []);
const ID = /^[\w-]{1,128}$/u;
const KEY = /^(?:computer|cloud|s[0-9a-f]{8})$/u;
const PHASES = new Set(["accept", "wait", "start", "move", "arrive", "tell"]);
const MINUTE = 60_000;
/** The most a card keeps of one line, there (server/host/move-asks-host.ts) and here. */
const LINE = 500;
/** While the bot finishes its reply, and while a move runs, its state is read this often. */
const LOOK_MS = 2_000;
const RETRY_MS = [2_000, 5_000, 15_000, MINUTE, 5 * MINUTE];
/** A place that never answers again is given up on: the card there says no more. */
const GIVE_UP_MS = 7 * 24 * 60 * MINUTE;

/** The journal as this release reads it: what it doesn't know, it leaves out. */
export function parseMoveAsks(value) {
  return list(record(value) && value.v === 1 ? value.asks : null).filter((ask) => record(ask) && ID.test(ask.id ?? "") && ID.test(ask.botId ?? "") && KEY.test(ask.at ?? "") && record(ask.to) && KEY.test(ask.to.key ?? "") && PHASES.has(ask.phase));
}

/**
 * @param {{
 *   journal: { read(): unknown, write(value: unknown): void },
 *   livesOn(botId: string): Promise<string | null>,
 *   open(key: string): Promise<{ name: string, environmentId: string, session: { call(method: string, route: string, body?: unknown): Promise<{ ok: boolean, status: number, body: any }> } } | null>,
 *   places(): Promise<any[]>,
 *   begin(botId: string, key: string, code: { folder: string, said: string[] } | null): Promise<unknown>,
 *   code(botId: string, key: string, words?: (key: string, params?: Record<string, string | number>) => string, moving?: boolean): Promise<{ goes: boolean, lines: string[], said?: string[], folder?: string } | null | undefined>,
 *   sold?(): boolean,
 *   copies?(): boolean,
 *   moving(botId: string): { key: string, name: string, refused?: string } | null,
 *   letGo(botId: string): void,
 *   refuses?(from: string, key: string): string | null,
 *   unknown?(from: string, key: string): boolean,
 *   changed?(): void,
 *   lookMs?: number,
 *   now?(): number,
 *   timers?: { set(work: () => void, ms: number): unknown, clear(timer: unknown): void },
 *   log?(line: string): void,
 *   t?(key: string, params?: Record<string, string | number>): string,
 * }} deps `livesOn`: the key of the place the bot lives on, null when nobody could say. `open`: a place with its owner's
 * session. `places`: this computer and every other place of the person's own, as the card lists them. `begin` starts the move and
 * throws the sentence that refuses it; `code`: the folder whose project goes along, and the lines agreed to. `code`: what would be said of the bot's
 * project now, `said` in the words a yes keeps; null, it has none; nothing, nobody could say. Its `moving`: nobody waits at a step.
 * `moving`: the move the bot is on and where to; `refused`, it stopped for good.
 * `sold`: a My Cloud can't be offered any more, as this account has one or is a team's. `copies`: it has one that takes no move of these bots, and they can be copied there.
 * `letGo`: a refused move is closed. `refuses`: why no move from the one place to the other begins now. `unknown`: nobody can say
 * yet, as while the app starts: the yes waits for it. `changed`: the page asks again.
 */
export function createMoveAsks({ journal, livesOn, open, places, begin, code: codeOf = async () => null, sold = () => false, copies = () => false, moving, letGo, refuses = () => null, unknown = () => false, changed = () => {}, lookMs = LOOK_MS, now = Date.now,
  timers = { set: (work, ms) => { const timer = setTimeout(work, ms); timer.unref?.(); return timer; }, clear: (timer) => clearTimeout(timer) }, log = () => {}, t = nativeText.englishText.t }) {
  const waits = new Map(), running = new Map(), tries = new Map();
  let closed = false;
  /** The sentence an error carries; a request that got no answer has none of its own. */
  const said = (error) => (error instanceof TypeError || ["AbortError", "TimeoutError"].includes(error?.name) ? t("native.placeMove.notAPlace") : String(error?.message ?? error));
  const stays = (bot, look) => new Error(t("native.moveCode.refused", { bot, reason: look?.lines[0] ?? "" }).replace(/\s+/gu, " "));
  const read = () => parseMoveAsks(journal.read());
  const entryOf = (id) => read().find((ask) => ask.id === id) ?? null;
  const write = (asks) => { journal.write({ v: 1, asks }); try { changed(); } catch {} };
  const put = (entry) => { tries.delete(entry.id); write([...read().filter((ask) => ask.id !== entry.id), entry]); };
  const drop = (id) => { tries.delete(id); write(read().filter((ask) => ask.id !== id)); };
  const next = (entry, phase, more = {}) => put({ ...entry, ...more, phase, at0: now() });
  const tell = (entry, act) => next(entry, "tell", { act });
  const again = (entry) => {
    if (now() - (entry.at0 ?? 0) > GIVE_UP_MS) { log(`move asks: gave up on ${entry.phase} for ${entry.botId}`); drop(entry.id); return undefined; }
    const tried = tries.get(entry.id) ?? 0;
    tries.set(entry.id, tried + 1);
    return RETRY_MS[Math.min(tried, RETRY_MS.length - 1)];
  };

  /** One word to the card at the place with `key`; null when that place can't be asked now. A copy of the chat that went
   * ahead on an earlier try knows the card by the name it had then. */
  async function say(key, entry, body) {
    const place = await open(key);
    if (!place) return null;
    let answer;
    for (const id of [entry.id, ...list(entry.was)]) {
      answer = await place.session.call("POST", `/api/move-asks/${id}`, body);
      if (answer.status !== 404) break;
    }
    return answer.status === 0 || answer.status >= 500 ? null : answer;
  }

  /** The names a card had before it asked again (server/host/move-asks-host.ts). */
  const wasOf = (ask) => { const was = list(ask?.was).filter((id) => typeof id === "string" && ID.test(id)); return was.length ? { was } : {}; };
  const gone = (answer) => answer.status === 409 && answer.body?.code === "moved";

  /** The folder whose project goes along, as the person agreed. The bot may have gone on in it since: what was promised
   * never stays behind quietly, and what the card did not say, as another folder or a secret in older commits, is said
   * first. The card then asks again, with that. */
  async function promised({ botId, bot, to, code }) {
    const now = await codeOf(botId, to.key, undefined, true).catch((error) => { log(`move asks: the project was not read (${error?.message ?? error})`); });
    if (now === undefined) throw new Error(t("native.placeMove.notAPlace"));
    if (!now?.goes) throw stays(bot, now);
    const fresh = codeFresh(now, list(code.said), LINE);
    if (fresh.length) throw new Error(fresh.join(" "));
    // The move holds what it finds against the card's own lines too, but for one that was cut.
    return { folder: now.folder, said: [...new Set([...now.said, ...list(code.said).filter((line) => line.length < LINE)])] };
  }

  /** Nobody can say yet whether this move may begin, and it hasn't been a week. */
  const tooEarly = (entry) => unknown(entry.at, entry.to.key) && now() - (entry.at0 ?? 0) <= GIVE_UP_MS;
  /** What is left to do when the card's move, which has not begun, must not any more: the person wrote since, or cancelled.
   * Null while the card still says that it moves. */
  async function ended(entry) {
    const answer = await say(entry.at, entry, { act: "go" });
    if (!answer) return { done: () => again(entry) };
    if (gone(answer)) return { done: () => tell(entry, { act: "cancel" }) };
    return answer.ok && answer.body?.ask?.state === "moving" ? null : { done: () => drop(entry.id) };
  }

  /** Each returns how long to wait before it is looked at again, or nothing once it wrote the next step down. */
  const steps = {
    /** The person's Move. `error`: why the card didn't take it, for the page that asked. */
    async accept(entry) {
      const by = (await open("computer"))?.environmentId;
      const answer = by ? await say(entry.at, entry, { act: "accept", place: entry.to, by }) : null;
      if (!answer) return again(entry);
      const state = answer.ok ? answer.body?.ask?.state : null;
      if (state === "waiting" || state === "moving") return next(entry, "wait", wasOf(answer.body.ask));
      drop(entry.id);
      if (!answer.ok) throw Object.assign(new Error(typeof answer.body?.error === "string" ? answer.body.error : t("native.placeMove.refused.gone")), { said: true });
      return undefined;
    },
    /** Until the bot is done answering, and until it is known whether the move may begin; a message the person wrote
     * meanwhile, or Cancel, ends it here. */
    async wait(entry) {
      const early = tooEarly(entry), answer = await say(entry.at, entry, { act: "go", ...(early ? { wait: true } : {}) });
      if (!answer) return again(entry);
      if (gone(answer)) return tell(entry, { act: "cancel" });
      const state = answer.ok ? answer.body?.ask?.state : null;
      if (state === "waiting" && early) return again(entry);
      if (state === "waiting") { tries.delete(entry.id); return lookMs; }
      // The week a place may stay unknown is one, whichever step waits for it.
      return state === "moving" ? (unknown(entry.at, entry.to.key) ? put({ ...entry, phase: "start" }) : next(entry, "start")) : drop(entry.id);
    },
    /** The card says the bot moves, and nothing of it has begun. This app may have been closed since: the card is asked
     * again before it does. */
    async start(entry) {
      const lives = await livesOn(entry.botId);
      if (lives === entry.to.key) return next(entry, "arrive");
      const going = moving(entry.botId);
      if (going && !going.refused) {
        return going.key === entry.to.key ? next(entry, "move") : tell(entry, { act: "refused", error: t("native.placeMove.refused.elsewhere", { bot: entry.bot, other: going.name }) });
      }
      // Moved by hand meanwhile, to some other place: the yes was to a move from where it was.
      if (lives !== null && lives !== entry.at) return tell(entry, { act: "cancel" });
      const over = await ended(entry);
      if (over) return over.done();
      // A place that is still not known after a week is refused below, so the card asks again.
      if (tooEarly(entry)) return again(entry);
      try {
        const no = refuses(entry.at, entry.to.key);
        if (no) throw new Error(no);
        const code = entry.code ? await promised(entry) : null;
        // Reading a project takes a while, in which the person may have said no.
        const late = code && await ended(entry);
        if (late) return late.done();
        await begin(entry.botId, entry.to.key, code);
      } catch (error) { return tell(entry, { act: "refused", error: said(error).slice(0, 500) }); }
      return next(entry, "move");
    },
    async move(entry) {
      // Where it lives decides, before anything an engine says: one may still hold an earlier try that was refused.
      const lives = await livesOn(entry.botId);
      if (lives === entry.to.key) return next(entry, "arrive");
      const going = moving(entry.botId);
      if (going?.key === entry.to.key) {
        if (!going.refused) return lookMs;
        tell(entry, { act: "refused", error: going.refused.slice(0, 500) });
        letGo(entry.botId);
        return undefined;
      }
      if (lives === null) return again(entry);
      // A copy of the chat that went ahead of the bot says it is moving: it is told too, once, if that place answers.
      await say(entry.to.key, entry, { act: "cancel" }).catch(() => null);
      return tell(entry, { act: "cancel" });
    },
    /** It lives there now: its card there settles, and the bot goes on once. A place whose release has no such cards
     * keeps the bot waiting for the person's next message. */
    async arrive(entry) {
      const answer = await say(entry.to.key, entry, { act: "arrived", place: entry.to });
      // Over there already (cancelled, or overtaken): the bot moved, and waits for the person's next message.
      if (!answer || (answer.status === 409 && answer.body?.over !== true)) return again(entry);
      return tell(entry, { act: "moved", wentOn: answer.ok && answer.body?.ask?.wentOn === true });
    },
    async tell(entry) {
      const answer = await say(entry.at, entry, entry.act);
      // That computer's bots all went to My Cloud meanwhile, and the card with them: it is told there, or it says the move
      // is under way for good.
      if (!answer || (gone(answer) && entry.at !== "cloud" && !(await say("cloud", entry, entry.act)))) return again(entry);
      return drop(entry.id);
    },
  };

  function later(id, ms) {
    if (closed) return;
    const timer = waits.get(id);
    if (timer) timers.clear(timer);
    waits.set(id, timers.set(() => { waits.delete(id); void advance(id).catch(() => {}); }, ms));
  }
  /** Takes one entry as far as it goes now; one run at a time. Throws only what the person who pressed Move is told. */
  function advance(id) {
    if (running.has(id)) return running.get(id);
    const run = (async () => {
      for (let entry = entryOf(id); entry && !closed; entry = entryOf(id)) {
        let wait;
        try { wait = await steps[entry.phase](entry); }
        catch (error) {
          if (error?.said) throw error;
          log(`move asks: ${entry.phase} goes on later (${error?.message ?? error})`);
          wait = closed ? undefined : again(entry);
        }
        if (typeof wait === "number") { later(id, wait); return; }
      }
    })().finally(() => { running.delete(id); });
    running.set(id, run);
    return run;
  }

  /** A phone can say yes once the card says what of the bot's project goes along, in the card's own English. */
  async function readFor(here, card, ask) {
    if (!record(ask?.place) || !KEY.test(ask.place.key ?? "") || ask.place.key === "computer" || ask.code !== undefined) return;
    const said = await codeOf(card.botId, ask.place.key, nativeText.englishText.t);
    if (said !== undefined) await here.session.call("POST", `/api/move-asks/${card.id}`, { act: "code", place: ask.place.key, code: said && { goes: said.goes, lines: said.lines.map((line) => line.slice(0, LINE)), ...(folderOf(said.said) ? { folder: folderOf(said.said) } : {}) } });
  }
  /** This computer's own cards: a phone learns where one would go, and what the phone paired with it confirmed is taken up.
   * Any other card on its way with no entry here is another computer's to finish, or a copy its move left: never touched. */
  async function look() {
    const here = await open("computer");
    const answer = here ? await here.session.call("GET", "/api/move-asks") : null;
    if (!answer?.ok) return;
    let targets = null;
    // A bot's tool waits to hear where it could go at all.
    if (answer.body?.wanted === true) {
      targets = (await places()).filter((target) => target.key !== "computer");
      await here.session.call("POST", "/api/move-asks", { places: targets, ...(copies() ? { copies: true } : {}) });
    }
    for (const card of list(answer.body?.asks)) {
      if (!record(card) || !ID.test(card.id ?? "") || !ID.test(card.botId ?? "") || !record(card.ask) || entryOf(card.id) || closed) continue;
      const { state, place } = card.ask;
      const offers = state === "asking" && (card.ask.stays === true || (card.ask.offer === true && !place));
      if (offers) targets ??= (await places()).filter((target) => target.key !== "computer");
      // It only offers a My Cloud: over once there is one. A bot that can move is asked where to then, if it can go anywhere.
      if (offers && (card.ask.stays === true ? sold() || targets.some((target) => target.state !== "setup") : sold() && !targets.some((target) => target.state === "ready"))) {
        await here.session.call("POST", `/api/move-asks/${card.id}`, { act: "cancel" });
      } else if (state === "asking" && !place) {
        targets ??= (await places()).filter((target) => target.key !== "computer");
        const named = await here.session.call("POST", `/api/move-asks/${card.id}`, { act: "suggest", places: targets });
        await readFor(here, card, named.ok ? named.body?.ask : null);
      } else if (state === "asking") await readFor(here, card, card.ask);
      else if ((state === "waiting" || state === "moving") && card.ask.phone === true && card.ask.by === here.environmentId && record(place) && KEY.test(place.key ?? "") && place.key !== "computer") {
        put({ id: card.id, botId: card.botId, bot: String(card.bot ?? ""), at: "computer", to: { key: place.key, kind: place.kind, name: place.name }, ...wasOf(card.ask), ...(card.ask.code?.goes === true ? { code: { said: [...list(card.ask.code.lines), ...(typeof card.ask.code.folder === "string" ? [card.ask.code.folder] : [])] } } : {}), phase: state === "waiting" ? "wait" : "move", at0: now() });
      }
    }
  }
  let looking = null, lookAgain = false;
  function kick() {
    for (const { id } of read()) void advance(id).catch(() => {});
    if (looking) { lookAgain = true; return looking; }
    return (looking = (async () => {
      do { lookAgain = false; await look().catch((error) => log(`move asks: ${error?.message ?? error}`)); } while (lookAgain && !closed);
      for (const { id } of read()) void advance(id).catch(() => {});
    })().finally(() => { looking = null; }));
  }

  return {
    kick,
    /** The person pressed Move on this computer's page: `card` as the page knows it (`code`: what it said of the bot's
     * project that goes along; null, it stays), and the place's key. Throws the sentence that says why nothing started. */
    async accept(card, key) {
      const id = String(card?.id ?? ""), botId = String(card?.botId ?? "");
      if (!ID.test(id) || !ID.test(botId) || !KEY.test(String(key))) throw new Error(t("native.placeMove.notAPlace"));
      if (entryOf(id)) return advance(id);
      const [at, listed] = await Promise.all([livesOn(botId), places()]).catch((error) => { throw new Error(said(error)); });
      const to = listed.find((place) => place.key === key && place.state !== "setup");
      if (at === null) throw new Error(t("native.placeMove.refused.gone"));
      if (refuses(at, key)) throw new Error(refuses(at, key));
      if (!to || at === key) throw new Error(t("native.placeMove.notAPlace"));
      if (!entryOf(id)) put({ id, botId, ...(card.code ? { code: { said: list(card.code).map((line) => String(line).slice(0, LINE)).slice(0, 10) } } : {}), bot: String(card.bot ?? "").slice(0, 80), at, to: { key, kind: to.kind, name: to.name }, phase: "accept", at0: now() });
      return advance(id);
    },
    /** The cards on their way, for the page: which one, its bot, and how far. */
    view: () => read().filter((ask) => ask.phase !== "tell").map((ask) => ({ id: ask.id, botId: ask.botId, phase: ask.phase, to: ask.to })),
    /** Some card's move is not over: this computer goes on with it. */
    moving: () => read().some((ask) => ask.phase !== "tell"),
    close() { closed = true; for (const timer of waits.values()) timers.clear(timer); waits.clear(); },
  };
}
