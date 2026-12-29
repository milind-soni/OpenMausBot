// The bots a move of everything finds on My Cloud as lines: each lived there once and came back to this computer, and My
// Cloud keeps it hidden, as the line that says so (server/bot-moves.ts). Such a line is held as coming back before
// anything is copied, so what the bot has here wins over what the line kept, and is made live there at the switch, once
// this computer is frozen: the bot is never live in both places, nor left live in neither.
//
// Only a line that says the bot is here, of a bot that is live here, is this move's: one that names this computer, or a
// server of the person's own the bot came here from, by this computer's own record of its arrival. Until the switch,
// letting go of it leaves the line it was.
const ID = /^[\w-]{1,128}$/u, SERVER = /^place-s[0-9a-f]{8}$/u;
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const list = (value) => (Array.isArray(value) ? value : []);
const route = (id) => `/api/bot-moves/${id}`;
const refused = (answer, said) => Object.assign(new Error(typeof answer.body?.error === "string" && answer.body.error.trim() ? answer.body.error.trim() : said), { status: answer.status });
const botsOf = (body) => new Map(list(body?.bots).filter((bot) => record(bot) && ID.test(bot.id ?? "")).map((bot) => [bot.id, bot]));
/** A server's line takes states of its own (server/routes/bot-moves.ts). */
const ask = (there, line, state, more = {}) => there.call("POST", route(line.id), { v: 1, state: SERVER.test(line.team.id) ? `place-${state}` : state, team: line.team, ...more });

/** The journal's own list, kept to its known shape. */
export const linesOf = (journal) => list(journal?.lines).filter((line) => record(line) && ID.test(line.id ?? "") && record(line.team) && ID.test(line.team.id ?? "") && typeof line.team.name === "string");

/**
 * @param {{ local: { json(route: string): Promise<any>, call(method: string, route: string, body?: unknown): Promise<{ ok: boolean, status: number, body: any }> },
 *   installation(): Promise<string | null>,
 *   session(): Promise<{ call(method: string, route: string, body?: unknown): Promise<{ ok: boolean, status: number, body: any }>, close(): Promise<void> }> }} deps
 */
export function createLines({ local, installation, session }) {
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
     * is frozen for good, one found only now is marked `late`: left as it is if My Cloud does not let it be held. `before`
     * leaves out a line made since then. Holding again changes nothing. */
    hold: (kept, keep, { late = false, before = Infinity } = {}) => over(async (there) => {
      const listed = await there.call("GET", "/api/bots?messages=0");
      if (!listed.ok) throw refused(listed, "My Cloud did not answer. Try again.");
      const known = new Set(kept.map((line) => line.id));
      const lines = [...botsOf(listed.body).values()].filter(({ id, movedTo }) => !known.has(id) && (/^computer-./u.test(movedTo?.team?.id ?? "") || SERVER.test(movedTo?.team?.id ?? ""))
        && (movedTo.state === "moved" || movedTo.back === true) && !(movedTo.at >= before));
      if (!lines.length && !kept.length) return [];
      const here = botsOf(await local.json("/api/bots?messages=0")), live = (id) => here.has(id) && !here.get(id).movedTo;
      if ((await letGo(there, kept.filter((line) => !live(line.id)))).length) throw new Error("My Cloud did not answer. Try again.");
      const mine = lines.length ? await installation() : null;
      if (lines.length && !mine) throw new Error("This computer does not know yet which one it is.");
      let held = kept.filter((line) => live(line.id));
      for (const { id, movedTo: { team } } of lines) {
        if (!live(id)) continue;
        if (SERVER.test(team.id) ? (await local.call("GET", route(id))).body?.arrived?.from?.id !== team.id : team.id !== `computer-${mine}`) continue;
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

/**
 * The same, for a move of everything and its journal (one-home.mjs), which keeps the lines it holds. A move that doesn't
 * know which computer this is (no `installation`: one to a server of the person's own) holds none.
 * @param {{ local: any, installation?(): Promise<string | null>, session(): Promise<any>,
 *   send: { move(options: { final: boolean, scope: string }): Promise<unknown>, check(options: { scope: string }): Promise<{ ok: boolean }> },
 *   write(journal: any): any, otherAccount(journal: any): boolean, log(line: string): void }} deps
 */
export function createMoveLines({ local, installation, session, send, write, otherAccount, log }) {
  const lines = installation ? createLines({ local, installation, session }) : null;
  const keeping = (journal, held) => write({ ...journal, lines: held.length ? held : undefined });
  async function hold(journal, options) {
    let kept = journal;
    await lines?.hold(linesOf(journal), (held) => { kept = keeping(kept, held); }, options);
    return kept;
  }
  return {
    hold,
    /** This computer is frozen for good, and an older app's move left lines it did not hold (once done, only lines
     * from `before`): what their bots did here since they came back goes there now, their files too, before they arrive. */
    async holdLate(journal, before) {
      if (!lines || !(await local.frozen())) return journal;
      const next = await hold(journal, { late: true, before }), found = linesOf(next).filter((line) => line.late);
      if (!found.length) return next;
      const asked = await local.call("POST", "/api/cloud-send/scope", { v: 1, bots: found.map((line) => line.id) });
      if (!asked.ok || typeof asked.body?.scope !== "string") throw new Error("OpenMausBot on this computer did not answer.");
      const scope = asked.body.scope;
      await send.move({ final: true, scope });
      if (!(await send.check({ scope })).ok) await send.move({ final: true, scope });
      return next;
    },
    /** The move stops before its switch: they are lines again. One My Cloud does not let go of now stays held, still
     * hidden, and the next try holds it as its own. */
    async letGo(journal) {
      const held = linesOf(journal);
      if (!lines || !held.length || otherAccount(journal)) return journal;
      const left = await lines.release(held).catch((error) => { log(`one home: My Cloud's lines are let go of later (${error?.message ?? error})`); return held; });
      return keeping(journal, left);
    },
    /** Each is live on My Cloud now; one that got there leaves the journal, so a move cut short goes on with the next. */
    async arrive(journal, chief = true) {
      let next = journal;
      for (const line of lines ? linesOf(journal) : []) {
        await lines.arrive(line, { chief });
        next = keeping(next, linesOf(next).filter((other) => other.id !== line.id));
      }
      return next;
    },
    home: async () => { await lines?.home(); },
  };
}
