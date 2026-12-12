// The copy rule (cloud-send-parts.mjs guardCopy), checked from outside the send: a world of two sides that keeps its
// own account of who wrote each part My Cloud holds, never reading the send's record, and random sequences of edits on
// both sides, looks, sends, copies, moves and restarts. After every step:
//
//   1. no copy wrote over a part unless My Cloud held there exactly what this computer last wrote there, or what both
//      sides were last seen holding alike;
//   2. nothing My Cloud holds is marked as removed there;
//   3. a move carried every part only this computer changed;
//   4. every write to My Cloud was one this world knows how to account for.
//
// Nothing here holds a copy back after a move: "the move's journal gone" is what the keep switch leaves, and a copy
// may follow a move at any point, so the rule is checked by itself, without the app's hold (one-home-main.mjs).
//
// A failure prints its seed and the steps so far. `OMB_INVARIANT_SEEDS=from-to` runs other seeds.
import assert from "node:assert/strict";
import test from "node:test";

import { EMPTY, itemKey } from "./cloud-send-parts.mjs";
import { createCloudSend } from "./cloud-send.mjs";

const CLOUD = "https://omb-u-1.fly.dev";
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
const reply = (status, body) => ({ status, ok: status < 400, body });
const stored = (value = null) => ({ read: () => value, write(next) { value = structuredClone(next); }, get value() { return value; } });

/** A small seeded generator (mulberry32): the same seed gives the same sequence everywhere. */
function random(seed) {
  let a = seed >>> 0;
  const next = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { next, int: (n) => Math.floor(next() * n), pick: (list) => list[Math.floor(next() * list.length)] };
}

/** What each kind is made of here. A login's two sides cannot be compared: each side has its own hash of it. */
/** A routine's runs are history: each side has its own, and My Cloud only ever adds this computer's to its own. */
const PARTS = { bot: ["soul", "title", "description"], setting: ["name", "email", "about"], webhook: ["def"], routine: ["def", "runs"], "library-skill": ["text", "state"], login: ["saved"] };
const MOVE_ONLY = new Set(["webhook", "routine", "library-skill"]);
const OF_EMBER = new Set(["webhook", "routine"]);
const history = (key, part) => kindOf(key) === "routine" && part === "runs";
const union = (a, b) => [...new Set([...a.split(" "), ...b.split(" ")].filter(Boolean))].sort().join(" ");
const kindOf = (key) => key.split(":")[0];
const hashHere = (key, text) => (text === "" ? EMPTY : `${kindOf(key) === "login" ? "l" : "h"}${text}`);
const hashThere = (key, text) => (text === "" ? EMPTY : `${kindOf(key) === "login" ? "c" : "h"}${text}`);
const label = (key) => key.slice(key.indexOf(":") + 1).replace(/\|.*$/u, "");
const idOf = (key) => (kindOf(key) === "login" ? "login-1" : key.slice(key.indexOf(":") + 1));

/**
 * Two sides and the account of them. `here` and `cloud`: key to its parts' text. `owner[key][part]` is the text this
 * computer last put in that part of My Cloud: written by a send from here, or held alike by both sides when a send
 * looked. Absent: My Cloud's own from the start. A part is My Cloud's own whenever it holds anything else.
 * `unlisted`: bots My Cloud holds and leaves out of its summary.
 */
