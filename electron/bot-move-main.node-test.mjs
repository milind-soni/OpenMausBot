import assert from "node:assert/strict";
import test from "node:test";

import { choosable, createBotMove, MY_CLOUD } from "./bot-move-main.mjs";

const reply = (status, body = {}) => ({ ok: status < 400, status, body });
const bots = (count) => Array.from({ length: count }, (_, i) => ({ id: `b${i}`, name: `Bot ${i}` }));

/** This computer's server (each bot holds or goes on as it is told), the send, My Cloud's session, and the clock's timers. */
function world({ busy = () => null, checks = [], untouched = [], ready = () => true, lease = null, sleep = async () => {}, installation, elsewhere, halfway, cloudAnswer = () => reply(200, { v: 1 }), code = () => reply(404) } = {}) {
  let journal = null, clock = 1_000;
  const timers = [];
  const w = {
    holds: new Map(), calls: [], leaving: [], cloud: [], passes: [], scopes: [],
    get journal() { return journal; },
    set journal(value) { journal = structuredClone(value); },
    advance(ms) { clock += ms; },
    timers,
    async tick() { for (const timer of timers.splice(0)) timer.work(); await w.move.kick(); },
  };
  const local = {
    async call(method, route, body) {
      if (route === "/api/move/leaving") {
        w.leaving.push([body.bots, w.passes.length]);
        return w.taken && body.bots.includes(w.taken) ? reply(409, { error: "taken", busy: "Bot 1" }) : reply(200, { v: 1 });
      }
      w.calls.push([method, route, body]);
      if (route.includes("/code")) return code(method, route, w);
      if (route === "/api/cloud-send/scope") { w.scopes.push(body.bots); return reply(200, { v: 1, scope: `scope-${w.scopes.length}` }); }
      if (route.startsWith("/api/cloud-send?move=1")) return reply(200, { v: 1, items: w.chosen().filter((id) => !untouched.includes(id)).map((id) => ({ key: `bot:${id}`, kind: "bot", id, parts: {} })) });
      if (route === "/api/cloud-connections") return reply(200, { computer: { label: "MacBook Air" } });
      if (route === "/api/bots?messages=0") return reply(200, { bots: [...new Set([...w.chosen(), ...(w.away?.keys() ?? [])])].map((id) => ({ id, cwd: `/work/${id}`, ...(w.away?.has(id) ? { movedTo: w.away.get(id), hidden: true } : w.lives?.has(id) ? { hidden: true, movedTo: { state: "moved", team: { id: "place-s1", name: "Mac mini" } } } : {}) })) });
      const id = /^\/api\/bot-moves\/([\w-]+)(?:\?|$)/u.exec(route)?.[1];
      if (id && method === "DELETE") { assert.ok(route.endsWith("?team=my-cloud&state=moving"), "only its own hold"); w.holds.delete(id); return reply(200, { v: 1, released: true }); }
      if (id && body.state === "moving") {
        const who = busy(id);
        if (who) return reply(409, { busy: who });
        w.holds.set(id, "moving");
        return reply(200, { v: 1, movedTo: { held: [`routine:r-${id}`, `webhook:w-${id}`] } });
      }
      if (id && body.state === "moved") { w.holds.set(id, "moved"); return reply(200, { v: 1, movedTo: {} }); }
      if (id && body.state === "back") { if (w.elsewhere?.has(id)) return reply(409, { error: "lives elsewhere" }); w.holds.delete(id); return reply(200, { v: 1, released: true }); }
      return reply(404);
    },
  };
  w.chosen = () => (journal?.moves ?? []).flatMap((move) => move.bots.map((bot) => bot.id));
  w.lent = [];
  w.lendWith = (lender) => { w.lender = lender; };
  w.move = createBotMove({
    journal: { read: () => structuredClone(journal), write: (value) => { journal = structuredClone(value); } },
    local,
    send: {
      async move(options) { w.passes.push({ ...options }); },
      async check(options) { w.passes.push({ check: true, ...options }); const next = checks.shift(); if (next instanceof Error) throw next; return { ok: next ?? true }; },
      ...halfway,
      switches: () => w.switches ?? {},
    },
    session: async () => { w.sessions = (w.sessions ?? 0) + 1; return { async call(method, route, body) { w.cloud.push([method, route, body]); return cloudAnswer(method, route, body); } }; },
    ready, lease, sleep, ...(installation ? { installation } : {}), ...(elsewhere ? { elsewhere } : {}),
    lend: async (projects) => { (w.lender ?? ((seen) => w.lent.push(seen)))(projects); },
    now: () => clock,
    timers: { set: (work, ms) => { const timer = { work, ms }; timers.push(timer); return timer; }, clear: (timer) => { const at = timers.indexOf(timer); if (at >= 0) timers.splice(at, 1); } },
  });
  return w;
}
const settle = async (w) => { await w.move.kick(); await new Promise((resolve) => setImmediate(resolve)); await w.move.kick(); };

test("a choice of bots goes as one move: each is held, what was on here goes on there, and each stays here as the line that opens it", async () => {
  const w = world();
  assert.ok(w.move.start(bots(3)));
  await settle(w);
  const move = w.journal.moves[0];
  assert.equal(move.phase, "done", JSON.stringify(move));
  assert.deepEqual(move.team, MY_CLOUD);
  assert.deepEqual([...w.holds.values()], ["moved", "moved", "moved"]);
  assert.deepEqual(w.passes.map((pass) => pass.check ? "check" : pass.final ? "final" : "copy"), ["copy", "final", "check"], "one copy, one final and one check for all of them");
  assert.ok(w.passes.every((pass) => pass.scope === "scope-1"), "every read of this computer's server is kept to the choice");
  assert.deepEqual(w.cloud.filter(([method]) => method === "PATCH").map(([, route]) => route).sort(), ["/api/routines/r-b0", "/api/routines/r-b1", "/api/routines/r-b2", "/api/webhooks/w-b0", "/api/webhooks/w-b1", "/api/webhooks/w-b2"]);
  assert.deepEqual(w.cloud.find(([, route]) => route === "/api/cloud-send/arrived")[2], { v: 1, computer: "MacBook Air", webhooks: ["w-b0", "w-b1", "w-b2"], bots: ["b0", "b1", "b2"] });
  assert.deepEqual(w.lent, [["/work/b0", "/work/b1", "/work/b2"]], "My Cloud can reach their folders on this computer");
  assert.deepEqual(w.move.view(), { bot: { id: move.bot.id, name: "Bot 0" }, team: { id: "my-cloud", name: "My Cloud" }, phase: "done", bots: 3 });
});

test("this computer's server is told which bots leave before anything is copied, and again once they are gone; one another computer moves now isn't copied", async () => {
  const w = world();
  w.move.start(bots(2));
  await settle(w);
  assert.deepEqual([w.leaving[0], w.leaving.at(-1)], [[["b0", "b1"], 0], [[], 3]]);
  const taken = world();
  taken.taken = "b1";
  taken.move.start(bots(2));
  await settle(taken);
  assert.deepEqual([taken.passes, taken.cloud, taken.journal.moves[0].error], [[], [], "Another computer is moving Bot 1 right now."]);
  taken.taken = null;
  taken.advance(10 * 60_000);
  await taken.tick();
  await settle(taken);
  assert.equal(taken.journal.moves[0].phase, "done");
});

