import assert from "node:assert/strict";
import test from "node:test";

import { createMoveAsks, parseMoveAsks } from "./move-asks-main.mjs";

const ok = (body) => ({ ok: true, status: 200, body });
const SERVER = "s0a1b2c3d";
const CLOUD = { key: "cloud", kind: "my-cloud", name: "My Cloud", state: "ready" };
const HERE = { key: "computer", kind: "this-computer", name: "Work laptop", state: "ready" };
const VPS = { key: SERVER, kind: "own-server", name: "Hetzner", state: "ready" };
const CARD = { id: "ask-1", botId: "b1", bot: "Rover" };

/** The places with their copies of the card, the engine that carries the bot between them, and the app over both. A copy
 * goes ahead of the bot as soon as a move starts, as the real one's does. */
function world({ at = "computer", engine = "goes", ask = { state: "asking", note: "Go on." }, routes = {} } = {}) {
  let clock = 1_000, journal = null, killAt = null;
  const timers = [];
  const w = {
    lives: at, down: new Set(), going: null, begun: 0, went: 0, said: [], busy: false, wrote: false, logs: [], closed: [],
    cards: { [at]: { ...ask } }, engine,
    get journal() { return journal; },
    set journal(value) { journal = structuredClone(value); },
    /** Dead from the first journal write `when` says yes to: nothing of that run is written any more. */
    killWhen(when) { killAt = when; },
    async wake() { for (const timer of timers.splice(0)) { clock += timer.ms; timer.work(); } await settle(); },
  };
  const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve)); };
  w.settle = settle;
  const answer = (key, body) => {
    const card = w.cards[key];
    w.said.push(`${key} ${body.act}`);
    if (routes[key]) return routes[key](body);
    if (!card) return { ok: false, status: 404, body: { error: "This card is no longer here." } };
    const shown = () => ok({ v: 1, ask: { ...card } });
    if (body.act === "accept") {
      if (card.state === "waiting" && card.place?.key === body.place.key) return shown();
      if (card.state !== "asking") return { ok: false, status: 409, body: { error: "This card is no longer open." } };
      if (w.wrote) { card.state = "overtaken"; return shown(); }
      Object.assign(card, { state: "waiting", place: body.place, by: body.by });
    }
    if (body.act === "go" && card.state === "waiting") card.state = w.lives !== key ? "ended" : w.wrote ? "overtaken" : w.busy || body.wait ? "waiting" : "moving";
    else if (body.act === "go" && card.state === "moving" && w.lives === key && w.wrote) card.state = "overtaken";
    if (body.act === "cancel" && card.state !== "moved") card.state = "cancelled";
    if (body.act === "refused") Object.assign(card, { state: "asking", error: body.error });
    if (body.act === "code") card.code = body.code;
    if (body.act === "suggest") card.place = body.places.find((place) => place.state === "ready");
    if (body.act === "moved") Object.assign(card, { state: "moved", wentOn: body.wentOn });
    if (body.act === "arrived") {
      if (w.over) return { ok: false, status: 409, body: { error: "This card is no longer open.", over: true } };
      if (w.lives !== key) return { ok: false, status: 409, body: { error: "This bot doesn't live here yet." } };
      if (card.state !== "moved") { Object.assign(card, { state: "moved", wentOn: !w.wroteThere }); if (!w.wroteThere) w.went += 1; }
    }
    return shown();
  };
  const session = (key) => ({ call: async (method, route, body) => {
    if (w.down.has(key)) throw new TypeError("fetch failed");
    if (method === "GET") return ok({ v: 1, ...(w.wanted ? { wanted: true } : {}), asks: Object.entries(w.cards).filter(([place, card]) => place === key && ["asking", "waiting", "moving"].includes(card.state)).map(([, card]) => ({ ...CARD, threadId: "t1", ask: { ...card } })) });
    if (route === "/api/move-asks") { w.wanted = false; w.told = body.places; w.toldCopies = body.copies; return ok({ v: 1 }); }
    if (route !== `/api/move-asks/${w.names?.[key] ?? CARD.id}`) return { ok: false, status: 404, body: { error: "This card is no longer here." } };
    return structuredClone(answer(key, structuredClone(body)));
  } });
  w.open = () => {
    let dead = false;
    const asks = createMoveAsks({
      journal: { read: () => structuredClone(journal), write: (value) => {
        if (dead) throw new Error("dead");
        if (killAt?.(value)) { dead = true; killAt = null; throw new Error("killed"); }
        journal = structuredClone(value);
      } },
      livesOn: async () => w.lives, open: async (key) => (w.down.has(key) ? null : { name: key, environmentId: `env-${key}`, session: session(key) }), places: async () => w.places ?? [HERE, CLOUD, VPS], sold: () => w.sold === true, copies: () => w.copies === true,
      begin: async (_botId, key, code) => {
        w.took = code;
        if (w.engine === "silent") throw new TypeError("fetch failed");
        if (w.engine === "refuses") throw new Error("Hetzner has other people on it, so bots don't move there.");
        w.begun += 1;
        w.cards[key] ??= { ...w.cards[w.lives] };
        w.going = { key, name: key };
      },
      code: async (_botId, key, words, moving = false) => { w.reading?.(); w.unhurried = moving; w.read = [...(w.read ?? []), key]; return words && w.code?.said ? { ...w.code, lines: w.code.said.filter((line) => !line.startsWith("folder:")) } : w.code; },
      refuses: (from, key) => w.shut?.(from, key) ?? null,
      unknown: () => w.unknown === true,
      moving: () => w.going, letGo: () => { w.closed.push("let go"); w.going = null; },
      now: () => clock, timers: { set: (work, ms) => { const timer = { work, ms }; timers.push(timer); return timer; }, clear: (timer) => { const i = timers.indexOf(timer); if (i >= 0) timers.splice(i, 1); } },
      log: (line) => w.logs.push(line),
    });
    w.asks = asks;
    return asks;
  };
  /** The engine is done: the bot lives where it went. */
  w.arrive = () => { w.lives = w.going.key; w.going = null; };
  w.open();
  return w;
}
const state = (w, key) => w.cards[key]?.state;

