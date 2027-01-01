import assert from "node:assert/strict";
import test from "node:test";

import { botOnlyRead, botOnlyRefusal, botOnlySession, createGate, createPlaceMove, pairFile, PLACE_MOVE_LIMITS, PLACE_WAIT_MS } from "./place-move.mjs";
import { BUSY_POLL_MS } from "./team-move.mjs";

const ROVER = { id: "rover-1", name: "Rover" };
const LAPTOP_ENV = "11111111-1111-4111-8111-111111111111", MINI_ENV = "22222222-2222-4222-8222-222222222222";
const LAPTOP = { id: "computer-inst-1", name: "Work laptop" }, MINI = { id: "place-s0a1b2c3d", name: "Mac mini" };
const KEY = "s0a1b2c3d";
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const parsed = async (response) => ({ ok: response.ok, status: response.status, body: await response.json().catch(() => null) });
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** The route without the hold a DELETE names, when `held` is that hold; a hold of another move is left alone, as a server does. */
const naming = (method, route, held) => {
  const [path, query] = route.split("?"), asked = new URLSearchParams(query);
  if (method !== "DELETE" || !asked.has("state")) return route;
  return !held || (held.team.id === asked.get("team") && (held.back === true) === (asked.get("state") === "returning")) ? path : `${path}#of-another`;
};

/** Two fake places and a fake send between them. Each place answers the routes a move asks, keeps its hold on the bot as
 * a server does, and writes every request down (`calls`); `hang` makes a route wait until its request is aborted. */
function world({ bot = { ...ROVER }, size = { bytes: 100, files: 3, conversations: 1, rows: 4, cap: 200_000, overCap: false }, attachments = [], memory = { files: [], journal: [] }, free = 10 * 1024 ** 3,
  hereMoves = 1, thereMoves = 1, shared = false, untouched = false, busy = 0, limits, checks = [] } = {}) {
  const flags = { shared };
  let journal = null, clock = 1_000_000;
  const timers = [];
  const w = {
    calls: [], here: { movedTo: null }, there: { bot: null, movedTo: null, arrived: null }, sends: [], flags, known: true, forgotten: false, hang: null, arrivedAnswers: [], signals: [],
    get journal() { return journal; },
    set journal(value) { journal = value; },
    move: () => journal?.moves.find((entry) => entry.bot.id === bot.id) ?? null,
    advance(ms) { clock += ms; },
    async tick() { const due = timers.splice(0); for (const timer of due) timer.work(); await w.moves.kick(); },
    timers,
  };
  const hold = (side, where) => async (method, route, body, signal) => {
    route = naming(method, route, w[where].movedTo);
    if (route.endsWith("#of-another")) return json(200, { v: 1, released: true });
    w.calls.push(`${where} ${method} ${route}${body?.state ? ` ${body.state}` : ""}`);
    if (signal) w.signals.push(signal);
    if (w.hang && w.hang.where === where && route.startsWith(w.hang.route)) {
      await new Promise((_, reject) => { signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))); });
    }
    return side(method, route, body);
  };
  const here = hold((method, route, body) => {
    if (route === "/.well-known/openmausbot/environment") return json(200, { environmentId: LAPTOP_ENV, capabilities: hereMoves ? { botMove: 1 } : {} });
    if (route === "/api/bots?messages=0") return json(200, { bots: bot ? [{ ...bot, ...(w.here.movedTo ? { movedTo: w.here.movedTo } : {}) }] : [] });
    if (route === "/api/cloud-send/scope") return json(200, { v: 1, scope: "scope-1" });
    if (route === "/api/cloud-send?move=1&scope=scope-1") return json(200, { v: 1, items: untouched ? [] : [{ key: `bot:${ROVER.id}`, kind: "bot", id: ROVER.id, parts: {} }] });
    if (route === `/api/bot-moves/${ROVER.id}/size`) return json(200, { v: 1, ...size });
    if (route.startsWith("/api/cloud-send/chats?attachments=1")) return json(200, { attachments });
    if (route === `/api/cloud-send/memory?bot=${ROVER.id}`) return json(200, memory);
    if (route === `/api/bot-moves/${ROVER.id}` && method === "DELETE") {
      if (w.here.movedTo?.state === "moved") return json(409, { error: "moved" });
      w.here.movedTo = null;
      return json(200, { v: 1, released: true });
    }
    if (route === `/api/bot-moves/${ROVER.id}` && body.state === "place-moving") {
      if (busy-- > 0) return json(409, { error: "answering", busy: "Rover" });
      w.here.movedTo = { team: body.team, state: "moving", held: ["routine:r1", "app-event:e1"] };
      return json(200, { v: 1, movedTo: w.here.movedTo });
    }
    if (route === `/api/bot-moves/${ROVER.id}` && body.state === "place-moved") {
      if (!w.here.movedTo) return json(409, { error: "not moving", held: false });
      w.here.movedTo = { ...w.here.movedTo, state: "moved" };
      return json(200, { v: 1, movedTo: w.here.movedTo });
    }
    return json(404, { error: `no fake for ${method} ${route}` });
  }, "here");
  const there = hold((method, route, body) => {
    if (route === "/.well-known/openmausbot/environment") return json(200, { environmentId: MINI_ENV, capabilities: thereMoves && !flags.shared ? { botMove: 1, move: 1 } : {} });
    if (route === `/api/cloud-send/files?bot=${ROVER.id}`) return json(200, { files: [], space: { freeBytes: free } });
    if (route === "/api/bots?messages=0") return json(200, { bots: w.there.bot ? [{ ...w.there.bot, ...(w.there.movedTo ? { movedTo: w.there.movedTo } : {}) }] : [] });
    if (route === `/api/bot-moves/${ROVER.id}` && method === "GET") return w.there.bot ? json(200, { v: 1, movedTo: w.there.movedTo, holding: Boolean(w.there.movedTo), arrived: w.there.arrived }) : json(404, { error: "This bot is no longer here." });
    if (route === `/api/bot-moves/${ROVER.id}` && method === "DELETE") {
      if (w.there.movedTo) w.there.movedTo = { team: w.there.movedTo.team, state: "moved" };
      return json(200, { v: 1, released: true });
    }
    if (route === `/api/bot-moves/${ROVER.id}` && body.state === "place-returning") {
      if (!thereMoves) return json(404, { error: "Bots move into a team from My Cloud." });
      if (flags.shared) return json(409, { error: "Other people can sign in here.", shared: true });
      if (!w.there.bot) return json(409, { error: "This bot is no longer here." });
      if (!w.there.movedTo) return json(409, { error: "Rover is already here.", here: true });
      w.there.movedTo = { team: body.team, state: "moving", back: true };
      return json(200, { v: 1, movedTo: w.there.movedTo });
    }
    if (route === `/api/bot-moves/${ROVER.id}` && body.state === "place-arrived") {
      const forced = w.arrivedAnswers.shift();
      if (forced) return json(forced.status, forced.body);
      if (!w.there.movedTo && w.there.arrived) return json(200, { v: 1, arrived: w.there.arrived });
      if (!w.there.movedTo?.back) return json(409, { error: "This bot is not coming here.", held: false });
      w.there.arrived = { from: body.team, on: body.on, switching: w.move()?.switching === true };
      w.there.movedTo = null;
      return json(200, { v: 1, arrived: w.there.arrived });
    }
    return json(404, { error: `no fake for ${method} ${route}` });
  }, "there");
  const place = (base, ask) => {
    const build = (through) => ({
      ...base,
      read: (route, init = {}) => through((signal) => ask(init.method ?? "GET", route, init.body ? JSON.parse(init.body) : undefined, signal)),
      session: async () => ({
        call: async (method, route, body) => parsed(await through((signal) => ask(method, route, body, signal))),
        upload: async () => ({ ok: true, status: 201, body: {} }),
        close: async () => {},
      }),
      via: (gate) => build(gate),
    });
    return build((work) => work(undefined));
  };
  const laptop = place({ key: "computer", ...LAPTOP, environmentId: LAPTOP_ENV }, here);
  const mini = place({ key: KEY, ...MINI, environmentId: MINI_ENV }, there);
  w.make = () => createPlaceMove({
    from: () => laptop,
    to: (key) => (key === KEY && w.known ? mini : null),
    forgotten: () => w.forgotten,
    before: async (...asked) => w.before?.(...asked),
    journal: { read: () => structuredClone(journal), write: (value) => { w.beforeWrite?.(value); journal = structuredClone(value); } },
    sendState: (file) => { w.sendFile = file; return { read: () => null, write: () => {} }; },
    now: () => clock, lookMs: 5, ...(limits ? { limits } : {}),
    timers: { set: (work, ms) => { const timer = { work, ms }; timers.push(timer); return timer; }, clear: (timer) => { const at = timers.indexOf(timer); if (at >= 0) timers.splice(at, 1); } },
    // The send between the two places: it makes the bot there, held, through the session the move hands it.
    createSend: ({ local, cloud, handoff, store }) => ({
      async send({ final }) {
        w.sends.push(final ? "final" : "copy");
        void store;
        await handoff({ kind: "login" }).then(() => assert.fail("a secret was handed over"), () => {});
        await w.duringSend?.({ local, cloud, final });
        const session = await cloud.open({ move: true });
        if (!w.there.bot) {
          const made = await session.call("POST", "/api/bots", { id: ROVER.id, name: ROVER.name });
          w.made = made;
        }
        return { result: { failed: [] } };
      },
      async check() { w.sends.push("check"); return { ok: checks.length ? checks.shift() : true }; },
    }),
  });
  // The fake server makes an arriving bot held, as POST /api/bots `arriving` does.
  const plainThere = there;
  w.thereAsk = async (method, route, body, signal) => {
    if (method === "POST" && route === "/api/bots") {
      w.calls.push(`there POST /api/bots${body.arriving ? " arriving" : ""}`);
      if (shared) return json(409, { error: "Other people can sign in here." });
      w.there.bot = { id: body.id, name: body.name };
      w.there.movedTo = body.arriving ? { team: body.arriving.team, state: "moving", back: true, arrival: true } : null;
      return json(201, { bot: w.there.bot });
    }
    return plainThere(method, route, body, signal);
  };
  mini.via = (gate) => place({ key: KEY, ...MINI, environmentId: MINI_ENV }, w.thereAsk).via(gate);
  mini.session = place({ key: KEY, ...MINI, environmentId: MINI_ENV }, w.thereAsk).session;
  mini.read = place({ key: KEY, ...MINI, environmentId: MINI_ENV }, w.thereAsk).read;
  w.moves = w.make();
  w.view = () => w.moves.views()[0] ?? null;
  w.writesThere = () => w.calls.filter((call) => call.startsWith("there ") && !call.startsWith("there GET"));
  return w;
}

