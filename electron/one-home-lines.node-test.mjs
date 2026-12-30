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

/** A move that is over with a line of each of `ids` left on My Cloud, and a repair whose pass and check do as `send` says; `down`: My Cloud
 * gives no answer at all. `next()`: the try that is due. */
function repair({ send = {}, down = () => false, frozen = () => true, ids = ["b1"] }) {
  const bots = ids.map((id) => line(id)), seen = { journal: { v: 1, phase: "done", doneAt: 200 }, asked: [], log: [], passes: 0, now: 1_000 };
  const lines = createMoveLines({
    version: "2", installation: async () => "me", now: () => seen.now, write: (value) => (seen.journal = value), otherAccount: () => false, log: (said) => seen.log.push(said), later: () => {},
    local: { frozen: async () => frozen(seen), json: async (path) => (path.startsWith("/api/bots") ? { bots: ids.map((id) => ({ id, name: id === "b1" ? "Vic" : "Ada" })) } : { record: {} }), call: async () => reply(200, { scope: "s" }) },
    session: async () => {
      if (down(seen)) throw new Error("fetch failed");
      return { close: async () => {}, call: async (method, path, body) => {
        if (path.startsWith("/api/bots")) return reply(200, { bots });
        const bot = bots.find((one) => path.endsWith(`/${one.id}`)) ?? {};
        if (method === "GET") return reply(200, { movedTo: bot.movedTo ?? null });
        seen.asked.push(body?.state ?? method);
        if (body?.state === "returning") bot.movedTo = { ...bot.movedTo, state: "moving", back: true };
        if (body?.state === "arrived") delete bot.movedTo;
        return reply(200);
      } };
    },
    send: { move: async () => { seen.passes++; return send.move ? send.move(seen) : { result: {} }; }, check: async () => (send.check ? send.check(seen) : { ok: true }) },
  });
  return { seen, live: (id = "b1") => !bots.find((one) => one.id === id).movedTo, next: async () => {
    try { seen.journal = await lines.land(seen.journal, { done: true }); return 0; }
    catch (error) { seen.journal = lines.waits(seen.journal, error); const wait = seen.journal.retryAt - seen.now; seen.now = seen.journal.retryAt; return wait / HOUR; }
  } };
}
const broken = () => { throw new Error("My Cloud did not check the chats."); };
const SOME = { label: "Vic", error: "Some of it didn't reach My Cloud." };

test("a repair whose check, pass or both always break ends as a short one does: live after a few tries, further and further apart, with what is missing named", async () => {
  const files = { ok: false, names: { b1: "Vic" }, gaps: { files: ["workspaces/b1/report.md"] } };
  for (const [send, left] of [
    [{ check: broken }, [SOME]],
    [{ move: broken, check: broken }, [SOME]],
    [{ move: () => ({ result: { refused: [{ key: "bot:b1", label: "Vic", parts: ["soul"] }] } }), check: broken }, [{ label: "Vic", error: "Some of its settings didn't reach My Cloud." }, SOME]],
    [{ move: broken, check: () => files }, [{ label: "Vic", error: "One of its files didn't reach My Cloud." }]],
    [{ move: broken }, undefined],
  ]) {
    const { seen, live, next } = repair({ send });
    seen.journal.told = true;
    assert.deepEqual([await next(), live(), await next(), live(), await next(), live()], [1, false, 2, false, 0, true]);
    assert.deepEqual([seen.journal.left, seen.journal.told], [left, left ? undefined : true]);
    assert.deepEqual([seen.journal.lines, seen.journal.lineTries], [undefined, undefined]);
    assert.equal(seen.passes, 3, "a pass that broke is not sent again in the same try");
    assert.match(seen.log.at(-1), /goes on without what never arrived/u);
  }
});

test("while My Cloud can't be reached a repair waits and uses up no try, also when it goes away in the middle", async () => {
  let up = true;
  const { seen, live, next } = repair({ down: () => !up, send: { move: () => { if (seen.passes <= 5) { up = false; throw new Error("fetch failed"); } return { result: {} }; } } });
  for (let round = 0; round < 5; round++) { up = true; assert.equal(await next(), 1); }
  up = false;
  for (let round = 0; round < 5; round++) assert.equal(await next(), 1);
  assert.deepEqual([live(), seen.journal.lineTries, seen.journal.failedTries, seen.journal.left], [false, undefined, undefined, undefined]);
  up = true;
  assert.equal(await next(), 0);
  assert.deepEqual([live(), seen.journal.left], [true, undefined]);
});

const cutShort = () => { throw Object.assign(new Error("My Cloud did not answer."), { unreachable: true, progressed: true }); };

test("a slow My Cloud that gets further each time uses up no try: the bot goes live once everything is there, hourly until then", async () => {
  // The check's work is kept from one try to the next, and it takes nine; then a pass that is cut short on its way.
  for (const [send, tries] of [[{ check: (seen) => (seen.passes < 9 ? cutShort() : { ok: true }) }, 8], [{ move: (seen) => (seen.passes < 5 ? cutShort() : { result: {} }) }, 4]]) {
    const { seen, live, next } = repair({ send });
    for (let round = 0; round < tries; round++) assert.deepEqual([await next(), live(), seen.journal.lineTries, seen.journal.failedTries], [1, false, undefined, undefined]);
    assert.deepEqual([await next(), live(), seen.journal.left, seen.journal.slowTries, seen.journal.lineTries], [0, true, undefined, undefined, undefined]);
  }
});