test("a move of a bot that stopped for good is let go of, for that bot alone; one that goes on is not", async () => {
  const w = world({ untouched: ["b0", "b1"] });
  w.move.start(bots(2));
  await settle(w);
  assert.equal(w.move.of("b0").stopped, true);
  w.move.letGo("b0");
  assert.deepEqual([w.move.of("b0"), w.move.of("b1").stopped], [null, true]);
  w.move.letGo("b1");
  assert.deepEqual(w.journal.moves, []);
  const going = world({ busy: () => "Bot 0" });
  going.move.start(bots(1));
  await settle(going);
  going.move.letGo("b0");
  assert.equal(going.move.of("b0").stopped, false);
});

test("while lending can't take the bots' folders yet, a later look does, and the move is done meanwhile", async () => {
  let refuse = true;
  const w = world();
  const lentTo = [];
  w.lendWith((projects) => { if (refuse) throw new Error("lending is paused"); lentTo.push(projects); });
  w.move.start(bots(1));
  await settle(w);
  assert.equal(w.journal.moves[0].phase, "done");
  assert.deepEqual(w.journal.moves[0].lend, ["/work/b0"]);
  refuse = false;
  await w.move.kick();
  assert.deepEqual(lentTo, [["/work/b0"]]);
  assert.equal(w.journal.moves[0].lend, undefined);
});

test("a person who chose in the move step not to lend the bots' folders gets none lent; the default lends them", async () => {
  const kept = world();
  kept.move.start(bots(2), null, { keepFolders: false });
  await settle(kept);
  assert.equal(kept.journal.moves[0].phase, "done");
  assert.equal(kept.journal.moves[0].keepFolders, false);
  assert.deepEqual(kept.lent, [], "nothing is lent the person said no to");
  const lent = world();
  lent.move.start(bots(1), null, { keepFolders: true });
  await settle(lent);
  assert.equal("keepFolders" in lent.journal.moves[0], false, "the journal of a default move is as before");
  assert.deepEqual(lent.lent, [["/work/b0"]]);
});

test("commands that couldn't be turned on with the move stay on its line until the next move", async () => {
  const w = world();
  w.move.start(bots(1), null, { commandsError: "Sign in to the Cloud before lending it the terminal." });
  assert.equal(w.move.view()?.commandsError, "Sign in to the Cloud before lending it the terminal.");
  await settle(w);
  assert.equal(w.move.view()?.phase, "done");
  assert.equal(w.move.view()?.commandsError, "Sign in to the Cloud before lending it the terminal.");
  const next = world();
  next.move.start(bots(1));
  assert.equal("commandsError" in (next.move.view() ?? {}), false);
});

test("any number of bots go in one move, and an untouched bot, which a move has nothing to carry of, stays here", async () => {
  const many = world({ untouched: ["b7"] });
  many.move.start(bots(1_000));
  await settle(many);
  assert.equal(many.journal.moves[0].phase, "done");
  assert.equal(many.journal.moves[0].bots.length, 999);
  assert.equal(many.holds.size, 999);
  assert.equal(many.holds.has("b7"), false);
  assert.equal(many.passes.length, 3, "still one copy, one final and one check");

  const nothing = world({ untouched: ["b0"] });
  nothing.move.start(bots(1));
  await settle(nothing);
  assert.equal(nothing.journal.moves[0].stopped, true);
  assert.equal(nothing.holds.size, 0);
});

test("a bot still answering holds the move for it; the others stay held meanwhile, and the rest of this computer goes on", async () => {
  let answering = "Bot 1";
  const w = world({ busy: (id) => (id === "b1" ? answering : null) });
  w.move.start(bots(3));
  await settle(w);
  assert.equal(w.journal.moves[0].phase, "freeze");
  assert.equal(w.holds.has("b2"), false, "held in turn, as each is free");
  answering = null;
  await w.tick();
  assert.equal(w.journal.moves[0].phase, "done");
});

test("a check that fails lets every bot of the choice go on here, and the move tries again later from the copy", async () => {
  const w = world({ checks: [false, false, false] });
  w.move.start(bots(2));
  await settle(w);
  const move = w.journal.moves[0];
  assert.equal(move.phase, "copy");
  assert.equal(move.failing, true);
  assert.ok(move.retryAt > 1_000);
  assert.equal(w.holds.size, 0, "nothing stays held");
  assert.equal(w.move.view().phase, "failed");
});

test("bots already on their way are not moved twice, and My Cloud ending brings the ones that moved back", async () => {
  const w = world();
  w.move.start(bots(2), "acct-1");
  assert.deepEqual(w.move.moving(), ["b0", "b1"]);
  assert.equal(w.move.start(bots(2)), null, "no bot left to move");
  await settle(w);
  assert.deepEqual(w.move.moving(), [], "done");
  await w.move.back("acct-2");
  assert.equal(w.holds.size, 2, "another account's Cloud ending says nothing of these");
  await w.move.back("acct-1");
  assert.equal(w.holds.size, 0);
  assert.deepEqual(w.journal.moves, []);
});

test("Move everything stops a choice still on its way, and its bots go on here until that move takes them", async () => {
  let answering = "Bot 1";
  const w = world({ busy: (id) => (id === "b1" ? answering : null) });
  w.move.start(bots(2));
  await settle(w);
  assert.equal(w.holds.get("b0"), "moving");
  await w.move.drop();
  assert.equal(w.holds.size, 0);
  assert.deepEqual(w.journal.moves, []);
  answering = null;
});

test("Move everything leaves a choice at its switch to finish: My Cloud already runs its bots", async () => {
  const w = world();
  w.move.start(bots(2));
  await settle(w);
  w.journal = { ...w.journal, moves: w.journal.moves.map((move) => ({ ...move, phase: "switch" })) };
  w.holds.set("b0", "moving"); w.holds.set("b1", "moving");
  await w.move.drop();
  assert.equal(w.holds.get("b0"), "moving", "not let go here while My Cloud runs it");
  assert.equal(w.journal.moves.length, 1);
  assert.equal(w.journal.moves[0].phase, "switch");
});

test("it waits its turn at My Cloud behind another computer's move, and lets go when it is done", async () => {
  let asks = 0;
  const released = [];
  const lease = { take: async () => (++asks < 3 ? { name: "NUC" } : null), release: async () => { released.push(asks); } };
  const naps = [];
  const w = world({ lease, sleep: async (ms) => { naps.push(ms); } });
  w.move.start(bots(1));
  await settle(w);
  assert.equal(w.journal.moves[0].phase, "done");
  assert.deepEqual(naps, [60_000, 60_000]);
  assert.ok(released.length >= 1);
});

test("only the bots a person can move are offered: never the helper every place has, an archived one, or one that moved", () => {
  assert.deepEqual(choosable([{ id: "a", name: "A" }, { id: "d", name: "D", defaultBot: { v: 1 } }, { id: "h", name: "H", hidden: true }, { id: "m", name: "M", movedTo: { state: "moved" } }, { id: "bad id", name: "X" }, null]).map((bot) => bot.id), ["a"]);
});

