// Moving some of this computer's bots to My Cloud, while the rest go on here. This computer stays home, kept there by the
// switch that keeps its bots here, and never freezes: only the bots that go are held, each by its own hold on this
// computer's server (server/bot-moves.ts). Moving a bot from My Cloud into a team runs on the same phases (team-move.mjs):
// here one move carries a whole choice of bots to the "team" My Cloud, with the send kept to those bots (cloud-send.mjs).
import { randomUUID } from "node:crypto";

import { createTeamMove, parseTeamMoves } from "./team-move.mjs";
import { QUEUE_POLL_MS, switchOn } from "./one-home.mjs";

export const MY_CLOUD = Object.freeze({ id: "my-cloud", name: "My Cloud" });
const ID = /^[\w-]{1,128}$/u;
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const list = (value) => (Array.isArray(value) ? value : []);
/** A line at My Cloud that could not be let go of is asked about again no sooner than this. */
const OWED_AGAIN_MS = 15 * 60_000;
const nap = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** The bots a person can choose from: every bot of this computer's but the helper every place has, one that moved, and an
 * archived one. */
export const choosable = (bots) => list(bots).filter((bot) => record(bot) && ID.test(bot.id ?? "") && typeof bot.name === "string" && !bot.defaultBot && !bot.hidden && !bot.movedTo);

/**
 * @param {{
 *   journal: { read(): unknown, write(value: unknown): void },
 *   local: { call(method: string, route: string, body?: unknown): Promise<{ ok: boolean, status: number, body: any }> },
 *   send: { move(options: { final?: boolean, scope: string }): Promise<unknown>, check(options: { scope: string }): Promise<{ ok: boolean }> },
 *   session(): Promise<{ call(method: string, route: string, body?: unknown): Promise<{ ok: boolean, status: number, body: any }> }>,
 *   lease?: { take(): Promise<null | { name: string }>, release(): Promise<void> },
 *   ready(): boolean,
 *   lend?(projects: string[]): Promise<unknown>,
 *   onChange?(): void,
 *   sleep?(ms: number): Promise<void>,
 *   now?(): number,
 *   timers?: { set(work: () => void, ms: number): unknown, clear(timer: unknown): void },
 *   log?(line: string): void,
 *   installation?(): Promise<string | null>,
 *   elsewhere?: { going(botId: string): unknown, leave(botId: string): void },
 * }} deps `elsewhere`: the moves of one bot to another place: whether one has this bot now, and letting go of one that
 * stopped. `ready`: My Cloud is there to move to. `lease`: one computer at a time runs the heavy part of a move there.
 * `installation`: this computer as My Cloud names it, so a bot that came back from My Cloud goes there again onto the line
 * it left, held as coming back and made live at the switch, never live in neither place.
 */