test("a repair that is cut short each time, though it says it got further, ends all the same: live, with what is missing named", async () => {
  for (const send of [{ check: cutShort }, { move: cutShort, check: cutShort }]) {
    const { seen, live, next } = repair({ send }), waits = [];
    while (!live() && waits.length < 50) waits.push(await next());
    assert.deepEqual(waits, [...Array(10).fill(1), 1, 2, 0]);
    assert.deepEqual([seen.journal.left, seen.journal.slowTries, seen.journal.lineTries], [[SOME], undefined, undefined]);
  }
});

test("a computer opened again while a repair's bots arrive one by one stops with the next: that one lives here", async () => {
  let open = false;
  const { seen, live, next } = repair({ ids: ["b1", "b2"], frozen: (at) => { open ||= at.asked.includes("arrived"); return !open; } });
  assert.equal(await next(), 0);
  assert.deepEqual([live("b1"), live("b2"), seen.journal.lines.map(({ id }) => id)], [true, false, ["b2"]]);
});

test("a bot whose repair broke is not made live on My Cloud once this computer is open again: it would be live in both", async () => {
  let frozen = true;
  const { seen, live, next } = repair({ frozen: () => frozen, send: { check: () => { if (seen.passes === 3) frozen = false; return broken(); } } });
  for (let round = 0; round < 5; round++) await next();
  assert.deepEqual([live(), seen.passes, seen.asked.includes("arrived")], [false, 3, false]);
  frozen = true;
  await next();
  assert.deepEqual([live(), seen.passes], [true, 3]);
});

test("a repair or top-up that always fails asks My Cloud twice a day at most, and hourly while it can't be reached", async () => {
  const waits = [];
  let journal = { phase: "done" };
  const own = createMoveLines({ local: {}, session: async () => { throw new Error("not asked"); }, send: {}, write: (value) => value, otherAccount: () => false, log: () => {}, later: () => {}, now: () => 0 });
  for (let round = 0; round < 7; round++) { journal = own.waits(journal, new Error("refused")); waits.push(journal.retryAt / HOUR); }
  assert.deepEqual(waits, [1, 2, 4, 8, 12, 12, 12]);
  assert.equal(own.waits(journal, Object.assign(new Error("away"), { unreached: true })).retryAt / HOUR, 1);
});

test("once the bots are home, this computer's server is asked for the projects it kept beside My Cloud's, again while it does not answer", async () => {
  const asked = [], answers = [Promise.reject(new Error("not up yet")), reply(503, {}), reply(200, { v: 1, code: [{ bot: "Dev", left: "/x/app-2", folder: "/x/app" }] }), reply(200, { v: 1, told: 0 })];
  answers[0].catch(() => {});
  const own = createMoveLines({ local: { call: async (method, path, body) => { asked.push([method, path, body]); return answers.shift(); } }, session: null, send: {}, write: (value) => value, otherAccount: () => false, log: () => {}, later: () => {} });
  const journal = { phase: "back", kept: true, webhooks: ["w1"], restoreId: "r1" };
  assert.deepEqual([await own.arrivedHome(journal), await own.arrivedHome(journal)], [null, null]);
  assert.deepEqual(await own.arrivedHome(journal), { code: [{ bot: "Dev", left: "/x/app-2", folder: "/x/app" }] });
  assert.deepEqual(await own.arrivedHome({ phase: "back" }), {});
  assert.deepEqual([asked[0], asked.at(-1)], [["POST", "/api/cloud-send/home", { v: 1, webhooks: ["w1"], restore: "r1" }], ["POST", "/api/cloud-send/home", { v: 1 }]]);
});

test("a move of everything names the settings My Cloud refused in any of its passes, unless they are as here by now, and a returned bot's project by its name", async () => {
  const passes = [{ refused: [{ key: "bot:b1", label: "Vic", parts: ["soul"] }, { key: "bot:b2", label: "Ada", parts: ["model"] }] }, {}, { refused: [{ key: "bot:b2", label: "Ada", parts: ["title"] }] }];
  const bots = [{ id: "b1", name: "Vic", cwd: "/x/workspaces/b1/moved-projects/app/web" }, { id: "b2", name: "Ada", cwd: "C:\\x\\moved-projects\\site" }, { id: "b3", name: "Kit", cwd: "/x/code/app" }];
  const own = createMoveLines({ local: { json: async () => ({ bots }) }, session: null, send: { move: async () => ({ result: passes.shift() }) }, write: (value) => value, otherAccount: () => false, log: () => {}, later: () => {} });
  let journal = { phase: "copy", lines: ["b1", "b3"].map((id) => ({ id, team: { id: "computer-1", name: "Air" } })) };
  for (let pass = 0; pass < 3; pass++) journal = await own.pass(journal, { final: true });
  assert.deepEqual(journal.refused, [{ key: "bot:b1", label: "Vic", parts: ["soul"] }, { key: "bot:b2", label: "Ada", parts: ["title"] }]);
  const side = (soul, title) => ({ items: [{ key: "bot:b1", parts: { soul } }, { key: "bot:b2", parts: { title } }] });
  const settings = "Some of its settings didn't reach My Cloud.", folder = { label: "Vic", error: "Its working folder app stays on this computer." };
  assert.deepEqual(await own.staying(journal, [side("a", "a"), side("b", "a")], [{ label: "Vic", error: settings }]), { stuck: [{ label: "Vic", error: settings }, folder], refused: undefined });
  assert.deepEqual((await own.staying(journal)).stuck, [{ label: "Vic", error: settings }, { label: "Ada", error: settings }, folder], "manifests that can't be read take nothing back");
  assert.deepEqual(await own.staying({ phase: "check" }, [side("a", "a"), side("a", "a")]), { stuck: undefined, refused: undefined });
});