test("a bot that came back from My Cloud goes there again onto the line it left: held as coming back before the copy, live there at the switch, before this computer lets go", async () => {
  const lines = new Map([["b0", "line"]]);
  const w = world({ installation: async () => "inst-1", cloudAnswer: (method, route, body) => {
    const id = /^\/api\/bot-moves\/([\w-]+)(?:\?|$)/u.exec(route)?.[1];
    if (id && body?.state === "returning") {
      if (!lines.has(id)) return reply(409, { error: "This bot is no longer here." });
      lines.set(id, "returning");
      return reply(200, { v: 1, movedTo: { state: "moving", back: true } });
    }
    if (id && body?.state === "arrived") { lines.set(id, "live"); return reply(200, { v: 1, arrived: { from: body.team } }); }
    return reply(200, { v: 1 });
  } });
  assert.ok(w.move.start(bots(2)));
  await settle(w);
  assert.equal(w.journal.moves[0].phase, "done");
  const asked = w.cloud.filter(([, route]) => route.startsWith("/api/bot-moves/"));
  assert.deepEqual(asked.map(([, route, body]) => `${route} ${body.state} ${body.team.id}`), ["/api/bot-moves/b0 returning computer-inst-1", "/api/bot-moves/b1 returning computer-inst-1",
    "/api/bot-moves/b0 arrived computer-inst-1"], "only the bot with a line there is made live there");
  assert.equal(lines.get("b0"), "live");
  assert.deepEqual([...w.holds.values()], ["moved", "moved"]);
});

test("without this computer's name for My Cloud, nothing is held there: the move goes as before", async () => {
  const w = world();
  assert.ok(w.move.start(bots(1)));
  await settle(w);
  assert.equal(w.journal.moves[0].phase, "done");
  assert.deepEqual(w.cloud.filter(([, route]) => route.startsWith("/api/bot-moves/")), []);
});

/** My Cloud's answers to a line held as coming back, one per ask, then `ok` for every ask after. */
/** My Cloud's answers to a line held as coming back, one per ask, then `ok` for every ask after; it says which lines it
 * holds as coming back, and lets go of them. */
const linesThere = (answers) => {
  const back = new Map();
  return (method, route, body) => {
    const id = /^\/api\/bot-moves\/([\w-]+)(?:\?|$)/u.exec(route)?.[1];
    if (id && body?.state === "returning") {
      const next = answers.length ? answers.shift() : "ok";
      if (next !== "ok") return reply(next, { error: `answered ${next}` });
      back.set(id, body.team);
      return reply(200, { v: 1, movedTo: { state: "moving", back: true, team: body.team } });
    }
    if (id && method === "GET") return reply(200, { v: 1, movedTo: back.has(id) ? { state: "moving", back: true, team: back.get(id) } : { state: "moved", team: { id: "computer-inst-1" } } });
    if (id && method === "DELETE") { back.delete(id); return reply(200, { v: 1, released: true }); }
    return reply(200, { v: 1 });
  };
};
const arrivedAsks = (w) => w.cloud.filter(([, , body]) => body?.state === "arrived").map(([, route]) => route);

test("My Cloud not answering the hold of a line there (503, 429, 403) stops the pass: nothing switches, and the move tries again", async () => {
  for (const status of [503, 429, 403]) {
    const w = world({ installation: async () => "inst-1", cloudAnswer: linesThere([status]) });
    w.move.start(bots(1));
    await settle(w);
    const move = w.journal.moves[0];
    assert.equal(move.phase, "copy", `${status}: ${JSON.stringify(move)}`);
    assert.equal(move.failing, true);
    assert.equal(w.holds.has("b0"), false, "never held here, so it goes on here");
    assert.deepEqual(arrivedAsks(w), []);
    w.advance(move.retryAt);
    await w.tick();
    assert.equal(w.journal.moves[0].phase, "done");
    assert.deepEqual(arrivedAsks(w), ["/api/bot-moves/b0"], "the next try holds the line and makes it live at the switch");
  }
});

test("no line there (400 from a release before lines were held, 404, 409) is the move as it always was", async () => {
  for (const status of [400, 404, 409]) {
    const w = world({ installation: async () => "inst-1", cloudAnswer: linesThere([status]) });
    w.move.start(bots(1));
    await settle(w);
    assert.equal(w.journal.moves[0].phase, "done", String(status));
    assert.equal(w.journal.moves[0].returning, undefined);
    assert.deepEqual(arrivedAsks(w), []);
  }
});

test("a pass that fails lets My Cloud's line go, and the next pass that holds it makes it live at the switch", async () => {
  const w = world({ installation: async () => "inst-1", checks: [false, false, false], cloudAnswer: linesThere(["ok", 503]) });
  w.move.start(bots(1));
  await settle(w);
  assert.equal(w.journal.moves[0].failing, true, "the check failed");
  assert.equal(w.journal.moves[0].returning, undefined, "the failed pass let My Cloud's line go");
  assert.deepEqual(w.cloud.filter(([method]) => method === "DELETE").map(([, route]) => route), ["/api/bot-moves/b0?team=computer-inst-1&state=returning"]);
  w.advance(w.journal.moves[0].retryAt);
  await w.tick();
  assert.equal(w.journal.moves[0].phase, "copy", "the 503 stops this pass too");
  assert.equal(w.journal.moves[0].returning, undefined);
  w.advance(w.journal.moves[0].retryAt);
  await w.tick();
  assert.equal(w.journal.moves[0].phase, "done");
  assert.deepEqual(arrivedAsks(w), ["/api/bot-moves/b0"]);
});

test("a bot that came back from My Cloud on a move of its own is no longer this move's, and My Cloud ending passes over a line that went elsewhere", async () => {
  const w = world();
  w.move.start(bots(3), "acct-1");
  await settle(w);
  w.move.forget("b0");
  assert.deepEqual(w.journal.moves[0].bots.map((bot) => bot.id), ["b1", "b2"]);
  w.elsewhere = new Set(["b1"]);
  await w.move.back("acct-1");
  assert.deepEqual([...w.holds.keys()], ["b0", "b1"], "b0 was never asked; b1's line says elsewhere and stays; b2 is back");
  assert.deepEqual(w.journal.moves, []);
  w.move.forget("b9");
});

/** My Cloud's lines (`w.lines`: id → line | returning | live | gone, `w.team`: who holds them as coming back): held,
 * read, let go of (DELETE, answered `release`, which may wait), made live. */
const cloudLines = (w, { release = () => 200 } = {}) => async (method, route, body) => {
  const id = /^\/api\/bot-moves\/([\w-]+)(?:\?|$)/u.exec(route)?.[1];
  if (!id) return reply(200, { v: 1 });
  if (!w.lines.has(id) || w.lines.get(id) === "gone") return reply(404, { error: "This bot is no longer here." });
  const state = w.lines.get(id);
  if (method === "GET") return reply(200, { v: 1, movedTo: state === "returning" ? { state: "moving", back: true, team: { id: w.team ?? "computer-inst-1" } } : state === "line" ? { state: "moved", team: { id: "computer-inst-1" } } : null });
  if (method === "DELETE") {
    const status = await release(id);
    if (status === 200 && w.lines.get(id) === "returning") w.lines.set(id, "line");
    w.released.push(id);
    return reply(status, { v: 1, released: true });
  }
  if (body?.state === "returning") { w.lines.set(id, "returning"); w.held.push(id); return reply(200, { v: 1, movedTo: { state: "moving", back: true, team: body.team } }); }
  if (body?.state === "arrived") {
    if (w.lines.get(id) !== "returning") return reply(409, { error: "This bot is not moving to that team." });
    w.lines.set(id, "live");
    return reply(200, { v: 1 });
  }
  return reply(200, { v: 1 });
};
const linesWorld = (lines, options = {}) => {
  let w;
  w = world({ installation: async () => "inst-1", ...options, cloudAnswer: (...args) => cloudLines(w, options)(...args) });
  w.lines = new Map(lines.map((id) => [id, "line"]));
  w.held = []; w.released = [];
  return w;
};