test("copy, hold, final pass, check, switch, done: each phase in its order, and the bot read live there before done", async () => {
  const w = world();
  let switchedAfterJournal = null;
  w.beforeWrite = () => {};
  await w.moves.start({ bot: ROVER, key: KEY });
  assert.equal(w.view().state, "done");
  assert.deepEqual(w.sends, ["copy", "final", "check"]);
  const order = w.calls.filter((call) => / (POST|DELETE) /.test(call) && !call.includes("/scope"));
  assert.deepEqual(order, ["there POST /api/bots arriving", `here POST /api/bot-moves/${ROVER.id} place-moving`, `there POST /api/bot-moves/${ROVER.id} place-arrived`, `here POST /api/bot-moves/${ROVER.id} place-moved`]);
  switchedAfterJournal = w.there.arrived.switching;
  assert.equal(switchedAfterJournal, true, "the switch is in the journal before it is sent");
  assert.deepEqual(w.there.arrived.on, ["routine:r1"], "what was on here is switched on there; an app event is not carried");
  assert.deepEqual(w.there.arrived.from, LAPTOP);
  assert.equal(w.there.movedTo, null, "live there");
  assert.deepEqual(w.here.movedTo, { team: MINI, state: "moved", held: ["routine:r1", "app-event:e1"] }, "a line here; nothing deleted");
  assert.equal(w.calls.some((call) => call.includes("here DELETE")), false);
  assert.equal(w.sendFile, pairFile(LAPTOP_ENV, MINI_ENV), "the send's state is named by both identities");
  const after = w.calls.lastIndexOf(`here POST /api/bot-moves/${ROVER.id} place-moved`);
  assert.ok(w.calls.slice(after).includes(`there GET /api/bot-moves/${ROVER.id}`), "read there after the switch");
  assert.deepEqual(w.moves.moving(), []);
});

test("both places are asked whether they move one bot before the first hold, and again just before the switch", async () => {
  const w = world();
  await w.moves.start({ bot: ROVER, key: KEY });
  const described = w.calls.map((call, at) => (call.endsWith("/.well-known/openmausbot/environment") ? at : -1)).filter((at) => at >= 0);
  const held = w.calls.indexOf(`here POST /api/bot-moves/${ROVER.id} place-moving`), arrived = w.calls.indexOf(`there POST /api/bot-moves/${ROVER.id} place-arrived`);
  assert.ok(described.filter((at) => at < held).length >= 2);
  assert.ok(described.filter((at) => at > held && at < arrived).length >= 2);
});

test("the copy there is made held from its first write", async () => {
  const w = world();
  w.duringSend = () => { assert.equal(w.there.bot, null); };
  let seen = null;
  w.beforeWrite = (value) => { const move = value.moves[0]; if (move?.phase === "freeze" && !seen) seen = structuredClone(w.there.movedTo); };
  await w.moves.start({ bot: ROVER, key: KEY });
  assert.deepEqual(seen, { team: LAPTOP, state: "moving", back: true, arrival: true });
});

for (const [name, options, code] of [
  ["its files, chat attachments and memory together are over 5 GB", { size: { bytes: 4 * 1024 ** 3, files: 3, cap: 200_000, overCap: false }, attachments: [{ name: "a.png", size: 1024 ** 3 }], memory: { files: [{ path: "MEMORY.md", text: "x".repeat(64) }] } }, "tooBig"],
  ["it has more than 50,000 files", { size: { bytes: 10, files: 50_001, cap: 200_000, overCap: false } }, "tooManyFiles"],
  ["it has more files than a listing holds", { size: { bytes: 10, files: 200_001, cap: 200_000, overCap: true } }, "overCap"],
  ["the destination has no room", { size: { bytes: 1024 ** 3, files: 3, cap: 200_000, overCap: false }, free: 1024 ** 3 }, "noRoom"],
]) {
  test(`refused before anything is copied or held: ${name}`, async () => {
    const w = world(options);
    await w.moves.start({ bot: ROVER, key: KEY });
    assert.equal(w.view().state, "refused");
    assert.equal(w.view().code, code);
    assert.match(w.view().error, /Rover|Mac mini/u);
    assert.deepEqual(w.sends, []);
    assert.deepEqual(w.writesThere(), []);
    assert.equal(w.here.movedTo, null);
    assert.equal(w.timers.length, 0, "it does not try again by itself");
  });
}
test("the limits are 5 GB and 50,000 files, and each refusal says the number", async () => {
  assert.deepEqual(PLACE_MOVE_LIMITS, { bytes: 5 * 1024 ** 3, files: 50_000 });
  const big = world({ size: { bytes: 12 * 1024 ** 3, files: 3, cap: 200_000, overCap: false } });
  await big.moves.start({ bot: ROVER, key: KEY });
  assert.match(big.view().error, /Rover has 12 GB to carry \(files, chat attachments and memory\)\. A move carries up to 5 GB\./u);
  const many = world({ size: { bytes: 1, files: 200_001, cap: 200_000, overCap: true } });
  await many.moves.start({ bot: ROVER, key: KEY });
  assert.match(many.view().error, /more than 200,000 files\. A move carries up to 50,000\./u);
  const full = world({ size: { bytes: 4 * 1024 ** 3, files: 3, cap: 200_000, overCap: false }, free: 2 * 1024 ** 3 });
  await full.moves.start({ bot: ROVER, key: KEY });
  assert.match(full.view().error, /Mac mini has 2 GB free and Rover needs 4\.3 GB\./u);
});

for (const [name, bot, code] of [["the Chief of Staff", { ...ROVER, chiefOfStaff: true }, "chief"], ["the default MausBot", { ...ROVER, defaultBot: true }, "default"]]) {
  test(`${name} does not move alone`, async () => {
    const w = world({ bot });
    await w.moves.start({ bot: ROVER, key: KEY });
    assert.equal(w.view().state, "refused");
    assert.equal(w.view().code, code);
    assert.deepEqual(w.sends, []);
    assert.deepEqual(w.writesThere(), []);
    assert.equal(w.here.movedTo, null);
  });
}

