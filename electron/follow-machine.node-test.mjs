import assert from "node:assert/strict";
import test from "node:test";
import { OFF, transition } from "./follow-machine.mjs";

const S = { botId: "a", homeOrigin: "http://h" };
const at = (kind, extra = {}) => ({ kind, ...S, ...extra });
const KINDS = ["off", "flying-out", "following", "pointing", "sending", "replying", "needs-you", "recording", "flying-home"];
const make = (kind) => (kind === "off" ? OFF : at(kind, kind === "replying" || kind === "needs-you" ? { threadId: "t1" } : {}));
const FIELDS = Object.fromEntries(KINDS.map((kind) => [kind,
  kind === "off" ? ["kind"] : kind === "replying" || kind === "needs-you" ? ["botId", "homeOrigin", "kind", "threadId"] : ["botId", "homeOrigin", "kind"]]));
const EVENTS = {
  stop: { type: "stop" }, arrived: { type: "arrived" }, pointStart: { type: "pointStart" }, released: { type: "released" },
  posted: { type: "posted", threadId: "t2" }, reply: { type: "reply" }, needsYou: { type: "needsYou" }, done: { type: "done" },
  recordStart: { type: "recordStart" }, recordStop: { type: "recordStop" }, error: { type: "error" },
};

const NEXT_KIND = {
  stop: { "flying-out": "flying-home", following: "flying-home", pointing: "flying-home", sending: "flying-home", replying: "flying-home", "needs-you": "flying-home", recording: "flying-home" },
  arrived: { "flying-out": "following", "flying-home": "off" },
  pointStart: { following: "pointing", replying: "pointing", "needs-you": "pointing" },
  released: { pointing: "sending" },
  posted: { sending: "replying" },
  reply: { "needs-you": "replying" },
  needsYou: { replying: "needs-you" },
  done: { replying: "following", "needs-you": "following" },
  recordStart: { following: "recording" },
  recordStop: { recording: "sending" },
  error: { pointing: "following", sending: "following", replying: "following", "needs-you": "following", recording: "following", "flying-out": "off" },
};

for (const [name, event] of Object.entries(EVENTS)) {
  for (const kind of KINDS) {
    const from = make(kind);
    const expected = NEXT_KIND[name][kind];
    if (expected) {
      test(`${name} moves ${kind} to ${expected}`, () => {
        const next = transition(from, event);
        assert.equal(next.state.kind, expected);
        assert.equal(next.displacedBotId, null);
        assert.deepEqual(Object.keys(next.state).sort(), FIELDS[expected]);
        if (expected !== "off") assert.deepEqual([next.state.botId, next.state.homeOrigin], ["a", "http://h"]);
      });
    } else {
      test(`${name} is refused in ${kind}`, () => {
        const next = transition(from, event);
        assert.equal(next.state, from);
        assert.equal(next.displacedBotId, null);
      });
    }
  }
}

test("start from off or flying-home flies the new bot out", () => {
  for (const from of [OFF, at("flying-home", { botId: "z" })]) {
    const next = transition(from, { type: "start", botId: "a", homeOrigin: "http://h" });
    assert.deepEqual(next, { state: at("flying-out"), displacedBotId: null });
  }
});

test("start for the same bot in any live state changes nothing", () => {
  for (const kind of KINDS.filter((k) => k !== "off" && k !== "flying-home")) {
    const from = make(kind);
    const next = transition(from, { type: "start", botId: "a", homeOrigin: "http://other" });
    assert.equal(next.state, from);
    assert.equal(next.displacedBotId, null);
  }
});

test("start for a second bot ends the first and flies the second out", () => {
  for (const kind of KINDS.filter((k) => k !== "off" && k !== "flying-home")) {
    const next = transition(make(kind), { type: "start", botId: "b", homeOrigin: "http://h2" });
    assert.deepEqual(next, { state: { kind: "flying-out", botId: "b", homeOrigin: "http://h2" }, displacedBotId: "a" });
  }
});

test("posted carries the thread through reply, needsYou and done", () => {
  const posted = transition(at("sending"), EVENTS.posted).state;
  assert.equal(posted.threadId, "t2");
  const waiting = transition(posted, EVENTS.needsYou).state;
  assert.equal(waiting.threadId, "t2");
  const back = transition(waiting, EVENTS.reply).state;
  assert.deepEqual([back.kind, back.threadId], ["replying", "t2"]);
  assert.equal("threadId" in transition(back, EVENTS.done).state, false);
});

test("a full point, reply, stop round trip ends off", () => {
  const events = [
    { type: "start", botId: "a", homeOrigin: "http://h" }, EVENTS.arrived, EVENTS.pointStart, EVENTS.released, EVENTS.posted,
    EVENTS.done, EVENTS.stop, EVENTS.arrived,
  ];
  assert.equal(events.reduce((state, e) => transition(state, e).state, OFF).kind, "off");
});