test("a line My Cloud does not let go of after a failed pass stays the move's, so the switch still makes it live", async () => {
  let refuse = true;
  const w = linesWorld(["b0"], { checks: [false, false, false], release: () => (refuse ? 503 : 200) });
  w.move.start(bots(1));
  await settle(w);
  assert.equal(w.journal.moves[0].failing, true);
  assert.deepEqual(w.journal.moves[0].returning, ["b0"], "still held there, so still the move's");
  assert.equal(w.lines.get("b0"), "returning");
  refuse = false;
  w.advance(w.journal.moves[0].retryAt);
  await w.tick();
  assert.equal(w.journal.moves[0].phase, "done");
  assert.equal(w.lines.get("b0"), "live");
});

test("a dropped choice is let go of by the move's own run: its holds here, and its lines at My Cloud", async () => {
  const w = linesWorld(["b0", "b1"], { busy: () => "Bot 0" });
  w.move.start(bots(2));
  await settle(w);
  assert.equal(w.journal.moves[0].phase, "freeze", "waiting for the bot to finish");
  assert.deepEqual(w.journal.moves[0].returning, ["b0", "b1"]);
  await w.move.drop();
  assert.deepEqual(w.journal.moves, []);
  assert.deepEqual([...w.lines.values()], ["line", "line"]);
  assert.deepEqual([...w.holds.keys()], [], "nothing held here");
});

test("the race: a bot dropped while its line is being let go of can't start again until that is done, and its new move's line is never let go of", async () => {
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  const w = linesWorld(["b0", "b1"], { busy: () => (w.busyNow ? "Bot" : null), release: (id) => (id === "b0" ? gate.then(() => 200) : 200) });
  w.busyNow = true;
  w.move.start(bots(2));
  await settle(w);
  w.busyNow = false;
  const dropping = w.move.drop();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(w.move.start([{ id: "b1", name: "Bot 1" }]), null, "b1 is still the dropped move's: it does not start again yet");
  open();
  await dropping;
  assert.deepEqual(w.journal.moves, []);
  const releasedBefore = w.released.length;
  assert.ok(w.move.start([{ id: "b1", name: "Bot 1" }]));
  await settle(w);
  assert.equal(w.journal.moves[0].phase, "done", JSON.stringify(w.journal.moves[0]));
  assert.equal(w.lines.get("b1"), "live", "its new move made it live at the switch");
  assert.equal(w.released.length, releasedBefore, "nothing let go of under the new move");
});

test("no hammering: a line My Cloud doesn't let go of when a choice is dropped is left held (the next move there holds it again), and later looks ask My Cloud nothing", async () => {
  for (const status of [503, 404]) {
    const w = linesWorld(["b0"], { busy: () => "Bot 0", release: () => status });
    w.move.start(bots(1));
    await settle(w);
    await w.move.drop();
    assert.deepEqual(w.journal.moves, [], String(status));
    const sessions = w.sessions, asked = w.cloud.length;
    for (let look = 0; look < 10; look++) { w.advance(60_000); await w.tick(); }
    assert.equal(w.sessions, sessions, `${status}: no session opened by later looks`);
    assert.equal(w.cloud.length, asked, `${status}: nothing asked of My Cloud`);
  }
});

/** A choice of b0 and b1 that stopped with their lines at My Cloud still held: My Cloud let go of neither. */
async function stoppedHolding(options) {
  let there = true;
  const w = linesWorld(["b0", "b1"], { checks: [false, false, false], ready: () => there, ...options });
  w.move.start(bots(2));
  await settle(w);
  there = false;
  await settle(w);
  there = true;
  assert.deepEqual([w.move.of("b0").stopped, w.journal.moves[0].returning], [true, ["b0", "b1"]]);
  return w;
}

test("a bot goes elsewhere while its stopped choice still holds its line at My Cloud: that line alone is let go of, later if My Cloud doesn't answer now", async () => {
  let refuse = true;
  const w = await stoppedHolding({ release: () => (refuse ? 503 : 200) });
  w.move.letGo("b0");
  await settle(w);
  assert.deepEqual([w.move.of("b0"), w.move.of("b1").stopped, w.move.moving(), w.move.view().bot.name, w.lines.get("b0")], [null, true, [], "Bot 1", "returning"]);
  const sessions = w.sessions;
  for (let look = 0; look < 5; look++) { w.advance(60_000); await w.tick(); }
  assert.equal(w.sessions, sessions, "My Cloud isn't asked again at every look");
  refuse = false;
  w.advance(15 * 60_000);
  await w.tick();
  assert.deepEqual([w.released.at(-1), w.lines.get("b0"), w.lines.get("b1")], ["b0", "line", "returning"]);
  assert.deepEqual(w.journal.moves.map((move) => [move.bots.map((bot) => bot.id), move.returning]), [[["b1"], ["b1"]]]);
});

test("the bot goes to My Cloud after all: the new move has the line its stopped one held, and nothing lets go of it meanwhile", async () => {
  let refuse = true;
  const w = await stoppedHolding({ release: () => (refuse ? 503 : 200) });
  w.move.letGo("b0");
  await settle(w);
  refuse = false;
  w.advance(20 * 60_000);
  const before = w.released.length;
  assert.ok(w.move.start([{ id: "b0", name: "Bot 0" }]));
  await settle(w);
  assert.deepEqual([w.lines.get("b0"), w.lines.get("b1"), w.released.slice(before)], ["live", "returning", []]);
  assert.deepEqual(w.journal.moves.map((move) => [move.phase, move.bots.map((bot) => bot.id)]), [["copy", ["b1"]], ["done", ["b0"]]]);
});

test("a bot another move has: no choice starts with it, Try again leaves it out, and a choice under way doesn't copy it", async () => {
  const has = new Set(), left = [];
  const elsewhere = { going: (id) => has.has(id), leave: (id) => left.push(id) };
  const w = world({ untouched: ["b0", "b1"], elsewhere });
  has.add("b0");
  assert.equal(w.move.start(bots(1)), null);
  has.clear();
  w.move.start(bots(2));
  assert.deepEqual(left, ["b0", "b1"], "a stopped move of theirs elsewhere is over");
  await settle(w);
  assert.equal(w.move.of("b0").stopped, true);
  has.add("b0");
  await w.move.retry();
  assert.deepEqual([w.move.of("b0"), w.journal.moves[0].bots.map((bot) => bot.id)], [null, ["b1"]]);
  has.clear();
  w.lives = new Set(["b1"]);
  await w.move.retry();
  assert.deepEqual(w.journal.moves, [], "it lives elsewhere by now, and this choice was only of it");
  const running = world({ busy: () => "Bot 0", elsewhere });
  running.move.start(bots(2));
  await settle(running);
  assert.deepEqual(running.move.moving(), ["b0", "b1"]);
  const kept = structuredClone(running.journal);
  has.add("b0");
  running.journal = { ...kept, moves: kept.moves.map((move) => ({ ...move, phase: "copy" })) };
  await settle(running);
  assert.deepEqual([running.journal.moves[0].bots.map((bot) => bot.id), running.scopes.at(-1)], [["b1"], ["b0", "b1"]]);
});

