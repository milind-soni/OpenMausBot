// The bots a move of everything finds on My Cloud as lines: each lived there once and came back to this computer, and My
// Cloud keeps it hidden, as the line that says so (server/bot-moves.ts). Such a line is held as coming back before
// anything is copied, so what the bot has here wins over what the line kept, and is made live there at the switch, once
// this computer is frozen: the bot is never live in both places, nor left live in neither.
//
// Only a line that says the bot is here, of a bot that is live here, is this move's: one that names this computer, or
// another place of the person's own the bot came here from, by this computer's own record of its arrival. Until the switch,
// letting go of it leaves the line it was.
import { homedir } from "node:os";

import { gapSummary, stayedBehind } from "./move-gaps.mjs";
import { shownFolder } from "./move-lending.mjs";
import nativeText from "./native-text.cjs";

const ID = /^[\w-]{1,128}$/u, SERVER = /^place-s[0-9a-f]{8}$/u;
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const list = (value) => (Array.isArray(value) ? value : []);
const route = (id) => `/api/bot-moves/${id}`;
const refused = (answer, said) => Object.assign(new Error(typeof answer.body?.error === "string" && answer.body.error.trim() ? answer.body.error.trim() : said), { status: answer.status });
const botsOf = (body) => new Map(list(body?.bots).filter((bot) => record(bot) && ID.test(bot.id ?? "")).map((bot) => [bot.id, bot]));
/** The longest this computer's server compares the projects here with My Cloud's. */
const HOME_MS = 30 * 60_000;
/** This often a repair that could not send everything is tried again before its bots go on without the rest. */
const REPAIR_TRIES = 3;
/** So many tries in which My Cloud stopped answering after part of the work was done use up none of those: the next goes on
 * from there. No more than this, as a pass that hangs each time says so too. */
const SLOW_TRIES = 10;
/** Until the next try of a repair, or of a newer app's top-up: twice as long after each that failed, so one that never
 * works asks My Cloud twice a day. While My Cloud can't be reached at all it stays the first: nothing is asked of it. */
const AGAIN_MS = 60 * 60_000, AGAIN_MAX_MS = 12 * AGAIN_MS;
/** How far My Cloud's clock is ahead of this computer's (`now`), by the date on one of its answers. That is the second it
 * was written, rounded down, so it counts as the end of it: no bot moves on within a second of a move ending. */
async function aheadOf(there, now) {
  const asked = now(), answer = await there.fetch("/api/health");
  await answer.body?.cancel();
  const date = Date.parse(answer.headers.get("date") ?? "");
  if (!Number.isFinite(date)) throw new Error("My Cloud did not answer. Try again.");
  return date + 1_000 - (asked + now()) / 2;
}
/** A server's line takes states of its own (server/routes/bot-moves.ts). */
const ask = (there, line, state, more = {}) => there.call("POST", route(line.id), { v: 1, state: SERVER.test(line.team.id) ? `place-${state}` : state, team: line.team, ...more });

/** The journal's own list, kept to its known shape. */
export const linesOf = (journal) => list(journal?.lines).filter((line) => record(line) && ID.test(line.id ?? "") && record(line.team) && ID.test(line.team.id ?? "") && typeof line.team.name === "string");

/**
 * @param {{ local: { json(route: string): Promise<any>, call(method: string, route: string, body?: unknown): Promise<{ ok: boolean, status: number, body: any }> },
 *   installation(): Promise<string | null>,
 *   session(): Promise<{ call(method: string, route: string, body?: unknown): Promise<{ ok: boolean, status: number, body: any }>, fetch(route: string): Promise<Response>, close(): Promise<void> }>, now?(): number }} deps
 */
