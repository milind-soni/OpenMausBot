import assert from "node:assert/strict";
import test from "node:test";

import { createHalfway, lineTeam, parseHalfway } from "./cloud-send-halfway.mjs";
import { sides, bot, CLOUD } from "./cloud-send-sides.mjs";
import { createCloudSend } from "./cloud-send.mjs";
import { installationOf } from "./one-home-main.mjs";

const MINE = { id: "computer-1", name: "MacBook Air" };
const reply = (status, body = {}) => ({ status, ok: status < 400, body });

/** My Cloud's bots by id, each with its line or hold (null: live), as server/bot-moves.ts keeps them. */
function there(bots, answers = () => null) {
  const calls = [], saved = {};
  const session = {
    async call(method, route, body) {
      const id = route.split("/").pop();
      calls.push(`${method} ${id}${body ? ` ${body.state}` : ""}`);
      const own = await answers(method, id, body);
      if (own) return own;
      if (!(id in bots)) return reply(404);
      if (method === "GET") return reply(200, { movedTo: bots[id] });
      if (body.state === "moving") bots[id] = { state: "moving", team: body.team, lapse: body.lapse };
      else if (body.state === "moved") bots[id] = { state: "moved", team: body.team };
      else if (body.state === "back") { if (bots[id] && bots[id].team.id !== body.team.id) return reply(409); bots[id] = null; }
      return reply(200, { movedTo: bots[id] });
    },
    async close() { calls.push("close"); },
  };
  const entry = (origin) => (saved[origin] ??= {});
  return { bots, calls, session, halfway: createHalfway({ entry, persist() {}, open: async () => session }) };
}

test("the copies a stopped move made become this computer's line, all held before the first is one; a bot it did not make is not asked about", async () => {
  const w = there({ a: null, b: null, theirs: null });
  w.halfway.made(CLOUD, "a");
  w.halfway.made(CLOUD, "b");
  assert.deepEqual(await w.halfway.line(CLOUD, ["a", "b", "theirs"], MINE), []);
  assert.deepEqual(w.calls, ["GET a", "POST a moving", "GET b", "POST b moving", "POST a moved", "POST b moved", "close"]);
  assert.deepEqual(w.bots, { a: { state: "moved", team: MINE }, b: { state: "moved", team: MINE }, theirs: null });
  assert.deepEqual(w.halfway.marks(CLOUD), { a: { team: MINE.id, line: true }, b: { team: MINE.id, line: true } });
  w.calls.length = 0;
  assert.deepEqual(await w.halfway.line(CLOUD, ["a", "b"], MINE), []);
  assert.deepEqual(w.calls, [], "once a line, My Cloud is asked nothing");
});

test("cut short at each step, a later look finishes it; its hold lapses, so the copy is never on its way for good", async () => {
  for (const cut of ["GET", "moving", "moved"]) {
    let away = true;
    const w = there({ a: null }, (method, _id, body) => { if (away && (body?.state ?? method) === cut) throw new Error("fetch failed"); return null; });
    w.halfway.made(CLOUD, "a");
    assert.deepEqual(await w.halfway.line(CLOUD, ["a"], MINE), ["a"], cut);
    if (cut === "moved") assert.equal(w.bots.a.lapse, true);
    assert.equal(w.halfway.marks(CLOUD).a.line, undefined);
    assert.equal(w.halfway.marks(CLOUD).a.refused, undefined, "no answer is no refusal");
    away = false;
    assert.deepEqual(await w.halfway.line(CLOUD, ["a"], MINE), []);
    assert.deepEqual(w.bots.a, { state: "moved", team: MINE }, cut);
  }
});

test("a copy that answers someone waits; one that is gone, or is another place's line, is no longer the move's", async () => {
  const other = { state: "moved", team: { id: "place-s12345678", name: "Garage" } };
  const w = there({ busy: null, other }, (_method, id, body) => (id === "busy" && body?.state === "moving" ? reply(409, { busy: "Ada" }) : null));
  for (const id of ["busy", "gone", "other"]) w.halfway.made(CLOUD, id);
  assert.deepEqual(await w.halfway.line(CLOUD, ["busy", "gone", "other"], MINE), ["busy"]);
  assert.deepEqual(w.halfway.marks(CLOUD), { busy: { team: MINE.id } }, "asked again, as one that gave no answer");
  assert.equal(w.bots.other, other);
});

test("a copy My Cloud won't take for that is marked, and asked again after a restart", async () => {
  const w = there({ a: null }, (_method, _id, body) => (body?.state === "moving" ? reply(409, { error: "no" }) : null));
  w.halfway.made(CLOUD, "a");
  assert.deepEqual(await w.halfway.line(CLOUD, ["a"], MINE), ["a"]);
  assert.deepEqual(w.halfway.marks(CLOUD), { a: { team: MINE.id, refused: true } }, "it answered, and didn't take it");
  assert.deepEqual(parseHalfway(w.halfway.marks(CLOUD)), { a: { team: MINE.id } });
});

