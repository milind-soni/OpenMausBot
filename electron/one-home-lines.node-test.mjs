import assert from "node:assert/strict";
import test from "node:test";
import { createLines, createMoveLines, linesOf } from "./one-home-lines.mjs";

const HOUR = 3_600_000, MINE = "computer-me", SERVER = "place-s0123abcd";
const reply = (status, body = {}) => ({ ok: status < 400, status, body });
const line = (id, team = MINE, more = {}) => ({ id, movedTo: { state: "moved", at: 100, team: { id: team, name: "MacBook Air" }, ...more } });

/** My Cloud's lines under the server's own rules (server/bot-moves.ts), this computer's bots, and every change asked. */
function world({ there, here, arrived = {}, answers = {}, now, date = null }) {
  const cloud = new Map(there.map((bot) => [bot.id, structuredClone(bot)])), asked = [], kept = [];
  const lines = createLines({
    installation: async () => "me",
    now,
    local: { json: async (route) => (route.startsWith("/api/bots") ? { bots: here } : { record: { hidden: true } }), call: async (_method, route) => reply(200, { arrived: arrived[route.split("/").at(-1)] ?? null }) },
    session: async () => ({
      async call(method, route, body) {
        if (method === "GET" && route.startsWith("/api/bots")) return reply(200, { bots: [...cloud.values()] });
        const id = route.split("/").at(-1), bot = cloud.get(id);
        if (method === "GET") return bot ? reply(200, { movedTo: bot.movedTo ?? null }) : reply(404);
        asked.push(`${method} ${body?.state ?? body?.key ?? id}`);
        const own = answers[id]?.(method, body);
        if (own) return own;
        if (method === "DELETE") { const { back: _, ...rest } = bot.movedTo; bot.movedTo = { ...rest, state: "moved" }; }
        else if (body.state?.endsWith("returning")) bot.movedTo = { ...bot.movedTo, state: "moving", back: true };
        else if (body.state?.endsWith("arrived")) delete bot.movedTo;
        return reply(200);
      },
      fetch: async () => new Response("{}", { headers: date ? { date } : {} }),
      close: async () => {},
    }),
  });
  return { lines, cloud, asked, kept, hold: (before = [], options) => lines.hold(before, (held) => kept.push(held.map((one) => one.id)), options) };
}

test("only a line that says a bot is here, of a bot live here, is held, and it is written down first", async () => {
  const w = world({
    there: [line("came-back"), line("other-computer", "computer-other"), line("team", "9f1c5f8e-1111-4222-8333-444455556666"), line("moved-on"), line("gone"), { id: "live-there" },
      line("by-server", SERVER), line("on-server", SERVER)],
    here: [{ id: "came-back" }, { id: "other-computer" }, { id: "team" }, { id: "moved-on", movedTo: { state: "moved", team: { id: SERVER } } }, { id: "live-there" }, { id: "by-server" }, { id: "on-server" }],
    arrived: { "by-server": { from: { id: SERVER } }, "on-server": { from: { id: "my-cloud" } } },
  });
  const held = await w.hold();
  assert.deepEqual(held.map((one) => one.id), ["came-back", "by-server"]);
  assert.deepEqual(w.kept[0], ["came-back", "by-server"]);
  assert.deepEqual(w.asked, ["POST returning", "POST place-returning"]);
  assert.deepEqual(await w.hold(held), held);
  assert.equal(w.asked.length, 2, "held again, nothing is asked");
  for (const one of held) await w.lines.arrive(one);
  assert.equal(w.cloud.get("came-back").movedTo, undefined);
  assert.deepEqual(w.asked.slice(2), ["PUT bot:came-back", "POST arrived", "PUT bot:by-server", "POST place-arrived"]);
  await w.lines.arrive(held[0]);
  assert.equal(w.asked.length, 6, "arrived already: nothing is asked");
});

test("a held bot that left this computer meanwhile is let go of, and one My Cloud holds from a move cut short is this move's", async () => {
  const w = world({ there: [line("left", MINE, { state: "moving", back: true }), line("cut-short", MINE, { state: "moving", back: true })], here: [{ id: "cut-short" }] });
  assert.deepEqual((await w.hold([{ id: "left", team: { id: MINE, name: "MacBook Air" } }])).map((one) => one.id), ["cut-short"]);
  assert.deepEqual(w.asked, ["DELETE left"]);
  assert.equal(w.cloud.get("left").movedTo.state, "moved");
});

test("a line My Cloud does not let it hold stops the pass, and once this computer is frozen for good it stays as it is", async () => {
  const world409 = () => world({ there: [line("b1")], here: [{ id: "b1" }], answers: { b1: () => reply(409, { error: "No." }) } });
  await assert.rejects(world409().hold(), /No\./u);
  const w = world409();
  assert.deepEqual(await w.hold([], { late: true }), []);
  assert.deepEqual(w.kept, [["b1"], []]);
});