export function createLines({ local, installation, session, now = Date.now }) {
  async function over(work) {
    const there = await session();
    try { return await work(there); } finally { await there.close().catch(() => {}); }
  }
  async function letGo(there, lines) {
    const left = [];
    for (const line of lines) {
      const seen = await there.call("GET", route(line.id)).catch(() => null), held = seen?.body?.movedTo;
      if (seen?.status === 404 || (seen?.ok && (held?.back !== true || held.team?.id !== line.team.id))) continue;
      const freed = seen?.ok ? await there.call("DELETE", route(line.id)).catch(() => null) : null;
      if (!freed?.ok) left.push(line);
    }
    return left;
  }

  return {
    /** Holds each such line as coming back; all this move holds. `kept`: those it held before, let go of when their bot is
     * no longer live here. `keep` writes them down before any is held, so a move cut short knows each. Once this computer
     * is frozen for good, one found only now is marked `late`: left as it is if My Cloud does not let it be held.
     * `servers`: whether a line that names a server counts too, or only one made before `before`, by this computer's clock.
     * One that names this computer always counts: a frozen one takes no bot, so it is from before. Holding again changes
     * nothing. */
    hold: (kept, keep, { late = false, servers = true, before = null } = {}) => over(async (there) => {
      const listed = await there.call("GET", "/api/bots?messages=0");
      if (!listed.ok) throw refused(listed, "My Cloud did not answer. Try again.");
      const known = new Set(kept.map((line) => line.id));
      let lines = [...botsOf(listed.body).values()].filter(({ id, movedTo }) => !known.has(id) && (/^computer-./u.test(movedTo?.team?.id ?? "") || (servers && SERVER.test(movedTo?.team?.id ?? "")))
        && (movedTo.state === "moved" || movedTo.back === true));
      if (before !== null && lines.some(({ movedTo }) => SERVER.test(movedTo.team.id))) {
        const ahead = await aheadOf(there, now);
        lines = lines.filter(({ movedTo }) => !SERVER.test(movedTo.team.id) || movedTo.at - ahead < before);
      }
      if (!lines.length && !kept.length) return [];
      const here = botsOf(await local.json("/api/bots?messages=0")), live = (id) => here.has(id) && !here.get(id).movedTo;
      if ((await letGo(there, kept.filter((line) => !live(line.id)))).length) throw new Error("My Cloud did not answer. Try again.");
      const mine = lines.length ? await installation() : null;
      if (lines.length && !mine) throw new Error("This computer does not know yet which one it is.");
      let held = kept.filter((line) => live(line.id));
      for (const { id, movedTo: { team } } of lines) {
        if (!live(id)) continue;
        if (team.id !== `computer-${mine}` && (await local.call("GET", route(id))).body?.arrived?.from?.id !== team.id) continue;
        held.push({ id, team: { id: team.id, name: String(team.name ?? "").trim().slice(0, 80) || "this computer" }, ...(late ? { late: true } : {}) });
      }
      keep(held);
      for (const line of held.slice()) {
        const seen = await there.call("GET", route(line.id));
        if (seen.ok && seen.body?.movedTo?.back === true && seen.body.movedTo.team?.id === line.team.id) continue;
        const answer = seen.ok && seen.body?.movedTo ? await ask(there, line, "returning") : seen;
        if (answer.ok && seen.body?.movedTo) continue;
        // Deleted on My Cloud, or live there already: nothing to hold. Any other answer stops the pass.
        if (!answer.ok && answer.status !== 404 && !(line.late && answer.status === 409)) throw refused(answer, "My Cloud did not take a bot back.");
        held = held.filter((other) => other !== line);
      }
      keep(held);
      return held;
    }),
    /** Whether My Cloud answers at all, over a session of the person's own. */
    reached: () => over(async (there) => (await there.call("GET", "/.well-known/openmausbot/environment")).ok === true).catch(() => false),
    /** The move stops before its switch: each is the line it was. Those not let go of. */
    release: (lines) => over((there) => letGo(there, lines)),
    /** The switch: this computer is frozen, and the bot is live on My Cloud, archived if it was here. `chief`: it takes the
     * role there if it had it here, by the rule any move goes by. Asked again, it changes nothing. */
    arrive: (line, { chief = false } = {}) => over(async (there) => {
      const held = await local.json(`/api/cloud-send/kind?key=${encodeURIComponent(`bot:${line.id}`)}`);
      const fields = record(held?.record) ? held.record : {}, source = { dataDir: held?.dataDir ?? "-", ...(typeof held?.computer === "string" && held.computer ? { computer: held.computer } : {}) };
      const put = async (kept) => {
        const answer = await there.call("PUT", "/api/cloud-send/kind", { v: 1, key: `bot:${line.id}`, ...source, record: kept });
        if (!answer.ok) throw refused(answer, "My Cloud did not take a bot's settings.");
      };
      const seen = await there.call("GET", route(line.id)), now = seen.body?.movedTo;
      // Deleted on My Cloud meanwhile, it stays deleted, as any bot; gone on from there, it lives where it went.
      if (seen.status === 404 || (seen.ok && now && now.team?.id !== line.team.id)) return;
      if (!seen.ok) throw refused(seen, "My Cloud did not answer. Try again.");
      if (now) {
        const again = now.back === true ? null : await ask(there, line, "returning");
        if (again && !again.ok) throw refused(again, "My Cloud did not take a bot back.");
        // The archived switch waits on the hold until the bot arrives (server/cloud-send-kinds.ts).
        await put({ hidden: fields.hidden === true });
        const live = await ask(there, line, "arrived", { on: [] });
        if (!live.ok) throw refused(live, "My Cloud did not take a bot back.");
      }
      // A bot coming back takes no role while it is held, so it goes once the bot is there.
      if (chief && fields.chiefOfStaff === true) await put({ chiefOfStaff: true, managedSections: fields.managedSections ?? null });
    }),
    /** This computer's bots are home again with My Cloud's data: a bot whose line there named this computer lives here. */
    async home() {
      const lines = [...botsOf(await local.json("/api/bots?messages=0")).values()].filter((bot) => /^computer-./u.test(bot.movedTo?.team?.id ?? ""));
      const mine = lines.length ? await installation() : null;
      for (const { id, movedTo } of lines) {
        if (movedTo.team.id !== `computer-${mine}`) continue;
        if (movedTo.back === true) await local.call("DELETE", route(id));
        const back = await local.call("POST", route(id), { v: 1, state: "back", team: { id: movedTo.team.id, name: movedTo.team.name } });
        if (!back.ok) throw refused(back, "This computer did not take a bot back.");
      }
    },
  };
}