test("a server that does not say it moves one bot: older, or with other people on it", async () => {
  const old = world({ thereMoves: 0 });
  await old.moves.start({ bot: ROVER, key: KEY });
  assert.equal(old.view().code, "update");
  assert.equal(old.view().error, "Update Mac mini to move bots here.");
  const shared = world({ shared: true });
  await shared.moves.start({ bot: ROVER, key: KEY });
  assert.equal(shared.view().code, "shared");
  assert.equal(shared.view().error, "Mac mini has other people on it, so bots don't move there.");
  for (const w of [old, shared]) { assert.deepEqual(w.sends, []); assert.equal(w.here.movedTo, null); assert.equal(w.there.bot, null); }
  const mine = world({ hereMoves: 0 });
  await mine.moves.start({ bot: ROVER, key: KEY });
  assert.equal(mine.view().code, "sharedHere");
});

test("a bot nobody used yet has nothing to move: said before anything is held or copied, and not tried again", async () => {
  const w = world({ untouched: true });
  await w.moves.start({ bot: ROVER, key: KEY });
  assert.deepEqual([w.view().state, w.view().error], ["refused", "These bots have nothing to move yet."]);
  for (let i = 0; i < 3; i++) await w.tick();
  assert.deepEqual([w.view().state, w.sends, w.here.movedTo, w.there.bot], ["refused", [], null, null]);
});

test("a bot that is answering is waited for, and the move can be cancelled meanwhile", async () => {
  const w = world({ busy: 2 });
  await w.moves.start({ bot: ROVER, key: KEY });
  assert.equal(w.view().step, "freeze");
  assert.equal(w.timers[0].ms, BUSY_POLL_MS);
  assert.equal(w.here.movedTo, null);
  for (let tries = 0; tries < 5 && w.view().state !== "done"; tries++) await w.tick();
  assert.equal(w.view().state, "done");
  assert.equal(w.calls.filter((call) => call.endsWith("place-moving")).length, 3, "asked again until it was done answering");
  const other = world({ busy: 5 });
  await other.moves.start({ bot: ROVER, key: KEY });
  assert.equal(other.moves.cancel(ROVER.id), true);
  await other.moves.kick();
  assert.equal(other.view(), null);
  assert.equal(other.here.movedTo, null);
});

test("cancel aborts the request under way, lets go of both holds and ends the move; the bot is live here as it was", async () => {
  const w = world();
  w.duringSend = async ({ cloud, final }) => { if (final) { w.hang = { where: "there", route: "/api/cloud-send" }; await cloud.read("/api/cloud-send"); } };
  const run = w.moves.start({ bot: ROVER, key: KEY });
  while (!w.hang) await flush();
  await flush();
  assert.equal(w.here.movedTo?.state, "moving", "held here for the final pass");
  assert.equal(w.view().cancel, true);
  assert.equal(w.moves.cancel(ROVER.id), true);
  assert.equal(w.move().cancelled, true, "the decision is in the journal before anything acts on it");
  await run;
  await w.moves.kick();
  assert.equal(w.signals.at(-1)?.aborted ?? w.signals.some((signal) => signal.aborted), true, "the fetch under way was aborted");
  assert.equal(w.view(), null);
  assert.equal(w.journal.moves.length, 0);
  assert.equal(w.here.movedTo, null, "its hold here is let go of");
  assert.deepEqual(w.there.movedTo, { team: LAPTOP, state: "moved" }, "its copy there is let go of too: a hidden line, never live");
  assert.equal(w.there.arrived, null);
  assert.equal(w.timers.length, 0, "no retry is left behind");
});

test("a move that stopped lets go of nothing here once it is closed: another move may hold the bot by then", async () => {
  const w = world({ free: 0 });
  await w.moves.start({ bot: ROVER, key: KEY });
  assert.deepEqual([w.view().state, w.moves.going(ROVER.id), w.moves.moving()], ["refused", null, [ROVER.id]]);
  const theirs = { team: { id: "my-cloud", name: "My Cloud" }, state: "moving" };
  w.here.movedTo = theirs;
  assert.equal(w.moves.cancel(ROVER.id), true);
  await w.moves.kick();
  assert.deepEqual([w.view(), w.here.movedTo], [null, theirs]);
});

test("a cancel written to the journal by anything is read by the running try at its next request", async () => {
  const w = world();
  w.duringSend = async ({ local }) => {
    // Not through cancel(): the decision as storage holds it.
    w.journal = { ...w.journal, moves: w.journal.moves.map((move) => ({ ...move, cancelled: true })) };
    await assert.rejects(() => local("/api/bots?messages=0"), { code: "cancelled" });
  };
  await w.moves.start({ bot: ROVER, key: KEY });
  assert.equal(w.view(), null);
  assert.equal(w.here.movedTo, null);
  assert.equal(w.there.bot, null, "nothing was made there after the cancel");
});

test("the send's waits end at once on a cancel, and never as a network error it would ask again", async () => {
  let cancelled = false;
  const gate = createGate({ cancelled: () => cancelled, lookMs: 5 });
  const waiting = gate.sleep(60_000);
  cancelled = true;
  await assert.rejects(waiting, (error) => error.code === "cancelled" && error.name === "Error" && error.cause === undefined);
  await assert.rejects(() => gate.through(async () => "sent"), { code: "cancelled" });
});

test("at the switch there is no cancel", async () => {
  const w = world();
  let answer = null;
  w.beforeWrite = (value) => { if (value.moves[0]?.switching && answer === null) queueMicrotask(() => { answer = w.moves.cancel(ROVER.id); }); };
  await w.moves.start({ bot: ROVER, key: KEY });
  assert.equal(answer, false);
  assert.equal(w.view().state, "done");
  assert.equal(w.view().cancel, false);
  assert.equal(w.calls.some((call) => call.includes("DELETE")), false);
});

test("a cancel that lands as the check ends wins over the switch: nothing switches", async () => {
  const w = world();
  w.beforeWrite = (value) => { const move = value.moves[0]; if (move?.phase === "switch" && !move.switching && !move.cancelled) queueMicrotask(() => w.moves.cancel(ROVER.id)); };
  await w.moves.start({ bot: ROVER, key: KEY });
  await w.moves.kick();
  assert.equal(w.view(), null);
  assert.equal(w.calls.some((call) => call.includes("place-arrived")), false);
  assert.equal(w.here.movedTo, null);
});

test("killed after the switch was written down: it goes forward from the journal and never lets go here", async () => {
  const w = world();
  w.beforeWrite = (value) => { if (value.moves[0]?.teamDone) throw new Error("killed"); };
  await w.moves.start({ bot: ROVER, key: KEY });
  assert.equal(w.move().switching, true);
  assert.equal(w.there.movedTo, null, "it arrived there");
  assert.equal(w.moves.cancel(ROVER.id), false);
  w.moves.close();
  w.beforeWrite = null;
  w.moves = w.make();
  w.advance(10 * 60_000);
  await w.moves.kick();
  assert.equal(w.view().state, "done");
  assert.equal(w.calls.filter((call) => call.includes("place-arrived")).length, 2, "asked again, the same answer");
  assert.equal(w.calls.some((call) => call.includes("here DELETE")), false);
  assert.equal(w.here.movedTo.state, "moved");
});