test("once the move is over, a line that names this computer is always from before it, and one that names a server only when it is older by one clock", async () => {
  const here = ["mine", "older", "newer"].map((id) => ({ id })), arrived = Object.fromEntries(here.map(({ id }) => [id, { from: { id: SERVER } }]));
  // My Cloud's clock is an hour behind this computer's, where the move ended at 10 h.
  const there = [line("mine", MINE, { at: 20 * HOUR }), line("older", SERVER, { at: 8 * HOUR }), line("newer", SERVER, { at: 9.5 * HOUR })];
  const w = (ahead) => world({ there, here, arrived, now: () => 30 * HOUR, date: ahead === null ? null : new Date(30 * HOUR + ahead).toUTCString() });
  const ids = (held) => held.map((one) => one.id);
  assert.deepEqual(ids(await w(-HOUR).hold([], { late: true, before: 10 * HOUR })), ["mine", "older"]);
  assert.deepEqual(ids(await w(0).hold([], { late: true, before: 10 * HOUR })), ["mine", "older", "newer"]);
  assert.deepEqual(ids(await w(0).hold([], { late: true, servers: false, before: 10 * HOUR })), ["mine"]);
  const none = w(null);
  await assert.rejects(none.hold([], { late: true, before: 10 * HOUR }), /did not answer/u);
  assert.deepEqual(none.asked, [], "nothing is held on a guess");
});

test("letting go says which My Cloud did not let go of, and the journal's list keeps only its known shape", async () => {
  const back = { state: "moving", back: true }, team = { id: MINE, name: "MacBook Air" };
  const w = world({ there: [line("b1", MINE, back), line("b2", MINE, back), line("b3")], here: [], answers: { b2: () => reply(503) } });
  assert.deepEqual((await w.lines.release(["b1", "b2", "b3", "b4"].map((id) => ({ id, team })))).map((one) => one.id), ["b2"]);
  assert.deepEqual(w.asked, ["DELETE b1", "DELETE b2"]);
  assert.deepEqual(linesOf({ lines: [{ id: "b1", team }, { id: "../x", team }, { id: "b2" }, null] }), [{ id: "b1", team }]);
  assert.deepEqual(linesOf(null), []);
});

test("bots home again are looked at once per app version, only in this computer's own copy, and a computer that isn't frozen lands nothing", async () => {
  const seen = { journal: { phase: "back" }, asked: [], frozen: false, own: true, fails: false, later: 0 };
  const lines = createMoveLines({
    version: "2", installation: async () => "me", ownCopy: () => seen.own, later: () => { seen.later++; }, log: () => {}, otherAccount: () => false,
    write: (value) => (seen.journal = value), send: {}, session: async () => { throw new Error("My Cloud is not asked."); },
    local: { frozen: async () => seen.frozen, json: async () => ({ bots: [line("b1"), line("elsewhere", SERVER)] }), call: async (method, route, body) => { seen.asked.push([method, route, body?.state]); return reply(seen.fails ? 503 : 200); } },
  });
  seen.own = false;
  assert.equal(await lines.homeOnce(seen.journal), seen.journal);
  seen.own = true;
  seen.frozen = true;
  assert.equal(await lines.homeOnce(seen.journal), seen.journal);
  assert.deepEqual([seen.asked, seen.later], [[], 0]);
  seen.frozen = false;
  seen.fails = true;
  assert.equal(await lines.homeOnce(seen.journal), null);
  assert.deepEqual([seen.later, seen.journal.linesAt], [1, undefined]);
  seen.fails = false;
  assert.equal((await lines.homeOnce(seen.journal)).linesAt, "2");
  assert.deepEqual(seen.asked.at(-1), ["POST", "/api/bot-moves/b1", "back"]);
  await lines.homeOnce(seen.journal);
  assert.equal(seen.asked.length, 2, "once per version");
  const held = { phase: "done", lines: [{ id: "b1", team: { id: MINE, name: "MacBook Air" } }] };
  assert.equal(await lines.land(held, { done: true }), held);
});

test("once a move or a repair has looked for lines, one that names a server is the bot's own way on, whatever any clock says", async () => {
  const garage = line("b1", SERVER, { at: 1 }), asked = [];
  let journal = { phase: "done", doneAt: 100, linesAt: "1" };
  const lines = createMoveLines({
    version: "2", installation: async () => "me", later: () => {}, log: () => {}, otherAccount: () => false, write: (value) => (journal = value), send: {},
    local: { frozen: async () => true, json: async () => ({ bots: [{ id: "b1" }] }), call: async () => reply(200, { arrived: { from: { id: SERVER } } }) },
    session: async () => ({ call: async (method, route) => { asked.push(`${method} ${route}`); return reply(200, { bots: [garage] }); }, close: async () => {} }),
  });
  await lines.land(journal, { done: true });
  assert.deepEqual(asked, ["GET /api/bots?messages=0"]);
  assert.equal(journal.linesAt, "2");
});