test("Move waits for the bot's reply, moves it with the engine there is, and it goes on there once", async () => {
  const w = world();
  w.busy = true;
  await w.asks.accept(CARD, SERVER);
  assert.equal(state(w, "computer"), "waiting");
  assert.equal(w.begun, 0, "nothing moves while the bot answers");
  assert.deepEqual(w.asks.view(), [{ id: "ask-1", botId: "b1", phase: "wait", to: { key: SERVER, kind: "own-server", name: "Hetzner" } }]);
  w.busy = false;
  await w.wake();
  assert.equal(state(w, "computer"), "moving");
  assert.equal(w.begun, 1);
  assert.equal(w.went, 0, "not before it lives there");
  await w.wake();
  w.arrive();
  await w.wake();
  assert.deepEqual([state(w, "computer"), w.cards.computer.wentOn, state(w, SERVER), w.went], ["moved", true, "moved", 1]);
  assert.deepEqual(parseMoveAsks(w.journal), []);
  assert.equal(w.asks.moving(), false);
});

test("a bot that lives elsewhere: the card there is asked, and it comes back to this computer", async () => {
  const w = world({ at: "cloud" });
  await w.asks.accept(CARD, "computer");
  await w.settle();
  w.arrive();
  await w.wake();
  assert.deepEqual([state(w, "cloud"), state(w, "computer"), w.went, w.begun], ["moved", "moved", 1, 1]);
});

test("the person writes before it starts: nothing moves", async () => {
  const w = world();
  w.busy = true;
  await w.asks.accept(CARD, "cloud");
  w.wrote = true;
  await w.wake();
  assert.deepEqual([state(w, "computer"), w.begun, parseMoveAsks(w.journal).length], ["overtaken", 0, 0]);
});