function world(seed, { preset = null, only = null } = {}) {
  const rng = random(seed);
  const here = new Map(), cloud = new Map(), owner = new Map(), known = new Set(), deleted = new Set(), unlisted = new Set();
  const steps = [], faults = [];
  let mode = null, edits = 0;
  /** When each side last changed a routine's definition: a move takes the one changed last. */
  const changed = { here: new Map(), cloud: new Map() };
  const fault = (text) => faults.push(text);
  const item = (side, hash) => (key) => ({ key, kind: kindOf(key), label: label(key), id: idOf(key), ...(OF_EMBER.has(kindOf(key)) ? { bot: "ember" } : {}),
    ...(kindOf(key) === "login" ? { detail: "ops" } : {}), parts: Object.fromEntries(Object.entries(side.get(key)).map(([part, text]) => [part, hash(key, text)])) });
  const summary = (side, hash, { move, only = null }) => ({ v: 1, appVersion: "0.1.200", chats: 1,
    items: [...side.keys()].filter((key) => (move || !MOVE_ONLY.has(kindOf(key))) && (!only || key === only) && !(side === cloud && unlisted.has(key))).map(item(side, hash)) });
  /** The send looked at both sides: what they hold alike is agreed, whoever wrote it. A look that does not ask for the
   * move's kinds sees none of them. */
  const looked = (move) => {
    for (const [key, parts] of cloud) {
      if (!move && MOVE_ONLY.has(kindOf(key))) continue;
      known.add(key);
      if (kindOf(key) === "login" || !here.has(key) || unlisted.has(key)) continue;
      for (const [part, text] of Object.entries(parts)) if (here.get(key)[part] === text) owner.get(key)[part] = text;
    }
  };
  /** A send writes these parts of an item on My Cloud. */
  const write = (key, values, how) => {
    const parts = cloud.get(key);
    if (!parts) return fault(`${how} wrote ${key}, which My Cloud does not hold`);
    for (const [part, text] of Object.entries(values)) {
      if (!(part in parts)) continue;
      if (history(key, part)) { parts[part] = union(parts[part], text); continue; }
      // My Cloud's own, sent back to it as it is (a routine's definition in a move), is still My Cloud's own.
      if (parts[part] === text && here.get(key)?.[part] !== text) continue;
      if (mode === "copy" && owner.get(key)[part] !== parts[part] && parts[part] !== text) fault(`a copy wrote over My Cloud's own ${key} ${part}: "${parts[part]}" became "${text}" (${how})`);
      parts[part] = text;
      owner.get(key)[part] = text;
      if (kindOf(key) === "routine") changed.cloud.set(key, changed.here.get(key) ?? 0);
    }
  };
  const make = (key, how) => {
    if (cloud.has(key)) return false;
    if (deleted.has(key) && known.has(key)) fault(`${how} brought back ${key}, which was removed on My Cloud`);
    cloud.set(key, Object.fromEntries(PARTS[kindOf(key)].map((part) => [part, ""])));
    owner.set(key, Object.fromEntries(PARTS[kindOf(key)].map((part) => [part, ""])));
    deleted.delete(key);
    return true;
  };
  const session = {
    call: async (method, route, body) => {
      if (route === "/.well-known/openmausbot/environment") return reply(200, { capabilities: { cloudHome: true, move: 1 } });
      const listed = /^\/api\/cloud-send(?:\?(.*))?$/u.exec(route);
      if (method === "GET" && listed) {
        const query = new URLSearchParams(listed[1] ?? "");
        if (!query.has("item")) looked(query.get("move") === "1");
        const only = query.get("item");
        const all = summary(cloud, hashThere, { move: query.get("move") === "1" });
        return reply(200, only ? { ...all, items: all.items.filter((entry) => entry.key === only) } : all);
      }
      if (method === "GET" && route === "/api/bots?messages=0") return reply(200, { bots: [...cloud.keys()].filter((key) => kindOf(key) === "bot").map((key) => ({ id: idOf(key) })) });
      const asked = /^\/api\/cloud-send\/kind\?key=(.+)$/u.exec(route);
      if (method === "GET" && asked) { const key = decodeURIComponent(asked[1]); return cloud.has(key) ? reply(200, { v: 1, record: { ...cloud.get(key) }, changedAt: changed.cloud.get(key) ?? 0 }) : reply(404, {}); }
      if (method === "GET" && route === "/api/cloud-send/files") return reply(200, { v: 1, files: [], space: { freeBytes: 1e12, volumeBytes: 1e12 } });
      if (method === "GET" && route.startsWith("/api/cloud-send/chats")) return reply(200, { v: 1, conversations: [] });
      if (route === "/api/cloud-connections") return reply(200, { computer: { environmentId: "env-cloud", label: "My Cloud" }, connections: [], engines: ["claude"], commands: ["node"] });
      if (method === "GET") return reply(200, {});
      if (method === "POST" && route === "/api/bots") return make(itemKey.bot(body.id), "POST /api/bots") ? reply(201, { bot: { id: body.id } }) : reply(409, { error: "a bot with this id is already here" });
      const patched = /^\/api\/bots\/([\w-]+)$/u.exec(route);
      if (method === "PATCH" && patched) { write(itemKey.bot(patched[1]), Object.fromEntries(PARTS.bot.filter((part) => typeof body[part] === "string").map((part) => [part, body[part]])), route); return reply(200, {}); }
      if (method === "PATCH" && route === "/api/config") {
        const profile = body.profile ?? {};
        make("setting:profile", route); // a server always has its settings: empty ones are nobody's
        write("setting:profile", Object.fromEntries([["name", profile.name], ["email", profile.email], ["about", profile.aboutMe]].filter(([, text]) => typeof text === "string")), route);
        return reply(200, {});
      }
      if (method === "PUT" && route === "/api/cloud-send/kind") {
        if (body.key.startsWith("bot:")) return reply(200, { v: 1, ok: true }); // move-only fields: none in this world
        make(body.key, "PUT kind");
        write(body.key, body.record, `PUT kind ${body.key}`);
        return reply(200, { v: 1, ok: true });
      }
      if (method === "POST" && route === "/api/logins") { const key = itemKey.login(body.site, body.username); make(key, route); write(key, { saved: body.password }, route); return reply(200, {}); }
      // What only ever adds on My Cloud: memory, chats, where a bot came from.
      if (method === "POST" && ["/api/cloud-send/memory", "/api/cloud-send/copied", "/api/cloud-send/chats", "/api/cloud-send/chats/owner", "/api/cloud-send/chats/settings"].includes(route)) {
        return reply(200, route === "/api/cloud-send/chats" ? { conversations: 0, messages: 0, accepted: [], waiting: [], removed: [] } : { v: 1 });
      }
      fault(`a write this world cannot account for: ${method} ${route}`);
      return reply(200, {});
    },
    upload: async (route) => { fault(`an upload this world cannot account for: ${route}`); return reply(201, {}); },
    close: async () => {},
  };
  const store = stored(preset);
  const deps = {
    local: async (route, init) => {
      if (init?.method && init.method !== "GET") return json({ v: 1 });
      if (route === "/api/cloud-send" || route === "/api/cloud-send?move=1") return json(summary(here, hashHere, { move: route.endsWith("move=1") }));
      if (route === "/api/bots?messages=0") return json({ bots: [...here.keys()].filter((key) => kindOf(key) === "bot").map((key) => ({ id: idOf(key), threadId: `t-${idOf(key)}`, name: idOf(key), ...here.get(key) })) });
      if (route === "/api/config") { const profile = here.get("setting:profile") ?? {}; return json({ profile: { name: profile.name ?? "", email: profile.email ?? "", aboutMe: profile.about ?? "" } }); }
      if (route.startsWith("/api/cloud-send/kind?key=")) { const key = decodeURIComponent(route.slice("/api/cloud-send/kind?key=".length)); return json({ v: 1, dataDir: "/desk/.openmausbot", record: key.startsWith("bot:") ? {} : { ...here.get(key) }, ...(kindOf(key) === "routine" ? { runs: [], changedAt: changed.here.get(key) ?? 0 } : {}) }); }
      if (route.startsWith("/api/cloud-send/memory?bot=")) return json({ v: 1, files: [], journal: [] });
      if (route === "/api/cloud-send/memory") return json({ v: 1, about: { learned: [], removed: [] }, teams: [] });
      if (route === "/api/cloud-send/files") return json({ v: 1, files: [] });
      if (route.startsWith("/api/cloud-send/chats")) return json({ v: 1, dataDir: "/desk/.openmausbot", conversations: [], attachments: [] });
      if (/^\/api\/bots\/[\w-]+\/skills$/u.test(route)) return json({ skills: [] });
      if (/^\/api\/bots\/[\w-]+\/memory$/u.test(route)) return json({ topics: [] });
      if (route.includes("/memory/file")) return json({ exists: false, text: "" });
      if (route === "/api/cloud-connections") return json({ computer: { environmentId: "env-desk", label: "Amit's Mac" }, connections: [], engines: [], commands: [] });
      return json({}, 404);
    },
    cloud: { origin: () => CLOUD, asleep: () => false, open: async () => session,
      read: async (route) => { const answer = await session.call("GET", route); return json(answer.body, answer.status); } },
    handoff: async (what) => (what.kind === "login" ? { login: { site: "crm.example", username: "ops", password: here.get("login:crm.example|ops").saved, bots: [] } } : {}),
    store, engineWaitMs: 0, patience: { stallMs: 0, waits: [0], blips: [] },
  };
  let send = createCloudSend(deps);

  const text = () => `v${++edits}`;
  const add = (side, key, values) => { side.set(key, { ...Object.fromEntries(PARTS[kindOf(key)].map((part) => [part, ""])), ...values }); if (side === cloud) owner.set(key, {}); };
  const pool = only ?? ["bot:ember", "bot:juno", "bot:kit", "setting:profile", "webhook:w1", "routine:r1", "library-skill:notes", "login:crm.example|ops"];
  /** One side changes a part: history grows, anything else is replaced. */
  const edit = (side, key, name) => { const parts = side.get(key); parts[name] = history(key, name) ? union(parts[name], text()) : text(); if (kindOf(key) === "routine" && name === "def") changed[side === here ? "here" : "cloud"].set(key, ++edits); };
  const part = (key) => rng.pick(PARTS[kindOf(key)]);
  const on = (side) => [...side.keys()];

  const ops = {
    "edit here": () => { const key = rng.pick(on(here)); const name = part(key); edit(here, key, name); return `${key} ${name}`; },
    "add here": () => { const free = pool.filter((key) => !here.has(key)); if (!free.length) return null; const key = rng.pick(free); add(here, key, { [PARTS[kindOf(key)][0]]: text() }); return key; },
    "edit on My Cloud": () => { if (!cloud.size) return null; const key = rng.pick(on(cloud)); const name = part(key); edit(cloud, key, name); return `${key} ${name}`; },
    "empty on My Cloud": () => { const full = on(cloud).filter((key) => kindOf(key) !== "login"); if (!full.length) return null; const key = rng.pick(full); const name = part(key); if (cloud.get(key)[name] === "" || history(key, name)) return null; cloud.get(key)[name] = ""; if (kindOf(key) === "routine") changed.cloud.set(key, ++edits); return `${key} ${name}`; },
    "made the same on My Cloud": () => { const both = on(cloud).filter((key) => here.has(key) && kindOf(key) !== "login"); if (!both.length) return null; const key = rng.pick(both); const name = part(key);
      if (history(key, name)) return null;
      cloud.get(key)[name] = here.get(key)[name]; if (kindOf(key) === "routine") changed.cloud.set(key, ++edits); return `${key} ${name}`; },
    "removed on My Cloud": () => { const key = rng.pick(on(cloud).filter((entry) => entry !== "setting:profile")); if (!key) return null;
      // A bot's automations go with it.
      for (const gone of key === "bot:ember" ? [key, "webhook:w1", "routine:r1"] : [key]) if (cloud.delete(gone)) { owner.delete(gone); unlisted.delete(gone); deleted.add(gone); }
      return key; },
    "My Cloud stops or starts listing a bot": () => { const bots = on(cloud).filter((key) => kindOf(key) === "bot"); if (!bots.length) return null; const key = rng.pick(bots); if (!unlisted.delete(key)) unlisted.add(key); return key; },
    look: async () => { await send.compare(); return ""; },
    send: async () => { mode = "send"; await send.send({ reason: "button" }); return ""; },
    copy: async () => { mode = "copy"; const outcome = await send.send({ reason: "copy" }); return outcome.result.failed.map((entry) => entry.key).join(","); },
    move: async () => {
      mode = "move";
      // What a move must carry: a part only this computer changed, of something My Cloud lists.
      const owed = [...cloud.keys()].filter((key) => here.has(key) && !unlisted.has(key) && ["bot", "setting", "webhook", "routine"].includes(kindOf(key)))
        .flatMap((key) => Object.keys(cloud.get(key)).filter((name) => !history(key, name) && owner.get(key)[name] === cloud.get(key)[name]).map((name) => [key, name]));
      const outcome = await send.send({ reason: "move" });
      if (!outcome.result.failed.length) for (const [key, name] of owed) {
        if (cloud.has(key) && cloud.get(key)[name] !== here.get(key)[name]) fault(`a move left ${key} ${name} behind: My Cloud holds "${cloud.get(key)[name]}", this computer "${here.get(key)[name]}"`);
      }
      return outcome.result.failed.map((entry) => entry.key).join(",");
    },
    "app restarted, the move's journal gone": () => { send = createCloudSend(deps); return ""; },
  };
  const weights = { "edit here": 6, "add here": 2, "edit on My Cloud": 5, "empty on My Cloud": 1, "made the same on My Cloud": 2, "removed on My Cloud": 1, "My Cloud stops or starts listing a bot": 1,
    look: 3, send: 1, copy: 8, move: 2, "app restarted, the move's journal gone": 1 };
  const bag = Object.entries(weights).flatMap(([name, weight]) => Array(weight).fill(name));

  async function step(name) {
    mode = null;
    const said = await ops[name]();
    mode = null;
    if (said === null) return;
    steps.push(`${name}${said ? `: ${said}` : ""}`);
    // Nothing My Cloud holds is marked as removed there. (A bot it holds and does not list is looked up, so that one too.)
    for (const [key, why] of Object.entries(store.value?.clouds?.[CLOUD]?.off ?? {})) if (why === "removed" && cloud.has(key)) fault(`${key} is marked removed on My Cloud, which holds it`);
    assert.deepEqual(faults, [], `seed ${seed}, after ${steps.length} steps:\n  ${steps.join("\n  ")}`);
  }
  return { rng, here, cloud, owner, add, step, bag, store, faults, steps, get send() { return send; } };
}

