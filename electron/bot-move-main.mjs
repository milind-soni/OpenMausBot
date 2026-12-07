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
 * }} deps `ready`: My Cloud is there to move to. `lease`: one computer at a time runs the heavy part of a move there.
 * `installation`: this computer as My Cloud names it, so a bot that came back from My Cloud goes there again onto the line
 * it left, held as coming back and made live at the switch, never live in neither place.
 */
export function createBotMove({ journal: file, local, send, session, lease = null, ready, lend, onChange = () => {}, sleep = nap, now, timers, log = () => {}, installation = async () => null }) {
  /** Lines at My Cloud still held as coming back by a move that was dropped, let go of once My Cloud answers. Kept beside
   * the moves in the same file: every write keeps it. */
  const owed = () => list(file.read()?.release).filter((id) => ID.test(String(id)));
  const owe = (ids) => { const { release: _gone, ...rest } = record(file.read()) ? file.read() : { v: 1, moves: [] }; file.write(ids.length ? { ...rest, release: [...new Set(ids)] } : rest); };
  const journal = { read: () => file.read(), write: (value) => { const debt = owed(); file.write(debt.length ? { ...value, release: debt } : value); } };
  const moves = () => parseTeamMoves(journal.read()).moves;
  /** Lets go of these lines at My Cloud (each is its line again, hidden, as it was before the move held it); the ids
   * still held, for a later try. Only a line this computer's move held as coming back is ever named here. */
  async function letGo(ids) {
    if (!ids.length) return [];
    let there;
    try { there = await session(); } catch (error) { log(`bot move: My Cloud's lines are let go of later (${error?.message ?? error})`); return ids; }
    const held = [];
    for (const id of ids) {
      const answer = await there.call("DELETE", `/api/bot-moves/${id}`).catch(() => null);
      // 409: the line is not held (it says where the bot lives again). Anything else, a 404 too (the route is off), is kept.
      if (!answer || (!answer.ok && answer.status !== 409)) held.push(id);
    }
    return held;
  }
  /** Dropped moves' lines, once nothing on its way carries those bots again. */
  async function payOwed() {
    const debt = owed();
    if (!debt.length) return;
    const carried = new Set(moves().filter((move) => move.phase !== "done").flatMap((move) => list(move.bots).map((bot) => bot.id)));
    const kept = await letGo(debt.filter((id) => !carried.has(id)));
    owe([...kept, ...owed().filter((id) => carried.has(id))]);
  }
  const note = (id, change) => {
    const kept = parseTeamMoves(journal.read());
    journal.write({ ...kept, moves: kept.moves.map((entry) => (entry.bot.id === id ? { ...entry, ...change } : entry)) });
  };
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
    const self = async () => { const mine = await installation(); return { id: mine ? `computer-${mine}` : null }; };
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
          // This move holds the line now: a dropped move's debt for it is this move's to settle.
          if (owed().includes(id)) owe(owed().filter((other) => other !== id));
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
          if (body?.state === "moving") await lease?.take().catch(() => null);
          const held = [];
          for (const id of ids()) {
            const answer = await local.call(method, `/api/bot-moves/${id}`, body);
            if (!answer.ok) return answer;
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
        const bots = list(current().bots).filter((bot) => carried.has(bot.id));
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
      /** A pass that failed before the switch lets My Cloud's lines go too: each is its line again until the next try
       * holds it. One that could not be let go of stays the move's, so the switch still makes it live. */
      close: async () => {
        await lease?.release().catch(() => {});
        const after = current(), lines = list(after.returning);
        if (!lines.length || after.phase !== "copy" || after.teamDone || !(after.retryAt || after.stopped)) return;
        const kept = await letGo(lines);
        note(move.bot.id, { returning: kept.length ? kept : undefined });
      },
    };
  }

  const engine = createTeamMove({ journal, open, inTeam: () => ready(), onChange: () => onChange(), log, ...(now ? { now } : {}), ...(timers ? { timers } : {}) });

  return {
    kick: () => payOwed().catch((error) => log(`bot move: ${error?.message ?? error}`)).then(() => engine.kick()).finally(lendWaiting),
    /** Moves this choice of bots for this account; bots already on their way are left out. Null when none is left to move.
     * `keepFolders`: false when the person chose not to lend the bots' working folders to My Cloud. `commandsError`: why
     * letting the Clouds run commands here, asked for with this move, failed; the move's line says it. */
    start(bots, account = null, { keepFolders = true, commandsError = null } = {}) {
      const moving = new Set(moves().filter((move) => move.phase !== "done" && !move.stopped).flatMap((move) => list(move.bots).map((bot) => bot.id)));
      const fresh = bots.filter((bot) => !moving.has(bot.id));
      if (!fresh.length) return null;
      const id = `bots-${randomUUID()}`;
      void engine.start({ bot: { id, name: fresh[0].name }, team: MY_CLOUD, bots: fresh, account, ...(keepFolders ? {} : { keepFolders: false }),
        ...(typeof commandsError === "string" && commandsError ? { commandsError: commandsError.slice(0, 300) } : {}) }).finally(lendWaiting).catch((error) => log(`bot move: ${error?.message ?? error}`));
      return id;
    },
    /** The move's line, and why commands asked for with it weren't lent, when they weren't. */
    view: () => {
      const shown = engine.view();
      const failed = shown ? moves().find((entry) => entry.bot.id === shown.bot.id)?.commandsError : undefined;
      return shown && typeof failed === "string" ? { ...shown, commandsError: failed } : shown;
    },
    seen: () => engine.seen(),
    retry: () => engine.retry(),
    /** The bots on their way now, by id. */
    moving: () => moves().filter((move) => move.phase !== "done").flatMap((move) => list(move.bots).map((bot) => bot.id)),
    /** Everything is moving now instead: a choice still on its way stops, and its bots go on here until that move takes them.
     * One at its switch is past the point of no return (My Cloud has switched its automations on), so it finishes: let go
     * here, its bots would run in both places. */
    async drop() {
      for (const move of moves().filter((entry) => entry.phase !== "done" && entry.phase !== "switch")) {
        for (const bot of list(move.bots)) await local.call("DELETE", `/api/bot-moves/${bot.id}`).catch(() => null);
        // My Cloud's lines it held as coming back are let go of too; what My Cloud doesn't answer now is owed.
        const kept = move.teamDone ? [] : await letGo(list(move.returning));
        const left = parseTeamMoves(journal.read());
        journal.write({ ...left, moves: left.moves.filter((entry) => entry.bot.id !== move.bot.id) });
        if (kept.length) owe([...owed(), ...kept]);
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