test("the person writes first where it arrived: it doesn't go on by itself, and the card here says so", async () => {
  const w = world();
  w.wroteThere = true;
  await w.asks.accept(CARD, "cloud");
  w.arrive();
  await w.wake();
  assert.deepEqual([w.went, w.cards.computer.state, w.cards.computer.wentOn], [0, "moved", false]);
});

test("what the engine refuses goes back on the card, which asks again", async () => {
  const w = world({ engine: "refuses" });
  await w.asks.accept(CARD, SERVER);
  assert.deepEqual([state(w, "computer"), w.cards.computer.error, parseMoveAsks(w.journal).length], ["asking", "Hetzner has other people on it, so bots don't move there.", 0]);
  // Refused half-way, the engine keeps the move for a next try: the card's error stands for it.
  w.engine = "goes";
  await w.asks.accept(CARD, SERVER);
  w.going.refused = "Hetzner has 1 GB free and Rover needs 3 GB.";
  await w.wake();
  assert.deepEqual([state(w, "computer"), w.cards.computer.error, w.going, w.closed], ["asking", "Hetzner has 1 GB free and Rover needs 3 GB.", null, ["let go"]]);
  await w.asks.accept(CARD, SERVER);
  w.arrive();
  await w.wake();
  assert.deepEqual([state(w, "computer"), w.went], ["moved", 1]);
});

test("the move is cancelled on the bot's row: the card says so, here and in the copy that went ahead", async () => {
  const w = world();
  await w.asks.accept(CARD, SERVER);
  w.going = null;
  await w.wake();
  assert.deepEqual([state(w, "computer"), state(w, SERVER), w.went, parseMoveAsks(w.journal).length], ["cancelled", "cancelled", 0, 0]);
});

