// The copy rule (cloud-send-parts.mjs guardCopy), checked from outside the send: a world of two sides that keeps its
// own account of who wrote each part My Cloud holds, never reading the send's record, and random sequences of edits on
// both sides, looks, sends, copies, moves and restarts, some of them failing or cut short. After every step:
//
//   1. no copy wrote over a part unless My Cloud held there exactly what this computer last wrote there, or what both
//      sides were last seen holding alike;
//   2. nothing My Cloud holds is marked as removed there;
//   3. a move carried every part only this computer changed;
//   4. every write to My Cloud was one this world knows how to account for;
//   5. two copies in a row, nothing failing, with nothing on My Cloud in the way, bring everything across: holding
//      everything back does not pass.
//
// My Cloud here saves as the real one does: a login over any login of the same account, whatever its key; an
// automation or skill over the one of its id, also one its summary leaves out, unless the copy says it takes it for new
// (`absent`, which an older Cloud ignores). Calls fail at random (408, 429, 503, no answer before or after My Cloud acted)
// and the app is killed mid-send at random: what it saved before then is what it starts again from.
//
// Nothing here holds a copy back after a move: "the move's journal gone" is what the keep switch leaves, and a copy
// may follow a move at any point, so the rule is checked by itself, without the app's hold (one-home-main.mjs).
//
// A failure prints its seed and the steps so far. `OMB_INVARIANT_SEEDS=from-to` runs other seeds.
import assert from "node:assert/strict";
import test from "node:test";

import { EMPTY, holdSameAccount, itemKey, planSend } from "./cloud-send-parts.mjs";
import { createCloudSend } from "./cloud-send.mjs";

const CLOUD = "https://omb-u-1.fly.dev";
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
const reply = (status, body) => ({ status, ok: status < 400, body });
const stored = (value = null, saved = () => {}) => ({ read: () => value, write(next) { value = structuredClone(next); saved(); }, get value() { return value; } });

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
/** One account, saved for any host of its site or kept to one host: My Cloud's own save takes either for the other. */
const LOGIN = "login:crm.example|ops", LOGIN_EXACT = "login:crm.example|ops|app.crm.example";
const LOGINS = [LOGIN, LOGIN_EXACT];
const history = (key, part) => kindOf(key) === "routine" && part === "runs";
const union = (a, b) => [...new Set([...a.split(" "), ...b.split(" ")].filter(Boolean))].sort().join(" ");
const kindOf = (key) => key.split(":")[0];
/** A hash is one word (cloud-send-parts.mjs parseSendSummary drops any other): spaces and punctuation read as "_". */
const word = (text) => text.replace(/[^\w.-]/gu, "_");
const hashHere = (key, text) => (text === "" ? EMPTY : `${kindOf(key) === "login" ? "l" : "h"}${word(text)}`);
const hashThere = (key, text) => (text === "" ? EMPTY : `${kindOf(key) === "login" ? "c" : "h"}${word(text)}`);
const label = (key) => key.slice(key.indexOf(":") + 1).replace(/\|.*$/u, "");
const idOf = (key) => (kindOf(key) === "login" ? (key === LOGIN_EXACT ? "login-2" : "login-1") : key.slice(key.indexOf(":") + 1));
const FAULTS = ["408", "429", "503", "no answer", "answer lost", "app killed"];

/**
 * Two sides and the account of them. `here` and `cloud`: key to its parts' text. `owner[key][part]` is the text this
 * computer last put in that part of My Cloud: written by a send from here, or held alike by both sides when a send
 * looked. Absent: My Cloud's own from the start. A part is My Cloud's own whenever it holds anything else.
 * `unlisted`: bots My Cloud holds and leaves out of its summary. `hidden`: things My Cloud holds of its own that its
 * summary leaves out (an automation of a bot it does not list, a skill it cannot read: that one it does not answer for
 * by its id either). `blind`: bots a send made there and could not read back before filling them. `older`: a Cloud from
 * before a copy could read back a bot nobody used or say it takes something for new. Every world says it knows a copy
 * (`copyChief`): a copy refuses a Cloud that does not, before it reads or writes a thing (cloud-copy-send.node-test.mjs).
 */
