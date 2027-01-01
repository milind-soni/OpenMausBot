import assert from "node:assert/strict";
import { createBotMove } from "../bot-move-main.mjs";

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

export { reply, bots, world, settle };
