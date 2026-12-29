import assert from "node:assert/strict";
import test from "node:test";

import { choosable, createBotMove, MY_CLOUD } from "./bot-move-main.mjs";

const reply = (status, body = {}) => ({ ok: status < 400, status, body });
const bots = (count) => Array.from({ length: count }, (_, i) => ({ id: `b${i}`, name: `Bot ${i}` }));

/** This computer's server (each bot holds or goes on as it is told), the send, My Cloud's session, and the clock's timers. */
function world({ busy = () => null, checks = [], untouched = [], ready = () => true, lease = null, sleep = async () => {}, installation, elsewhere, cloudAnswer = () => reply(200, { v: 1 }) } = {}) {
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
      if (route === "/api/cloud-send/scope") { w.scopes.push(body.bots); return reply(200, { v: 1, scope: `scope-${w.scopes.length}` }); }
      if (route.startsWith("/api/cloud-send?move=1")) return reply(200, { v: 1, items: w.chosen().filter((id) => !untouched.includes(id)).map((id) => ({ key: `bot:${id}`, kind: "bot", id, parts: {} })) });
      if (route === "/api/cloud-connections") return reply(200, { computer: { label: "MacBook Air" } });
      if (route === "/api/bots?messages=0") return reply(200, { bots: w.chosen().map((id) => ({ id, cwd: `/work/${id}`, ...(w.lives?.has(id) ? { hidden: true, movedTo: { state: "moved", team: { id: "place-s1", name: "Mac mini" } } } : {}) })) });
      const id = /^\/api\/bot-moves\/([\w-]+)$/u.exec(route)?.[1];
      if (id && method === "DELETE") { w.holds.delete(id); return reply(200, { v: 1, released: true }); }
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
  assert.deepEqual(w.cloud.find(([, route]) => route === "/api/cloud-send/arrived")[2], { v: 1, computer: "MacBook Air", webhooks: ["w-b0", "w-b1", "w-b2"] });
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
    const id = /^\/api\/bot-moves\/([\w-]+)$/u.exec(route)?.[1];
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
    const id = /^\/api\/bot-moves\/([\w-]+)$/u.exec(route)?.[1];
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
  assert.deepEqual(w.cloud.filter(([method]) => method === "DELETE").map(([, route]) => route), ["/api/bot-moves/b0"]);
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
  const id = /^\/api\/bot-moves\/([\w-]+)$/u.exec(route)?.[1];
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
  assert.deepEqual([w.move.of("b0"), w.move.moving(), w.move.view().bot.name, w.lines.get("b0")], [null, ["b1"], "Bot 1", "returning"]);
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
  assert.deepEqual([running.move.has("b0"), running.move.has("b2")], [true, false]);
  const kept = structuredClone(running.journal);
  has.add("b0");
  running.journal = { ...kept, moves: kept.moves.map((move) => ({ ...move, phase: "copy" })) };
  await settle(running);
  assert.deepEqual([running.journal.moves[0].bots.map((bot) => bot.id), running.scopes.at(-1)], [["b1"], ["b0", "b1"]]);
});

test("Try again is for the move whose line is shown: an earlier one that stopped stays so", async () => {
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
    const id = /^\/api\/bot-moves\/([\w-]+)$/u.exec(route)?.[1];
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