test("the copy there no longer held at the switch: nothing switched, the bot goes on here and the move copies again", async () => {
  const w = world();
  w.arrivedAnswers.push({ status: 409, body: { error: "This bot is not coming here.", held: false } });
  let released = false;
  w.beforeWrite = (value) => { if (value.moves[0]?.phase === "copy" && value.moves[0]?.failing) released = w.here.movedTo === null; };
  // Its copy there was let go of meanwhile: a line, not held.
  const start = w.moves.start({ bot: ROVER, key: KEY });
  await start;
  assert.equal(w.view().state, "failed");
  assert.equal(released, true);
  assert.equal(w.move().switching, undefined);
  assert.equal(w.move().phase, "copy");
  assert.equal(w.view().detail, "This bot is not coming here.");
  assert.match(w.view().error, /It's still here and working\. It tries again by itself\./u);
  w.advance(10 * 60_000);
  await w.tick();
  assert.equal(w.view().state, "done");
});

test("after a restart the move waits for the place to be proved again, and lets go of nothing meanwhile", async () => {
  const w = world();
  w.beforeWrite = (value) => { if (value.moves[0]?.phase === "check") throw new Error("killed"); };
  await w.moves.start({ bot: ROVER, key: KEY });
  assert.equal(w.here.movedTo?.state, "moving");
  w.moves.close();
  w.beforeWrite = null;
  w.known = false;
  w.timers.length = 0;
  w.moves = w.make();
  await w.moves.kick();
  assert.equal(w.view().state, "waiting");
  assert.equal(w.timers[0].ms, PLACE_WAIT_MS);
  assert.equal(w.here.movedTo?.state, "moving", "still held: not let go of");
  w.known = true;
  await w.tick();
  assert.equal(w.view().state, "done");
});

test("moving again after a cancel holds the copy left there again instead of making another", async () => {
  const w = world();
  w.duringSend = async ({ final }) => { if (final) { w.moves.cancel(ROVER.id); } };
  await w.moves.start({ bot: ROVER, key: KEY });
  await w.moves.kick();
  assert.equal(w.view(), null);
  w.duringSend = null;
  await w.moves.start({ bot: ROVER, key: KEY });
  assert.equal(w.view().state, "done");
  assert.equal(w.calls.filter((call) => call === "there POST /api/bots arriving").length, 1);
  assert.ok(w.calls.includes(`there POST /api/bot-moves/${ROVER.id} place-returning`));
});

test("a bot live there with this id is the person's own and is never taken over", async () => {
  const w = world();
  w.there.bot = { ...ROVER };
  await w.moves.start({ bot: ROVER, key: KEY });
  assert.equal(w.view().code, "alreadyThere");
  assert.deepEqual(w.writesThere(), []);
  assert.equal(w.here.movedTo, null);
});

test("what a stopped move left there comes first: no answer is tried again and copies nothing, and one that isn't its to write over ends it with the way out", async () => {
  const w = world(), asked = [];
  w.before = async (key, botId) => { asked.push([key, botId]); throw Object.assign(new Error("Mac mini can't be reached."), { code: "unreachable", place: "Mac mini" }); };
  await w.moves.start({ bot: ROVER, key: KEY });
  assert.deepEqual(asked, [[KEY, ROVER.id]]);
  assert.deepEqual([w.view().state, w.view().error], ["failed", "Mac mini can't be reached. The move goes on when it's back."]);
  assert.deepEqual([w.writesThere(), w.sends, w.here.movedTo], [[], [], null]);
  w.before = async () => "taken";
  await w.moves.retry();
  assert.deepEqual([w.view().state, w.view().error], ["refused", "Mac mini already has its own copy of Rover, so nothing was moved. Remove the copy on Mac mini, then try again."]);
  assert.deepEqual([w.writesThere(), w.sends, w.here.movedTo], [[], [], null]);
  w.before = null;
  await w.moves.retry();
  assert.equal(w.view().state, "done");
});

test("only the bot is written there: every other write is refused before it is sent", async () => {
  const id = ROVER.id;
  const ok = [["POST", "/api/bots", { id }], ["PATCH", `/api/bots/${id}`, { soul: "x" }], ["POST", `/api/bots/${id}/skill-template`, {}], ["DELETE", `/api/bots/${id}/skills/notes`, undefined],
    ["PUT", "/api/cloud-send/kind", { key: `bot:${id}` }], ["PUT", "/api/cloud-send/kind", { key: "routine:r1" }], ["PUT", "/api/cloud-send/kind", { key: "webhook:w1" }],
    ["PUT", "/api/cloud-send/kind", { key: `app-watch:${id}` }],
    ["POST", "/api/cloud-send/memory", { bot: id, files: [] }], ["POST", "/api/cloud-send/memory", { about: { learned: [], removed: [] }, teams: [] }],
    ["POST", `/api/cloud-send/files?path=workspaces/${id}/a.txt&size=1`, null], ["POST", "/api/cloud-send/chats", {}], ["POST", "/api/cloud-send/chats/attachment/abc.png", null], ["GET", "/api/logins", undefined]];
  for (const [method, route, body] of ok) assert.equal(botOnlyRefusal(id, method, route, body), null, `${method} ${route}`);
  const never = [["POST", "/api/logins", { site: "x" }], ["POST", "/api/vault/secrets", {}], ["POST", "/api/logins/1password", { token: "t" }], ["PUT", "/api/logins/1password/items", {}],
    ["PATCH", "/api/config", { openai: { apiKey: "k" } }], ["PUT", "/api/cloud-connections/held-keys", {}], ["POST", "/api/cloud-connections/connected-apps", {}], ["PUT", "/api/cloud-connections/email", {}],
    ["POST", "/api/mcp/servers", {}], ["PUT", "/api/mcp/servers/x", {}], ["POST", "/api/cloud-send/arrived", {}], ["POST", "/api/cloud-send/verify-secrets", {}],
    ["POST", "/api/bots", { id: "another" }], ["PATCH", "/api/bots/another", {}], ["PUT", "/api/cloud-send/kind", { key: "app-event:e1" }], ["PUT", "/api/cloud-send/kind", { key: "call:c1" }], ["PUT", "/api/cloud-send/kind", { key: "app-watch:another" }],
    ["POST", "/api/cloud-send/memory", { bot: "another" }], ["POST", "/api/cloud-send/memory", { about: { learned: ["likes tea"], removed: [] }, teams: [] }],
    ["POST", "/api/cloud-send/files?path=workspaces/another/a.txt", null], ["DELETE", `/api/bots/${id}`, undefined]];
  for (const [method, route, body] of never) assert.ok(botOnlyRefusal(id, method, route, body), `${method} ${route}`);
  const sent = [];
  const session = botOnlySession({ call: async (...args) => { sent.push(args); return { ok: true, status: 200, body: {} }; }, upload: async (...args) => { sent.push(args); return { ok: true, status: 201, body: {} }; } }, { botId: id, from: LAPTOP });
  await session.call("POST", "/api/bots", { id, name: "Rover" });
  assert.deepEqual(sent[0][2], { id, name: "Rover", arriving: { team: LAPTOP } });
  assert.throws(() => session.call("POST", "/api/logins", { site: "x", password: "p" }), { code: "bot_only" });
  assert.throws(() => session.upload("/api/cloud-send/files?path=workspaces/another/a.txt", new Uint8Array(1), "application/octet-stream"), { code: "bot_only" });
  assert.equal(sent.length, 1, "nothing refused was sent");
});

test("the source is read as the bot alone: nothing of the person's is listed, and nothing is changed there", async () => {
  const asked = [];
  const read = botOnlyRead({ read: async (route) => {
    asked.push(route);
    if (route.startsWith("/api/cloud-connections")) return json(200, { computer: { environmentId: LAPTOP_ENV, label: "Work laptop" }, connections: [{ id: "key:openai", kind: "key", label: "OpenAI" }], engines: ["codex"], commands: ["npx"] });
    if (route.startsWith("/api/cloud-send/manifest")) return json(200, { items: [{ kind: "bot", key: "bot:rover-1" }, { kind: "secret", key: "secret:s1" }], learned: ["likes tea"], forgotten: ["x"], teams: [{ section: "Sales" }], connections: ["key:openai"],
      automations: [{ key: "routine:r1", on: true }, { key: "app-event:e1", on: true }], conversations: [{ threadId: "t1" }] });
    return json(200, { v: 1, items: [{ kind: "bot", key: "bot:rover-1" }, { kind: "skill", key: "skill:a" }, { kind: "routine", key: "routine:r1" }, { kind: "webhook", key: "webhook:w1" }, { kind: "library-skill", key: "library-skill:x" },
      { kind: "login", key: "login:shop" }, { kind: "secret", key: "secret:s1" }, { kind: "1password", key: "1password" }, { kind: "setting", key: "setting:profile" }, { kind: "app-event", key: "app-event:e1" }, { kind: "call", key: "call:c1" }, { kind: "app-watch", key: "app-watch:rover-1" }] });
  } });
  const summary = await (await read("/api/cloud-send?move=1&scope=s")).json();
  assert.deepEqual(summary.items.map((item) => item.kind), ["bot", "skill", "routine", "webhook", "library-skill", "app-watch"]);
  const connections = await (await read("/api/cloud-connections")).json();
  assert.deepEqual(connections, { computer: { environmentId: LAPTOP_ENV, label: "Work laptop" }, connections: [], engines: [], commands: [] });
  const manifest = await (await read("/api/cloud-send/manifest?scope=s")).json();
  assert.deepEqual([manifest.items.length, manifest.learned, manifest.forgotten, manifest.teams, manifest.connections, manifest.automations], [1, [], [], [], [], [{ key: "routine:r1", on: true }]]);
  assert.deepEqual(manifest.conversations, [{ threadId: "t1" }]);
  assert.deepEqual(await (await read("/api/cloud-send/memory")).json(), { v: 1, about: { learned: [], removed: [] }, teams: [] });
  assert.deepEqual(await (await read("/api/connectors/connected")).json(), { services: {} });
  assert.equal(asked.includes("/api/cloud-send/memory"), false, "what bots learned about the person is never read");
  assert.equal(asked.includes("/api/connectors/connected"), false);
  await assert.rejects(() => read("/api/cloud-send/kind?key=app-event%3Ae1", { method: "DELETE" }), { code: "bot_only" });
});

test("one bot moves to one place at a time, and a place this app can't name takes none", async () => {
  const w = world({ busy: 50 });
  await w.moves.start({ bot: ROVER, key: KEY });
  assert.throws(() => w.moves.start({ bot: ROVER, key: "sffffffff" }), /can't be reached/u);
  assert.deepEqual(w.moves.moving(), [ROVER.id]);
  assert.equal(pairFile(LAPTOP_ENV, MINI_ENV), `place-move-${LAPTOP_ENV}-${MINI_ENV}.json`);
});

test("someone else can sign in there by the time of the switch: nothing switches, the bot goes on here, and the move says why", async () => {
  const w = world();
  w.beforeWrite = (value) => { if (value.moves[0]?.phase === "switch") w.flags.shared = true; };
  await w.moves.start({ bot: ROVER, key: KEY });
  assert.equal(w.calls.some((call) => call.includes("place-arrived")), false);
  assert.equal(w.move().switching, undefined);
  assert.equal(w.here.movedTo, null, "let go of here");
  assert.equal(w.there.arrived, null);
  w.beforeWrite = null;
  w.advance(10 * 60_000);
  await w.tick();
  assert.equal(w.view().state, "refused");
  assert.equal(w.view().code, "shared");
});

test("at its switch with the place out of reach the line says so, with no Cancel", async () => {
  const w = world();
  w.arrivedAnswers.push({ status: 502, body: { error: "bad gateway" } });
  await w.moves.start({ bot: ROVER, key: KEY });
  assert.deepEqual([w.view().state, w.view().cancel, w.view().error], ["finishing", false, "Mac mini can't be reached. The move goes on when it's back."]);
  assert.equal(w.moves.cancel(ROVER.id), false);
  w.advance(10 * 60_000);
  await w.tick();
  assert.deepEqual([w.view().state, w.view().error], ["done", undefined]);
});

/** A bot that lives on the Mac mini coming back to this computer: the Mac mini holds it with a hold that lapses (`far`,
 * each new hold a new `at`), this computer keeps its line (`line`). `lapse()` lets the Mac mini's hold run out. */
function backWorld() {
  let journal = null, at = 0;
  const w = { calls: [], far: { held: null, bot: { ...ROVER } }, line: { team: MINI, state: "moved" }, sends: [], duringCheck: null };
  w.lapse = () => { w.far.held = null; };
  const log = (where, method, route, body) => w.calls.push(`${where} ${method} ${route}${body?.state ? ` ${body.state}` : ""}${body?.lapse ? " lapse" : ""}`);
  const far = (method, route, body) => {
    route = naming(method, route, w.far.held);
    log("far", method, route, body);
    const bots = route === `/api/bot-moves/${ROVER.id}`;
    if (route === "/.well-known/openmausbot/environment") return json(200, { environmentId: MINI_ENV, capabilities: { botMove: 1 } });
    if (route === "/api/bots?messages=0") return json(200, { bots: [{ ...w.far.bot, ...(w.far.held ? { movedTo: { team: w.far.held.team, state: w.far.held.state } } : {}) }] });
    if (route === "/api/cloud-send/scope") return json(200, { v: 1, scope: "scope-1" });
    if (route === "/api/cloud-send?move=1&scope=scope-1") return json(200, { v: 1, items: [{ key: `bot:${ROVER.id}`, kind: "bot", id: ROVER.id, parts: {} }] });
    if (route === `/api/bot-moves/${ROVER.id}/size`) return json(200, { v: 1, bytes: 100, files: 3, cap: 200_000, overCap: false });
    if (route.startsWith("/api/cloud-send/chats?attachments=1")) return json(200, { attachments: [] });
    if (route === `/api/cloud-send/memory?bot=${ROVER.id}`) return json(200, { files: [], journal: [] });
    if (bots && method === "DELETE") { w.far.held = null; return json(200, { v: 1, released: true }); }
    if (bots && body?.state === "place-moving") {
      if (!w.far.held) w.far.held = { team: body.team, state: "moving", at: ++at, held: ["routine:r1", "webhook:h1"] };
      return json(200, { v: 1, movedTo: w.far.held });
    }
    if (bots && body?.state === "place-moved") {
      if (!w.far.held) return json(409, { error: "This bot is not moving to that team.", held: false });
      w.far.held = { ...w.far.held, state: "moved" };
      return json(200, { v: 1, movedTo: w.far.held });
    }
    return json(404, { error: `no fake for ${method} ${route}` });
  };
  const here = (method, route, body) => {
    route = naming(method, route, w.line);
    log("here", method, route, body);
    const bots = route === `/api/bot-moves/${ROVER.id}`;
    if (route === "/.well-known/openmausbot/environment") return json(200, { environmentId: LAPTOP_ENV, capabilities: { botMove: 1 } });
    if (route === `/api/cloud-send/files?bot=${ROVER.id}`) return json(200, { files: [], space: { freeBytes: 10 * 1024 ** 3 } });
    if (route === "/api/bots?messages=0") return json(200, { bots: [{ ...ROVER, ...(w.line ? { movedTo: w.line, hidden: true } : {}) }] });
    if (bots && method === "GET") return json(200, { v: 1, movedTo: w.line, holding: Boolean(w.line && w.line.state === "moving") });
    if (bots && method === "DELETE") { if (w.line?.back) w.line = { team: w.line.team, state: "moved" }; return json(200, { v: 1, released: true }); }
    if (bots && body?.state === "place-returning") { w.line = { team: body.team, state: "moving", back: true }; return json(200, { v: 1, movedTo: w.line }); }
    if (bots && body?.state === "place-arrived") {
      if (!w.line?.back) return json(409, { error: "This bot is not coming here.", held: false });
      w.line = null;
      w.arrivedOn = body.on;
      return json(200, { v: 1, arrived: { offHere: { webhooks: [{ id: "h1", name: "Orders" }], appEvents: [], mcpServers: ["dodo"] } } });
    }
    return json(404, { error: `no fake for ${method} ${route}` });
  };
  const place = (base, ask) => {
    const build = (through) => {
      const request = (route, init = {}) => through((signal) => ask(init.method ?? "GET", route, init.body ? JSON.parse(init.body) : undefined, signal));
      return {
        ...base,
        read: request,
        session: async () => ({ call: async (method, route, body) => parsed(await through((signal) => ask(method, route, body, signal))), fetch: request,
          upload: async () => ({ ok: true, status: 201, body: {} }), close: async () => {} }),
        via: (gate) => build(gate),
      };
    };
    return build((work) => work(undefined));
  };
  const laptop = place({ key: "computer", ...LAPTOP, environmentId: LAPTOP_ENV }, here);
  const mini = place({ key: KEY, ...MINI, environmentId: MINI_ENV }, far);
  w.moves = createPlaceMove({
    from: () => laptop,
    to: (key) => (key === KEY ? mini : null),
    journal: { read: () => structuredClone(journal), write: (value) => { journal = structuredClone(value); } },
    sendState: () => ({ read: () => null, write: () => {} }),
    lookMs: 5, renewMs: 5,
    timers: { set: () => ({}), clear: () => {} },
    createSend: () => ({
      async send({ final }) { w.sends.push(final ? "final" : "copy"); return { result: { failed: [] } }; },
      async check() { w.sends.push("check"); await w.duringCheck?.(); return { ok: true }; },
    }),
  });
  w.view = () => w.moves.views()[0] ?? null;
  w.move = () => journal?.moves.find((entry) => entry.bot.id === ROVER.id) ?? null;
  return w;
}

test("coming back: this computer's line is held first, the place it leaves holds it with a lapsing hold and switches first, then it is made live here", async () => {
  const w = backWorld();
  await w.moves.start({ bot: ROVER, key: "computer", from: KEY });
  assert.equal(w.view().state, "done", JSON.stringify(w.view()));
  assert.deepEqual(w.view().from, { key: KEY, name: "Mac mini" });
  // The hold asked for again is said once.
  const order = w.calls.filter((call) => / (POST|DELETE) \/api\/bot-moves/.test(call)).filter((call, at, all) => call !== all[at - 1]);
  assert.deepEqual(order, [`here POST /api/bot-moves/${ROVER.id} place-returning`, `far POST /api/bot-moves/${ROVER.id} place-moving lapse`, `far POST /api/bot-moves/${ROVER.id} place-moved`,
    `here POST /api/bot-moves/${ROVER.id} place-arrived`]);
  assert.equal(w.calls.some((call) => call.endsWith(" place-moving")), false, "every hold of the place it leaves asks to lapse");
  assert.deepEqual(w.arrivedOn, ["routine:r1", "webhook:h1"], "what was on there is said here; the server keeps a webhook off itself");
  assert.deepEqual(w.view().offHere, { webhooks: ["Orders"], tools: ["dodo"] });
  assert.equal(w.line, null, "live here");
  assert.equal(w.far.held.state, "moved", "the line of where it lives there");
});

test("coming back: the lapsing hold is asked for again while a step runs, and the move goes on while it is the same hold", async () => {
  const w = backWorld();
  w.duringCheck = () => new Promise((resolve) => setTimeout(resolve, 40));
  await w.moves.start({ bot: ROVER, key: "computer", from: KEY });
  assert.equal(w.view().state, "done");
  assert.ok(w.calls.filter((call) => call.endsWith("place-moving lapse")).length >= 4, w.calls.join("\n"));
});

test("coming back: a hold that lapsed meanwhile switches nothing; both holds are let go of and the move starts again from the copy", async () => {
  const w = backWorld();
  w.duringCheck = () => { w.lapse(); return new Promise((resolve) => setTimeout(resolve, 20)); };
  await w.moves.start({ bot: ROVER, key: "computer", from: KEY });
  assert.equal(w.view().state, "failed", JSON.stringify(w.view()));
  assert.equal(w.move().phase, "copy");
  assert.equal(w.calls.some((call) => call.endsWith("place-moved") || call.endsWith("place-arrived")), false, "nothing switched");
  assert.equal(w.far.held, null, "it goes on working where it is");
  assert.deepEqual(w.line, { team: MINI, state: "moved" }, "this computer's line is a line again");
});

test("coming back, cancelled before the switch: the place it is in lets it go on and this computer's line is a line again", async () => {
  const w = backWorld();
  w.duringCheck = () => { w.moves.cancel(ROVER.id); return new Promise((resolve) => setTimeout(resolve, 20)); };
  await w.moves.start({ bot: ROVER, key: "computer", from: KEY });
  await w.moves.kick();
  assert.equal(w.view(), null);
  assert.equal(w.far.held, null);
  assert.deepEqual(w.line, { team: MINI, state: "moved" });
  assert.equal(w.calls.some((call) => call.endsWith("place-moved") || call.endsWith("place-arrived")), false);
});

test("coming back, every sentence says this computer, whatever name other places know it by", async () => {
  const w = backWorld();
  let refused = null;
  w.duringCheck = async () => {
    try { await w.moves.start({ bot: ROVER, key: KEY }); } catch (error) { refused = error.message; }
    w.lapse();
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  await w.moves.start({ bot: ROVER, key: "computer", from: KEY });
  assert.equal(refused, "Rover is already moving to this computer.");
  assert.equal(w.view().state, "failed", JSON.stringify(w.view()));
  assert.match(w.view().error, /^Rover couldn't move to this computer yet\. It's still working on Mac mini\./u);
  assert.doesNotMatch(w.view().error, new RegExp(LAPTOP.name, "u"));
});

const STUDIO_ENV = "33333333-3333-4333-8333-333333333333", CLOUD_ENV = "44444444-4444-4444-8444-444444444444";
const STUDIO_KEY = "s1122aabb", STUDIO = { id: `place-${STUDIO_KEY}`, name: "Studio" }, CLOUD = { id: "my-cloud", name: "My Cloud" };

/** Three places of one person's: this computer, which keeps a line for the bot naming where it lives, the server the bot
 * lives on (Mac mini) and the place it goes to (another server, or My Cloud), each answering as a server does. The send
 * between the two others makes the bot there, held. `cloud`: the place it goes to is My Cloud. */
function relayWorld({ cloud = false, cloudMoves = true, hereMoves = true, staleThere = null, farLine = null, hereLive = false } = {}) {
  let journal = null, at = 0;
  const to = cloud ? { key: "cloud", ...CLOUD, env: CLOUD_ENV } : { key: STUDIO_KEY, ...STUDIO, env: STUDIO_ENV };
  const w = { calls: [], far: { held: farLine, bot: { ...ROVER } }, dest: { bot: staleThere ? { ...ROVER } : null, movedTo: staleThere ? { team: staleThere, state: "moved" } : null, arrived: null },
    line: { team: MINI, state: "moved" }, sends: [], removed: [], during: null, reachable: { [KEY]: true, [to.key]: true }, down: new Set(), to };
  w.lapse = () => { w.far.held = null; };
  const log = (where, method, route, body) => w.calls.push(`${where} ${method} ${route}${body?.state ? ` ${body.state}` : ""}${body?.lapse ? " lapse" : ""}`);
  const bots = (route) => route === `/api/bot-moves/${ROVER.id}`;
  const far = (method, route, body) => {
    route = naming(method, route, w.far.held);
    log("far", method, route, body);
    if (route === "/.well-known/openmausbot/environment") return json(200, { environmentId: MINI_ENV, capabilities: { botMove: 1 } });
    if (route === "/api/bots?messages=0") return json(200, { bots: [{ ...w.far.bot, ...(w.far.held ? { movedTo: { team: w.far.held.team, state: w.far.held.state } } : {}) }] });
    if (route === "/api/cloud-send/scope") return json(200, { v: 1, scope: "scope-1" });
    if (route === "/api/cloud-send?move=1&scope=scope-1") return json(200, { v: 1, items: [{ key: `bot:${ROVER.id}`, kind: "bot", id: ROVER.id, parts: {} }] });
    if (route === `/api/bot-moves/${ROVER.id}/size`) return json(200, { v: 1, bytes: 100, files: 3, cap: 200_000, overCap: false });
    if (route.startsWith("/api/cloud-send/chats?attachments=1")) return json(200, { attachments: [] });
    if (route === `/api/cloud-send/memory?bot=${ROVER.id}`) return json(200, { files: [], journal: [] });
    if (bots(route) && method === "DELETE") { w.far.held = null; return json(200, { v: 1, released: true }); }
    if (bots(route) && body?.state === "place-moving") {
      if (!w.far.held) w.far.held = { team: body.team, state: "moving", at: ++at, held: ["routine:r1", "webhook:h1"] };
      return json(200, { v: 1, movedTo: w.far.held });
    }
    if (bots(route) && body?.state === "place-moved") {
      if (!w.far.held) return json(409, { error: "This bot is not moving to that team.", held: false });
      w.far.held = { ...w.far.held, state: "moved" };
      return json(200, { v: 1, movedTo: w.far.held });
    }
    return json(404, { error: `no fake for ${method} ${route}` });
  };
  const dest = (method, route, body) => {
    route = naming(method, route, w.dest.movedTo);
    log("dest", method, route, body);
    if (w.down.has("dest")) throw new TypeError("fetch failed");
    if (route === "/.well-known/openmausbot/environment") return json(200, { environmentId: to.env, capabilities: cloud ? { moveBack: 1, ...(cloudMoves ? { botMove: 1 } : {}) } : { botMove: 1 } });
    if (route === `/api/cloud-send/files?bot=${ROVER.id}`) return json(200, { files: [], space: { freeBytes: 10 * 1024 ** 3 } });
    if (route === "/api/bots?messages=0") return json(200, { bots: w.dest.bot ? [{ ...w.dest.bot, ...(w.dest.movedTo ? { movedTo: w.dest.movedTo, hidden: true } : {}) }] : [] });
    if (method === "POST" && route === "/api/bots") {
      w.dest.bot = { id: body.id, name: body.name };
      w.dest.movedTo = { team: body.arriving.team, state: "moving", back: true, arrival: true };
      return json(201, { bot: w.dest.bot });
    }
    if (bots(route) && method === "GET") return w.dest.bot ? json(200, { v: 1, movedTo: w.dest.movedTo, holding: Boolean(w.dest.movedTo), arrived: w.dest.arrived }) : json(404, { error: "This bot is no longer here." });
    if (bots(route) && method === "DELETE") { if (w.dest.movedTo?.back) w.dest.movedTo = { team: w.dest.movedTo.team, state: "moved" }; return json(200, { v: 1, released: true }); }
    if (bots(route) && body?.state === "repoint") {
      if (w.dest.movedTo?.state !== "moved" || w.dest.movedTo.team.id !== body.from) return json(409, { error: "not that line" });
      w.dest.movedTo = { ...w.dest.movedTo, team: body.team };
      return json(200, { v: 1, movedTo: w.dest.movedTo });
    }
    if (bots(route) && body?.state === "place-returning") {
      if (w.dest.movedTo?.back) return w.dest.movedTo.team.id === body.team.id ? json(200, { v: 1, movedTo: w.dest.movedTo }) : json(409, { error: "coming from elsewhere" });
      if (w.dest.movedTo?.state !== "moved" || w.dest.movedTo.team.id !== body.team.id) return json(409, { error: "Rover lives on another place." });
      w.dest.movedTo = { team: body.team, state: "moving", back: true };
      return json(200, { v: 1, movedTo: w.dest.movedTo });
    }
    if (bots(route) && body?.state === "place-arrived") {
      if (!w.dest.movedTo && w.dest.arrived) return json(200, { v: 1, arrived: w.dest.arrived });
      if (!w.dest.movedTo?.back) return json(409, { error: "This bot is not coming here.", held: false });
      w.dest.arrived = { from: body.team, on: body.on, offHere: { webhooks: [{ id: "h1", name: "Orders" }], appEvents: [], mcpServers: [] } };
      w.dest.movedTo = null;
      return json(200, { v: 1, arrived: w.dest.arrived });
    }
    return json(404, { error: `no fake for ${method} ${route}` });
  };
  const here = (method, route, body) => {
    route = naming(method, route, w.line);
    log("here", method, route, body);
    if (route === "/.well-known/openmausbot/environment") return json(200, { environmentId: LAPTOP_ENV, capabilities: hereMoves ? { botMove: 1 } : {} });
    if (route === "/api/bots?messages=0") return json(200, { bots: [{ ...ROVER, ...(hereLive ? {} : { movedTo: w.line, hidden: true }) }] });
    if (bots(route) && method === "GET") return json(200, { v: 1, movedTo: w.line, holding: false });
    if (bots(route) && body?.state === "repoint") {
      if (w.line?.team.id !== body.from) return json(409, { error: "not that line" });
      w.line = { ...w.line, team: body.team };
      return json(200, { v: 1, movedTo: w.line });
    }
    return json(404, { error: `no fake for ${method} ${route}` });
  };
  const place = (base, ask) => {
    const build = (through) => {
      const request = (route, init = {}) => through((signal) => ask(init.method ?? "GET", route, init.body ? JSON.parse(init.body) : undefined, signal));
      return {
        ...base,
        read: request,
        session: async () => ({ call: async (method, route, body) => parsed(await through((signal) => ask(method, route, body, signal))), fetch: request,
          upload: async () => ({ ok: true, status: 201, body: {} }), close: async () => {} }),
        via: (gate) => build(gate),
      };
    };
    return build((work) => work(undefined));
  };
  const laptop = place({ key: "computer", ...LAPTOP, environmentId: LAPTOP_ENV }, here);
  const mini = place({ key: KEY, ...MINI, environmentId: MINI_ENV }, far);
  const there = place({ key: to.key, id: to.id, name: to.name, environmentId: to.env }, dest);
  w.make = () => createPlaceMove({
    from: () => (w.reachable.computer === false ? null : laptop),
    to: (key) => (key === KEY && w.reachable[KEY] ? mini : key === to.key && w.reachable[to.key] ? there : null),
    journal: { read: () => structuredClone(journal), write: (value) => { w.beforeWrite?.(value); journal = structuredClone(value); } },
    sendState: (file) => ({ read: () => null, write: () => {}, remove: () => { w.removed.push(file); } }),
    lookMs: 5, renewMs: 5,
    timers: { set: () => ({}), clear: () => {} },
    createSend: ({ cloud: destination }) => ({
      async send({ final }) {
        w.sends.push(final ? "final" : "copy");
        const session = await destination.open({ move: true });
        if (!w.dest.bot) await session.call("POST", "/api/bots", { id: ROVER.id, name: ROVER.name });
        return { result: { failed: [] } };
      },
      async check() { w.sends.push("check"); await w.during?.(); return { ok: true }; },
    }),
  });
  w.moves = w.make();
  w.view = () => w.moves.views()[0] ?? null;
  w.move = () => journal?.moves.find((entry) => entry.bot.id === ROVER.id) ?? null;
  w.holds = () => w.calls.filter((call) => / (POST|DELETE) \/api\/bot-moves/.test(call)).filter((call, index, all) => call !== all[index - 1]);
  w.live = () => [w.far.held ? "" : "mini", w.dest.bot && !w.dest.movedTo ? w.to.key : ""].filter(Boolean);
  return w;
}

test("carried between two servers: the place it goes to holds the copy first, the place it leaves holds it with a lapsing hold and switches first, then it is live there and this computer's line names it", async () => {
  const w = relayWorld();
  await w.moves.start({ bot: ROVER, key: STUDIO_KEY, from: KEY });
  assert.equal(w.view().state, "done", JSON.stringify(w.view()));
  assert.deepEqual([w.view().from, w.view().to], [{ key: KEY, name: "Mac mini" }, { key: STUDIO_KEY, name: "Studio" }]);
  assert.deepEqual(w.holds(), [`far POST /api/bot-moves/${ROVER.id} place-moving lapse`, `far POST /api/bot-moves/${ROVER.id} place-moved`, `dest POST /api/bot-moves/${ROVER.id} place-arrived`,
    `here POST /api/bot-moves/${ROVER.id} repoint`]);
  assert.equal(w.calls.some((call) => call.endsWith(" place-moving")), false, "every hold of the place it leaves asks to lapse");
  const switched = w.calls.indexOf(`far POST /api/bot-moves/${ROVER.id} place-moved`);
  assert.equal(w.calls[switched - 1], `dest GET /api/bot-moves/${ROVER.id}`, "the copy there is proved still held for this move just before the switch");
  assert.equal(w.calls.some((call) => call.startsWith("here ") && !/^here (GET \/\.well-known|GET \/api\/bot-moves|POST \/api\/bot-moves\/\S+ repoint)/u.test(call)), false,
    "this computer is asked only whether it takes part, and its own line");
  assert.deepEqual(w.live(), [STUDIO_KEY]);
  assert.deepEqual(w.dest.arrived.on, ["routine:r1", "webhook:h1"]);
  assert.deepEqual(w.far.held.team, STUDIO, "the line of where it lives there");
  assert.deepEqual(w.line, { team: { id: STUDIO.id, name: "Studio" }, state: "moved" }, "this computer's line names where it lives now");
  assert.deepEqual(w.removed, [pairFile(MINI_ENV, STUDIO_ENV)], "the send's record of what went is deleted once it is done");
});

test("carried to My Cloud: My Cloud is asked with the words a server knows, and one that doesn't say it takes part is refused before anything is held", async () => {
  const w = relayWorld({ cloud: true });
  await w.moves.start({ bot: ROVER, key: "cloud", from: KEY });
  assert.equal(w.view().state, "done", JSON.stringify(w.view()));
  assert.ok(w.calls.includes(`dest POST /api/bot-moves/${ROVER.id} place-arrived`), w.calls.join("\n"));
  assert.equal(w.calls.some((call) => / (moving|moved|arrived|returning)$/u.test(call) && !/ place-/u.test(call)), false, "never the older words My Cloud keeps for this computer");
  assert.deepEqual(w.line.team, { id: "my-cloud", name: "My Cloud" });

  const old = relayWorld({ cloud: true, cloudMoves: false });
  await old.moves.start({ bot: ROVER, key: "cloud", from: KEY });
  assert.deepEqual([old.view().state, old.view().code], ["refused", "cloudServers"]);
  assert.equal(old.holds().length, 0, "nothing held anywhere");
  assert.deepEqual(old.live(), ["mini"]);
  assert.match(old.view().error, /^My Cloud can't move bots to or from your servers yet\./u);
});

test("carried: the place it leaves let go of it while this computer slept: nothing switches, it goes on there, the copy stays hidden, and the next try carries what it did meanwhile", async () => {
  const w = relayWorld();
  w.during = () => { w.lapse(); w.during = null; return new Promise((resolve) => setTimeout(resolve, 20)); };
  await w.moves.start({ bot: ROVER, key: STUDIO_KEY, from: KEY });
  assert.equal(w.view().state, "failed", JSON.stringify(w.view()));
  assert.equal(w.calls.some((call) => / place-(moved|arrived)$| repoint$/u.test(call)), false, "nothing switched");
  assert.deepEqual(w.live(), ["mini"], "live where it was, and only there");
  assert.deepEqual(w.dest.movedTo, { team: MINI, state: "moved" }, "the copy there is the hidden line of where it lives");
  assert.deepEqual(w.line.team, MINI);
  assert.match(w.view().error, /^Rover couldn't move to Studio yet\. It's still working on Mac mini\. It tries again by itself\./u);
  assert.doesNotMatch(w.view().error, /this computer/u);
  await w.moves.retry();
  assert.equal(w.view().state, "done", JSON.stringify(w.view()));
  assert.deepEqual(w.live(), [STUDIO_KEY]);
});

test("carried: asleep between the two switch steps, it finishes when this computer wakes, with only the place it goes to needed", async () => {
  const w = relayWorld();
  // This computer sleeps right after the place it leaves switched: nothing it sends reaches anyone.
  w.beforeWrite = (value) => { if (value.moves.some((move) => move.teamDone === true)) { w.down.add("dest"); w.beforeWrite = null; } };
  await w.moves.start({ bot: ROVER, key: STUDIO_KEY, from: KEY });
  assert.deepEqual([w.move().teamDone, w.move().arrived, w.view().state, w.view().cancel], [true, undefined, "finishing", false]);
  assert.equal(w.view().error, "Studio can't be reached. The move goes on when it's back.", "the place the move waits for is the one named");
  assert.deepEqual(w.live(), [], "between the two switch steps: live nowhere, never in two places");
  w.moves.close();
  w.down.clear();
  w.reachable[KEY] = false;
  w.moves = w.make();
  // Awake again: the switch's own wait is over.
  await w.moves.retry();
  assert.equal(w.view().state, "done", JSON.stringify(w.view()));
  assert.deepEqual(w.live(), [STUDIO_KEY]);
  assert.deepEqual(w.line.team, { id: STUDIO.id, name: "Studio" });
});

test("carried: asleep as the place it leaves switched, before that was written down: on waking it asks that place again, and waits for it, never guessing", async () => {
  const w = relayWorld();
  let asleep = false;
  w.beforeWrite = (value) => { if (asleep || value.moves.some((move) => move.teamDone === true)) { asleep = true; throw new Error("asleep"); } };
  await w.moves.start({ bot: ROVER, key: STUDIO_KEY, from: KEY }).catch(() => {});
  assert.deepEqual([w.far.held.state, w.move().teamDone, w.move().switching], ["moved", undefined, true]);
  w.moves.close();
  w.beforeWrite = null;
  w.reachable[KEY] = false;
  w.moves = w.make();
  await w.moves.kick();
  assert.deepEqual([w.view().state, w.view().cancel, w.view().error], ["finishing", false, "Mac mini can't be reached. The move goes on when it's back."]);
  assert.deepEqual(w.live(), [], "the place it goes to is not made live on a guess");
  w.reachable[KEY] = true;
  w.moves.close();
  w.moves = w.make();
  await w.moves.kick();
  assert.equal(w.view().state, "done", JSON.stringify(w.view()));
  assert.deepEqual(w.live(), [STUDIO_KEY]);
});

test("carried, cancelled before the switch: the place it is in lets it go on, the copy there stays hidden, and nothing of it is kept here", async () => {
  const w = relayWorld();
  w.during = () => { w.moves.cancel(ROVER.id); return new Promise((resolve) => setTimeout(resolve, 20)); };
  await w.moves.start({ bot: ROVER, key: STUDIO_KEY, from: KEY });
  await w.moves.kick();
  assert.equal(w.view(), null);
  assert.deepEqual(w.live(), ["mini"]);
  assert.deepEqual(w.dest.movedTo, { team: MINI, state: "moved" });
  assert.deepEqual(w.line.team, MINI, "this computer's line is as it was");
  assert.deepEqual([...new Set(w.removed)], [pairFile(MINI_ENV, STUDIO_ENV)]);
});

test("carried to a place whose line for the bot names a third place: that line is pointed at where the bot is, then held", async () => {
  const w = relayWorld({ staleThere: LAPTOP });
  await w.moves.start({ bot: ROVER, key: STUDIO_KEY, from: KEY });
  assert.equal(w.view().state, "done", JSON.stringify(w.view()));
  const pointed = w.calls.indexOf(`dest POST /api/bot-moves/${ROVER.id} repoint`);
  assert.ok(pointed >= 0 && w.calls.indexOf(`dest POST /api/bot-moves/${ROVER.id} place-returning`) > pointed, w.calls.join("\n"));
  assert.deepEqual(w.live(), [STUDIO_KEY]);
});

test("carried from a place that keeps only a line for the bot (it lives elsewhere): refused before anything is held, and nothing is made live", async () => {
  const w = relayWorld({ farLine: { team: STUDIO, state: "moved" }, staleThere: MINI });
  await w.moves.start({ bot: ROVER, key: STUDIO_KEY, from: KEY });
  assert.deepEqual([w.view().state, w.view().code], ["refused", "notThere"]);
  assert.match(w.view().error, /^Rover doesn't live on Mac mini any more: it lives on Studio\./u);
  assert.equal(w.holds().length, 0, "nothing held, nothing pointed anywhere");
  assert.equal(w.calls.some((call) => call.startsWith("dest POST")), false);
  assert.deepEqual(w.dest.movedTo, { team: MINI, state: "moved" });
  assert.deepEqual([...new Set(w.removed)], [pairFile(MINI_ENV, STUDIO_ENV)], "a refused move keeps no record of what went");
});

test("carried to a place whose line names a third place where the bot is live, or one this app can't ask: refused, and that line is left as it is", async () => {
  const live = relayWorld({ staleThere: LAPTOP, hereLive: true });
  await live.moves.start({ bot: ROVER, key: STUDIO_KEY, from: KEY });
  assert.deepEqual([live.view().state, live.view().code], ["refused", "liveThere"]);
  assert.equal(live.calls.some((call) => call.endsWith(" repoint")), false);
  assert.deepEqual(live.dest.movedTo.team, LAPTOP);
  assert.deepEqual(live.live(), ["mini"]);

  const other = relayWorld({ staleThere: { id: "computer-inst-9", name: "Old laptop" } });
  await other.moves.start({ bot: ROVER, key: STUDIO_KEY, from: KEY });
  assert.deepEqual([other.view().state, other.view().code], ["refused", "unchecked"]);
  assert.match(other.view().error, /Old laptop/u);
  assert.equal(other.calls.some((call) => call.endsWith(" repoint")), false);
});

test("the hold of the place it leaves must be the bot itself: one that answers with a line of where it lives switches nothing", async () => {
  const w = relayWorld();
  w.beforeWrite = (value) => {
    if (value.moves.some((move) => move.phase === "freeze")) { w.beforeWrite = null; w.far.held = { team: STUDIO, state: "moved", at: 99 }; }
  };
  await w.moves.start({ bot: ROVER, key: STUDIO_KEY, from: KEY });
  assert.notEqual(w.view()?.state, "done");
  assert.equal(w.calls.some((call) => / place-(moved|arrived)$/u.test(call)), false, "nothing switched");
  assert.equal(w.dest.bot !== null && w.dest.movedTo === null, false, "the copy there is never made live");
});

test("this computer's own server not answering is said as that, not as the place the bot leaves", async () => {
  const w = relayWorld();
  w.beforeWrite = () => { w.beforeWrite = null; w.reachable.computer = false; };
  await w.moves.start({ bot: ROVER, key: STUDIO_KEY, from: KEY });
  assert.deepEqual([w.view().state, w.view().error], ["waiting", "OpenMausBot on this computer isn't answering. The move goes on when it is."]);
});

test("carried while someone else can sign in to this computer: refused before anything is held anywhere", async () => {
  const w = relayWorld({ hereMoves: false });
  await w.moves.start({ bot: ROVER, key: STUDIO_KEY, from: KEY });
  assert.deepEqual([w.view().state, w.view().code], ["refused", "sharedHere"]);
  assert.equal(w.holds().length, 0);
  assert.deepEqual(w.live(), ["mini"]);
});

test("carried: a place out of reach is named in the line, whichever end it is", async () => {
  const w = relayWorld();
  w.beforeWrite = () => { w.reachable[STUDIO_KEY] = false; w.beforeWrite = null; };
  await w.moves.start({ bot: ROVER, key: STUDIO_KEY, from: KEY });
  assert.deepEqual([w.view().state, w.view().error], ["waiting", "Studio can't be reached. The move goes on when it's back."]);
  w.reachable[STUDIO_KEY] = true;
  w.reachable[KEY] = false;
  assert.deepEqual([w.view().state, w.view().error], ["waiting", "Mac mini can't be reached. The move goes on when it's back."]);
});
