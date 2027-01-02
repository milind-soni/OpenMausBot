import assert from "node:assert/strict";
import { permissions, type Observation } from "./events.ts";
import { allow, ask, cancelled, done, label, prompt, sent, stop, turn } from "./fixtures.ts";
import { inspect, meet } from "./monitor.ts";

export const seed = 20270101;
export const rounds = 256;

function random(seed: number) {
  let state = seed;
  return (bound: number) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % bound;
  };
}

type Draw = ReturnType<typeof random>;
const properties = {
  "the permission meet is a lower bound, associative, commutative and idempotent"(draw: Draw) {
    const [a, b, c] = Array.from({ length: 3 }, () => permissions[draw(3)]);
    assert.equal(meet(a, a), a);
    assert.equal(meet(a, b), meet(b, a));
    assert.equal(meet(a, meet(b, c)), meet(meet(a, b), c));
    const sandbox = !!draw(2);
    const limit = sandbox ? Math.min(permissions.indexOf(a), permissions.indexOf(b)) : 0;
    const hook = { op: "hook", source: "claude", host: a, vote: b, sandbox, result: c } as const;
    assert.equal(inspect([hook]).kind, permissions.indexOf(c) > limit ? "violation" : "slice");
  },

  "stop stays in force across repeated cancels and delayed answers"(draw: Draw) {
    const beforeBind = !!draw(2);
    const stops = Array.from({ length: 1 + draw(5) }, () => stop);
    const grant = { ...allow, by: draw(2) ? "user" as const : "auto" as const };
    const prefix = beforeBind ? [prompt, ...stops] : [prompt, sent, ask, ...stops];
    const safe = beforeBind ? { ...sent, cancelled: true } : { ...grant, result: "deny" as const };
    assert.equal(inspect([...prefix, safe, cancelled]).kind, "slice");
    assert.deepEqual(inspect([...prefix, beforeBind ? sent : grant, cancelled]), {
      kind: "violation", contract: beforeBind ? "L3.2" : "L4.1", index: prefix.length + 1,
    });
  },

  "late supplied labels survive sparse updates without becoming commands"(draw: Draw) {
    const supplied = "Read file " + draw(1000);
    const host = { ...label, provenance: "host" as const, supplied: null };
    const received = { ...label, supplied, displaySummary: supplied };
    const sparse = { ...received, supplied: null };
    const prefix = [...Array<Observation>(draw(4)).fill(host), received, ...Array<Observation>(draw(5)).fill(sparse)];
    assert.equal(inspect(prefix).kind, "slice");
    const changed = draw(2) ? host : { ...sparse, summary: supplied };
    assert.deepEqual(inspect([...prefix, changed]), { kind: "violation", contract: "L5.1", index: prefix.length + 1 });
  },

  "parallel children retain their owner and seal once in any order"(draw: Draw) {
    const children = Array.from({ length: 2 + draw(6) }, (_, i) => ({ gen: 1, id: "child" + i, session: "s" + i, call: "p" + i }));
    const body: Observation[] = children.map(c => ({ op: "spawn", ...c }));
    const selected = children[draw(children.length)];
    const other = children.find(c => c !== selected)!;
    const frames: Observation[] = children.map(c => ({ op: "frame", ...c, explicit: true }));
    while (children.length) {
      const [c] = children.splice(draw(children.length), 1);
      frames.push({ op: "childEnd", ...c, status: draw(2) ? "completed" : "failed" });
    }
    assert.equal(inspect(turn(...body, ...frames)).kind, "slice");
    const wrong = { ...selected, op: "frame", session: other.session, explicit: true } as const;
    assert.deepEqual(inspect(turn(...body, wrong, ...frames)), { kind: "violation", contract: "L6.1", index: body.length + 3 });
    assert.deepEqual(inspect([prompt, sent, ...body, ...frames, frames.at(-1)!, done]), {
      kind: "violation", contract: "L6.2", index: body.length + frames.length + 3,
    });
  },
};

export const propertyCases = Object.entries(properties).map(([name, check]) => ({
  name,
  run() {
    const draw = random(seed);
    for (let i = 0; i < rounds; i++) {
      try { check(draw); }
      catch (cause) { throw new Error(`${name} failed at seed ${seed}, round ${i + 1}`, { cause }); }
    }
  },
}));