test("Try again is for the move whose line is shown: an earlier one that stopped stays so, unless its own bot is named", async () => {
  const w = world({ untouched: ["b0", "b1"] });
  w.move.start(bots(1));
  await settle(w);
  w.move.start([{ id: "b1", name: "Bot 1" }]);
  await settle(w);
  assert.equal(w.move.view().bot.name, "Bot 1");
  const passes = w.scopes.length;
  await w.move.retry();
  assert.deepEqual(w.scopes.slice(passes), [["b1"]]);
  assert.equal(w.move.of("b0").stopped, true);
  await w.move.retry("b0");
  await w.move.retry("b7");
  assert.deepEqual(w.scopes.slice(passes), [["b1"], ["b0"]], "a card names its bot; one on no move starts nothing");
});

test("only a line My Cloud says is held as coming back to this computer is let go of", async () => {
  const w = linesWorld(["b0"], { busy: () => "Bot 0" });
  w.move.start(bots(1));
  await settle(w);
  w.team = "computer-someone-else";
  await w.move.drop();
  assert.deepEqual(w.released, [], "another holder's line is never let go of");
  assert.equal(w.lines.get("b0"), "returning");
});

test("with no line held at My Cloud, a failed pass and a drop open no session there", async () => {
  const w = world({ checks: [false, false, false], busy: () => null });
  w.move.start(bots(1));
  await settle(w);
  assert.equal(w.journal.moves[0].failing, true);
  await w.move.drop();
  await w.move.kick();
  assert.equal(w.sessions ?? 0, 0);
  assert.deepEqual(w.cloud.filter(([method]) => method === "DELETE"), []);
});

test("a line a failed pass let go of is still known there: a later hold answered 400 or 503 stops the pass, and nothing switches", async () => {
  for (const status of [400, 503]) {
    const w = world({ installation: async () => "inst-1", checks: [false, false, false], cloudAnswer: linesThere(["ok", status]) });
    w.move.start(bots(1));
    await settle(w);
    assert.equal(w.journal.moves[0].returning, undefined, "let go of after the failed pass");
    assert.deepEqual(w.journal.moves[0].linesThere, ["b0"]);
    w.advance(w.journal.moves[0].retryAt);
    await w.tick();
    assert.equal(w.journal.moves[0].phase, "copy", `${status}: the pass stops`);
    assert.deepEqual(arrivedAsks(w), []);
    assert.equal(w.cloud.some(([, route]) => route === "/api/cloud-send/arrived"), false, "nothing switched");
    w.advance(w.journal.moves[0].retryAt);
    await w.tick();
    assert.equal(w.journal.moves[0].phase, "done", "a clear hold lets it go on");
    assert.deepEqual(arrivedAsks(w), ["/api/bot-moves/b0"]);
  }
});

test("a line it held that is gone (404) or no longer this computer's (409) is the move as it always was, never a retry forever", async () => {
  for (const status of [404, 409]) {
    const w = world({ installation: async () => "inst-1", checks: [false, false, false], cloudAnswer: linesThere(["ok", status]) });
    w.move.start(bots(1));
    await settle(w);
    w.advance(w.journal.moves[0].retryAt);
    await w.tick();
    assert.equal(w.journal.moves[0].phase, "done", String(status));
    assert.equal(w.journal.moves[0].linesThere, undefined);
    assert.deepEqual(arrivedAsks(w), []);
  }
});

test("a line My Cloud no longer has (404 when read) is nothing to let go of, and is not kept", async () => {
  let w;
  w = linesWorld(["b0"], { checks: { shift: () => { w.lines.set("b0", "gone"); return false; } } });
  w.move.start(bots(1));
  await settle(w);
  assert.equal(w.journal.moves[0].failing, true, "the check failed");
  assert.equal(w.journal.moves[0].returning, undefined, "read as no line there, so nothing is kept");
  assert.deepEqual(w.released, [], "nothing to let go of");
});

test("the race: after a drop My Cloud didn't answer, moving the bot again while the app looks again never lets go of the new move's line", async () => {
  let refuse = true;
  const w = linesWorld(["b0", "b1"], { busy: () => (w.busyNow ? "Bot" : null), release: () => (refuse ? 503 : 200) });
  w.busyNow = true;
  w.move.start(bots(2));
  await settle(w);
  w.busyNow = false;
  await w.move.drop();
  refuse = false;
  const before = w.released.length;
  assert.ok(w.move.start([{ id: "b1", name: "Bot 1" }]));
  await Promise.all([w.move.kick(), w.move.kick()]);
  await settle(w);
  const move = w.journal.moves.find((entry) => entry.bots.some((bot) => bot.id === "b1"));
  assert.equal(move.phase, "done", JSON.stringify(move));
  assert.equal(w.lines.get("b1"), "live", "live on My Cloud, never live nowhere");
  assert.deepEqual(w.released.slice(before), [], "nothing let go of under the new move");
});

/** This computer's server with real delays, a frozen state (the move of everything), and a send whose passes take time. */
function slowWorld({ frozen = () => false, passMs = 5 } = {}) {
  const lag = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  let journal = null;
  const w = { hold: new Map(), cloud: [], timers: [], steps: 0, get journal() { return journal; }, lag };
  const local = { async call(method, route, body) {
    await lag(1);
    const id = /^\/api\/bot-moves\/([\w-]+)(?:\?|$)/u.exec(route)?.[1];
    if (id) {
      if (frozen()) return reply(409, { error: "This computer is moving." });
      if (method === "DELETE") { w.hold.delete(id); return reply(200, { v: 1, released: true }); }
      w.hold.set(id, body.state);
      return reply(200, { v: 1, movedTo: { held: [] } });
    }
    if (route === "/api/cloud-send/scope") return reply(200, { v: 1, scope: "s" });
    if (route.startsWith("/api/cloud-send?move=1")) return reply(200, { v: 1, items: [{ kind: "bot", id: "b0" }] });
    if (route === "/api/cloud-connections") return reply(200, { computer: { label: "Mac" } });
    return reply(200, { v: 1, bots: [] });
  } };
  w.move = createBotMove({ journal: { read: () => structuredClone(journal), write: (value) => { journal = structuredClone(value); } }, local,
    send: { async move() { w.steps++; w.onStep?.(); await lag(passMs); }, async check() { w.steps++; w.onStep?.(); await lag(passMs); return { ok: true }; } },
    session: async () => ({ async call(method, route, body) { w.cloud.push(`${method} ${route} ${body?.state ?? ""}`); return reply(route.startsWith("/api/bot-moves") ? 404 : 200, { v: 1 }); } }),
    ready: () => true, installation: async () => "inst-1", now: () => 1_000,
    timers: { set: (work, ms) => { const timer = { work, ms }; w.timers.push(timer); return timer; }, clear: (timer) => { const at = w.timers.indexOf(timer); if (at >= 0) w.timers.splice(at, 1); } } });
  return w;
}