/** What a repair's last pass and check say is not on My Cloud of its bots, as a check reports it: a setting or a skill My
 * Cloud refused is only in the pass's own result, as the record of what went takes it for My Cloud's. */
function short(report, result) {
  const refused = list(result?.refused).filter((entry) => !list(report?.gaps?.parts).some((gap) => gap.key === entry.key));
  const skills = list(result?.failed).filter((entry) => entry?.kind === "skill" && !list(report?.gaps?.items).some((gap) => gap.key === entry.key));
  if (report?.ok === true && !refused.length && !skills.length) return null;
  return { ...report, gaps: { ...report?.gaps, parts: [...list(report?.gaps?.parts), ...refused], items: [...list(report?.gaps?.items), ...skills] } };
}

/**
 * The same, for a move of everything and its journal (one-home.mjs), which keeps the lines it holds. A move that doesn't
 * know which computer this is (no `installation`: one to a server of the person's own) holds none.
 * @param {{ local: any, installation?(): Promise<string | null>, session(): Promise<any>, version?: string | null,
 *   send: { move(options: { final: boolean, scope: string, repair?: boolean }): Promise<any>, check(options: { scope: string, repair?: boolean }): Promise<any> },
 *   write(journal: any): any, otherAccount(journal: any): boolean, log(line: string): void, later(): void, ownCopy?(): boolean,
 *   now?(): number, t?(key: string, params?: any): string }} deps `later`: a run soon, for what could not be done now.
 */