export function createBotMove({ journal, local, send, session, lease = null, ready, lend, onChange = () => {}, sleep = nap, now, timers, log = () => {}, installation = async () => null, elsewhere = { going: () => null, leave: () => {} } }) {
  const moves = () => parseTeamMoves(journal.read()).moves, clock = now ?? Date.now;
  const team = async () => { const mine = await installation(); return mine ? `computer-${mine}` : null; };
  /** Lets go of these lines at My Cloud (each is its line again, hidden, as it was before the move held it); the ids still
   * held, for the move's own next look. Only a line My Cloud says is held as coming back to this computer is let go of:
   * nothing else is this computer's to let go. Asked only from the move's own run, so no pass holds a line meanwhile. */
  async function letGo(ids) {
    if (!ids.length) return [];
    const ours = await team();
    if (!ours) return ids;
    let there;
    try { there = await session(); } catch (error) { log(`bot move: My Cloud's lines are let go of later (${error?.message ?? error})`); return ids; }
    const held = [];
    for (const id of ids) {
      const seen = await there.call("GET", `/api/bot-moves/${id}`).catch(() => null);
      // No line there (or no such route): nothing is held.
      if (seen?.status === 404) continue;
      if (!seen?.ok) { held.push(id); continue; }
      const line = seen.body?.movedTo;
      if (line?.back !== true || line.team?.id !== ours) continue;
      const answer = await there.call("DELETE", `/api/bot-moves/${id}`).catch(() => null);
      if (!answer || (!answer.ok && answer.status !== 404 && answer.status !== 409)) held.push(id);
    }
    return held;
  }
  const note = (id, change) => {
    const kept = parseTeamMoves(journal.read());
    journal.write({ ...kept, moves: kept.moves.map((entry) => (entry.bot.id === id ? { ...entry, ...change } : entry)) });
  };
  /** Of these bots, those another move of this computer has, or that live elsewhere by now. */
  async function gone(ids) {
    const listed = await local.call("GET", "/api/bots?messages=0");
    if (!listed.ok) throw Object.assign(new Error("OpenMausBot on this computer did not answer."), { status: listed.status });
    const away = new Set(list(listed.body?.bots).filter((bot) => bot?.movedTo?.state === "moved" || bot?.movedTo?.back === true).map((bot) => bot.id));
    return ids.filter((id) => away.has(id) || elsewhere.going(id));
  }
  /** Another move has these bots now: a choice that stopped (or `only`, from its own run) goes on without them, or is over.
   * A line it still holds at My Cloud for one of them is let go of by a run of its own (`owed`), so that a later move
   * there from another place finds it free. */
  function leaveOut(ids, only = null) {
    const kept = parseTeamMoves(journal.read()), out = new Set(ids), owed = [];
    const left = kept.moves.flatMap((entry) => {
      if (entry.phase === "done" || !(entry.stopped || entry.bot.id === only) || !list(entry.bots).some((bot) => out.has(bot.id))) return [entry];
      const bots = entry.bots.filter((bot) => !out.has(bot.id)), stays = (id) => bots.length > 0 && !out.has(id);
      owed.push(...list(entry.returning).filter((id) => !stays(id)));
      const lines = (held) => { const mine = list(held).filter(stays); return mine.length ? mine : undefined; };
      // Its line speaks of the bots still in it.
      return bots.length ? [{ ...entry, bots, bot: { ...entry.bot, name: bots[0].name }, name: bots[0].name, returning: lines(entry.returning), linesThere: lines(entry.linesThere) }] : [];
    });
    if (left.length === kept.moves.length && left.every((entry, at) => entry === kept.moves[at])) return;
    if (owed.length) left.push({ bot: { id: `lines-${randomUUID()}`, name: "" }, team: MY_CLOUD, bots: [], returning: owed, owed: true, dropped: true, stopped: true, told: true, phase: "copy" });
    journal.write({ ...kept, moves: left });
    onChange();
    if (owed.length) void engine.kick();
  }
  /** This computer's server is told which bots the moves under way take away, before the first copy: a copy can work on My
   * Cloud at once, so from then on no other computer's move takes the bot from here (server/bots-leaving.ts). `move`: the
   * one about to begin; without it, those that are over are let go of. */
  let said = null;
  async function leave(move = null) {
    const going = moves().filter((entry) => entry.phase !== "done" && !entry.stopped && !entry.dropped && (entry.leaving === true || entry.bot.id === move?.bot.id));
    const bots = [...new Set(going.flatMap((entry) => list(entry.bots).map((bot) => bot.id)))];
    if (!move && said === bots.join()) return;
    const told = await local.call("POST", "/api/move/leaving", { who: "bots", to: MY_CLOUD.name, bots });
    if (!told.ok) throw Object.assign(new Error(typeof told.body?.busy === "string" ? `Another computer is moving ${told.body.busy} right now.` : "OpenMausBot on this computer did not answer."), { status: told.status });
    said = bots.join();
    if (move) note(move.bot.id, { leaving: true });
  }
  const settle = () => leave().catch((error) => log(`bot move: ${error?.message ?? error}`)).then(lendWaiting);
  /** My Cloud reaches the folders of the bots that moved through this computer; while lending can't take them yet, a later look does. */
  let lending = false;
  async function lendWaiting() {
    if (lending) return;
    lending = true;
    try {
      for (const move of moves().filter((entry) => Array.isArray(entry.lend) && entry.phase === "done")) {
        try { if (move.lend.length) await lend?.(move.lend); note(move.bot.id, { lend: undefined }); }
        catch (error) { log(`bot move: lending waits (${error?.message ?? error})`); }
      }
    } finally { lending = false; }
  }

  function open(move) {
    let token = null;
    const current = () => moves().find((entry) => entry.bot.id === move.bot.id) ?? move;
    const ids = () => list(current().bots).map((bot) => bot.id);
    /** The chosen bots, named to this computer's server for this run: it keeps them in memory only. */
    const scope = async () => {
      if (token) return token;
      const asked = await local.call("POST", "/api/cloud-send/scope", { v: 1, bots: ids() });
      if (!asked.ok || typeof asked.body?.scope !== "string") throw Object.assign(new Error("OpenMausBot on this computer did not answer."), { status: asked.status });
      token = asked.body.scope;
      return token;
    };
    const label = async () => String((await local.call("GET", "/api/cloud-connections").catch(() => null))?.body?.computer?.label ?? "").trim().slice(0, 80) || "this computer";
    const self = async () => ({ id: await team() });
    /** A bot that came back here from My Cloud left its line there: that line is held as coming back before anything is
     * copied, so the copy brings it up to date rather than writing into a line that stays hidden. */
    async function holdLines() {
      const { id: team } = await self();
      if (!team) return;
      const there = await session(), name = await label(), returning = new Set(list(current().returning));
      // Every line this move ever held there, kept after a failed pass lets it go: such a line is there, so any answer
      // but a clear hold stops the pass rather than move the bot into a line that stays hidden.
      const known = new Set(list(current().linesThere));
      for (const id of ids()) {
        const held = await there.call("POST", `/api/bot-moves/${id}`, { v: 1, state: "returning", team: { id: team, name } });
        // Written down as each is held, so a pass that stops half-way still knows every line it holds.
        if (held.ok && held.body?.movedTo?.back) {
          returning.add(id);
          known.add(id);
          note(move.bot.id, { returning: [...returning], linesThere: [...known] });
        } else if (known.has(id) && (held.status === 404 || held.status === 409)) {
          // The line it held is gone, or no longer this computer's to hold: the bot goes as it always did.
          known.delete(id);
          note(move.bot.id, { linesThere: known.size ? [...known] : undefined });
        }
        // No line there to hold (or a release from before lines were held): the bot goes as it always did. Any other answer
        // is My Cloud not answering, and the move tries again rather than go on without the line.
        else if (known.has(id) || (!held.ok && ![400, 404, 409].includes(held.status))) throw Object.assign(new Error(held.body?.error ?? "My Cloud did not answer."), { status: held.status });
      }
      note(move.bot.id, { returning: returning.size ? [...returning] : undefined });
    }
    return {
      engine: {
        move: async (options) => send.move({ final: options?.final === true, scope: await scope() }),
        check: async () => send.check({ scope: await scope() }),
      },
      /** A hold, or its end, for each bot of the choice; a bot still answering is what the move waits for. */
      myCloud: {
        async call(method, _route, body) {
          // A dropped choice is never held here again; letting it go is done once asked, even when this computer is frozen
          // for the move of everything, which carries these bots now.
          const dropped = current().dropped === true;
          if (current().owed) {
            const kept = await letGo(list(current().returning));
            note(move.bot.id, kept.length ? { returning: kept, lookAt: clock() + OWED_AGAIN_MS } : { returning: undefined });
            return { ok: !kept.length, status: kept.length ? 503 : 200, body: {} };
          }
          if (dropped && method !== "DELETE") return { ok: false, status: 409, body: { error: "Everything is moving instead." } };
          if (body?.state === "moving") await lease?.take().catch(() => null);
          const held = [];
          for (const id of ids()) {
            const answer = await local.call(method, `/api/bot-moves/${id}`, body).catch(() => ({ ok: false, status: 0, body: {} }));
            if (!answer.ok && !dropped) return answer;
            held.push(...list(answer.body?.movedTo?.held));
          }
          return { ok: true, status: 200, body: { v: 1, released: true, movedTo: { held } } };
        },
      },
      /** Only bots a move would carry go: an untouched one has nothing to carry, and stays here. */
      async prepare() {
        const listed = await local.call("GET", `/api/cloud-send?move=1&scope=${await scope()}`);
        if (!listed.ok) throw Object.assign(new Error("OpenMausBot on this computer did not answer."), { status: listed.status });
        const carried = new Set(list(listed.body?.items).filter((item) => item?.kind === "bot").map((item) => item.id));
        // A bot another move has by now is not this one's to carry.
        const away = await gone(ids());
        if (away.length) leaveOut(away, move.bot.id);
        const bots = list(current().bots).filter((bot) => carried.has(bot.id) && !away.includes(bot.id));
        if (!bots.length) throw Object.assign(new Error("These bots have nothing to move yet."), { final: true });
        return { bots };
      },
      team: {
        /** Waits its turn at My Cloud, behind another computer's move there. */
        async begin() {
          for (let other = await lease?.take() ?? null; other; other = await lease.take()) {
            log(`bot move: waiting for ${other.name || "another computer"} to finish moving to My Cloud`);
            await sleep(QUEUE_POLL_MS);
          }
          await leave(current());
          await holdLines();
          return { name: move.bot.name };
        },
        /** My Cloud switches on what was on here, and keeps which computer the bots came from. */
        async done() {
          const there = await session();
          const held = list(current().held).filter((key) => typeof key === "string");
          for (const key of held) {
            const change = switchOn(key);
            if (!change) continue;
            const answer = await there.call(change.method, change.route, change.body);
            if (!answer.ok && answer.status !== 404) throw Object.assign(new Error(answer.body?.error ?? "My Cloud did not switch on an automation."), { status: answer.status });
          }
          const computer = await label();
          for (const id of list(current().returning)) {
            const live = await there.call("POST", `/api/bot-moves/${id}`, { v: 1, state: "arrived", team: { id: (await self()).id, name: computer }, on: [] });
            if (!live.ok) throw Object.assign(new Error(live.body?.error ?? "My Cloud did not take the bot back."), { status: live.status });
          }
          const webhooks = held.flatMap((key) => (key.startsWith("webhook:") ? [key.slice("webhook:".length)] : []));
          const arrived = await there.call("POST", "/api/cloud-send/arrived", { v: 1, computer, webhooks });
          if (!arrived.ok) throw Object.assign(new Error(arrived.body?.error ?? "My Cloud did not finish the move."), { status: arrived.status });
          const going = new Set(ids());
          const bots = list((await local.call("GET", "/api/bots?messages=0").catch(() => null))?.body?.bots);
          // The working folders go with the person's say in the move step: a choice made before the step said nothing lends them.
          const lendFolders = current().keepFolders !== false;
          note(move.bot.id, { lend: lendFolders ? [...new Set(bots.filter((bot) => going.has(bot?.id) && typeof bot.cwd === "string" && bot.cwd).map((bot) => bot.cwd))] : [] });
        },
      },
      /** A pass that failed before the switch, or a choice dropped, lets My Cloud's lines go too: each is its line again
       * until a next try holds it. One that could not be let go of stays the move's, so its switch still makes it live. */
      close: async () => {
        await lease?.release().catch(() => {});
        const after = current(), lines = list(after.returning);
        if (!lines.length || after.owed || after.phase === "switch" || after.phase === "done" || after.teamDone || !(after.dropped || (after.phase === "copy" && (after.retryAt || after.stopped)))) return;
        const kept = await letGo(lines);
        note(move.bot.id, { returning: kept.length ? kept : undefined });
      },
    };
  }

  // A dropped choice's lines at My Cloud are let go of by the move's own run, between passes: never while a pass holds or
  // writes. Once My Cloud has begun its switch (`teamDone`) it only goes forward.
  const engine = createTeamMove({ journal, open, inTeam: () => ready(), onChange: () => onChange(), log, cancelled: (move) => move.dropped === true && !move.teamDone && !(move.lookAt > clock()),
    ...(now ? { now } : {}), ...(timers ? { timers } : {}) });

  return {
    kick: () => engine.kick().finally(settle),
    /** Moves this choice of bots for this account; bots already on their way are left out. Null when none is left to move.
     * `keepFolders`: false when the person chose not to lend the bots' working folders to My Cloud. `commandsError`: why
     * letting the Clouds run commands here, asked for with this move, failed; the move's line says it. */
    start(bots, account = null, { keepFolders = true, commandsError = null } = {}) {
      const moving = new Set(moves().filter((move) => move.phase !== "done" && !move.stopped).flatMap((move) => list(move.bots).map((bot) => bot.id)));
      const fresh = bots.filter((bot) => !moving.has(bot.id) && !elsewhere.going(bot.id));
      if (!fresh.length) return null;
      // An earlier move of one of them that stopped is over, here or to another place; a line it still holds at My Cloud is
      // this one's now.
      const going = new Set(fresh.map((bot) => bot.id));
      for (const id of going) elsewhere.leave(id);
      leaveOut(going);
      const kept = parseTeamMoves(journal.read()), lines = kept.moves.flatMap((entry) => (entry.owed ? list(entry.returning).filter((id) => going.has(id)) : []));
      if (lines.length) journal.write({ ...kept, moves: kept.moves.flatMap((entry) => { const rest = entry.owed ? entry.returning.filter((id) => !going.has(id)) : null; return !rest ? [entry] : rest.length ? [{ ...entry, returning: rest }] : []; }) });
      const id = `bots-${randomUUID()}`;
      void engine.start({ bot: { id, name: fresh[0].name }, team: MY_CLOUD, bots: fresh, account, ...(lines.length ? { returning: lines, linesThere: lines } : {}), ...(keepFolders ? {} : { keepFolders: false }),
        ...(typeof commandsError === "string" && commandsError ? { commandsError: commandsError.slice(0, 300) } : {}) }).finally(settle).catch((error) => log(`bot move: ${error?.message ?? error}`));
      return id;
    },
    /** The move's line, and why commands asked for with it weren't lent, when they weren't. */
    view: () => {
      const shown = engine.view();
      const failed = shown ? moves().find((entry) => entry.bot.id === shown.bot.id)?.commandsError : undefined;
      return shown && typeof failed === "string" ? { ...shown, commandsError: failed } : shown;
    },
    /** The move this bot is on, null when it is on none; `stopped`: it goes on only when the person starts it again. */
    of(botId) {
      const move = moves().findLast((entry) => entry.phase !== "done" && list(entry.bots).some((bot) => bot.id === botId));
      return move ? { phase: move.phase, failing: move.failing === true, stopped: move.stopped === true, ...(typeof move.error === "string" ? { error: move.error } : {}) } : null;
    },
    /** A move of this bot that goes on by itself or waits: no other move takes the bot meanwhile. */
    has: (botId) => moves().some((entry) => entry.phase !== "done" && !entry.stopped && list(entry.bots).some((bot) => bot.id === botId)),
    /** A move of this bot that stopped for good is over: Try again never starts it again. */
    letGo: (botId) => leaveOut([botId]),
    seen: () => engine.seen(),
    /** Try again, for the move whose line is shown and no other. A bot another move has by now is no longer in it. */
    async retry() {
      const id = engine.view()?.bot.id;
      if (!id) return;
      try { leaveOut(await gone(moves().filter((move) => move.stopped).flatMap((move) => list(move.bots).map((bot) => bot.id)))); }
      catch (error) { log(`bot move: ${error?.message ?? error}`); return; }
      await engine.retry(id);
    },
    /** The bots on their way now, by id. */
    moving: () => moves().filter((move) => move.phase !== "done").flatMap((move) => list(move.bots).map((bot) => bot.id)),
    /** Everything is moving now instead: a choice still on its way stops, and its bots go on here until that move takes them.
     * One at its switch is past the point of no return (My Cloud has switched its automations on), so it finishes: let go
     * here, its bots would run in both places. */
    async drop() {
      const kept = parseTeamMoves(journal.read());
      const dropping = kept.moves.filter((entry) => entry.phase !== "done" && entry.phase !== "switch" && !entry.owed);
      if (!dropping.length) return;
      // Written down first: from here no pass of it holds its bots here again or goes on to its switch, and its bots can't
      // start again until the move's own run has let go of its lines at My Cloud.
      const ids = new Set(dropping.map((entry) => entry.bot.id));
      journal.write({ ...kept, moves: kept.moves.map((entry) => (ids.has(entry.bot.id) ? { ...entry, dropped: true } : entry)) });
      onChange();
      // Its holds here go at once, before the move of everything freezes this computer.
      for (const move of dropping) for (const bot of list(move.bots)) await local.call("DELETE", `/api/bot-moves/${bot.id}`).catch(() => null);
      await engine.kick();
      // Without My Cloud to ask, the run stopped it instead (letting go of its holds here): the choice is over all the same.
      const left = parseTeamMoves(journal.read());
      const stopped = left.moves.filter((entry) => entry.dropped === true && entry.stopped && !entry.owed && entry.phase !== "switch");
      if (stopped.length) {
        for (const move of stopped) for (const bot of list(move.bots)) await local.call("DELETE", `/api/bot-moves/${bot.id}`).catch(() => null);
        const now = parseTeamMoves(journal.read());
        journal.write({ ...now, moves: now.moves.filter((entry) => !stopped.some((move) => move.bot.id === entry.bot.id)) });
      }
      onChange();
    },
    /** This account's My Cloud ended: the bots that moved there are here again as they went. */
    async back(account) {
      for (const move of moves().filter((entry) => entry.phase === "done" && entry.account === account)) {
        for (const bot of list(move.bots)) {
          const answer = await local.call("POST", `/api/bot-moves/${bot.id}`, { v: 1, state: "back", team: MY_CLOUD }).catch(() => null);
          // Refused: its line here no longer says My Cloud (it came back and went elsewhere), so My Cloud ending is not its.
          if (answer?.status === 409) continue;
          if (!answer?.ok) { log(`bot move: ${bot.name} comes back later`); return; }
        }
        const left = parseTeamMoves(journal.read());
        journal.write({ ...left, moves: left.moves.filter((entry) => entry.bot.id !== move.bot.id) });
      }
      onChange();
    },
    /** The bot came back here from My Cloud by a move of its own: no move of this kind says it lives there any more. */
    forget(botId) {
      const kept = parseTeamMoves(journal.read());
      const left = kept.moves.flatMap((entry) => {
        if (entry.phase !== "done" || !list(entry.bots).some((bot) => bot.id === botId)) return [entry];
        const bots = list(entry.bots).filter((bot) => bot.id !== botId);
        return bots.length ? [{ ...entry, bots }] : [];
      });
      if (left.length !== kept.moves.length || left.some((entry, at) => entry !== kept.moves[at])) journal.write({ ...kept, moves: left });
    },
    close: () => engine.close(),
  };
}