function world(seed, { preset = null, only = null, older = false } = {}) {
  const rng = random(seed);
  const here = new Map(), cloud = new Map(), owner = new Map(), madeWith = new Map(), unsure = new Set(), wrote = [], made = new Set(), known = new Set(), glimpsed = new Set(), deleted = new Set(), unlisted = new Set(), hidden = new Set(), blind = new Set(), garbled = new Set();
  const steps = [], faults = [];
  let mode = null, edits = 0, calls = 0, fault = null, dead = false, readback = null, outcome = null, hook = null, killAt = null;
  /** When each side last changed a routine's definition: a move takes the one changed last. */
  const changed = { here: new Map(), cloud: new Map() };
  const wrong = (text) => faults.push(text);
  const item = (side, hash) => (key) => ({ key, kind: kindOf(key), label: label(key), id: idOf(key), ...(OF_EMBER.has(kindOf(key)) ? { bot: "ember" } : {}),
    ...(kindOf(key) === "login" ? { detail: "ops" } : {}), parts: Object.fromEntries(Object.entries(side.get(key)).map(([part, text]) => [part, hash(key, text)])) });
  const listed = (side, key) => side !== cloud || !(unlisted.has(key) || hidden.has(key));
  /** An entry My Cloud lists in a shape this computer cannot read (a key longer than it reads, say). */
  const unreadable = (entry) => (side) => (side === cloud && garbled.has(entry.key) ? { ...entry, key: `${entry.key}|${"x".repeat(1100)}` } : entry);
  const summary = (side, hash, { move, keep = null }) => ({ v: 1, appVersion: "0.1.205", chats: 1,
    items: [...side.keys()].filter((key) => (move || !MOVE_ONLY.has(kindOf(key))) && (listed(side, key) || (key === keep && unlisted.has(key)))).map(item(side, hash)).map((entry) => unreadable(entry)(side)) });
  /** The send looked at both sides: what they hold alike is agreed, whoever wrote it. A look that does not ask for the
   * move's kinds sees none of them. */
  const looked = (move) => {
    for (const [key, parts] of cloud) {
      if ((!move && MOVE_ONLY.has(kindOf(key))) || !listed(cloud, key) || garbled.has(key)) continue;
      // Known to this computer, and agreed, once the send kept what it saw (`noted`, at its next save).
      glimpsed.add(key);
      if (kindOf(key) === "login" || !here.has(key)) continue;
      for (const [part, text] of Object.entries(parts)) if (here.get(key)[part] === text) agreed.push([key, part, text]);
    }
  };
  /** What a send saw is the app's once it saved after seeing it, nothing having failed yet (it plans, and saves, before
   * it writes anything; the app killed before then saved nothing of it). */
  const agreed = [];
  const noted = (seen = glimpsed, alike = agreed) => {
    for (const key of seen) known.add(key);
    for (const [key, part, text] of alike) if (owner.has(key) && cloud.get(key)?.[part] === text) { owner.get(key)[part] = text; unsure.delete(`${key}#${part}`); }
  };
  /** The saves of the send under way, each with what it had seen by then. */
  let saves = null;
  /** A send writes these parts of an item on My Cloud. */
  const write = (key, values, how) => {
    const parts = cloud.get(key);
    if (!parts) return wrong(`${how} wrote ${key}, which My Cloud does not hold`);
    for (const [part, text] of Object.entries(values)) {
      if (!(part in parts)) continue;
      if (history(key, part)) { parts[part] = union(parts[part], text); continue; }
      // My Cloud's own, sent back to it as it is (a routine's definition in a move), is still My Cloud's own.
      if (parts[part] === text && here.get(key)?.[part] !== text) continue;
      if (mode === "copy" && owner.get(key)[part] !== parts[part] && parts[part] !== text) wrong(`a copy wrote over My Cloud's own ${key} ${part}: "${parts[part]}" became "${text}" (${how})`);
      parts[part] = text;
      owner.get(key)[part] = text;
      unsure.delete(`${key}#${part}`);
      wrote.push(`${key}#${part}`);
      if (kindOf(key) === "routine") changed.cloud.set(key, changed.here.get(key) ?? 0);
    }
  };
  const make = (key, how) => {
    if (cloud.has(key)) return false;
    if (deleted.has(key) && known.has(key)) wrong(`${how} brought back ${key}, which was removed on My Cloud`);
    cloud.set(key, Object.fromEntries(PARTS[kindOf(key)].map((part) => [part, ""])));
    made.add(key);
    owner.set(key, Object.fromEntries(PARTS[kindOf(key)].map((part) => [part, ""])));
    deleted.delete(key);
    return true;
  };
  /** My Cloud acting on one request, as the real one does. */
  function serve(method, route, body) {
    if (route === "/.well-known/openmausbot/environment") return reply(200, { capabilities: { cloudHome: true, move: 1, copyChief: 1 } });
    const asked = /^\/api\/cloud-send(?:\?(.*))?$/u.exec(route);
    if (method === "GET" && asked) {
      const query = new URLSearchParams(asked[1] ?? "");
      if (!query.has("item")) looked(query.get("move") === "1");
      const one = query.get("item");
      const all = summary(cloud, hashThere, { move: query.get("move") === "1", keep: one && !older && kindOf(one) === "bot" ? one : null });
      // A bot a copy had it make is answered with what it was made with.
      return reply(200, one ? { ...all, items: all.items.filter((entry) => entry.key === one).map((entry) => (madeWith.has(one) && !older ? { ...entry, made: madeWith.get(one) } : entry)) } : all);
    }
    if (method === "GET" && route === "/api/bots?messages=0") {
      // Its list of bots tells this computer of one the summary leaves out, too.
      const bots = [...cloud.keys()].filter((key) => kindOf(key) === "bot");
      for (const key of bots) glimpsed.add(key);
      return reply(200, { bots: bots.map((key) => ({ id: idOf(key) })) });
    }
    const kind = /^\/api\/cloud-send\/kind\?key=(.+)$/u.exec(route);
    if (method === "GET" && kind) {
      const key = decodeURIComponent(kind[1]);
      // A routine's record is its definition: its runs go beside it.
      const { runs: _runs, ...record } = cloud.get(key) ?? {};
      return cloud.has(key) && !(hidden.has(key) && kindOf(key) === "library-skill") ? reply(200, { v: 1, record, changedAt: changed.cloud.get(key) ?? 0 }) : reply(404, {});
    }
    if (method === "GET" && route === "/api/cloud-send/files") return reply(200, { v: 1, files: [], space: { freeBytes: 1e12, volumeBytes: 1e12 } });
    if (method === "GET" && route.startsWith("/api/cloud-send/chats")) return reply(200, { v: 1, conversations: [] });
    if (route === "/api/cloud-connections") return reply(200, { computer: { environmentId: "env-cloud", label: "My Cloud" }, connections: [], engines: ["claude"], commands: ["node"] });
    if (method === "GET") return reply(200, {});
    if (method === "POST" && route === "/api/bots") {
      if (!make(itemKey.bot(body.id), "POST /api/bots")) return reply(409, { error: "a bot with this id is already here" });
      // A newer Cloud keeps what it made the bot with for a copy; an older one keeps nothing, so until the send reads the
      // bot back nothing proves it.
      if (body.copied === true && !older) madeWith.set(itemKey.bot(body.id), Object.fromEntries(PARTS.bot.map((part) => [part, EMPTY])));
      else blind.add(itemKey.bot(body.id));
      unlisted.add(itemKey.bot(body.id)); // nobody used it yet: My Cloud's summary leaves it out
      readback = itemKey.bot(body.id);
      return reply(201, { bot: { id: body.id } });
    }
    const patched = /^\/api\/bots\/([\w-]+)$/u.exec(route);
    if (method === "PATCH" && patched) {
      write(itemKey.bot(patched[1]), Object.fromEntries(PARTS.bot.filter((part) => typeof body[part] === "string").map((part) => [part, body[part]])), route);
      if (PARTS.bot.some((part) => cloud.get(itemKey.bot(patched[1]))?.[part])) unlisted.delete(itemKey.bot(patched[1])); // in use now
      return reply(200, {});
    }
    // A bot a copy brought is listed from then on, used or not.
    if (method === "POST" && route === "/api/cloud-send/copied") { for (const id of body.bots ?? []) unlisted.delete(itemKey.bot(id)); return reply(200, { v: 1 }); }
    if (method === "PATCH" && route === "/api/config") {
      const profile = body.profile ?? {};
      make("setting:profile", route); // a server always has its settings: empty ones are nobody's
      write("setting:profile", Object.fromEntries([["name", profile.name], ["email", profile.email], ["about", profile.aboutMe]].filter(([, text]) => typeof text === "string")), route);
      return reply(200, {});
    }
    if (method === "PUT" && route === "/api/cloud-send/kind") {
      if (body.key.startsWith("bot:")) return reply(200, { v: 1, ok: true }); // move-only fields: none in this world
      if (body.absent === true && !older && cloud.has(body.key)) return reply(409, { error: "My Cloud has its own of this already.", held: true });
      make(body.key, "PUT kind");
      write(body.key, { ...body.record, ...(Array.isArray(body.runs) ? { runs: body.runs.join(" ") } : {}) }, `PUT kind ${body.key}`);
      return reply(200, { v: 1, ok: true });
    }
    if (method === "POST" && route === "/api/logins") {
      // The same account saved again replaces the one My Cloud holds, under whichever key it holds it (vault-store.ts).
      const key = body.exactHost ? `${LOGIN}|${body.site}` : LOGIN;
      const same = [...cloud.keys()].find((held) => LOGINS.includes(held)) ?? (make(key, route), key);
      write(same, { saved: body.password }, route);
      return reply(201, {});
    }
    // What only ever adds on My Cloud: memory, chats, where a bot came from.
    if (method === "POST" && ["/api/cloud-send/memory", "/api/cloud-send/copied", "/api/cloud-send/chats", "/api/cloud-send/chats/owner", "/api/cloud-send/chats/settings"].includes(route)) {
      return reply(200, route === "/api/cloud-send/chats" ? { conversations: 0, messages: 0, accepted: [], waiting: [], removed: [] } : { v: 1 });
    }
    wrong(`a write this world cannot account for: ${method} ${route}`);
    return reply(200, {});
  }
  const session = {
    call: async (method, route, body) => {
      if (dead) throw new TypeError("fetch failed");
      const n = ++calls, at = readback;
      readback = null;
      const forced = hook?.(method, route, body);
      if (forced) return forced;
      const now = fault && (n === fault.at || fault.when?.(method, route) === true);
      if (now) {
        fault.fired = true;
        if (fault.kind === "app killed") { dead = true; fault.saved = structuredClone(store.value); throw new TypeError("fetch failed"); }
        if (fault.kind === "no answer") throw new TypeError("fetch failed");
        if (fault.kind !== "answer lost") return reply(Number(fault.kind), { error: "busy" });
      }
      const answer = serve(method, route, body);
      // Read back right after it was made: what My Cloud made it with is known from here on.
      if (at && method === "GET" && route.startsWith(`/api/cloud-send?item=${encodeURIComponent(at)}`) && answer.body.items?.some((entry) => entry.key === at)) blind.delete(at);
      if (now && fault.kind === "answer lost") throw new TypeError("fetch failed");
      return answer;
    },
    upload: async (route) => { wrong(`an upload this world cannot account for: ${route}`); return reply(201, {}); },
    close: async () => {},
  };
  // A look keeps what it saw when it saves. A send's saves are weighed when it ends: a send that stopped saves its
  // failure last, maybe before it planned, and the app killed kept only what it saved before then.
  const store = stored(preset, () => { if (!saves) { noted(); glimpsed.clear(); agreed.length = 0; } else saves.push({ seen: [...glimpsed], alike: [...agreed], after: Boolean(fault?.fired || dead) }); });
  // A record kept from before says, by what it sent, what this computer already knew My Cloud held.
  for (const key of Object.keys(preset?.clouds?.[CLOUD]?.sent ?? {})) known.add(key);
  const deps = {
    local: async (route, init) => {
      if (init?.method && init.method !== "GET") return json({ v: 1 });
      if (route === "/api/cloud-send" || route === "/api/cloud-send?move=1") return json(summary(here, hashHere, { move: route.endsWith("move=1") }));
      if (route === "/api/bots?messages=0") return json({ bots: [...here.keys()].filter((key) => kindOf(key) === "bot").map((key) => ({ id: idOf(key), threadId: `t-${idOf(key)}`, name: idOf(key), ...here.get(key) })) });
      if (route === "/api/config") { const profile = here.get("setting:profile") ?? {}; return json({ profile: { name: profile.name ?? "", email: profile.email ?? "", aboutMe: profile.about ?? "" } }); }
      if (route.startsWith("/api/cloud-send/kind?key=")) { const key = decodeURIComponent(route.slice("/api/cloud-send/kind?key=".length)); const { runs, ...record } = here.get(key) ?? {}; return json({ v: 1, dataDir: "/desk/.openmausbot", record: key.startsWith("bot:") ? {} : record, ...(kindOf(key) === "routine" ? { runs: [runs], changedAt: changed.here.get(key) ?? 0 } : {}) }); }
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
    handoff: async (what) => {
      const key = LOGINS.find((login) => here.has(login) && idOf(login) === what.id);
      return what.kind === "login" && key ? { login: { site: key === LOGIN_EXACT ? "app.crm.example" : "crm.example", username: "ops", password: here.get(key).saved, exactHost: key === LOGIN_EXACT, bots: [] } } : {};
    },
    store, engineWaitMs: 0, patience: { stallMs: 0, waits: [0], blips: [] },
  };
  let send = createCloudSend(deps);
  const restart = () => { send = createCloudSend(deps); };

  const text = () => `v${++edits}`;
  const add = (side, key, values) => { side.set(key, { ...Object.fromEntries(PARTS[kindOf(key)].map((part) => [part, ""])), ...values }); if (side === cloud) owner.set(key, {}); };
  const login = rng.int(2) ? LOGIN_EXACT : LOGIN;
  const pool = only ?? ["bot:ember", "bot:juno", "bot:kit", "setting:profile", "webhook:w1", "routine:r1", "library-skill:notes", login];
  /** One side changes a part: history grows, anything else is replaced. */
  const edit = (side, key, name) => { const parts = side.get(key); parts[name] = history(key, name) ? union(parts[name], text()) : text(); if (kindOf(key) === "routine" && name === "def") changed[side === here ? "here" : "cloud"].set(key, ++edits); };
  const part = (key) => rng.pick(PARTS[kindOf(key)]);
  const on = (side) => [...side.keys()];

  /** A send of this kind, maybe with a call failing or the app killed at a random point of it. */
  async function run(reason, faulty) {
    calls = 0;
    fault = faulty ? { at: 1 + rng.int(14), kind: rng.pick(FAULTS) } : killAt ? { when: killAt, kind: "app killed" } : null;
    killAt = null;
    mode = reason === "button" ? "send" : reason;
    let done = null;
    wrote.length = 0;
    saves = [];
    try { done = await send.send({ reason }); } catch {}
    const hit = fault?.fired ? fault : null;
    const kept = hit?.kind === "app killed" ? saves.filter((save) => !save.after) : done ? saves : saves.slice(0, -1);
    saves = null;
    if (kept.length) noted(kept.at(-1).seen, kept.at(-1).alike);
    glimpsed.clear();
    agreed.length = 0;
    // A send something failed in may not have kept what it wrote (its answer lost, or the app killed before it saved):
    // that part is this computer's, and the app may not know it.
    if (hit) for (const id of wrote) unsure.add(id);
    if (hit?.kind === "app killed") {
      dead = false;
      store.write(hit.saved);
      restart();
    }
    fault = null;
    outcome = done;
    return { done, hit };
  }
  const said = ({ done, hit }) => `${hit ? `${hit.kind} at call ${hit.at ?? "chosen"}; ` : ""}${done ? done.result.failed.map((entry) => entry.key).join(",") : "stopped"}`;

  /** What stands in the way on My Cloud of something of this computer's: a part My Cloud holds otherwise than this
   * computer last put there (or than both sides were seen holding alike), and anything My Cloud holds without listing
   * it, or that a send made and could not read back. */
  const inTheWay = (key) => {
    // An entry of its kind My Cloud listed unreadably: nothing new of that kind, and no login at all, can be ruled out.
    if ([...garbled].some((other) => other === key || (kindOf(other) === kindOf(key) && (kindOf(key) === "login" || !cloud.has(key))))) return true;
    if (blind.has(key) || hidden.has(key) || [...unsure].some((id) => id.startsWith(`${key}#`)) || (kindOf(key) === "login" && LOGINS.some((other) => other !== key && cloud.has(other)))) return true;
    if (!cloud.has(key)) return false;
    const theirs = cloud.get(key);
    return Object.entries(theirs).some(([name, held]) => !history(key, name) && held !== owner.get(key)[name] && (kindOf(key) === "login" || held !== here.get(key)[name]));
  };
  /** What a copy brings: what this computer has, but not what was removed on My Cloud (with what belongs to it), nor a
   * bot My Cloud holds and does not list. */
  const brings = (key) => !(deleted.has(key) && known.has(key)) && !(OF_EMBER.has(kindOf(key)) && deleted.has("bot:ember") && known.has("bot:ember")) && !unlisted.has(key);
  const arrived = (key) => cloud.has(key) && Object.entries(here.get(key)).every(([name, mine]) => (history(key, name)
    ? mine.split(" ").filter(Boolean).every((run) => cloud.get(key)[name].split(" ").includes(run)) : cloud.get(key)[name] === mine));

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
      for (const gone of key === "bot:ember" ? [key, "webhook:w1", "routine:r1"] : [key]) if (cloud.delete(gone)) { owner.delete(gone); unlisted.delete(gone); hidden.delete(gone); garbled.delete(gone); deleted.add(gone); }
      return key; },
    "My Cloud stops or starts listing a bot": () => { const bots = on(cloud).filter((key) => kindOf(key) === "bot"); if (!bots.length) return null; const key = rng.pick(bots); if (!unlisted.delete(key)) unlisted.add(key); return key; },
    "My Cloud saves the same login under its other key": () => {
      if (only) return null;
      const other = LOGINS.find((key) => key !== login);
      if (cloud.has(other)) return null;
      add(cloud, other, { saved: text() });
      return other;
    },
    "My Cloud lists something unreadably": () => {
      const keys = on(cloud).filter((key) => ["login", "webhook", "bot"].includes(kindOf(key)));
      if (!keys.length) return null;
      const key = rng.pick(keys);
      if (!garbled.delete(key)) garbled.add(key);
      return key;
    },
    "My Cloud holds its own, unlisted": () => {
      // Of an id this computer has too, that this computer never sent: an automation of a bot it does not list, or a
      // library skill it cannot read (an older Cloud would write over that one, so it is not made for one).
      const free = ["webhook:w1", "routine:r1", ...(older ? [] : ["library-skill:notes"])].filter((key) => (only ? only.includes(key) : true) && !cloud.has(key) && !known.has(key) && !made.has(key) && !deleted.has(key));
      if (!free.length) return null;
      const key = rng.pick(free);
      add(cloud, key, Object.fromEntries(PARTS[kindOf(key)].map((name) => [name, `c-${text()}`])));
      hidden.add(key);
      return key;
    },
    look: async () => { await send.compare().catch(() => {}); glimpsed.clear(); agreed.length = 0; return ""; },
    send: async () => said(await run("button", false)),
    copy: async () => said(await run("copy", false)),
    "copy, failing": async () => said(await run("copy", true)),
    "send, failing": async () => said(await run("button", true)),
    move: async () => {
      // What a move must carry: a part only this computer changed, of something My Cloud lists so it can be read.
      const owed = [...cloud.keys()].filter((key) => here.has(key) && listed(cloud, key) && !garbled.has(key) && ["bot", "setting", "webhook", "routine"].includes(kindOf(key)))
        .flatMap((key) => Object.keys(cloud.get(key)).filter((name) => !history(key, name) && owner.get(key)[name] === cloud.get(key)[name] && !unsure.has(`${key}#${name}`)).map((name) => [key, name]));
      const ran = await run("move", false);
      if (ran.done && !ran.done.result.failed.length) for (const [key, name] of owed) {
        if (cloud.has(key) && cloud.get(key)[name] !== here.get(key)[name]) wrong(`a move left ${key} ${name} behind: My Cloud holds "${cloud.get(key)[name]}", this computer "${here.get(key)[name]}"`);
      }
      return said(ran);
    },
    "move, failing": async () => said(await run("move", true)),
    "app restarted, the move's journal gone": () => { restart(); return ""; },
    "copy twice, nothing failing": async () => {
      const going = on(here).filter(brings);
      const clear = !going.some(inTheWay);
      for (let n = 0; n < 2; n++) {
        const ran = await run("copy", false);
        if (!ran.done) return wrong("a copy with nothing failing stopped");
      }
      // Something in the way (a part My Cloud changed, or one a move once left as My Cloud's and nothing changed here
      // since) is the copy rule's to keep, and the tests below say how it is named.
      if (clear) for (const key of going) {
        if (!arrived(key)) wrong(`nothing stood in the way on My Cloud, and ${key} did not arrive: My Cloud holds ${JSON.stringify(cloud.get(key) ?? null)}, this computer ${JSON.stringify(here.get(key))}`);
      }
      return clear ? "nothing in the way" : "something in the way";
    },
  };
  const weights = { "edit here": 6, "add here": 2, "edit on My Cloud": 5, "empty on My Cloud": 1, "made the same on My Cloud": 2, "removed on My Cloud": 1, "My Cloud stops or starts listing a bot": 1,
    "My Cloud saves the same login under its other key": 1, "My Cloud holds its own, unlisted": 1, "My Cloud lists something unreadably": 1, look: 3, send: 1, copy: 6, "copy, failing": 4, "send, failing": 1, move: 2, "move, failing": 1,
    "app restarted, the move's journal gone": 1, "copy twice, nothing failing": 2 };
  const bag = Object.entries(weights).flatMap(([name, weight]) => Array(weight).fill(name));

  async function step(name) {
    mode = null;
    const happened = await ops[name]();
    mode = null;
    if (happened === null) return;
    steps.push(`${name}${happened ? `: ${happened}` : ""}`);
    // Nothing My Cloud holds is marked as removed there. (A bot it holds and does not list is looked up, so that one too.)
    for (const [key, why] of Object.entries(store.value?.clouds?.[CLOUD]?.off ?? {})) if (why === "removed" && cloud.has(key)) wrong(`${key} is marked removed on My Cloud, which holds it`);
    assert.deepEqual(faults, [], `seed ${seed}${older ? " (an older My Cloud)" : ""}, after ${steps.length} steps:\n  ${steps.join("\n  ")}`);
  }
  return { rng, here, cloud, owner, add, step, bag, store, faults, steps, login, get send() { return send; }, set hook(value) { hook = value; }, set killAt(value) { killAt = value; }, get outcome() { return outcome; } };
}