test("Move everything freezes this computer before the pass under way ends: the dropped choice's holds here go at once, and it is over", async () => {
  let frozen = false;
  const w = slowWorld({ frozen: () => frozen, passMs: 150 });
  const atFinal = new Promise((resolve) => { w.onStep = () => { if (w.steps === 2) resolve(); }; });
  w.move.start([{ id: "b0", name: "Bot 0" }]);
  await atFinal;
  assert.equal(w.hold.get("b0"), "moving", "held here for its final pass");
  const dropping = w.move.drop();
  await w.lag(20);
  assert.equal(w.hold.has("b0"), false, "let go of here before the move of everything freezes this computer");
  frozen = true;
  await dropping;
  for (let look = 0; look < 3; look++) { for (const timer of w.timers.splice(0)) timer.work(); await w.lag(20); }
  assert.deepEqual(w.journal.moves, [], "the choice is over");
  assert.deepEqual(w.move.moving(), []);
  assert.equal(w.hold.has("b0"), false, "never held here again");
  assert.equal(w.cloud.some((call) => call.includes("arrived")), false, "nothing switched at My Cloud");
});

test("a choice dropped while its check runs never reaches its switch", async () => {
  const w = slowWorld({ passMs: 60 });
  const atCheck = new Promise((resolve) => { w.onStep = () => { if (w.journal.moves[0].phase === "check") resolve(); }; });
  w.move.start([{ id: "b0", name: "Bot 0" }]);
  await atCheck;
  await w.move.drop();
  await w.lag(50);
  assert.deepEqual(w.journal.moves, []);
  assert.equal(w.hold.has("b0"), false);
  assert.equal(w.cloud.some((call) => call.includes("arrived")), false);
});

/** Code that goes without trouble, with each step it took in `steps`. */
const codeGoes = (steps, said = () => null) => (method, route, w) => {
  const what = `${method} ${route.replace("/api/bot-moves/", "").replace(/\?.*/u, "")}`;
  steps.push(what);
  return said(what, w) ?? reply(200, what.endsWith("/there") ? { there: {} } : what.endsWith("/look") ? { goes: true } : what.endsWith("/pack") ? { goes: true, manifest: {}, pack: { size: 1, sha256: "0" } }
    : what.endsWith("/stage") ? { staged: true } : what.endsWith("/place") ? { placed: { how: "own", folder: "/data/app" } } : {});
};
const withCode = (steps, said, more = {}) => { const code = codeGoes(steps, said); let w; w = world({ ...more, code, cloudAnswer: (method, route) => (route.includes("/code") ? code(method, route, w) : reply(200, { v: 1 })) }); return w; };

test("the code the person agreed to goes with its bot: looked at before the copy, carried while the bot is held, in its place before anything is on there", async () => {
  const steps = [], w = withCode(steps, (what, world_) => { if (what.endsWith("/pack")) assert.equal(world_.holds.get("b0"), "moving"); if (what.endsWith("/look")) assert.equal(world_.passes.length, 0);
    if (what.endsWith("/place")) assert.equal(world_.cloud.some(([method]) => method === "PATCH"), false); return null; });
  w.move.start(bots(2), null, { code: { b0: { folder: "~/code/app" } } });
  await settle(w);
  assert.equal(w.journal.moves[0].phase, "done", JSON.stringify(w.journal.moves[0]));
  assert.deepEqual(steps, ["GET b0/code/there", "POST b0/code/look", "GET b0/code/there", "POST b0/code/pack", "POST b0/code/stage", "POST b0/code/place", "DELETE b0/code", "DELETE b0/code"], "only the bot whose code goes, and nothing is left at either end");
});

test("code that can't go any more once its bot is held: every bot goes on here, and the next look stops the choice with why", async () => {
  let merging = false;
  const steps = [], w = withCode(steps, (what) => { if (what.endsWith("/pack")) merging = true; return merging && /look|pack/u.test(what) ? reply(200, { goes: false, why: "busy" }) : null; });
  w.move.start(bots(2), null, { code: { b1: { folder: "~/code/app" } } });
  await settle(w);
  assert.equal(w.holds.size, 0);
  w.advance(3_600_000);
  await w.tick();
  await settle(w);
  assert.equal(w.holds.size, 0);
  assert.deepEqual(w.cloud.filter(([method]) => method === "PATCH"), []);
  assert.equal(w.move.view().phase, "failed");
  assert.equal(w.move.view().codeError, "Bot 1 didn't move, because its code can't go along any more. ~/code/app stays where it is: a merge or rebase in it isn't finished. To move Bot 1 without it, start the move again.");
  assert.deepEqual(steps.slice(-2), ["DELETE b1/code", "DELETE b1/code"]);
  const count = steps.length;
  w.advance(3_600_000);
  await w.tick();
  assert.equal(steps.length, count, "and is not tried again by itself");
});

test("a project that can't be put in its place there switches nothing on, and the next try carries it again", async () => {
  let refuse = true;
  const steps = [], w = withCode(steps, (what) => (what.endsWith("/place") && refuse ? reply(500, { error: "disk" }) : null));
  w.move.start(bots(1), null, { code: { b0: { folder: "~/code/app" } } });
  await settle(w);
  assert.notEqual(w.journal.moves[0].phase, "done");
  assert.deepEqual(w.cloud.filter(([method]) => method === "PATCH"), []);
  assert.equal([...w.holds.values()].includes("moved"), false, "it never lives nowhere");
  refuse = false;
  for (let tries = 0; tries < 5 && w.journal.moves[0].phase !== "done"; tries++) { w.advance(3_600_000); await w.tick(); await settle(w); }
  assert.equal(w.journal.moves[0].phase, "done");
  assert.equal(steps.filter((step) => step.endsWith("/pack")).length, 2);
});

test("a bot with nothing to move is left out with its code, and the others go at the first try", async () => {
  const steps = [], w = withCode(steps, (what) => (what.startsWith("POST b1/") ? reply(404, { error: "This bot is no longer here." }) : null), { untouched: ["b1"] });
  w.move.start(bots(2), null, { code: { b0: { folder: "~/a" }, b1: { folder: "~/b" } } });
  await settle(w);
  assert.equal(w.journal.moves[0].phase, "done", JSON.stringify(w.journal.moves[0]));
  assert.deepEqual(steps.filter((step) => step.includes("b1/")), []);
});

test("code that fails each time it is carried stops the choice, and is named as stuck until the bot goes without it", async () => {
  const steps = [], w = withCode(steps, (what) => (what.endsWith("/stage") ? reply(500, { error: "disk" }) : null));
  w.move.start(bots(2), null, { code: { b1: { folder: "~/code/app" } } });
  await settle(w);
  assert.equal(w.move.codeStuck("b1"), null);
  for (let tries = 0; tries < 4; tries++) { w.advance(3_600_000); await w.tick(); await settle(w); }
  assert.equal(steps.filter((step) => step.endsWith("/stage")).length, 2);
  assert.equal(w.holds.size, 0);
  assert.equal(w.move.view().codeError, "Bot 1 didn't move, because its code can't go along any more. ~/code/app stays where it is: taking its code to My Cloud didn't work. To move Bot 1 without it, start the move again.");
  assert.deepEqual([w.move.codeStuck("b0"), w.move.codeStuck("b1")], [null, { why: "failed", params: {} }]);
  // "Try again" is another go at it.
  await w.move.retry();
  await settle(w);
  assert.equal(steps.filter((step) => step.endsWith("/stage")).length, 3);
  w.move.start(bots(2).slice(1));
  assert.equal(w.move.moving().includes("b1"), true);
});

