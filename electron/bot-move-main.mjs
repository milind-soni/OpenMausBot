// Moving some of this computer's bots to My Cloud, while the rest go on here. This computer stays home, kept there by the
// switch that keeps its bots here, and never freezes: only the bots that go are held, each by its own hold on this
// computer's server (server/bot-moves.ts). Moving a bot from My Cloud into a team runs on the same phases (team-move.mjs):
// here one move carries a whole choice of bots to the "team" My Cloud, with the send kept to those bots (cloud-send.mjs).
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";

import { codeLine, createCodeCarrier, stuckCode } from "./move-code.mjs";
import { shownFolder } from "./move-lending.mjs";
import nativeText from "./native-text.cjs";
import { createTeamMove, ownHold, parseTeamMoves, RETRY_MS } from "./team-move.mjs";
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
 *   send: { move(options: { final?: boolean, scope: string }): Promise<unknown>, check(options: { scope: string }): Promise<{ ok: boolean }>,
 *     switches(): Record<string, boolean>, halfway?(): Record<string, { team?: string, line?: true }>, settled?(ids: string[]): void, leaveLines?(ids: string[], mine: { id: string, name: string }): Promise<string[]> },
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
 *   localFetch?(route: string, init?: RequestInit): Promise<Response>,
 *   t?(key: string, params?: Record<string, string | number>): string,
 *   elsewhere?: { going(botId: string): unknown, leave(botId: string): void },
 * }} deps `elsewhere`: the moves of one bot to another place: whether one has this bot now, and letting go of one that
 * stopped. `send.halfway`: the copies a move here made on My Cloud that have not arrived (cloud-send-halfway.mjs).
 * `ready`: My Cloud is there to move to. `lease`: one computer at a time runs the heavy part of a move there.
 * `installation`: this computer as My Cloud names it, so a bot that came back from My Cloud goes there again onto the line
 * it left, held as coming back and made live at the switch, never live in neither place.
 */