export function createMoveLines({ local, installation, session, version = null, send, write, otherAccount, log, later, ownCopy, now = Date.now, t = nativeText.englishText.t }) {
  const lines = installation ? createLines({ local, installation, session, now }) : null;
  const keeping = (journal, held) => write({ ...journal, lines: held.length ? held : undefined });
  async function hold(journal, options) {
    let kept = journal;
    await lines?.hold(linesOf(journal), (held) => { kept = keeping(kept, held); }, options);
    return kept;
  }

  /** Lines an older app's move left and did not hold: what their bots did here since they came back goes to My Cloud, their
   * files too, before they arrive. In a repair (`done`: that move is over) the person may have worked on them there since:
   * that stays. What did not get there is tried again, a few times, and so is a pass or a check that broke: then the bots
   * go on without it, and the done line names it (`left`). A try My Cloud could not be reached in is none, and neither is
   * one a slow My Cloud cut short on its way, up to SLOW_TRIES of them. */
  async function holdLate(journal, done) {
    // A line that names a server says the bot is here only until a move or a repair that looks for lines has run
    // (`linesAt`): the bot may live on that server since.
    let next = await hold(journal, { late: true, ...(done ? { servers: !journal.linesAt && Number.isSafeInteger(journal.doneAt), before: journal.doneAt } : {}) });
    const all = linesOf(next), found = all.filter((line) => line.late);
    // Through: a try cut short after this only has the arrivals left to do.
    const through = (more = {}) => write({ ...next, ...more, linesAt: version ?? undefined, lineTries: undefined, slowTries: undefined, lines: all.length ? all.map(({ id, team }) => ({ id, team })) : undefined });
    if (!found.length) return through();
    const bots = found.map((line) => line.id);
    let tried = null;
    for (let pass = 0; pass < 2 && !tried?.error; pass++) {
      tried = await once(bots, done);
      if (!tried.error && !tried.missing) return through();
      if (tried.error && !(await lines.reached())) throw Object.assign(tried.error, { unreached: true });
    }
    if (tried.slow && (next.slowTries ?? 0) < SLOW_TRIES) {
      next = write({ ...next, slowTries: (next.slowTries ?? 0) + 1 });
      throw Object.assign(tried.error, { slow: true });
    }
    const tries = (next.lineTries ?? 0) + 1, summary = tried.missing ? gapSummary(tried.missing) : "nothing that its check could find";
    if (tries < REPAIR_TRIES) {
      next = write({ ...next, lineTries: tries });
      throw tried.error ?? new Error(`not everything of a bot that came back arrived: ${summary}`);
    }
    log(`one home: a bot that came back goes on without what never arrived (${summary}${tried.error ? `; ${tried.error.message}` : ""})`);
    const stayed = tried.missing ? stayedBehind(tried.missing, t) : [];
    return through(!stayed.length ? {} : done ? { left: [...list(next.left), ...stayed], told: undefined } : { stuck: [...list(next.stuck), ...stayed] });
  }

  /** One pass of these bots and its check: what is not there (`missing`, null when everything is), and what broke. A pass
   * that broke is checked all the same, as that can say what is missing. When the check can't, each bot is short of
   * something nobody knows (`unchecked`), beside what the pass itself could not send. `slow`: My Cloud stopped answering
   * in one of the two after it had got somewhere (cloud-send-check.mjs `progressed`). */
  async function once(bots, done) {
    let error = null, sent = null, report = null, slow = false;
    const broke = (cause) => { slow ||= cause?.progressed === true; error ??= cause instanceof Error ? cause : new Error(String(cause)); return null; };
    const asked = await local.call("POST", "/api/cloud-send/scope", { v: 1, bots });
    if (!asked.ok || typeof asked.body?.scope !== "string") broke(new Error("OpenMausBot on this computer did not answer."));
    else {
      const what = { scope: asked.body.scope, ...(done ? { repair: true } : {}) };
      sent = await send.move({ final: true, ...what }).catch(broke);
      report = await send.check(what).catch(broke);
    }
    if (report) return { error, slow, missing: short(report, sent?.result) };
    const here = botsOf(await local.json("/api/bots?messages=0").catch(() => null)), known = short({ ok: true }, sent?.result) ?? {};
    return { error, slow, missing: { ...known, ok: false, unchecked: bots, names: Object.fromEntries(bots.map((id) => [id, here.get(id)?.name])) } };
  }

  /** Each is live on My Cloud now; one that got there leaves the journal, so a move cut short goes on with the next.
   * `may`: asked before each, and none arrives from the first no on. */
  async function arrive(journal, chief = true, may = async () => true) {
    let next = journal;
    for (const line of lines ? linesOf(journal) : []) {
      if (!(await may())) break;
      await lines.arrive(line, { chief });
      next = keeping(next, linesOf(next).filter((other) => other.id !== line.id));
    }
    return next;
  }

  return {
    hold,
    arrive,
    /** The switch, or a repair once the move is over (`done`), in which My Cloud's Chief stays: every line held, and every one
     * an older app's move left, is live there. Not while this computer isn't frozen, asked again before each of them, as a
     * pass can take long: its bots are live here. */
    async land(journal, { done = false } = {}) {
      if (!lines || !(await local.frozen())) return journal;
      try {
        return await arrive(await holdLate(journal, done), !done, () => local.frozen());
      } catch (error) { throw error?.unreached || await lines.reached() ? error : Object.assign(error, { unreached: true }); }
    },
    /** The journal of a move that is over, whose repair or top-up failed: when it goes again. */
    waits(journal, error) {
      const failed = error?.unreached || error?.slow ? 0 : (journal.failedTries ?? 0) + 1;
      return { ...journal, ...(failed ? { failedTries: failed } : {}), retryAt: now() + Math.min(AGAIN_MAX_MS, AGAIN_MS * 2 ** Math.min(Math.max(failed - 1, 0), 8)) };
    },
    /** What a pass cut short wrote down since `journal`. */
    since: (journal, read) => ({ ...journal, lines: read?.lines, linesAt: read?.linesAt, lineTries: read?.lineTries, slowTries: read?.slowTries, stuck: read?.stuck }),
    /** The move stops before its switch: they are lines again. One My Cloud does not let go of now stays held, still
     * hidden, and the next try holds it as its own. */
    async letGo(journal) {
      const held = linesOf(journal);
      if (!lines || !held.length || otherAccount(journal)) return journal;
      const left = await lines.release(held).catch((error) => { log(`one home: My Cloud's lines are let go of later (${error?.message ?? error})`); return held; });
      return keeping(journal, left);
    },
    home: async () => { await lines?.home(); },
    /** A pass of everything; the journal, with the settings My Cloud refused in it or in one before (`refused`): the send's
     * record takes a refused one for My Cloud's own, so neither a later pass nor the check says it again. */
    async pass(journal, options) {
      const said = list((await send.move(options))?.result?.refused), told = list(journal.refused).filter((entry) => !said.some((one) => one.key === entry.key));
      return said.length || told.length ? { ...journal, refused: [...told, ...said].slice(0, 200) } : journal;
    },
    /** What else the done line names, beside what the check found (`stuck`): a setting My Cloud refused that still isn't as
     * it is here, by both sides' manifests, and the project of a bot that came back, which a move of everything leaves here
     * while the bot goes on in My Cloud's own checkout. By its name alone, as the line is on My Cloud's page. */
    async staying(journal, [here, there] = [], stuck = null) {
      const parts = (side) => new Map(list(side?.items).map((item) => [item.key, item.parts ?? {}])), mine = parts(here), theirs = parts(there);
      const refused = list(journal.refused).filter((entry) => !mine.has(entry.key) || !theirs.has(entry.key) || list(entry.parts).some((part) => !(part in mine.get(entry.key)) || mine.get(entry.key)[part] !== theirs.get(entry.key)[part]));
      const missing = short({ ok: true }, { refused }), came = new Set(linesOf(journal).map((line) => line.id));
      const bots = came.size ? [...botsOf(await local.json("/api/bots?messages=0").catch(() => null)).values()] : [];
      const code = bots.filter((bot) => came.has(bot.id)).map((bot) => [bot, /[\\/]moved-projects[\\/]([^\\/]+)/u.exec(bot.cwd ?? "")?.[1]]).filter(([, folder]) => folder)
        .map(([bot, folder]) => ({ label: bot.name || t("room.aBot"), error: t("placeMove.confirm.folder", { folder }) }));
      const all = [...list(stuck), ...(missing ? stayedBehind(missing, t) : []), ...code];
      return { stuck: all.length ? all.filter((entry, at) => all.findIndex((one) => one.label === entry.label && one.error === entry.error) === at) : undefined, refused: undefined };
    },
    /** The bots are home with My Cloud's data: this computer's server has them say so, and keeps the checkouts here that hold
     * what My Cloud's lack. What the line says of those (`code`); null when the server did not answer, to ask again. */
    async arrivedHome(journal) {
      const said = await local.call("POST", "/api/cloud-send/home", { v: 1, ...(journal.kept ? { webhooks: journal.webhooks ?? [] } : {}), ...(journal.restoreId ? { restore: journal.restoreId } : {}) }, HOME_MS).catch(() => null);
      if (journal.restoreId && !(said?.status < 500)) return null;
      const code = list(said?.body?.code).filter(record).map(({ bot, left, folder }) => ({ bot: bot || t("room.aBot"), left: shownFolder(String(left), homedir()), folder: shownFolder(String(folder), homedir()) }));
      return code.length ? { code } : {};
    },
    /** This computer's bots are home again (`back`): once per app version, a bot an older app's way home left hidden here is
     * live here. Not while its own copy isn't the one that runs, or is a frozen one kept aside. Null: it goes again soon. */
    async homeOnce(journal) {
      if (!lines || !version || journal.linesAt === version || ownCopy?.() === false) return journal;
      try {
        if (await local.frozen()) return journal;
        await lines.home();
        return write({ ...journal, linesAt: version });
      } catch (error) { log(`one home: a bot that lives here is shown here later (${error?.message ?? error})`); later(); return null; }
    },
  };
}