const AHEAD = "~/code/app stays where it is: My Cloud has commits on main that it doesn't.";
for (const [why, params] of [["ahead", { branch: "main" }], ["noRoom", {}]]) {
  test(`${why}: code My Cloud turns away after the person's yes is known at the next step, and the bot goes without it`, async () => {
    const there = { git: "ok", tip: "abc", roots: ["r"] };
    const steps = [], w = withCode(steps, (what) => (what.endsWith("/there") ? reply(200, { there }) : what.endsWith("/look") ? reply(200, { goes: false, why, params }) : null));
    w.move.start(bots(1), null, { code: { b0: { folder: "~/code/app" } } });
    await settle(w);
    assert.equal(w.move.view().phase, "failed");
    assert.match(w.move.view().codeError, /^Bot 0 didn't move, because its code can't go along any more\. ~\/code\/app stays/u);
    assert.deepEqual(w.move.codeThere("b0"), there);
    assert.deepEqual(w.move.moving(), [], "it can be chosen again");
    w.move.start(bots(1));
    assert.deepEqual(w.move.moving(), ["b0"]);
    await settle(w);
    assert.deepEqual(w.journal.moves.map((move) => move.phase), ["done"], "the choice that stopped is over");
    assert.equal(w.move.codeThere("b0"), null);
    assert.equal(steps.filter((step) => step.endsWith("/look")).length, 1);
  });
}

test("a choice of several stops with all that can't go known, not one a try, and goes then without that code", async () => {
  const there = { tip: "abc" };
  const steps = [], w = withCode(steps, (what) => (what.endsWith("/there") ? reply(200, { there }) : /b[02]\/code\/look/u.test(what) ? reply(200, { goes: false, why: "ahead", params: { branch: "main" } }) : null));
  w.move.start(bots(4), null, { code: { b0: { folder: "~/code/app" }, b1: { folder: "~/code/b" }, b2: { folder: "~/code/c" } } });
  await settle(w);
  assert.ok(w.move.view().codeError.includes(AHEAD), w.move.view().codeError);
  assert.deepEqual(["b0", "b1", "b2", "b3"].map((id) => w.move.codeThere(id)), [there, null, there, null]);
  assert.equal(w.passes.length, 0, "nothing was copied");
  // A new choice without one of them takes the place of the one that stopped, and what is known of that bot's code stays.
  w.move.start(bots(4).filter((bot) => bot.id !== "b2"), null, { code: { b1: { folder: "~/code/b" } } });
  await settle(w);
  assert.deepEqual(w.journal.moves.map((move) => [move.phase, Boolean(move.stopped), move.bots.map((bot) => bot.id)]), [["done", false, ["b0", "b1", "b3"]]]);
  assert.deepEqual(w.move.view(), { bot: { id: w.journal.moves[0].bot.id, name: "Bot 0" }, team: { id: "my-cloud", name: "My Cloud" }, phase: "done", bots: 3 }, "no line of the choice that stopped is left");
  assert.deepEqual(steps.filter((step) => step.endsWith("/place")), ["POST b1/code/place"]);
  assert.deepEqual([w.move.codeThere("b2"), w.move.codeThere("b0")], [there, null]);
  w.move.start(bots(4).slice(2, 3));
  await settle(w);
  assert.equal(w.move.codeThere("b2"), null, "it went");
});

test("what is known of the code of a bot left out stays known when the bots that took its choice's place go elsewhere", async () => {
  const there = { tip: "abc" };
  const w = withCode([], (what) => (what.endsWith("/there") ? reply(200, { there }) : what.endsWith("/look") ? reply(200, { goes: false, why: "ahead", params: { branch: "main" } }) : null));
  w.move.start(bots(2), null, { code: { b0: { folder: "~/code/app" }, b1: { folder: "~/code/b" } } });
  await settle(w);
  w.move.start(bots(1), null, { code: { b0: { folder: "~/code/app" } } });
  await settle(w);
  w.move.letGo("b0");
  assert.deepEqual([w.journal.moves, w.move.codeThere("b0"), w.move.codeThere("b1")], [[], there, there]);
});

test("a My Cloud from before code went along, not known as one when the step asked: the next step says so, and the bot goes without it", async () => {
  const steps = [], w = withCode(steps, (what) => (what.endsWith("/there") ? reply(404) : null));
  w.move.start(bots(1), null, { code: { b0: { folder: "~/code/app" } } });
  await settle(w);
  assert.match(w.move.view().codeError, /My Cloud needs an update first/u);
  assert.deepEqual(w.move.codeStuck("b0"), { why: "update", params: {} });
  w.move.start(bots(1));
  await settle(w);
  assert.equal(w.journal.moves.at(-1).phase, "done");
});

test("a choice whose code brings My Cloud down each time stops after five tries, and can be chosen again without it", async () => {
  const steps = [], w = withCode(steps, (what) => (what.endsWith("/stage") ? reply(502) : null));
  w.move.start(bots(1), null, { code: { b0: { folder: "~/code/app" } } });
  await settle(w);
  for (let tries = 0; tries < 12; tries++) { w.advance(3_600_000); await w.tick(); await settle(w); }
  assert.equal(steps.filter((step) => step.endsWith("/stage")).length, 5);
  assert.equal(w.holds.size, 0);
  assert.equal(w.move.view().phase, "failed");
  assert.deepEqual(w.move.codeStuck("b0"), { why: "failed", params: {} });
  w.move.start(bots(1));
  await settle(w);
  assert.equal(w.journal.moves.at(-1).phase, "done");
  assert.equal(w.move.codeStuck("b0"), null);
});

/** Code of these bots that My Cloud has no room for, until `clear()`. */
function stoppedWorld(ids, more = {}) {
  const full = new Set(ids);
  const w = withCode([], (what) => (what.endsWith("/look") && full.has(what.split(" ")[1].split("/")[0]) ? reply(200, { goes: false, why: "noRoom" }) : null), more);
  w.clear = () => full.clear();
  w.codeFor = (...chosen) => ({ code: Object.fromEntries(chosen.map((id) => [id, { folder: `~/code/${id}` }])) });
  return w;
}
const phases = (w) => w.journal.moves.map((move) => [move.phase, Boolean(move.stopped), move.bots.map((bot) => bot.id)]);
const GARAGE = { team: { id: "place-s0a1b2c3d", name: "Garage" }, state: "moved" };