export function createBotMove({ journal, local, send, session, lease = null, ready, lend, onChange = () => {}, sleep = nap, now, timers, log = () => {}, installation = async () => null, localFetch = () => Promise.reject(new Error("no way to read this computer")), t = nativeText.englishText.t, elsewhere = { going: () => null, leave: () => {} } }) {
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
      const answer = await there.call("DELETE", `/api/bot-moves/${id}?${ownHold(ours, "returning")}`).catch(() => null);
      if (!answer || (!answer.ok && answer.status !== 404 && answer.status !== 409)) held.push(id);
    }
    return held;
  }
  const note = (id, change) => {
    const kept = parseTeamMoves(journal.read());
    journal.write({ ...kept, moves: kept.moves.map((entry) => (entry.bot.id === id ? { ...entry, ...change } : entry)) });
  };
  /** This computer's own hold for a move to My Cloud, and no other move's. */
  const letGoHere = (id) => local.call("DELETE", `/api/bot-moves/${id}?${ownHold(MY_CLOUD.id, "moving")}`);
  /** The code that could not be carried, by the bot, once its move was let go of: this run of the app remembers. */
  const unmoved = new Map();
  /** Another move has these bots now: a choice that stopped (or `only`, from its own run) goes on without them, or is over.
   * A line it still holds at My Cloud for one of them is let go of by a run of its own (`owed`), so that a later move
   * there from another place finds it free. */
  function leaveOut(ids, only = null) {
    const kept = parseTeamMoves(journal.read()), out = new Set(ids), owed = [];
    const left = kept.moves.flatMap((entry) => {
      if (entry.phase === "done" || !(entry.stopped || entry.bot.id === only) || !list(entry.bots).some((bot) => out.has(bot.id))) return [entry];
      const bots = entry.bots.filter((bot) => !out.has(bot.id)), stays = (id) => bots.length > 0 && !out.has(id);
      for (const [id, project] of Object.entries({ ...entry.known, ...entry.projects })) if (!stays(id) && (project?.there || stuckCode(project))) unmoved.set(id, project);
      owed.push(...list(entry.returning).filter((id) => !stays(id)));
      const lines = (held) => { const mine = list(held).filter(stays); return mine.length ? mine : undefined; };
      const projects = record(entry.projects) ? Object.fromEntries(Object.entries(entry.projects).filter(([id]) => stays(id))) : undefined;
      // Its line speaks of the bots still in it.
      return bots.length ? [{ ...entry, bots, projects, bot: { ...entry.bot, name: bots[0].name }, name: bots[0].name, codeError: bots.map((bot) => projects?.[bot.id]?.said).find(Boolean),
        returning: lines(entry.returning), linesThere: lines(entry.linesThere) }] : [];
    });
    if (left.length === kept.moves.length && left.every((entry, at) => entry === kept.moves[at])) return;
    if (owed.length) left.push({ bot: { id: `lines-${randomUUID()}`, name: "" }, team: MY_CLOUD, bots: [], returning: owed, owed: true, dropped: true, stopped: true, told: true, phase: "copy" });
    journal.write({ ...kept, moves: left });
    onChange();
    if (owed.length) void engine.kick();
  }
  /** Of these bots, those another move of this computer has, or that live elsewhere by now. */
  async function gone(ids) {
    const listed = await local.call("GET", "/api/bots?messages=0");
    if (!listed.ok) throw Object.assign(new Error("OpenMausBot on this computer did not answer."), { status: listed.status });
    const away = new Set(list(listed.body?.bots).filter((bot) => bot?.movedTo?.state === "moved" || bot?.movedTo?.back === true).map((bot) => bot.id));
    return ids.filter((id) => away.has(id) || elsewhere.going(id));
  }
  /** A choice that stopped keeps no bot that went on elsewhere, also while this app was not there to see it. */
  async function leaveGone() {
    const ids = moves().filter((move) => move.stopped).flatMap((move) => list(move.bots).map((bot) => bot.id));
    if (ids.length) leaveOut(await gone(ids));
  }
  /** This computer's server is told which bots the moves under way take away, before the first copy: a copy can work on My
   * Cloud at once, so from then on no other computer's move takes the bot from here (server/bots-leaving.ts). `move`: the
   * one about to begin; without it, those that are over are let go of. */
  let said = null;
  async function sayLeaving(move = null) {
    const going = moves().filter((entry) => entry.phase !== "done" && !entry.stopped && !entry.dropped && (entry.leaving === true || entry.bot.id === move?.bot.id));
    const bots = [...new Set(going.flatMap((entry) => list(entry.bots).map((bot) => bot.id)))];
    if (!move && said === bots.join()) return;
    const told = await local.call("POST", "/api/move/leaving", { who: "bots", to: MY_CLOUD.name, bots });
    if (!told.ok) throw Object.assign(new Error(typeof told.body?.busy === "string" ? `Another computer is moving ${told.body.busy} right now.` : "OpenMausBot on this computer did not answer."), { status: told.status });
    said = bots.join();
    if (move) note(move.bot.id, { leaving: true });
  }
  const label = async () => String((await local.call("GET", "/api/cloud-connections").catch(() => null))?.body?.computer?.label ?? "").trim().slice(0, 80) || "this computer";
  /** What a move that stopped had made on My Cloud becomes this computer's line there, now or, when My Cloud does not
   * answer, at a later look, also after a restart. Never of a bot on its way (its move waits for this to end before it
   * holds anything there), one that arrived, or one that is no longer on this computer: that copy may be all there is. */
  let settling = null, settleLater = null, missed = 0, closed = false;
  async function settleOnce() {
    const marks = send.halfway?.() ?? {}, ids = Object.keys(marks);
    if (!ids.length) return;
    const lastOf = (id) => moves().findLast((move) => list(move.bots).some((bot) => bot.id === id));
    const listed = await local.call("GET", "/api/bots?messages=0");
    if (!listed.ok) throw new Error("OpenMausBot on this computer did not answer.");
    const here = new Map(list(listed.body?.bots).map((bot) => [bot?.id, bot]));
    const over = ids.filter((id) => lastOf(id)?.phase === "done" || !here.has(id) || (here.get(id).movedTo?.team?.id === MY_CLOUD.id && here.get(id).movedTo.state === "moved"));
    if (over.length) send.settled(over);
    const left = ids.filter((id) => !over.includes(id) && !marks[id].line && !(lastOf(id) && !lastOf(id).stopped));
    if (!left.length || !ready()) return;
    const ours = await team();
    if (!ours) throw new Error("this computer has no name for My Cloud yet");
    const waiting = await send.leaveLines(left, { id: ours, name: await label() });
    if (waiting.length) throw new Error(`${waiting.length} not taken yet`);
  }
  function settle() {
    return settling ??= settleOnce().then(() => { missed = 0; }, (error) => {
      log(`bot move: what a stopped move left on My Cloud is seen to later (${error?.message ?? error})`);
      if (closed || settleLater) return;
      const again = () => { settleLater = null; void settle(); }, ms = RETRY_MS[Math.min(missed++, RETRY_MS.length - 1)];
      if (timers) settleLater = timers.set(again, ms);
      else { settleLater = setTimeout(again, ms); settleLater.unref?.(); }
    }).finally(() => { settling = null; });
  }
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
  /** After every run: this computer's server hears which bots still leave, folders are lent, and what a stopped move left on
   * My Cloud is seen to. */
  const tidy = () => sayLeaving().catch((error) => log(`bot move: ${error?.message ?? error}`)).then(lendWaiting).finally(settle);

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
    /** The code each bot that goes takes along, where the person agreed to it (move-code.mjs). Asked for as each step
     * begins: `prepare` leaves out the bots with nothing to move. */
    const code = (going = ids()) => Object.entries(record(current().projects) ? current().projects : {}).flatMap(([botId, agreed]) => (going.includes(botId) && typeof agreed?.id === "string"
      ? [createCodeCarrier({ botId, id: agreed.id, source: async () => ({ call: (method, route, body) => local.call(method, route, body), fetch: localFetch }), target: session, sleep, log, t, called: (folder) => shownFolder(folder, homedir()),
        kept: { read: () => current().projects?.[botId], write: (change) => { const { projects } = current(); note(move.bot.id, { projects: { ...projects, [botId]: { ...projects[botId], ...change } } }); } },
        refuse: (look) => {
          const bot = list(current().bots).find((entry) => entry.id === botId)?.name ?? move.bot.name;
          const said = look.now ? t("native.moveCode.changed", { bot, reason: look.now.join(" ") }) : t("native.moveCode.refused", { bot, reason: codeLine({ goes: false, ...look }, { folder: look.folder ?? agreed.folder, from: null, place: MY_CLOUD.name }, t) });
          const { projects } = current();
          note(move.bot.id, { codeError: said, projects: { ...projects, [botId]: { ...projects?.[botId], said } } });
          return Object.assign(new Error(said), { final: true });
        } })] : []));
    const self = async () => ({ id: await team() });
    /** A bot that came back here from My Cloud left its line there: that line is held as coming back before anything is
     * copied, so the copy brings it up to date rather than writing into a line that stays hidden. */
    async function holdLines() {
      const { id: team } = await self();
      if (!team) return;
      await settling;
      const there = await session(), name = await label(), returning = new Set(list(current().returning)), marks = send.halfway?.() ?? {};
      // Every line this move ever held there, kept after a failed pass lets it go: such a line is there, so any answer
      // but a clear hold stops the pass rather than move the bot into a line that stays hidden.
      const known = new Set([...list(current().linesThere), ...ids().filter((id) => marks[id]?.line)]);
      for (const id of ids()) {
        // Being made this computer's line when that was cut short: let go of, so it is the copy it was.
        if (marks[id]?.team && !marks[id].line) {
          const freed = await there.call("DELETE", `/api/bot-moves/${id}?${ownHold(marks[id].team, "moving")}`);
          if (!freed.ok && freed.status !== 404 && freed.status !== 409) throw Object.assign(new Error(freed.body?.error ?? "My Cloud did not answer."), { status: freed.status });
        }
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
        async move(options) {
          await send.move({ final: options?.final === true, scope: await scope() });
          const projects = options?.final === true ? code() : [];
          if (!projects.length) return;
          for (const project of projects) await project.carry();
          note(move.bot.id, { placed: undefined });
        },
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
            const answer = await (method === "DELETE" ? letGoHere(id) : local.call(method, `/api/bot-moves/${id}`, body)).catch(() => ({ ok: false, status: 0, body: {} }));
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
        // Each is looked at before the choice stops for one: the next step then knows of all that can't go.
        let stays = null;
        for (const project of code(bots.map((bot) => bot.id))) await project.prepare().catch((error) => { if (!error?.refused) throw error; stays ??= error; });
        if (stays) { note(move.bot.id, { codeError: stays.message }); throw stays; }
        return { bots };
      },
      team: {
        /** Waits its turn at My Cloud, behind another computer's move there. */
        async begin() {
          for (let other = await lease?.take() ?? null; other; other = await lease.take()) {
            log(`bot move: waiting for ${other.name || "another computer"} to finish moving to My Cloud`);
            await sleep(QUEUE_POLL_MS);
          }
          await sayLeaving(current());
          await holdLines();
          return { name: move.bot.name };
        },
        /** My Cloud switches on what was on here, and keeps which computer the bots came from. */
        async done() {
          const there = await session();
          // Nothing is switched on there until each project stands in its place: until then a failure starts the move again.
          const projects = current().placed === true ? [] : code();
          if (projects.length) {
            for (const project of projects) await project.place();
            note(move.bot.id, { placed: true });
          }
          const held = list(current().held).filter((key) => typeof key === "string");
          // Not among the held: a hold switches nothing of it off (server/bot-moves.ts).
          const going = new Set(ids()), watching = Object.entries(send.switches()).filter(([key, on]) => on && key.startsWith("app-watch:") && going.has(key.slice("app-watch:".length))).map(([key]) => key);
          for (const key of [...held, ...watching]) {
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
          const arrived = await there.call("POST", "/api/cloud-send/arrived", { v: 1, computer, webhooks, bots: ids() });
          if (!arrived.ok) throw Object.assign(new Error(arrived.body?.error ?? "My Cloud did not finish the move."), { status: arrived.status });
          send.settled?.(ids());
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
        if (after.owed) return;
        if (after.phase === "done" || after.dropped || after.stopped) for (const project of code()) await project.drop();
        // Not waited for: with My Cloud away, the line here says at once that the move stopped.
        if (after.stopped) void settle();
        if (!lines.length || after.phase === "switch" || after.phase === "done" || after.teamDone || !(after.dropped || (after.phase === "copy" && (after.retryAt || after.stopped)))) return;
        const kept = await letGo(lines);
        note(move.bot.id, { returning: kept.length ? kept : undefined });
      },
    };
  }

  // A dropped choice's lines at My Cloud are let go of by the move's own run, between passes: never while a pass holds or
  // writes. Once My Cloud has begun its switch (`teamDone`) it only goes forward.
  const engine = createTeamMove({ journal, open, inTeam: () => ready(), onChange: () => onChange(), log, cancelled: (move) => move.dropped === true && !move.teamDone && !(move.lookAt > clock()),
    ...(now ? { now } : {}), ...(timers ? { timers } : {}) });

  const moveOf = (botId) => moves().findLast((entry) => entry.phase !== "done" && list(entry.bots).some((bot) => bot.id === botId)) ?? null;
  /** What the last move this bot was in keeps of its code; a later choice without the bot keeps it on (`known`). */
  const projectOf = (botId) => {
    const move = moves().findLast((entry) => entry.known?.[botId] || list(entry.bots).some((bot) => bot.id === botId));
    return unmoved.get(botId) ?? move?.known?.[botId] ?? move?.projects?.[botId];
  };

  return {
    kick: () => leaveGone().catch((error) => log(`bot move: ${error?.message ?? error}`)).then(() => engine.kick()).finally(tidy),
    /** What a stopped move left on My Cloud, seen to now (settle, above): before another move goes there. */
    settle,
    /** Moves this choice of bots for this account; bots already on their way are left out. Null when none is left to move.
     * `keepFolders`: false when the person chose not to lend the bots' working folders to My Cloud. `commandsError`: why
     * letting the Clouds run commands here, asked for with this move, failed; the move's line says it. `code`: the folder,
     * as the person read it, of each bot whose code they agreed goes along, by the bot's id. */
    start(bots, account = null, { keepFolders = true, commandsError = null, code = {} } = {}) {
      const moving = new Set(moves().filter((move) => move.phase !== "done" && !move.stopped).flatMap((move) => list(move.bots).map((bot) => bot.id)));
      const fresh = bots.filter((bot) => !moving.has(bot.id) && !elsewhere.going(bot.id));
      if (!fresh.length) return null;
      // This choice takes the place of an earlier one that stopped with one of these bots in it: its line goes, and what it
      // found of the code of the bots left out now is kept on.
      const going = new Set(fresh.map((bot) => bot.id)), kept = parseTeamMoves(journal.read());
      const before = kept.moves.filter((move) => move.stopped && list(move.bots).some((bot) => going.has(bot.id)));
      const known = Object.fromEntries(before.flatMap((move) => Object.entries({ ...move.known, ...move.projects })).filter(([botId, project]) => !going.has(botId) && (project?.there || stuckCode(project))));
      // A move of one of them to another place that stopped is over too. A line a stopped move still holds at My Cloud is
      // this one's now.
      for (const id of going) elsewhere.leave(id);
      leaveOut(before.flatMap((move) => move.bots.map((bot) => bot.id)));
      const owing = parseTeamMoves(journal.read()), lines = owing.moves.flatMap((entry) => (entry.owed ? list(entry.returning).filter((id) => going.has(id)) : []));
      if (lines.length) journal.write({ ...owing, moves: owing.moves.flatMap((entry) => { const rest = entry.owed ? entry.returning.filter((id) => !going.has(id)) : null; return !rest ? [entry] : rest.length ? [{ ...entry, returning: rest }] : []; }) });
      for (const id of going) unmoved.delete(id);
      const id = `bots-${randomUUID()}`;
      void engine.start({ bot: { id, name: fresh[0].name }, team: MY_CLOUD, bots: fresh, account, ...(lines.length ? { returning: lines, linesThere: lines } : {}), ...(keepFolders ? {} : { keepFolders: false }),
        ...(fresh.some((bot) => typeof code[bot.id]?.folder === "string") ? { projects: Object.fromEntries(fresh.filter((bot) => typeof code[bot.id]?.folder === "string").map((bot) => [bot.id, { id: randomUUID(), folder: code[bot.id].folder.slice(0, 300), ...(Array.isArray(code[bot.id].said) ? { agreed: code[bot.id].said } : {}) }])) } : {}),
        ...(Object.keys(known).length ? { known } : {}),
        ...(typeof commandsError === "string" && commandsError ? { commandsError: commandsError.slice(0, 300) } : {}) }).finally(tidy).catch((error) => log(`bot move: ${error?.message ?? error}`));
      return id;
    },
    /** The move's line, why commands asked for with it weren't lent, when they weren't, and why it stopped for its code. */
    view: () => {
      const shown = engine.view(), entry = shown ? moves().find((move) => move.bot.id === shown.bot.id) : null;
      return shown ? { ...shown, ...(typeof entry?.commandsError === "string" ? { commandsError: entry.commandsError } : {}), ...(entry?.stopped && typeof entry.codeError === "string" ? { codeError: entry.codeError } : {}) } : shown;
    },
    /** The move this bot is on, null when it is on none; `stopped`: it goes on only when the person starts it again. */
    of(botId) {
      const move = moveOf(botId);
      return move ? { phase: move.phase, failing: move.failing === true, stopped: move.stopped === true, ...(typeof (move.codeError ?? move.error) === "string" ? { error: move.codeError ?? move.error } : {}) } : null;
    },
    /** A move of this bot that stopped for good is over: Try again never starts it again. */
    letGo: (botId) => leaveOut([botId]),
    seen: () => engine.seen(),
    /** Try again, for one move and no other: the one of the bot with `botId`, as its card asks, or else the one whose line
     * is shown. What failed before does not count. A bot another move has by now is no longer in it. */
    async retry(botId = null) {
      const id = (botId === null ? engine.view() : moveOf(botId))?.bot.id;
      if (!id) return;
      try { await leaveGone(); } catch (error) { log(`bot move: ${error?.message ?? error}`); return; }
      const move = moves().find((entry) => entry.bot.id === id);
      if (move?.stopped && record(move.projects)) note(id, { projects: Object.fromEntries(Object.entries(move.projects).map(([botId, project]) => [botId, { id: project?.id, folder: project?.folder, ...(project?.agreed ? { agreed: project.agreed } : {}) }])) });
      await engine.retry(id);
    },
    /** Why this bot's code could not be carried to My Cloud the last time it was to go there, until it goes there. */
    codeStuck: (botId) => stuckCode(projectOf(botId)),
    /** What My Cloud said of itself when this bot's code last could not go there; null once the bot went. */
    codeThere: (botId) => projectOf(botId)?.there ?? null,
    /** The bots on their way now, by id: not those of a choice that stopped, which can be chosen again. */
    moving: () => moves().filter((move) => move.phase !== "done" && !move.stopped).flatMap((move) => list(move.bots).map((bot) => bot.id)),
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
      for (const move of dropping) for (const bot of list(move.bots)) await letGoHere(bot.id).catch(() => null);
      await engine.kick();
      // Without My Cloud to ask, the run stopped it instead (letting go of its holds here): the choice is over all the same.
      const left = parseTeamMoves(journal.read());
      const stopped = left.moves.filter((entry) => entry.dropped === true && entry.stopped && !entry.owed && entry.phase !== "switch");
      if (stopped.length) {
        for (const move of stopped) for (const bot of list(move.bots)) await letGoHere(bot.id).catch(() => null);
        const now = parseTeamMoves(journal.read());
        journal.write({ ...now, moves: now.moves.filter((entry) => !stopped.some((move) => move.bot.id === entry.bot.id)) });
      }
      onChange();
      void settle();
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
    close: () => {
      closed = true;
      if (settleLater && !timers) clearTimeout(settleLater);
      engine.close();
    },
  };
}