/** Both sides start with some of the same things, each with its own text in some parts. */
function populate(w) {
  for (const key of ["bot:ember", "setting:profile", "login:crm.example|ops"]) {
    w.add(w.here, key, Object.fromEntries(PARTS[kindOf(key)].map((name) => [name, `h-${name}`])));
    if (w.rng.int(3)) w.add(w.cloud, key, Object.fromEntries(PARTS[kindOf(key)].map((name) => [name, w.rng.int(2) ? `h-${name}` : `c-${name}`])));
  }
  w.add(w.here, "bot:juno", { soul: "h-soul" });
  w.add(w.here, "webhook:w1", { def: "h-def" });
  w.add(w.here, "routine:r1", { def: "h-def", runs: "r1" });
}

const [from, to] = (process.env.OMB_INVARIANT_SEEDS ?? "1-300").split("-").map(Number);

test(`random edits, looks, sends, copies and moves on both sides keep the copy rule (seeds ${from} to ${to})`, async () => {
  for (let seed = from; seed <= to; seed++) {
    const w = world(seed);
    populate(w);
    for (let n = 0; n < 40; n++) await w.step(w.rng.pick(w.bag));
  }
});

test("the same, from a record a move of an older build left: parts it settled as My Cloud's carry no proof", async () => {
  for (let seed = from; seed <= Math.min(to, from + 99); seed++) {
    // Soul and name were changed on both sides and a move settled them; the journal is gone and the record has no proof.
    const preset = { v: 1, clouds: { [CLOUD]: { on: { "webhook:w1": true }, sent: { "bot:ember": { soul: ["hh-soul", "hc-soul"], title: ["hh-title", "hh-title"], description: ["hh-description", "hh-description"] },
      "setting:profile": { name: ["hh-name", "hc-name"], email: ["hh-email", "hh-email"], about: ["hh-about", "hh-about"] } } } } };
    const w = world(seed, { preset });
    w.add(w.here, "bot:ember", { soul: "h-soul", title: "h-title", description: "h-description" });
    w.add(w.cloud, "bot:ember", { soul: "c-soul", title: "h-title", description: "h-description" });
    w.add(w.here, "setting:profile", { name: "h-name", email: "h-email", about: "h-about" });
    w.add(w.cloud, "setting:profile", { name: "c-name", email: "h-email", about: "h-about" });
    w.add(w.here, "webhook:w1", { def: "h-def" });
    // What that record saw the same on both sides was agreed then.
    for (const [key, name] of [["bot:ember", "title"], ["bot:ember", "description"], ["setting:profile", "email"], ["setting:profile", "about"]]) w.owner.get(key)[name] = w.cloud.get(key)[name];
    for (let n = 0; n < 25; n++) await w.step(w.rng.pick(w.bag));
  }
});