test("a card that no longer asks tells the person who pressed Move, and starts nothing", async () => {
  const w = world({ ask: { state: "declined", note: "x" } });
  await assert.rejects(w.asks.accept(CARD, "cloud"), /This card is no longer open/);
  assert.equal(parseMoveAsks(w.journal).length, 0);
  await assert.rejects(w.asks.accept(CARD, "computer"), /can't be reached/, "it lives here already");
  await assert.rejects(w.asks.accept(CARD, "s99999999"), /can't be reached/, "not a place of theirs");
  await assert.rejects(w.asks.accept({ id: "../x", botId: "b1", bot: "" }, "cloud"));
});

test("the place goes out of reach: each word to it is tried again until it lands", async () => {
  const w = world();
  await w.asks.accept(CARD, SERVER);
  w.arrive();
  w.down.add(SERVER);
  await w.wake();
  await w.wake();
  assert.equal(state(w, "computer"), "moving", "not said to have moved before that place says it is live");
  w.down.delete(SERVER);
  await w.wake();
  assert.deepEqual([state(w, "computer"), w.went], ["moved", 1]);
});

test("a place whose release has no such cards: it moved, and waits for the person's next message", async () => {
  const w = world({ routes: { cloud: () => ({ ok: false, status: 404, body: { error: "not found" } }) } });
  await w.asks.accept(CARD, "cloud");
  w.arrive();
  await w.wake();
  assert.deepEqual([w.cards.computer.state, w.cards.computer.wentOn], ["moved", false]);
});

test("this app is killed at every write of its journal: opened again it ends the same, with one move and one go-on", async () => {
  const clean = world();
  let writes = 0;
  clean.killWhen(() => { writes += 1; return false; });
  await clean.asks.accept(CARD, SERVER);
  clean.arrive();
  await clean.wake();
  assert.ok(writes >= 6, `${writes} writes`);
  for (let at = 1; at <= writes; at++) {
    const w = world();
    let seen = 0;
    w.killWhen(() => ++seen === at);
    await w.asks.accept(CARD, SERVER).catch(() => {});
    await w.settle();
    const step = async () => { if (w.going) w.arrive(); await w.wake(); };
    await step();
    w.asks.close();
    w.open();
    if (state(w, "computer") === "asking") await w.asks.accept(CARD, SERVER);
    void w.asks.kick();
    await w.settle();
    for (let i = 0; i < 6; i++) await step();
    assert.deepEqual([state(w, "computer"), state(w, SERVER), w.begun, w.went, w.lives, parseMoveAsks(w.journal).length], ["moved", "moved", 1, 1, SERVER, 0], `killed at write ${at}`);
  }
});

test("a phone's yes is taken up, and a phone learns where a card would go", async () => {
  const w = world();
  await w.asks.kick();
  assert.equal(w.cards.computer.place.key, "cloud", "the first place that can take it; never this computer");
  assert.equal(w.begun, 0);
  Object.assign(w.cards.computer, { state: "waiting", phone: true, by: "env-computer" });
  await w.asks.kick();
  await w.settle();
  assert.equal(w.begun, 1);
});

test("a card that only offers a My Cloud is never given a place: it is over once there is one, or another place of theirs", async () => {
  for (const [change, over] of [[{}, false], [{ places: [HERE] }, false], [{ sold: true }, true], [{ places: [HERE, CLOUD] }, true], [{ places: [HERE, { ...CLOUD, state: "setup" }, { ...VPS, state: "offline" }] }, true]]) {
    const w = Object.assign(world(), { places: [HERE, { ...CLOUD, state: "setup" }] }, change);
    Object.assign(w.cards.computer, { offer: true, stays: true });
    delete w.cards.computer.place;
    await w.asks.kick();
    assert.equal(w.cards.computer.state !== "asking", over, JSON.stringify(change));
    assert.equal(w.cards.computer.place, undefined);
  }
});

test("a tool that waits hears where the bot could go, and that these bots can be copied to a My Cloud that takes no move", async () => {
  for (const copies of [true, false]) {
    const w = Object.assign(world(), { places: [HERE], wanted: true, copies });
    await w.asks.kick();
    assert.deepEqual([w.told, w.toldCopies], [[], copies || undefined]);
  }
});

test("another bot's offer is over once there is a My Cloud that takes no move of it, and becomes a move where it can go", async () => {
  for (const [change, now, place] of [[{}, "asking"], [{ sold: true, places: [HERE] }, "cancelled"], [{ sold: true, places: [HERE, { ...VPS, state: "offline" }] }, "cancelled"], [{ sold: true, places: [HERE, CLOUD] }, "asking", "cloud"], [{ sold: true, places: [HERE, VPS] }, "asking", VPS.key]]) {
    const w = Object.assign(world(), { places: [HERE, { ...CLOUD, state: "setup" }] }, change);
    w.cards.computer.offer = true;
    delete w.cards.computer.place;
    await w.asks.kick();
    assert.deepEqual([w.cards.computer.state, w.cards.computer.place?.key], [now, place], JSON.stringify(change));
  }
});

test("a card confirmed on another computer, its own words for itself included, is never taken up here", async () => {
  const mine = { state: "waiting", note: "x", place: CLOUD, phone: true, by: "env-computer" };
  for (const change of [{ by: "env-other" }, { by: undefined }, { phone: undefined }, { place: HERE }]) {
    for (const now of ["waiting", "moving"]) {
      const w = world({ ask: { ...mine, ...change, state: now } });
      await w.asks.kick();
      await w.settle();
      assert.deepEqual([state(w, "computer"), w.begun, w.went, w.journal], [now, 0, 0, null], JSON.stringify(change));
    }
  }
});

test("the card is over where the bot arrived: it moved, and waits for the person's next message", async () => {
  const w = world();
  await w.asks.accept(CARD, "cloud");
  w.over = true;
  w.arrive();
  await w.wake();
  assert.deepEqual([state(w, "computer"), w.cards.computer.wentOn, w.went, parseMoveAsks(w.journal).length], ["moved", false, 0, 0]);
});

test("a request that got no answer is said in words, never as the network's own", async () => {
  const w = world({ engine: "silent" });
  await w.asks.accept(CARD, SERVER);
  assert.deepEqual([state(w, "computer"), w.cards.computer.error], ["asking", "That server can't be reached right now. Try again in a moment."]);
});

test("a move that may not begin from where the bot lives is said at once, and at the start to a yes from before; one under way goes on", async () => {
  const w = world({ at: SERVER });
  w.busy = true;
  w.shut = (from, key) => (from === SERVER && key === "cloud" ? "Not there now." : null);
  await assert.rejects(w.asks.accept(CARD, "cloud"), /^Error: Not there now\.$/u);
  assert.deepEqual([state(w, SERVER), w.journal], ["asking", null]);
  const { shut } = w;
  w.shut = null;
  await w.asks.accept(CARD, "cloud");
  Object.assign(w, { busy: false, shut });
  await w.wake();
  assert.deepEqual([state(w, SERVER), w.cards[SERVER].error, w.begun], ["asking", "Not there now.", 0]);
  w.shut = null;
  await w.asks.accept(CARD, "cloud");
  assert.equal(w.begun, 1);
  w.shut = shut;
  w.arrive();
  await w.wake();
  assert.equal(state(w, "cloud"), "moved");
});

test("a yes waits while nobody can say yet whether the move may begin, over a restart too, and goes on once it is known", async () => {
  const w = world();
  w.busy = true;
  await w.asks.accept(CARD, "cloud");
  Object.assign(w, { busy: false, unknown: true, engine: "refuses" });
  w.open();
  await w.asks.kick();
  await w.settle();
  await w.wake();
  assert.deepEqual([state(w, "computer"), w.begun, parseMoveAsks(w.journal)[0].phase], ["waiting", 0, "wait"], "it still says that it waits");
  Object.assign(w, { unknown: false, engine: "goes" });
  await w.asks.kick();
  await w.settle();
  assert.deepEqual([w.begun, parseMoveAsks(w.journal)[0].phase], [1, "move"]);
  w.arrive();
  await w.wake();
  assert.deepEqual([state(w, "cloud"), w.went], ["moved", 1]);
});

/** What the person does on a card whose move has not begun, and how the card ends. */
const SAYS_NO = [["writes a message", (w) => { w.wrote = true; }, "overtaken"], ["cancels", (w) => { w.cards.computer.state = "cancelled"; }, "cancelled"]];
for (const [what, does, end] of SAYS_NO) {
  test(`the person ${what} while nobody can say yet whether the move may begin: it doesn't, though the app was closed on a card that said it moves`, async () => {
    for (const killed of [false, true]) {
      const w = world();
      if (!killed) w.unknown = true;
      // The card took the last word before the move, and the app is gone before it writes that down.
      else w.killWhen((value) => value.asks.some((ask) => ask.phase === "start"));
      await w.asks.accept(CARD, "cloud").catch(() => {});
      await w.settle();
      assert.equal(state(w, "computer"), killed ? "moving" : "waiting");
      w.unknown = true;
      w.open();
      await w.asks.kick();
      await w.settle();
      assert.deepEqual([w.begun, parseMoveAsks(w.journal)[0].phase], [0, killed ? "start" : "wait"]);
      does(w);
      await w.wake();
      assert.deepEqual([state(w, "computer"), parseMoveAsks(w.journal)], [end, []], "it is over before the account is known");
      w.unknown = false;
      await w.asks.kick();
      await w.settle();
      assert.deepEqual([w.begun, w.asks.moving()], [0, false]);
    }
  });
  test(`the person ${what} while the project is read just before the move begins: it doesn't`, async () => {
    const w = world();
    w.code = GOES;
    w.reading = () => does(w);
    await w.asks.accept({ ...CARD, code: GOES.said }, "cloud");
    assert.deepEqual([w.begun, state(w, "computer"), parseMoveAsks(w.journal)], [0, end, []]);
  });
}

test("a bot moved by hand while its card waits, or said to move before the app was closed, stays where it was moved", async () => {
  for (const killed of [false, true]) {
    const w = world();
    if (killed) w.killWhen((value) => value.asks.some((ask) => ask.phase === "start")); else w.unknown = true;
    await w.asks.accept(CARD, "cloud").catch(() => {});
    w.unknown = true;
    w.open();
    await w.asks.kick();
    await w.settle();
    w.lives = SERVER;
    await w.wake();
    await w.wake();
    assert.deepEqual([w.begun, w.lives, state(w, "computer"), parseMoveAsks(w.journal)], [0, SERVER, killed ? "cancelled" : "ended", []]);
  }
});

test("a place still not known after a week: the card asks again, and never stays on its way", async () => {
  const w = world();
  w.busy = true;
  await w.asks.accept(CARD, SERVER);
  Object.assign(w, { busy: false, unknown: true, engine: "refuses" });
  for (let i = 0; i < 2_100 && state(w, "computer") !== "asking"; i++) await w.wake();
  assert.deepEqual([state(w, "computer"), w.begun, parseMoveAsks(w.journal).length], ["asking", 0, 0]);
});

test("a tool that waits is told every place but this computer, before there is a card", async () => {
  const w = world();
  delete w.cards.computer;
  w.wanted = true;
  await w.asks.kick();
  assert.ok(w.told.some((place) => place.key === "cloud"));
  assert.ok(w.told.every((place) => place.key !== "computer"));
  assert.equal(w.begun, 0);
});

test("a journal this release can't read is empty, and entries it doesn't know are left out", () => {
  for (const value of [null, {}, { v: 2, asks: [{}] }, { v: 1, asks: "x" }]) assert.deepEqual(parseMoveAsks(value), []);
  const good = { id: "a", botId: "b", at: "computer", to: { key: "cloud" }, phase: "wait" };
  assert.deepEqual(parseMoveAsks({ v: 1, asks: [good, { ...good, phase: "fly" }, { ...good, at: "/etc" }] }), [good]);
});

const GOES = { goes: true, lines: ["Der Code in ~/work kommt mit."], said: ["The code in ~/work goes along."], folder: "~/work" };
const HISTORY = "Older commits in ~/work contain .env, and those go along.";
const WARNED = { ...GOES, lines: [...GOES.lines, "Ältere Commits enthalten .env."], said: [...GOES.said, HISTORY] };
const OTHER = { ...GOES, lines: ["Der Code in ~/other kommt mit."], said: ["The code in ~/other goes along."], folder: "~/other" };
test("the project the card said goes along does so after a restart too; one it said nothing of stays", async () => {
  const w = world();
  Object.assign(w, { busy: true, code: GOES });
  await w.asks.accept({ ...CARD, code: GOES.said }, SERVER);
  // The app is killed while the bot still answers.
  w.asks.close();
  w.busy = false;
  w.open();
  await w.asks.kick();
  await w.settle();
  assert.deepEqual([w.begun, w.took], [1, { folder: "~/work", said: GOES.said }]);
  const silent = world();
  silent.code = GOES;
  await silent.asks.accept({ ...CARD, code: null }, SERVER);
  assert.deepEqual([silent.begun, silent.took, silent.read], [1, null, undefined]);
});

test("a promised project that can't go any more, or that nobody can read just now, stops the move with why, before anything starts", async () => {
  const stays = { goes: false, lines: ["~/work stays where it is: a merge or rebase in it isn't finished."] };
  for (const [now, said] of [[stays, `Rover didn't move, because its code can't go along any more. ${stays.lines[0]} To move Rover without it, start the move again.`],
    [null, "Rover didn't move, because its code can't go along any more. To move Rover without it, start the move again."], [undefined, "That server can't be reached right now. Try again in a moment."]]) {
    const w = world();
    w.busy = true;
    await w.asks.accept({ ...CARD, code: GOES.said }, SERVER);
    Object.assign(w, { busy: false, code: now });
    await w.wake();
    assert.deepEqual([w.begun, state(w, "computer"), w.cards.computer.error, w.lives], [0, "asking", said, "computer"]);
  }
});

test("what the card did not say of the project goes nowhere before it did: another folder, a secret in older commits, or a yes that carries no words", async () => {
  for (const [said, now, fresh] of [[GOES.said, OTHER, OTHER.lines[0]], [GOES.said, WARNED, WARNED.lines[1]], [[], GOES, GOES.lines[0]]]) {
    const w = world();
    w.busy = true;
    await w.asks.accept({ ...CARD, code: said }, SERVER);
    Object.assign(w, { busy: false, code: now });
    await w.wake();
    assert.deepEqual([w.begun, state(w, "computer"), w.cards.computer.error, parseMoveAsks(w.journal)], [0, "asking", fresh, []]);
    // Shown and agreed to: it goes, and so does less than what was said.
    await w.asks.accept({ ...CARD, code: now.said }, SERVER);
    assert.deepEqual([w.begun, w.took], [1, { folder: now.folder, said: now.said }]);
  }
  const w = world();
  w.code = GOES;
  await w.asks.accept({ ...CARD, code: WARNED.said }, SERVER);
  assert.equal(w.begun, 1, "a warning that no longer holds stops nothing");
});

test("a yes to older commits there wasn't time to check holds for what the start, which has longer, finds in them", async () => {
  const UNCHECKED = "Older commits in ~/work go along too. There wasn't time to check them for .env files.";
  const w = world();
  w.code = WARNED;
  await w.asks.accept({ ...CARD, code: [...GOES.said, UNCHECKED] }, SERVER);
  assert.deepEqual([w.begun, w.unhurried, w.took], [1, true, { folder: "~/work", said: [...WARNED.said, UNCHECKED] }], "the move is told both");
  const other = world();
  other.code = { ...WARNED, said: [WARNED.said[0], HISTORY.replace("~/work", "~/other")], folder: "~/other" };
  await other.asks.accept({ ...CARD, code: [...GOES.said, UNCHECKED] }, SERVER);
  assert.deepEqual([other.begun, other.cards.computer.error], [0, WARNED.lines[1]], "only for the folder it was said of");
  const phone = world();
  phone.code = GOES;
  await phone.asks.kick();
  assert.equal(phone.unhurried, false, "a card that is only shown is read as a step is");
});

test("a card that asked again has a new name, and a copy of the chat that went ahead before that is still told by the old one", async () => {
  const w = world();
  w.names = { computer: "ask-2", [SERVER]: "ask-1" };
  w.cards.computer.was = ["ask-1", "../x"];
  w.cards[SERVER] = { state: "moving", note: "Go on." };
  await w.asks.accept({ ...CARD, id: "ask-2" }, SERVER);
  w.arrive();
  await w.wake();
  assert.deepEqual([state(w, "computer"), w.cards.computer.wentOn, state(w, SERVER), w.went, parseMoveAsks(w.journal)], ["moved", true, "moved", 1, []]);
});

test("a line longer than a card keeps is agreed to as the card shows it, on the page and on a phone", async () => {
  const long = `The code in ~/${"x".repeat(600)} goes along.`, LONG = { ...GOES, lines: [long], said: [long] };
  const w = world();
  w.code = LONG;
  await w.asks.accept({ ...CARD, code: LONG.said }, SERVER);
  assert.deepEqual([w.begun, w.took], [1, { folder: "~/work", said: [long] }]);
  const phone = world();
  phone.code = LONG;
  await phone.asks.kick();
  assert.deepEqual(phone.cards.computer.code, { goes: true, lines: [long.slice(0, 500)] }, "a card takes no longer one");
  Object.assign(phone.cards.computer, { state: "waiting", by: "env-computer", phone: true });
  await phone.asks.kick();
  await phone.settle();
  assert.equal(phone.begun, 1);
});

test("a phone learns what of the project goes along with the place, and its yes takes just that", async () => {
  const w = world();
  w.code = GOES;
  await w.asks.kick();
  assert.deepEqual([w.cards.computer.place.key, w.cards.computer.code], ["cloud", { goes: true, lines: GOES.said }]);
  await w.asks.kick();
  assert.deepEqual(w.read, ["cloud"], "read once");
  Object.assign(w.cards.computer, { state: "waiting", by: "env-computer", phone: true });
  await w.asks.kick();
  await w.settle();
  assert.deepEqual([w.begun, w.took], [1, { folder: "~/work", said: GOES.said }]);
  // Its yes is to what the card said then, held against what is read as the move starts.
  const late = world({ ask: { state: "waiting", note: "Go on.", place: CLOUD, by: "env-computer", phone: true, code: { goes: true, lines: GOES.said } } });
  late.code = WARNED;
  await late.asks.kick();
  await late.settle();
  assert.deepEqual([late.begun, state(late, "computer"), late.cards.computer.error], [0, "asking", WARNED.lines[1]]);
  // Not read, not said: the card waits for a word, and the phone can't confirm meanwhile.
  const quiet = world();
  await quiet.asks.kick();
  assert.equal("code" in quiet.cards.computer, false);
});

test("the computer the bot was on sent all its bots to My Cloud meanwhile: the card is told there, whether it still waited or was moving", async () => {
  for (const phase of ["wait", "move"]) {
    const w = world({ at: SERVER, routes: { [SERVER]: (body) => (w.frozen ? { ok: false, status: 409, body: { error: "Its bots live on My Cloud now.", code: "moved" } } : (Object.assign(w.cards[SERVER], { state: body.act === "accept" ? "waiting" : w.busy ? "waiting" : "moving" }), ok({ v: 1, ask: w.cards[SERVER] }))) } });
    w.busy = phase === "wait";
    await w.asks.accept(CARD, "computer");
    w.cards.cloud = { ...w.cards[SERVER] };
    w.frozen = true;
    if (phase === "move") w.going = { key: "computer", name: "Work laptop", refused: "Rover is already moving to My Cloud." };
    await w.wake();
    assert.deepEqual([w.cards.cloud.state, w.cards.cloud.error, parseMoveAsks(w.journal)], phase === "move" ? ["asking", "Rover is already moving to My Cloud.", []] : ["cancelled", undefined, []]);
  }
});

test("a folder of the same name elsewhere goes nowhere on a yes to the first, from the page and from a phone, whose card carries which one it was", async () => {
  const [first, second] = ["a", "b"].map((digit) => `folder:${digit.repeat(64)}`), here = { ...GOES, said: [...GOES.said, first] }, there = { ...GOES, said: [...GOES.said, second] };
  const w = world();
  w.busy = true;
  await w.asks.accept({ ...CARD, code: here.said }, SERVER);
  Object.assign(w, { busy: false, code: there });
  await w.wake();
  assert.deepEqual([w.begun, state(w, "computer"), w.cards.computer.error], [0, "asking", GOES.lines[0]]);
  for (const [now, begun] of [[here, 1], [there, 0]]) {
    const phone = world();
    phone.code = here;
    await phone.asks.kick();
    assert.equal(phone.cards.computer.code.folder, first);
    assert.equal(phone.cards.computer.code.lines.some((line) => line.startsWith("folder:")), false, "it is not shown");
    phone.code = now;
    Object.assign(phone.cards.computer, { state: "waiting", by: "env-computer", phone: true });
    await phone.asks.kick();
    await phone.settle();
    assert.equal(phone.begun, begun);
  }
});
