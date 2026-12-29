import assert from "node:assert/strict";
import test from "node:test";
import { createLines, linesOf } from "./one-home-lines.mjs";

const MINE = "computer-me", SERVER = "place-s0123abcd";
const reply = (status, body = {}) => ({ ok: status < 400, status, body });
const line = (id, team = MINE, more = {}) => ({ id, movedTo: { state: "moved", at: 100, team: { id: team, name: "MacBook Air" }, ...more } });

/** My Cloud's lines under the server's own rules (server/bot-moves.ts), this computer's bots, and every change asked. */
function world({ there, here, arrived = {}, answers = {} }) {
  const cloud = new Map(there.map((bot) => [bot.id, structuredClone(bot)])), asked = [], kept = [];
  const lines = createLines({
    installation: async () => "me",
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
  const world409 = () => world({ there: [line("b1"), line("later", MINE, { at: 900 })], here: [{ id: "b1" }, { id: "later" }], answers: { b1: () => reply(409, { error: "No." }) } });
  await assert.rejects(world409().hold(), /No\./u);
  const w = world409();
  assert.deepEqual(await w.hold([], { late: true, before: 500 }), [], "a line made since the move ended is not this move's");
  assert.deepEqual(w.kept, [["b1"], []]);
});

test("letting go says which My Cloud did not let go of, and the journal's list keeps only its known shape", async () => {
  const back = { state: "moving", back: true }, team = { id: MINE, name: "MacBook Air" };
  const w = world({ there: [line("b1", MINE, back), line("b2", MINE, back), line("b3")], here: [], answers: { b2: () => reply(503) } });
  assert.deepEqual((await w.lines.release(["b1", "b2", "b3", "b4"].map((id) => ({ id, team })))).map((one) => one.id), ["b2"]);
  assert.deepEqual(w.asked, ["DELETE b1", "DELETE b2"]);
  assert.deepEqual(linesOf({ lines: [{ id: "b1", team }, { id: "../x", team }, { id: "b2" }, null] }), [{ id: "b1", team }]);
  assert.deepEqual(linesOf(null), []);
});