/** Both sides start with some of the same things, each with its own text in some parts. */
function populate(w) {
  for (const key of ["bot:ember", "setting:profile", w.login]) {
    w.add(w.here, key, Object.fromEntries(PARTS[kindOf(key)].map((name) => [name, `h-${name}`])));
    if (w.rng.int(3)) w.add(w.cloud, key, Object.fromEntries(PARTS[kindOf(key)].map((name) => [name, w.rng.int(2) ? `h-${name}` : `c-${name}`])));
  }
  w.add(w.here, "bot:juno", { soul: "h-soul" });
  w.add(w.here, "webhook:w1", { def: "h-def" });
  w.add(w.here, "routine:r1", { def: "h-def", runs: "r1" });
}

const [from, to] = (process.env.OMB_INVARIANT_SEEDS ?? "1-300").split("-").map(Number);

test(`random edits, looks, sends, copies and moves on both sides, some failing or cut short, keep the copy rule and bring what nothing stands in the way of (seeds ${from} to ${to})`, async () => {
  for (let seed = from; seed <= to; seed++) {
    const w = world(seed);
    populate(w);
    for (let n = 0; n < 40; n++) await w.step(w.rng.pick(w.bag));
    await w.step("copy twice, nothing failing");
  }
});

test(`the same against an older My Cloud, which cannot read back a bot nobody used nor refuse a write over its own (seeds ${from} to ${Math.min(to, from + 99)})`, async () => {
  for (let seed = from; seed <= Math.min(to, from + 99); seed++) {
    const w = world(seed, { older: true });
    populate(w);
    for (let n = 0; n < 40; n++) await w.step(w.rng.pick(w.bag));
    await w.step("copy twice, nothing failing");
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
  const bag = Object.entries({ "edit here": 4, "edit on My Cloud": 4, look: 1, copy: 3, "copy, failing": 2, move: 3, "app restarted, the move's journal gone": 1, "copy twice, nothing failing": 1 }).flatMap(([name, weight]) => Array(weight).fill(name));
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

const theirs = (w) => w.outcome.result.notes.filter((note) => note.kind === "theirs").map((note) => note.item);

test("a login of an account My Cloud holds under another key is left and named, on every copy, and never written over", async () => {
  for (const [mine, other] of [[LOGIN, LOGIN_EXACT], [LOGIN_EXACT, LOGIN]]) {
    const w = world(1);
    w.add(w.here, mine, { saved: "HERE-PW-1" });
    w.add(w.cloud, other, { saved: "CLOUD-PW-1" });
    await w.step("copy");
    assert.equal(w.cloud.get(other).saved, "CLOUD-PW-1");
    assert.ok(!w.cloud.has(mine), "nor saved beside it, which My Cloud would take for the same account");
    assert.deepEqual(theirs(w), ["crm.example"], "named as left because My Cloud has its own");
    assert.deepEqual(w.outcome.result.failed, [], "never as not arrived");
    w.cloud.get(other).saved = "CLOUD-PW-2";
    w.here.get(mine).saved = "HERE-PW-2";
    await w.step("copy");
    assert.equal(w.cloud.get(other).saved, "CLOUD-PW-2", "the next copy too");
    assert.deepEqual(theirs(w), ["crm.example"]);
  }
});

test("a login this computer copied is left too once My Cloud holds another login of its account, which My Cloud's save may find first", async () => {
  // My Cloud saved its own first, kept to another host; the two became one account there later (its hosts grew).
  const w = world(5);
  w.add(w.here, LOGIN, { saved: "HERE-PW-1" });
  await w.step("copy");
  assert.equal(w.cloud.get(LOGIN).saved, "HERE-PW-1");
  // Listed first there, as My Cloud's save looks for the same account.
  const copied = w.cloud.get(LOGIN);
  w.cloud.delete(LOGIN);
  w.add(w.cloud, LOGIN_EXACT, { saved: "CLOUD-PW-1" });
  w.cloud.set(LOGIN, copied);
  w.here.get(LOGIN).saved = "HERE-PW-2";
  await w.step("copy");
  assert.equal(w.cloud.get(LOGIN_EXACT).saved, "CLOUD-PW-1", "the save My Cloud would make lands on its own login: none is made");
  assert.deepEqual(theirs(w), ["crm.example"]);
});

test("a bot field My Cloud did not take on the bot's first arrival goes on the next copy, unless it was changed there since; an older My Cloud leaves it and names it", async () => {
  for (const older of [false, true]) {
    for (const edited of [false, true]) {
      const w = world(2, { older });
      w.add(w.here, "bot:fresh", { soul: "Fresh, written here.", title: "t" });
      // Every write of the soul is answered 503 in the first copy: the copy finishes, and the soul did not arrive.
      w.hook = (method, route, body) => (method === "PATCH" && route === "/api/bots/fresh" && typeof body.soul === "string" ? reply(503, { error: "busy" }) : null);
      await w.step("copy");
      w.hook = null;
      assert.equal(w.cloud.get("bot:fresh").soul, "");
      assert.equal(w.cloud.get("bot:fresh").title, "t", "the rest arrived");
      if (edited) w.cloud.get("bot:fresh").soul = "Fresh, written on My Cloud.";
      await w.step("copy");
      if (edited || older) {
        assert.equal(w.cloud.get("bot:fresh").soul, edited ? "Fresh, written on My Cloud." : "", `${older ? "an older" : "a"} My Cloud keeps what it holds`);
        assert.ok(theirs(w).includes("fresh"), "and the bot is named");
      } else assert.equal(w.cloud.get("bot:fresh").soul, "Fresh, written here.", "what My Cloud made the bot with was proved: the field goes");
    }
  }
});

test("a copy the app was killed in, between making a bot and filling it, leaves a field changed on My Cloud since, and names the bot", async () => {
  for (const edited of [false, true]) {
    const w = world(3);
    w.add(w.here, "bot:fresh", { soul: "Fresh, written here.", title: "t" });
    // Killed at the bot's first PATCH, after it was made and read back: the app starts again from what it saved then.
    w.killAt = (method, route) => method === "PATCH" && route === "/api/bots/fresh";
    await w.step("copy");
    assert.deepEqual(w.cloud.get("bot:fresh"), { soul: "", title: "", description: "" }, "made, never filled");
    if (edited) w.cloud.get("bot:fresh").soul = "Fresh, written on My Cloud.";
    await w.step("copy twice, nothing failing");
    assert.equal(w.cloud.get("bot:fresh").soul, edited ? "Fresh, written on My Cloud." : "Fresh, written here.");
    assert.equal(w.cloud.get("bot:fresh").title, "t");
    if (edited) assert.ok(theirs(w).includes("fresh"), "named");
  }
});

test("a part a copy left as My Cloud's own is this computer's again once a move wrote this computer's there, even when the move was cut before it looked again", async () => {
  const w = world(7, { only: ["bot:ember"] });
  w.add(w.here, "bot:ember", { soul: "a" });
  w.add(w.cloud, "bot:ember", { soul: "a" });
  await w.step("look");
  w.cloud.get("bot:ember").soul = "b";
  w.here.get("bot:ember").soul = "c";
  await w.step("copy");
  assert.equal(w.cloud.get("bot:ember").soul, "b", "held as My Cloud's own");
  await w.step("move");
  w.here.get("bot:ember").soul = "d";
  // The move writes "d" and the app is killed as it asks My Cloud what it holds after.
  let summaries = 0;
  w.killAt = (method, route) => method === "GET" && route === "/api/cloud-send?move=1" && ++summaries === 2;
  await w.step("move");
  assert.equal(w.cloud.get("bot:ember").soul, "d", "the move wrote this computer's");
  w.here.get("bot:ember").soul = "e";
  await w.step("copy");
  assert.equal(w.cloud.get("bot:ember").soul, "e", "no longer My Cloud's own: a change made here goes");
});

test("a login of the same account whose username differs only in case is My Cloud's own all the same", async () => {
  const mine = { v: 1, items: [{ key: "login:ex.test|ops", kind: "login", label: "ex.test", detail: "OPS", id: "l1", parts: { saved: "l1" } }] };
  const theirs = { v: 1, items: [{ key: "login:ex.test|ops|app.ex.test", kind: "login", label: "app.ex.test", detail: "ops", id: "l2", parts: { saved: "c1" } }] };
  const planned = planSend({ local: mine, cloud: theirs });
  const kept = { proof: {}, theirs: {} };
  assert.equal(holdSameAccount(planned, kept, mine, theirs).held, true);
  assert.deepEqual(kept.theirs, { "login:ex.test|ops": ["saved"] });
});

test("the app killed between making a bot and reading it back: a newer My Cloud's record of what it made completes it; an older one's is left and named; deleted there, it stays deleted", async () => {
  for (const [older, edited, deleted] of [[false, false, false], [false, true, false], [true, false, false], [false, false, true]]) {
    const w = world(6, { older });
    w.add(w.here, "bot:fresh", { soul: "Fresh, written here.", title: "t" });
    w.killAt = (method, route) => method === "GET" && route.startsWith(`/api/cloud-send?item=${encodeURIComponent("bot:fresh")}`);
    await w.step("copy");
    assert.deepEqual(w.cloud.get("bot:fresh"), { soul: "", title: "", description: "" }, "made, never read back nor filled");
    if (edited) w.cloud.get("bot:fresh").title = "Set on My Cloud.";
    if (deleted) { w.cloud.delete("bot:fresh"); }
    await w.step("copy");
    await w.step("copy");
    const label = `${older ? "older" : "newer"}${edited ? ", edited there" : ""}${deleted ? ", deleted there" : ""}`;
    if (deleted) { assert.ok(!w.cloud.has("bot:fresh"), `${label}: not made again`); continue; }
    const there = w.cloud.get("bot:fresh");
    if (older) {
      assert.equal(there.soul, "", `${label}: nothing proves what it holds`);
      assert.ok(theirs(w).includes("fresh"), `${label}: named`);
    } else {
      assert.equal(there.soul, "Fresh, written here.", `${label}: completed`);
      assert.equal(there.title, edited ? "Set on My Cloud." : "t", label);
      if (edited) assert.ok(theirs(w).includes("fresh"), `${label}: the field changed there is named`);
    }
  }
});

test("an automation or a library skill My Cloud holds and does not list is never written over: it is left and named", async () => {
  for (const key of ["routine:r1", "webhook:w1", "library-skill:notes"]) {
    const w = world(4);
    w.add(w.here, "bot:ember", { soul: "s" });
    w.add(w.cloud, "bot:ember", { soul: "s" });
    w.add(w.here, key, Object.fromEntries(PARTS[kindOf(key)].map((name) => [name, `h-${name}`])));
    await w.step("look");
    await w.step("My Cloud holds its own, unlisted");
    const before = structuredClone(w.cloud.get(key) ?? null);
    await w.step("copy");
    if (before) {
      assert.deepEqual(w.cloud.get(key), before, `${key} stays My Cloud's own`);
      assert.ok(theirs(w).includes(label(key)), "and is named");
    }
  }
});