test(`a bot and its routine alone, with moves as likely as copies (seeds ${from} to ${to})`, async () => {
  // A move takes the routine's definition changed last, and sends My Cloud's own back to it with this computer's runs:
  // that write is no leave for a later copy.
  const bag = Object.entries({ "edit here": 4, "edit on My Cloud": 4, look: 1, copy: 3, move: 3, "app restarted, the move's journal gone": 1 }).flatMap(([name, weight]) => Array(weight).fill(name));
  for (let seed = from; seed <= to; seed++) {
    const w = world(seed, { only: ["bot:ember", "routine:r1"] });
    for (const side of [w.here, w.cloud]) { w.add(side, "bot:ember", { soul: "a", title: "a", description: "a" }); w.add(side, "routine:r1", { def: "a", runs: "r1" }); }
    await w.step("look");
    for (let n = 0; n < 30; n++) await w.step(w.rng.pick(bag));
  }
});

test("the reviewer's sequence: changed on both sides, settled by a move, the journal gone, changed here again, copied", async () => {
  const w = world(0);
  w.add(w.here, "bot:ember", { soul: "a" });
  w.add(w.cloud, "bot:ember", { soul: "a" });
  await w.step("look");
  w.here.get("bot:ember").soul = "b";
  w.cloud.get("bot:ember").soul = "c";
  await w.step("move");
  assert.equal(w.cloud.get("bot:ember").soul, "c", "the move keeps My Cloud's, as it always did");
  await w.step("app restarted, the move's journal gone");
  w.here.get("bot:ember").soul = "d";
  await w.step("copy");
  assert.equal(w.cloud.get("bot:ember").soul, "c", "and so does the copy after it");
  assert.deepEqual(w.store.value.clouds[CLOUD].theirs, { "bot:ember": ["soul"] }, "which names the bot");
});