test("going there on purpose, the line is a bot again before anything else, also one held half-way; My Cloud not answering stops that", async () => {
  let down = false;
  const w = there({ a: null, half: { state: "moving", team: MINE } }, () => (down ? reply(503) : null));
  w.halfway.made(CLOUD, "a");
  await w.halfway.line(CLOUD, ["a"], MINE);
  down = true;
  assert.equal((await w.halfway.lift(CLOUD, ["a"], w.session)).status, 503);
  assert.ok(w.halfway.marks(CLOUD).a.line, "and is asked again next time");
  down = false;
  assert.equal(await w.halfway.lift(CLOUD, ["a", "never"], w.session), null);
  assert.equal(w.bots.a, null);
  assert.deepEqual(w.halfway.marks(CLOUD), {});
});

test("a line a move of everything already holds as coming back stays held: it is that move's now", async () => {
  const held = { state: "moving", back: true, team: MINE }, w = there({ a: null });
  w.halfway.made(CLOUD, "a");
  await w.halfway.line(CLOUD, ["a"], MINE);
  w.bots.a = held;
  assert.equal(await w.halfway.lift(CLOUD, ["a"], w.session), null);
  assert.equal(w.bots.a, held);
  assert.deepEqual(w.halfway.marks(CLOUD), {});
});

test("a copy lifts any line that names this computer, of a bot that lives here, and no other", async () => {
  const line = (team, more = {}) => ({ state: "moved", team, ...more }), other = { id: "computer-2", name: "Studio iMac" }, garage = { id: "place-s12345678", name: "Garage" };
  const start = () => there({ back: line(MINE), away: line(MINE), held: line(MINE, { state: "moving", back: true }), other: line(other), garage: line(garage), live: null });
  const ids = ["back", "away", "held", "other", "garage", "live", "gone"], copy = { team: MINE.id, live: new Set(ids.filter((id) => id !== "away")) };
  const w = start(), before = structuredClone(w.bots);
  assert.equal(await w.halfway.lift(CLOUD, ids, w.session, copy), null);
  assert.deepEqual(w.bots, { ...before, back: null });
  const move = start();
  assert.equal(await move.halfway.lift(CLOUD, ids, move.session), null);
  assert.deepEqual([move.bots, move.calls], [before, []], "a move holds such a line itself");
  const unnamed = start();
  assert.equal(await unnamed.halfway.lift(CLOUD, ids, unnamed.session, { ...copy, team: null }), null);
  assert.deepEqual(unnamed.bots, before);
  const down = there({ back: line(MINE) }, () => reply(503));
  assert.equal((await down.halfway.lift(CLOUD, ["back"], down.session, copy)).status, 503);
});

test("a line names this computer as the move's own wiring does", () => {
  assert.equal(lineTeam({ environmentId: "env-1" }), `computer-${installationOf("env-1")}`);
  assert.equal(lineTeam({}), null);
});

test("what is kept is read back strictly", () => {
  assert.deepEqual(parseHalfway({ a: {}, b: { team: "computer-1" }, c: { team: "computer-1", line: true, x: 1 }, d: { line: true }, "e/f": {}, g: "made" }),
    { a: {}, b: { team: "computer-1" }, c: { team: "computer-1", line: true }, d: {} });
  assert.deepEqual(parseHalfway(null), {});
});

test("only a move of chosen bots marks what it makes, never a bot My Cloud had; a send on purpose ends the mark", async () => {
  const here = [bot("new", { soul: "h:1" }), bot("had", { soul: "h:2" })];
  const make = (options) => { const s = sides({ here, there: [bot("had", { soul: "h:2" })], bots: { new: { soul: "1" }, had: { soul: "2" } }, ...options }); const { local } = s.deps; s.deps.local = (route, init) => local(route.replace(/[?&]scope=s1$/u, ""), init); return { s, send: createCloudSend(s.deps) }; };
  const chosen = make();
  await chosen.send.send({ reason: "move", scope: "s1", chosen: true });
  assert.deepEqual(chosen.send.halfway(), { new: {} });
  assert.deepEqual(createCloudSend(chosen.s.deps).halfway(), { new: {} }, "also after a restart");
  await chosen.send.send({ reason: "button", keys: ["bot:had"] });
  assert.deepEqual(chosen.send.halfway(), { new: {} }, "a send of another bot says nothing of this one");
  await chosen.send.send({ reason: "button", keys: ["bot:new"] });
  assert.deepEqual(chosen.send.halfway(), {});

  const all = make();
  await all.send.send({ reason: "move" });
  assert.deepEqual(all.send.halfway(), {});

  const refused = make({ onCall: (method, route) => (method === "POST" && route === "/api/bots" ? reply(409, { error: "a bot with this id already exists here" }) : null) });
  await refused.send.send({ reason: "move", scope: "s1", chosen: true });
  assert.deepEqual(refused.send.halfway(), {}, "one My Cloud says it has is not the move's");
});