test("a bot another move takes leaves the choice that stopped: its line speaks of the others, and Try again moves only them", async () => {
  const w = stoppedWorld(["b0", "b1"]);
  w.move.start(bots(2), null, w.codeFor("b0", "b1"));
  await settle(w);
  assert.match(w.move.view().codeError, /^Bot 0 didn't move/u);
  w.move.letGo("b0");
  assert.deepEqual([w.move.view().bot.name, w.move.view().bots], ["Bot 1", 1]);
  assert.match(w.move.view().codeError, /^Bot 1 didn't move.*~\/code\/b1/u);
  w.clear();
  await Promise.all([w.move.retry(), w.move.retry()]);
  await settle(w);
  assert.deepEqual(phases(w), [["done", false, ["b1"]]]);
  assert.equal(w.holds.has("b0"), false);
});

test("the choice is over once its last bot goes elsewhere, and Try again then does nothing", async () => {
  const w = stoppedWorld(["b0"]);
  w.move.start(bots(1), null, w.codeFor("b0"));
  await settle(w);
  w.move.letGo("b0");
  w.clear();
  assert.equal(w.move.view(), null);
  await w.move.retry();
  await settle(w);
  assert.deepEqual([phases(w), w.passes], [[], []]);
});

test("Try again is for the move whose line is shown, not for an earlier one that stopped", async () => {
  const w = stoppedWorld(["b0", "b1"]);
  w.move.start(bots(2).slice(0, 1), null, w.codeFor("b0"));
  await settle(w);
  w.move.start(bots(2).slice(1), null, w.codeFor("b1"));
  await settle(w);
  w.clear();
  await w.move.retry();
  await settle(w);
  assert.deepEqual(phases(w), [["copy", true, ["b0"]], ["done", false, ["b1"]]]);
});

test("a bot that another move has, or that lives elsewhere by now, is not moved by Try again or by an app that opens again", async () => {
  const going = new Set(), w = stoppedWorld(["b0"], { elsewhere: { going: (id) => (going.has(id) ? "Garage" : null), leave() {} } });
  w.move.start(bots(2), null, w.codeFor("b0"));
  await settle(w);
  w.clear();
  const kept = structuredClone(w.journal);
  going.add("b0");
  await w.move.retry();
  await settle(w);
  assert.deepEqual(phases(w), [["done", false, ["b1"]]]);
  // A journal written before the other move began, read by an app that opens after it was over.
  going.clear();
  w.journal = kept;
  w.away = new Map([["b0", GARAGE]]);
  await w.move.kick();
  assert.deepEqual(phases(w), [["copy", true, ["b1"]]]);
});

test("a bot taken by another move while its choice waits for the next try is left out of it", async () => {
  let fail = true;
  const w = withCode([], (what) => (what.endsWith("/stage") && fail ? reply(500) : null));
  w.move.start(bots(2), null, { code: { b1: { folder: "~/b" } } });
  await settle(w);
  w.away = new Map([["b0", GARAGE]]);
  fail = false;
  w.advance(3_600_000);
  await w.tick();
  await settle(w);
  assert.deepEqual(phases(w), [["done", false, ["b1"]]]);
});

test("a choice takes no bot another move has, and ends one of its bots' moves elsewhere that stopped", async () => {
  const left = [], w = world({ elsewhere: { going: (id) => (id === "b0" ? "Garage" : null), leave: (id) => left.push(id) } });
  assert.equal(w.move.start(bots(1)), null);
  w.move.start(bots(2));
  await settle(w);
  assert.deepEqual([phases(w), left], [[["done", false, ["b1"]]], ["b1"]]);
});

/** What the send keeps of the copies a move made there (cloud-send-halfway.mjs), and My Cloud's answer to making them lines. */
function copies(marks, answer = () => []) {
  const kept = { marks, asked: [], halfway: () => structuredClone(marks), settled(ids) { for (const id of ids) delete marks[id]; },
    async leaveLines(ids, mine) { kept.asked.push([ids, mine]); const waiting = await answer(ids); for (const id of ids) if (!waiting.includes(id)) marks[id] = { team: mine.id, line: true }; return waiting; } };
  return kept;
}
const ran = () => new Promise((resolve) => setTimeout(resolve, 5));

test("a choice that stops makes the copies it left on My Cloud this computer's line; while it still tries, they are left alone", async () => {
  const halfway = copies({ b0: {} }), untouched = [];
  const w = world({ halfway, installation: async () => "abc", untouched, checks: [new Error("lost")] });
  w.move.start(bots(1));
  await settle(w);
  assert.equal(w.journal.moves[0].failing, true);
  assert.deepEqual(halfway.asked, [], "it still tries");
  untouched.push("b0");
  await w.move.retry();
  await ran();
  assert.equal(w.journal.moves[0].stopped, true);
  assert.deepEqual(halfway.asked, [[["b0"], { id: "computer-abc", name: "MacBook Air" }]]);
  await settle(w);
  assert.equal(halfway.asked.length, 1, "once a line, nothing is asked again");
});

test("My Cloud not taking it is asked again later, also once the app opens again with the choice gone from its journal", async () => {
  let away = true;
  const halfway = copies({ b0: {} }, async (ids) => { if (away) throw new Error("fetch failed"); return ids.slice(1); });
  const w = world({ halfway, installation: async () => "abc" });
  w.away = new Map([["b0", { state: "moved", team: { id: "place-s12345678", name: "Garage" } }]]);
  await w.move.kick();
  await w.move.kick();
  assert.equal(w.timers.length, 1, "one look at a time");
  away = false;
  w.timers.splice(0)[0].work();
  await ran();
  assert.deepEqual([halfway.marks.b0.line, w.timers.length], [true, 0]);
});

test("a copy whose bot got there, or is no longer on this computer, is never hidden", async () => {
  const halfway = copies({ b0: {}, b1: {} });
  const w = world({ halfway, installation: async () => "abc" });
  w.away = new Map([["b0", { state: "moved", team: MY_CLOUD }]]);
  await w.move.kick();
  assert.deepEqual([halfway.asked, halfway.marks], [[], {}]);
  halfway.marks.b2 = {};
  w.move.start([{ id: "b2", name: "Bot 2" }]);
  await settle(w);
  assert.equal(w.journal.moves[0].phase, "done");
  assert.deepEqual([halfway.asked, halfway.marks], [[], {}], "arrived");
});

test("a next move waits until the line is made before it holds it, and a line made half-way is let go of first", async () => {
  let made, asked;
  const wait = new Promise((resolve) => { made = resolve; }), began = new Promise((resolve) => { asked = resolve; });
  const halfway = copies({ b0: {} }, async () => { asked(); await wait; return []; });
  const w = world({ halfway, installation: async () => "abc", cloudAnswer: (_method, _route, body) => reply(200, { v: 1, ...(body?.state === "returning" ? { movedTo: { back: true } } : {}) }) });
  w.away = new Map([["b0", { state: "moved", team: { id: "place-s12345678", name: "Garage" } }]]);
  const looking = w.move.settle();
  await began;
  w.away.clear();
  w.move.start(bots(1));
  await ran();
  assert.deepEqual(w.cloud, [], "nothing is held there meanwhile");
  made();
  await looking;
  await settle(w);
  assert.equal(w.journal.moves[0].phase, "done");
  assert.equal(w.cloud[0][2].state, "returning");

  const half = copies({ b0: { team: "computer-abc" } });
  const v = world({ halfway: half, installation: async () => "abc", cloudAnswer: (method) => (method === "DELETE" ? reply(200) : reply(409, { error: "Bot 0 is already here.", here: true })) });
  v.move.start(bots(1));
  await settle(v);
  assert.deepEqual(v.cloud.slice(0, 2).map(([method, route]) => `${method} ${route}`), ["DELETE /api/bot-moves/b0?team=computer-abc&state=moving", "POST /api/bot-moves/b0"]);
});

test("what the bots of the choice watch goes on there once it was brought; another bot's from an earlier move does not", async () => {
  const w = world();
  w.switches = { "app-watch:b0": true, "app-watch:b1": false, "app-watch:other": true, "routine:old": true };
  w.move.start(bots(2));
  await settle(w);
  assert.equal(w.journal.moves[0].phase, "done");
  assert.deepEqual(w.cloud.filter(([, route]) => route.startsWith("/api/app-watch/")), [["PATCH", "/api/app-watch/b0", { enabled: true }]]);
  assert.ok(!w.cloud.some(([, route]) => route.includes("old")));
});
