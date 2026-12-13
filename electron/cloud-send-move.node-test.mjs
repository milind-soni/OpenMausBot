import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { EMPTY, itemKey } from "./cloud-send-parts.mjs";
import { countCopy } from "./cloud-copy.mjs";
import { createCloudSend, sendNotice } from "./cloud-send.mjs";
import { manifestGaps, noGaps } from "./cloud-send-check.mjs";
import { installCloudSend, openOwnerSession } from "./cloud-send-main.mjs";

const CLOUD = "https://omb-u-1.fly.dev";
const LOCAL = "http://127.0.0.1:4100";
const summary = (items, extra = {}) => ({ v: 1, appVersion: "0.1.120", items, chats: 1, ...extra });
const bot = (id, parts) => ({ key: itemKey.bot(id), kind: "bot", label: id, id, parts });
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
const reply = (status, body) => ({ status, ok: status < 400, body });
const stored = (value = null) => ({ read: () => value, write(next) { value = structuredClone(next); }, get value() { return value; } });

/**
 * This computer (`here`: its items, bots, connections and conversations) and a My Cloud that keeps what it is sent
 * (`there`: items by key, so a bot it makes takes its defaults until its fields arrive). `takesMove`: My Cloud says it
 * takes a move. `rowIds`: how many rows each of this computer's conversations has (one by default). Every call to My Cloud
 * is in `calls`.
 */
function sides({ here = [], bots = {}, there = [], connections = [], secrets = {}, takesMove = true, conversations = [], rowIds = {}, onCall = () => {} } = {}) {
  const calls = [];
  const cloud = new Map(there.map((item) => [item.key, structuredClone(item)]));
  const session = {
    call: async (method, route, body) => {
      calls.push(`${method} ${route}`);
      const intercepted = await onCall(method, route, body, cloud);
      if (intercepted) return intercepted;
      if (route === "/.well-known/openmausbot/environment") return reply(200, { capabilities: takesMove ? { cloudHome: true, move: 1 } : { cloudHome: true } });
      if (route.startsWith("/api/cloud-send?item=")) {
        const key = decodeURIComponent(route.slice("/api/cloud-send?item=".length).replace(/&move=1$/u, ""));
        return reply(200, summary([...cloud.values()].filter((item) => item.key === key || (item.kind === "skill" && key === itemKey.bot(item.bot)))));
      }
      if (route === "/api/cloud-send" || route === "/api/cloud-send?move=1") return reply(200, summary([...cloud.values()]));
      // What a copy asks before it sends something it takes for new: My Cloud holds none of it.
      if (method === "GET" && route.startsWith("/api/cloud-send/kind?key=") && !cloud.has(decodeURIComponent(route.slice("/api/cloud-send/kind?key=".length)))) return reply(404, { error: "not here" });
      if (method === "GET" && route === "/api/cloud-send/files") return reply(200, { v: 1, files: [], space: { freeBytes: 1e12, volumeBytes: 1e12 } });
      if (method === "GET" && route === "/api/cloud-send/chats") return reply(200, { v: 1, conversations: [] });
      if (route === "/api/cloud-connections") return reply(200, { computer: { environmentId: "env-cloud", label: "My Cloud" }, connections: [], engines: ["claude"], commands: ["node"] });
      if (method === "POST" && route === "/api/bots") {
        cloud.set(itemKey.bot(body.id), bot(body.id, { soul: "starter", title: EMPTY, name: "n" }));
        return reply(201, { bot: { id: body.id } });
      }
      const patched = /^\/api\/bots\/([\w-]+)$/u.exec(route);
      if (method === "PATCH" && patched) {
        const item = cloud.get(itemKey.bot(patched[1]));
        if (body.soul) item.parts.soul = `h:${body.soul}`;
        return reply(200, {});
      }
      if (route === "/api/cloud-send/chats") return reply(200, { conversations: 0, messages: 0, accepted: body.conversations.map((entry) => entry.threadId), waiting: [], removed: [] });
      return reply(200, {});
    },
    upload: async (route) => { calls.push(`UPLOAD ${route}`); return reply(201, { path: "/data/attachments/x.png" }); },
    close: async () => { calls.push("logout"); },
  };
  const opened = [];
  const asked = [];
  const deps = {
    local: async (route, init) => {
      if (init?.method && init.method !== "GET") { calls.push(`HERE ${init.method} ${route}`); return json({ v: 1, removed: true }); }
      if (route === "/api/cloud-send" || route === "/api/cloud-send?move=1") return json(summary(here));
      if (route.startsWith("/api/cloud-send/memory?bot=")) return json({ v: 1, files: [], journal: [] });
      if (route === "/api/cloud-send/memory") return json({ v: 1, about: { learned: [], removed: [] }, teams: [] });
      if (route === "/api/cloud-send/files") return json({ v: 1, files: [] });
      if (route.startsWith("/api/cloud-send/kind?key=")) return json({ v: 1, dataDir: "/desk/.openmausbot", record: route.includes("routine") ? { enabled: true } : route.includes("app-event") ? { enabled: false } : {} });
      if (route === "/api/cloud-send/chats?attachments=1") return json({ v: 1, dataDir: "/desk/.openmausbot", conversations, attachments: [] });
      if (route === "/api/bots?messages=0") return json({ bots: Object.entries(bots).map(([id, fields]) => ({ id, threadId: `t-${id}`, name: id, ...fields })) });
      if (/^\/api\/bots\/[\w-]+\/skills$/u.test(route)) return json({ skills: [] });
      if (/^\/api\/bots\/[\w-]+\/memory$/u.test(route)) return json({ topics: [] });
      if (route.includes("/memory/file")) return json({ exists: false, text: "" });
      if (route === "/api/cloud-connections") return json({ computer: { environmentId: "env-desk", label: "Amit's Mac" }, connections, engines: [], commands: [] });
      if (route === "/api/cloud-send/chats") return json({ v: 1, dataDir: "/desk/.openmausbot", conversations });
      const listed = /^\/api\/cloud-send\/chats\/ids\?thread=([\w-]+)&from=(\d+)$/u.exec(route);
      if (listed) {
        const all = Array.from({ length: rowIds[listed[1]] ?? 1 }, (_, i) => `${listed[1]}-${i + 1}`), from = Number(listed[2]);
        return json({ v: 1, ids: all.slice(from, from + 5_000), path: all.slice(from, from + 5_000), leaf: all.at(-1), more: from + 5_000 < all.length });
      }
      const rows = /^\/api\/cloud-send\/chats\/rows\?thread=([\w-]+)&after=(\d+)/u.exec(route);
      if (rows) return json({ rows: [{ id: `${rows[1]}-1`, at: 1 }], leaf: `${rows[1]}-1`, task: null, last: 1, lastId: `${rows[1]}-1`, more: false, restarted: false, attachments: [] });
      return json({}, 404);
    },
    cloud: { origin: () => CLOUD, asleep: () => false, read: async () => json(summary([...cloud.values()])), open: async (options) => { opened.push(options ?? null); return session; } },
    handoff: async (what) => {
      asked.push(what);
      if (what.kind === "connection") return secrets[what.id];
      if (what.kind === "connection-release") return { release: { released: true } };
      return {};
    },
    store: stored(),
    engineWaitMs: 0,
    patience: { stallMs: 0, waits: [0], blips: [] },
  };
  return { calls, cloud, deps, opened, asked };
}

test("a move carries everything: what was once kept here goes, what was removed on My Cloud stays removed, and apps and keys go before the bots", async () => {
  const off = { [itemKey.bot("ember")]: "you", [itemKey.bot("juno")]: "removed" };
  const make = () => sides({
    here: [bot("ember", { soul: "s1" }), bot("juno", { soul: "s2" })], bots: { ember: { soul: "s1" }, juno: { soul: "s2" } },
    connections: [{ id: "key:openrouter", kind: "key", label: "OpenRouter", for: ["openrouter"] }],
    secrets: { "key:openrouter": { connection: { config: { openrouter: { key: "sk-or-v1-fake" } } } } },
  });
  const moving = make();
  moving.deps.store = stored({ v: 1, clouds: { [CLOUD]: { off } } });
  const outcome = await createCloudSend(moving.deps).send({ reason: "move" });
  assert.deepEqual(outcome.result.failed, []);
  assert.deepEqual(outcome.result.bots, ["ember"], "kept here once, it goes now; removed on My Cloud, it never comes back");
  assert.equal(outcome.result.connections, 1);
  const key = moving.calls.indexOf("PATCH /api/config"), first = moving.calls.indexOf("POST /api/bots");
  assert.ok(key >= 0 && key < first, `the key went before the first bot: ${moving.calls.join(", ")}`);
  assert.deepEqual(moving.opened, [{ move: true }]);

  const sending = make();
  sending.deps.store = stored({ v: 1, clouds: { [CLOUD]: { off } } });
  const button = await createCloudSend(sending.deps).send();
  assert.deepEqual(button.result.bots, [], "Send everything still keeps here what the person kept here");
  assert.ok(!sending.calls.includes("PATCH /api/config"), "only a move carries apps and keys");
  assert.deepEqual(sending.opened, [null]);
});

test("a move goes only to a Cloud that says it takes one, and touches nothing on one that doesn't", async () => {
  const old = sides({ here: [bot("ember", { soul: "s1" })], bots: { ember: { soul: "s1" } }, takesMove: false });
  await assert.rejects(createCloudSend(old.deps).send({ reason: "move" }), /^CloudSendError: My Cloud is updating\. Your bots move there by themselves when it's done\.$/u);
  assert.deepEqual(old.calls.filter((call) => !call.startsWith("GET ")), ["logout"]);
});

test("the first pass leaves a sign-in that refreshes itself here; the final pass carries it, and this computer lets go of its copy", async () => {
  const linear = { name: "linear", server: { type: "http", url: "https://mcp.linear.example.test/mcp", headers: {}, enabled: true }, signIn: { url: "https://mcp.linear.example.test/mcp", state: "signed-in", tokens: { access: "a", refresh: "r" } } };
  const move = sides({ connections: [{ id: "mcp:linear", kind: "mcp", label: "linear", signIn: true }],
    secrets: { "mcp:linear": { connection: { mcp: linear }, digest: "d".repeat(64) } } });
  const send = createCloudSend(move.deps);
  await send.send({ reason: "move" });
  assert.ok(move.calls.includes("POST /api/mcp/servers"), "the server itself goes in the first pass");
  assert.ok(!move.calls.some((call) => call.endsWith("/sign-in")), "its sign-in stays here until this computer stops");
  assert.ok(!move.asked.some((what) => what.kind === "connection-release"));
  await send.send({ reason: "move", final: true });
  assert.ok(move.calls.includes("PUT /api/cloud-connections/mcp/linear/sign-in"));
  assert.deepEqual(move.asked.filter((what) => what.kind === "connection-release").map((what) => what.id), ["mcp:linear"]);
});

test("a bot a move made on My Cloud has all its fields sent again when the move was cut short before they were recorded", async () => {
  let cut = true;
  const move = sides({ here: [bot("ember", { soul: "h:mine", title: "h:boss" })], bots: { ember: { soul: "mine", title: "boss" } },
    onCall: (method, route) => { if (cut && method === "PATCH" && route === "/api/bots/ember") throw new TypeError("fetch failed"); } });
  const send = createCloudSend(move.deps);
  const first = await send.send({ reason: "move" });
  assert.equal(first.result.failed[0]?.key, itemKey.bot("ember"));
  assert.equal(move.cloud.get(itemKey.bot("ember")).parts.soul, "starter", "My Cloud made the bot with its own defaults");
  cut = false;
  move.calls.length = 0;
  await send.send({ reason: "move" });
  assert.ok(move.calls.includes("PATCH /api/bots/ember"), `its fields went this time: ${move.calls.join(", ")}`);
  assert.equal(move.cloud.get(itemKey.bot("ember")).parts.soul, "h:mine");
  assert.ok(!move.calls.includes("POST /api/bots"), "the bot is not made twice");
});

test("each item is recorded from My Cloud's own answer as soon as it went, so a send cut short later never takes it for My Cloud's own change", async () => {
  const store = stored({ v: 1, clouds: { [CLOUD]: { sent: { [itemKey.bot("juno")]: { team: ["p1", "p1"] } } } } });
  let cutAtEnd = true;
  const move = sides({ here: [bot("juno", { team: "p2" })], bots: { juno: { section: "Ops" } }, there: [bot("juno", { team: "p1" })],
    onCall: (method, route, _body, cloud) => {
      // My Cloud files the bot its own way: its own hash for what it took.
      if (method === "PATCH" && route === "/api/bots/juno") { cloud.get(itemKey.bot("juno")).parts.team = "p3"; return reply(200, {}); }
      if (cutAtEnd && method === "GET" && route === "/api/cloud-send?move=1" && cloud.get(itemKey.bot("juno")).parts.team === "p3") throw new TypeError("fetch failed");
    } });
  move.deps.store = store;
  const send = createCloudSend(move.deps);
  await assert.rejects(send.send({ reason: "move" }), /fetch failed/u);
  assert.ok(move.calls.includes(`GET /api/cloud-send?item=${encodeURIComponent(itemKey.bot("juno"))}&move=1`));
  cutAtEnd = false;
  const row = (await send.compare()).rows.find((entry) => entry.key === itemKey.bot("juno"));
  assert.equal(row.state, "on-both", "what My Cloud took is in step, not My Cloud's own change");
});

test("a bot My Cloud made as this computer stopped, before the answer came, is the move's own: all its fields go when it goes on", async () => {
  // Seen in the real app on Oct 22: killed mid-move, My Cloud made "Otto" 70 ms later, and the move went on taking it for
  // My Cloud's own bot: its colour never went, and the check called it missing on every pass.
  let dying = true;
  const move = sides({ here: [bot("ember", { soul: "h:mine" })], bots: { ember: { soul: "mine" } },
    onCall: (method, route, body, cloud) => {
      if (dying && method === "POST" && route === "/api/bots") { cloud.set(itemKey.bot(body.id), bot(body.id, { soul: "starter" })); throw new TypeError("fetch failed"); }
    } });
  await createCloudSend(move.deps).send({ reason: "move" });
  assert.equal(move.cloud.get(itemKey.bot("ember")).parts.soul, "starter", "My Cloud made it, this computer never heard");
  dying = false;
  move.calls.length = 0;
  await createCloudSend(move.deps).send({ reason: "move" });
  assert.equal(move.cloud.get(itemKey.bot("ember")).parts.soul, "h:mine", `this computer's fields went: ${move.calls.join(", ")}`);
  assert.ok(!move.calls.includes("POST /api/bots"), "the bot is not made twice");

  let lost = true;
  const never = sides({ here: [bot("juno", { soul: "h:j" })], bots: { juno: { soul: "j" } },
    onCall: (method, route) => { if (lost && method === "POST" && route === "/api/bots") throw new TypeError("fetch failed"); } });
  await createCloudSend(never.deps).send({ reason: "move" });
  lost = false;
  const again = await createCloudSend(never.deps).send({ reason: "move" });
  assert.deepEqual(again.result.bots, ["juno"], "one My Cloud never made goes now, and never counts as removed there");
  assert.equal(never.cloud.get(itemKey.bot("juno")).parts.soul, "h:j");
});

test("a move keeps My Cloud's version of a part both sides hold otherwise with nothing recorded, and records it, so its check never calls it missing", async () => {
  // The same bot on both sides with no send ever recorded (an earlier whole-workspace Copy, or a lost cloud-send.json),
  // and its approval changed on My Cloud since: §2.2 keeps My Cloud's. Seen in the real app on Oct 22: the check called
  // `access` missing on every pass, so the move froze, thawed and tried again every hour without end.
  const here = [bot("ember", { soul: "s1", access: EMPTY })], there = [bot("ember", { soul: "s1", access: "a-full" })];
  const move = sides({ here, bots: { ember: { soul: "s1" } }, there });
  const send = createCloudSend(move.deps);
  await send.send({ reason: "move" });
  assert.ok(!move.calls.includes("PATCH /api/bots/ember"), `My Cloud's is kept, nothing goes: ${move.calls.join(", ")}`);
  const sent = move.deps.store.value.clouds[CLOUD].sent;
  assert.deepEqual(sent[itemKey.bot("ember")].access, [EMPTY, "a-full"], "the move's decision is recorded");
  assert.equal(noGaps(manifestGaps({ items: here }, { items: there }, { sent })), true, "the check agrees with the plan");

  const button = sides({ here, bots: { ember: { soul: "s1" } }, there });
  await createCloudSend(button.deps).send();
  assert.equal(button.deps.store.value.clouds[CLOUD].sent[itemKey.bot("ember")].access, undefined, "Send everything still leaves it to the person");
});

test("Settings learns how many conversations are still to go, and a pass says how many did not all go", async () => {
  const conversations = ["a", "b", "c"].map((threadId) => ({ bot: "ember", threadId, last: 1, lastId: `${threadId}-1`, busy: threadId === "c" }));
  const move = sides({ here: [bot("ember", { soul: "s" })], there: [bot("ember", { soul: "s" })], bots: { ember: { soul: "s" } }, conversations,
    onCall: (method, route, body) => route === "/api/cloud-send/chats"
      ? reply(200, { conversations: 0, messages: 1, accepted: body.conversations.map((entry) => entry.threadId).filter((id) => id !== "b"), waiting: ["b"], removed: [] }) : null });
  const send = createCloudSend(move.deps);
  assert.deepEqual((await send.compare()).chats, { waiting: 3 });
  const outcome = await send.send({ reason: "move" });
  assert.equal(outcome.result.chats.left, 2, "one a bot is answering in, and one My Cloud did not take yet");
  assert.deepEqual(send.snapshot().chats, { waiting: 2 });
});

test("a move's session counts as someone using My Cloud, so it stays awake; any other session main opens never does", async () => {
  const headers = [];
  const fetchImpl = async (url, init) => { headers.push([String(url).replace(CLOUD, ""), init.headers["x-omb-background"] ?? null, init.body]); return json({ token: "omb_sess_fake" }); };
  const target = { origin: CLOUD, grant: async () => ({ origin: CLOUD, code: "C" }) };
  const moving = await openOwnerSession(target, fetchImpl, { label: "Move to My Cloud", background: false });
  await moving.call("GET", "/api/cloud-send");
  await moving.close();
  const sending = await openOwnerSession(target, fetchImpl);
  await sending.call("GET", "/api/cloud-send");
  assert.deepEqual(headers.map(([route, background]) => [route, background]), [
    ["/api/auth/pair", null], ["/api/cloud-send", null], ["/api/auth/logout", null], ["/api/auth/pair", "1"], ["/api/cloud-send", "1"],
  ]);
  assert.equal(JSON.parse(headers[0][2]).label, "Move to My Cloud");

  const paired = [];
  const handlers = new Map();
  const listing = { computer: { environmentId: "env", label: "Mac" }, connections: [], engines: [], commands: [] };
  const main = installCloudSend({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, cloudPage: () => "local", server: () => null,
    local: async (route) => json(route === "/api/cloud-send" || route === "/api/cloud-send?move=1" ? summary([]) : route === "/api/cloud-connections" ? listing : { v: 1, dataDir: "/d", conversations: [] }),
    home: () => target, cookieFetch: async () => json({}, 401), reconnect: async () => false, power: { asleep: () => false },
    file: () => "/nonexistent/cloud-send.json", window: () => null, localOrigin: () => LOCAL,
    fetch: async (url, init) => {
      const route = String(url).replace(CLOUD, "");
      if (route === "/api/auth/pair") { paired.push([JSON.parse(init.body).label, init.headers["x-omb-background"] ?? null]); return json({ token: "omb_sess_fake" }); }
      return json(route === "/api/cloud-send" || route === "/api/cloud-send?move=1" ? summary([]) : route === "/.well-known/openmausbot/environment" ? { capabilities: { move: 1 } } : route === "/api/cloud-connections" ? listing : {});
    },
  });
  assert.equal((await main.move()).reason, "move");
  assert.deepEqual(paired, [["Move to My Cloud", null]]);
});

test("an app or key that could not move is said with My Cloud's reason, counted, and never stops the bots", async () => {
  const move = sides({ here: [bot("ember", { soul: "s1" })], bots: { ember: { soul: "s1" } },
    connections: [{ id: "key:openrouter", kind: "key", label: "OpenRouter", for: ["openrouter"] }],
    secrets: { "key:openrouter": { connection: { config: { openrouter: { key: "sk-or-v1-fake" } } } } },
    onCall: (method, route) => method === "PATCH" && route === "/api/config" ? reply(400, { error: "this key is not for this Cloud" }) : null });
  const send = createCloudSend(move.deps);
  const outcome = await send.send({ reason: "move" });
  assert.deepEqual(outcome.result.bots, ["ember"]);
  assert.deepEqual(outcome.result.failed, [{ key: "key:openrouter", kind: "connection", label: "OpenRouter", error: "My Cloud said: this key is not for this Cloud", final: true }]);
  assert.deepEqual(sendNotice(send.snapshot()).last.reasons, [{ what: { bots: [], skills: 0, logins: 0, onePassword: false, settings: 0, connections: 1, chats: false },
    error: "My Cloud said: this key is not for this Cloud" }]);
});

test("a move has My Cloud keep as its owner's the lines it already held of this computer's bots and rooms, by row id only, and Send everything never asks", async () => {
  const conversations = [
    { bot: "ember", threadId: "t-ember", last: 1, lastId: "t-ember-1", busy: false },
    { bot: "juno", threadId: "t-juno", last: 1, lastId: "t-juno-1", busy: false },
    { room: "r1", threadId: "t-room", last: 1, lastId: "t-room-1", busy: false },
  ];
  const asked = [];
  const make = () => sides({ here: [bot("ember", { soul: "s" })], there: [bot("ember", { soul: "s" })], bots: { ember: { soul: "s" } }, conversations, rowIds: { "t-ember": 12_001 },
    onCall: (method, route, body) => {
      if (route !== "/api/cloud-send/chats/owner") return null;
      asked.push(body.conversations.map((entry) => [entry.threadId, entry.ids.length, entry.ids[0]]));
      return reply(200, { v: 1, stamped: 1 });
    } });
  const outcome = await createCloudSend(make().deps).send({ reason: "move" });
  assert.deepEqual(outcome.result.failed, []);
  assert.deepEqual(asked, [[["t-ember", 5_000, "t-ember-1"], ["t-ember", 5_000, "t-ember-5001"]], [["t-ember", 2_001, "t-ember-10001"], ["t-room", 1, "t-room-1"]]],
    "Ember's and the room's row ids, at most 10,000 a request; Juno is not on My Cloud");
  asked.length = 0;
  await createCloudSend(make().deps).send();
  assert.deepEqual(asked, [], "only the move asks");
});

test("a move names at most 200 of the conversations My Cloud held a request, never one removed there, and says it when My Cloud refuses", async () => {
  const conversations = [
    ...Array.from({ length: 201 }, (_, i) => ({ bot: "ember", threadId: `t-ember-${i}`, last: 1, lastId: `t-ember-${i}-1`, busy: false })),
    { bot: "ember", threadId: "t-gone", last: 1, lastId: "t-gone-1", busy: false },
  ];
  let refuse = false;
  const asked = [];
  const make = () => {
    const both = sides({ here: [bot("ember", { soul: "s" })], there: [bot("ember", { soul: "s" })], bots: { ember: { soul: "s" } }, conversations,
      onCall: (method, route, body) => {
        if (route !== "/api/cloud-send/chats/owner") return null;
        asked.push(body.conversations.map((entry) => entry.threadId));
        return refuse ? reply(500, { error: "the store is busy" }) : reply(200, { v: 1, stamped: 0 });
      } });
    both.deps.store = stored({ v: 1, clouds: { [CLOUD]: { chats: { "t-gone": "removed" } } } });
    return both;
  };
  assert.deepEqual((await createCloudSend(make().deps).send({ reason: "move" })).result.failed, []);
  assert.deepEqual(asked.map((threads) => threads.length), [200, 1]);
  assert.ok(!asked.flat().includes("t-gone"), "removed on My Cloud, its lines are never named");
  refuse = true;
  const refused = await createCloudSend(make().deps).send({ reason: "move" });
  assert.deepEqual(refused.result.failed.map((failure) => [failure.key, failure.error]), [["chats", "My Cloud said: the store is busy"]]);
});

test("a move sends what only it carries last, after the chats and their settings, switched off there; an app event only in the final pass, which this computer then lets go of", async () => {
  const kind = (key, kindName, parts) => ({ key, kind: kindName, label: key, id: key.split(":")[1], bot: "ember", parts });
  const conversations = [{ bot: "ember", threadId: "a", last: 1, lastId: "a-1", busy: false, settings: { snoozedUntil: 5 } }];
  const put = [];
  const move = sides({ here: [bot("ember", { soul: "s" }), kind("routine:r1", "routine", { def: "d1", runs: "x" }), kind("app-event:e1", "app-event", { def: "d2" }),
    { key: "imported-skill:tidy", kind: "imported-skill", label: "tidy", id: "tidy", parts: { files: "f" } }], there: [bot("ember", { soul: "s" })], bots: { ember: { soul: "s" } }, conversations,
  onCall: (method, route, body, cloud) => {
    if (method === "PUT" && route === "/api/cloud-send/kind") { put.push(body.key); cloud.set(body.key, { key: body.key, kind: body.key.split(":")[0], label: body.key, id: body.key.split(":")[1], parts: body.key === "routine:r1" ? { def: "d1", runs: "x" } : body.key === "app-event:e1" ? { def: "d2" } : { files: "f" } }); return reply(200, { v: 1, ok: true }); }
    if (method === "GET" && route === "/api/cloud-send/chats") return reply(200, { v: 1, conversations: [{ threadId: "a", settings: {} }] });
    if (method === "POST" && route === "/api/cloud-send/chats/settings") return reply(200, { v: 1, changed: body.conversations.length });
    return null;
  } });
  const send = createCloudSend(move.deps);
  const first = await send.send({ reason: "move" });
  assert.deepEqual(first.result.failed, []);
  assert.deepEqual(put, ["imported-skill:tidy", "routine:r1"], "an app event waits for the final pass");
  assert.deepEqual(send.switches(), { "routine:r1": true });
  const at = (call) => move.calls.indexOf(call);
  assert.ok(at("PUT /api/cloud-send/kind") > -1 && move.calls.lastIndexOf("PUT /api/cloud-send/kind") > at("POST /api/cloud-send/chats"), "the routine went after the chats");
  assert.ok(move.calls.lastIndexOf("PUT /api/cloud-send/kind") > at("POST /api/cloud-send/chats/settings"), "and after their settings");
  assert.ok(at("PUT /api/cloud-send/kind") < at("POST /api/cloud-send/chats"), "a skill goes before the chats");
  assert.equal(first.result.conversationSettings, 1);
  assert.equal(first.result.moved, 2);
  assert.ok(!move.calls.some((call) => call.startsWith("HERE ")), "this computer lets go of nothing yet");

  const final = await send.send({ reason: "move", final: true });
  assert.deepEqual(final.result.failed, []);
  assert.deepEqual(put.slice(2), ["app-event:e1"]);
  assert.ok(move.calls.includes(`HERE DELETE /api/cloud-send/kind?key=${encodeURIComponent("app-event:e1")}`));
  assert.equal(final.result.moved, 1);
  assert.deepEqual(move.deps.store.value.clouds[CLOUD].on, { "routine:r1": true, "app-event:e1": false }, "what was on here is kept for the switch, after this computer let go");
});

test("an app event My Cloud refuses for good is left behind as final, and this computer keeps collecting it", async () => {
  const event = { key: "app-event:e1", kind: "app-event", label: "Reply to email", id: "e1", bot: "ember", parts: { def: "d2" } };
  const error = "This app automation stays on the computer it came from: connected apps are not set up on My Cloud. Set them up here, then make it again.";
  const refusing = (body) => sides({ here: [bot("ember", { soul: "s" }), event], there: [bot("ember", { soul: "s" })], bots: { ember: { soul: "s" } },
    onCall: (method, route) => method === "PUT" && route === "/api/cloud-send/kind" ? reply(409, body) : null });
  const move = refusing({ error, final: true });
  const final = await createCloudSend(move.deps).send({ reason: "move", final: true });
  assert.deepEqual(final.result.failed, [{ key: "app-event:e1", kind: "app-event", label: "Reply to email", error: `My Cloud said: ${error}`, final: true }]);
  assert.ok(!move.calls.some((call) => call.startsWith("HERE DELETE")), "this computer did not let go of it");
  const busy = refusing({ error: "busy" });
  assert.equal((await createCloudSend(busy.deps).send({ reason: "move", final: true })).result.failed[0].final, undefined, "a refusal that may pass is tried again");
});

test("what a move carries last is never taken for removed on My Cloud, so a routine changed here before the final pass still goes", async () => {
  // Seen in the real app on Oct 22: after a plain move, cloud-send.json had every routine and webhook it had just carried
  // as "removed", because the pass's closing plan read My Cloud before the automations went.
  const routine = (def) => ({ key: "routine:r1", kind: "routine", label: "Digest", id: "r1", bot: "ember", parts: { def } });
  const here = [bot("ember", { soul: "s" }), routine("d1")];
  const put = [];
  const move = sides({ here, there: [bot("ember", { soul: "s" })], bots: { ember: { soul: "s" } },
    onCall: (method, route, body, cloud) => {
      if (method === "PUT" && route === "/api/cloud-send/kind") { put.push(body.key); cloud.set(body.key, here.find((item) => item.key === body.key)); return reply(200, { v: 1, ok: true }); }
      return null;
    } });
  const send = createCloudSend(move.deps);
  await send.send({ reason: "move" });
  assert.deepEqual(put, ["routine:r1"]);
  assert.equal(move.deps.store.value.clouds[CLOUD].off["routine:r1"], undefined, "it went, it is not removed there");
  here[1] = routine("d2");
  await send.send({ reason: "move", final: true });
  assert.deepEqual(put, ["routine:r1", "routine:r1"], "changed here since, it goes again in the final pass");
});

test("a routine on both sides whose only difference is its runs goes in a move, so the runs made here reach My Cloud; one changed on both keeps My Cloud's", async () => {
  // Seen in the real app on Oct 22: a computer whose workspace My Cloud already held (an earlier Copy) kept running a
  // routine; the move kept My Cloud's run list, and its check found "1 runs missing" on every pass, so it never finished.
  const routine = (def, runs) => ({ key: "routine:r1", kind: "routine", label: "Digest", id: "r1", bot: "ember", parts: { def, runs } });
  const make = (here, there) => {
    const put = [];
    const move = sides({ here: [bot("ember", { soul: "s" }), here], there: [bot("ember", { soul: "s" }), there], bots: { ember: { soul: "s" } },
      onCall: (method, route, body) => { if (method === "PUT" && route === "/api/cloud-send/kind") { put.push(body.key); return reply(200, { v: 1, ok: true }); } return null; } });
    return { move, put };
  };
  const runsOnly = make(routine("d1", "runs-here"), routine("d1", "runs-there"));
  await createCloudSend(runsOnly.move.deps).send({ reason: "move" });
  assert.deepEqual(runsOnly.put, ["routine:r1"], "its runs go: My Cloud adds them by id");

  const both = make(routine("d-here", "runs-here"), routine("d-there", "runs-there"));
  await createCloudSend(both.move.deps).send({ reason: "move" });
  assert.deepEqual(both.put, [], "changed on both: My Cloud's routine is kept");
});

test("a bot's fields only a move carries go over My Cloud's move route, absent ones as cleared; any other send never carries them", async () => {
  const fields = [];
  const make = () => sides({ here: [bot("ember", { soul: "s", pinned: "p1", projects: "j1" })], there: [bot("ember", { soul: "s", pinned: "-", projects: "-" })], bots: { ember: { soul: "s" } },
    onCall: (method, route, body) => { if (method === "PUT" && route === "/api/cloud-send/kind") { fields.push(body); return reply(200, { v: 1, ok: true }); } return null; } });
  const moving = make();
  moving.deps.local = ((local) => async (route, init) => route.startsWith("/api/cloud-send/kind?key=")
    ? json({ v: 1, dataDir: "/desk", record: { pinned: true, projects: [{ id: "p1", name: "Launch" }], hidden: true } }) : local(route, init))(moving.deps.local);
  await createCloudSend(moving.deps).send({ reason: "move" });
  assert.deepEqual(fields.map((body) => [body.key, body.record]), [["bot:ember", { pinned: true, projects: [{ id: "p1", name: "Launch" }] }]]);
  fields.length = 0;
  const sending = make();
  await createCloudSend(sending.deps).send({ reason: "button" });
  assert.deepEqual(fields, []);
});

test("while the chats go, the move's progress counts chats only: the automations after them never add to it", async () => {
  // Seen in the real app on Oct 22: the line read "5 of 5 chats" for a moment, and what went after the chats counted on.
  const routine = (id) => ({ key: `routine:${id}`, kind: "routine", label: id, id, bot: "ember", parts: { def: id } });
  const conversations = ["a", "b"].map((threadId) => ({ bot: "ember", threadId, last: 1, lastId: `${threadId}-1`, busy: false }));
  const here = [bot("ember", { soul: "s" }), routine("r1"), routine("r2")];
  const move = sides({ here, there: [bot("ember", { soul: "s" })], bots: { ember: { soul: "s" } }, conversations,
    onCall: (method, route, body, cloud) => {
      if (method === "PUT" && route === "/api/cloud-send/kind") { cloud.set(body.key, here.find((item) => item.key === body.key)); return reply(200, { v: 1, ok: true }); }
      return null;
    } });
  const seen = [];
  move.deps.onChange = (snapshot) => { if (snapshot.running?.phase === "chats") seen.push(snapshot.running.progress ?? null); };
  await createCloudSend(move.deps).send({ reason: "move" });
  const counted = seen.filter(Boolean);
  assert.ok(counted.length > 0, "the chats are counted as they go");
  assert.ok(counted.every((progress) => progress.total === 2 && progress.done <= 2), `every count is of the 2 chats: ${JSON.stringify(counted)}`);
  assert.deepEqual(counted.at(-1), { done: 2, total: 2 });
});

test("a check that finds things missing names, for what may stay behind, each short chat's bot and every bot and room by name", async () => {
  // Seen on a customer's PC: the check found things missing pass after pass, and only this computer's log said what.
  const manifest = (side) => ({ v: 1, appVersion: "0.1.140", items: [bot("b1", { soul: "s" }), bot("b2", { soul: "s" })], memory: [], journal: [], learned: [], forgotten: [], teams: [],
    rooms: [{ id: "r1", name: "Launch room", members: ["b1"], threads: ["t-r1"] }], connections: [],
    conversations: [{ threadId: "t-b1", bot: "b1", rows: 1, newest: "t-b1-1", settings: {} }, { threadId: "t-b2", bot: "b2", rows: 1, newest: "t-b2-1", settings: {} }],
    attachments: side === "here" ? ["0b6c9f2e-1d4a.mp3"] : [], files: [], automations: [], runs: [] });
  const s = sides({ here: [bot("b1", { soul: "s" }), bot("b2", { soul: "s" })], there: [bot("b1", { soul: "s" }), bot("b2", { soul: "s" })], onCall: (method, route, body) => {
    if (route.startsWith("/api/cloud-send/manifest")) return reply(200, { ...manifest("there"), rooms: [{ id: "r1", name: "Launch room", members: ["b1"], threads: ["t-r1"] }] });
    if (route === "/api/cloud-send/chats/verify") {
      return reply(200, { v: 1, conversations: body.conversations.map(({ threadId, ids }) => ({ threadId, missing: threadId === "t-b1" ? ids : [], unstamped: 0,
        path: { holds: true, at: null, leaf: `${threadId}-1`, length: 1 } })) });
    }
    if (route === "/api/cloud-send/chats/attachments") return reply(200, { missing: body.names });
    if (route === "/api/cloud-send/verify-secrets") return reply(200, { v: 1, secrets: {} });
    return null;
  } });
  const local = s.deps.local;
  s.deps.local = async (route, init) => (route === "/api/cloud-send/manifest" ? json(manifest("here")) : local(route, init));
  s.deps.handoff = async (what) => (what.kind === "verify-secrets" ? { secrets: {} } : {});
  const report = await createCloudSend(s.deps).check();
  assert.equal(report.ok, false);
  assert.deepEqual(report.attachments, ["0b6c9f2e-1d4a.mp3"], "one this computer no longer has is missing pass after pass");
  assert.deepEqual(report.names, { b1: "b1", b2: "b2", "room:r1": "Launch room" });
  assert.deepEqual(report.owners, { "t-b1": "b1" }, "only the chats found short");
});

test("a copy carries what a move does, app events too, all switched off there, and changes nothing here: no sign-in sent or let go, nothing removed; again, it sends nothing", async () => {
  const kind = (key, kindName, parts) => ({ key, kind: kindName, label: key, id: key.split(":")[1], bot: "ember", parts });
  const linear = { name: "linear", server: { type: "http", url: "https://mcp.linear.example.test/mcp", headers: {}, enabled: true }, signIn: { url: "https://mcp.linear.example.test/mcp", state: "signed-in", tokens: { access: "a", refresh: "r" } } };
  const put = [];
  const copy = sides({ here: [bot("ember", { soul: "s" }), kind("routine:r1", "routine", { def: "d1", runs: "x" }), kind("app-event:e1", "app-event", { def: "d2" })], there: [bot("ember", { soul: "s" })], bots: { ember: { soul: "s" } },
    connections: [{ id: "mcp:linear", kind: "mcp", label: "linear", signIn: true }], secrets: { "mcp:linear": { connection: { mcp: linear }, digest: "d".repeat(64) } },
    onCall: (method, route, body, cloud) => {
      if (method === "PUT" && route === "/api/cloud-send/kind") { put.push(body.key); cloud.set(body.key, { key: body.key, kind: body.key.split(":")[0], label: body.key, id: body.key.split(":")[1], parts: body.key === "routine:r1" ? { def: "d1", runs: "x" } : { def: "d2" } }); return reply(200, { v: 1, ok: true }); }
      return null;
    } });
  const send = createCloudSend(copy.deps);
  const first = await send.send({ reason: "copy" });
  assert.deepEqual(first.result.failed, []);
  assert.deepEqual(copy.opened, [{ copy: true }], "its own session, never the move's");
  assert.deepEqual(put, ["routine:r1", "app-event:e1"], "an app event goes in a copy's one pass");
  assert.ok(copy.calls.includes("POST /api/mcp/servers"), "the server itself goes");
  assert.ok(!copy.calls.some((call) => call.endsWith("/sign-in")), "its sign-in is never sent");
  assert.deepEqual(copy.asked.filter((what) => what.kind === "connection-release"), [], "and never let go of here");
  assert.deepEqual(copy.calls.filter((call) => call.startsWith("HERE ")), [], "this computer's server is only read");
  assert.deepEqual(first.result.notes.filter((note) => note.kind === "sign-in"), [{ kind: "sign-in", connection: "linear" }]);
  assert.ok(!copy.calls.some((call) => /switch|arrived|freeze|lend/u.test(call)), `nothing is switched on or handed over: ${copy.calls.join(", ")}`);

  assert.equal(copy.calls.filter((call) => call === "POST /api/cloud-send/copied").length, 1, "My Cloud is told where its bots were copied from");
  assert.deepEqual(send.switches(), {}, "and it keeps no switch for a later move to turn on there");

  const again = await send.send({ reason: "copy" });
  assert.deepEqual(again.result.failed, []);
  assert.deepEqual(put, ["routine:r1", "app-event:e1"], "nothing goes twice");
  assert.equal(copy.calls.filter((call) => call === "POST /api/bots").length, 0, "and no bot is made again");
  assert.deepEqual(copy.calls.filter((call) => call.startsWith("HERE ")), []);
});

test("a copy goes to a Cloud that takes a move's kinds, and its check opens the copy's session and says which automations are on here and off there", async () => {
  const old = sides({ here: [bot("ember", { soul: "s1" })], bots: { ember: { soul: "s1" } }, takesMove: false });
  await assert.rejects(createCloudSend(old.deps).send({ reason: "copy" }), /^CloudSendError: My Cloud needs an update before it can receive bots from this computer\./u, "never the move's words: nothing moves there by itself");
  assert.deepEqual(old.calls.filter((call) => !call.startsWith("GET ")), ["logout"]);

  const routine = (id, label) => ({ key: `routine:${id}`, kind: "routine", label, id, bot: "b1", parts: { def: "d" } });
  const manifest = (side) => ({ v: 1, appVersion: "0.1.140", items: [bot("b1", { soul: "s" }), routine("r1", "Morning brief"), routine("r2", "Weekly tidy")], memory: [], journal: [], learned: [], forgotten: [], teams: [], rooms: [], connections: [],
    conversations: [], attachments: [], files: [], runs: [],
    automations: side === "here" ? [{ key: "routine:r1", on: true }, { key: "routine:r2", on: false }] : [{ key: "routine:r1", on: false }, { key: "routine:r2", on: false }] });
  const s = sides({ here: [bot("b1", { soul: "s" })], there: [bot("b1", { soul: "s" })], onCall: (method, route) => {
    if (route.startsWith("/api/cloud-send/manifest")) return reply(200, manifest("there"));
    if (route === "/api/cloud-send/verify-secrets") return reply(200, { v: 1, secrets: { "key:openrouter": "b".repeat(64) } });
    return null;
  } });
  const local = s.deps.local;
  s.deps.local = async (route, init) => (route === "/api/cloud-send/manifest" ? json(manifest("here")) : local(route, init));
  s.deps.handoff = async (what) => (what.kind === "verify-secrets" ? { secrets: { "key:openrouter": "a".repeat(64) } } : {});
  const report = await createCloudSend(s.deps).check({ copy: true });
  assert.equal(report.ok, true, "a key that differs on My Cloud is My Cloud's own, not something missing");
  assert.deepEqual(report.secrets, { equal: [], differs: [], missing: [], theirs: ["key:openrouter"] });
  assert.equal((await createCloudSend(s.deps).check()).ok, false, "a move's check still calls it a difference");
  assert.deepEqual(s.opened, [{ copy: true }, { move: true }]);
  assert.deepEqual(report.automations, [{ key: "routine:r1", name: "Morning brief", on: true, there: false }, { key: "routine:r2", name: "Weekly tidy", on: false, there: false }]);
  assert.deepEqual(s.calls.filter((call) => call.startsWith("HERE ")), []);
});

test("a bot marked removed on My Cloud that My Cloud holds excuses nothing: both checks name its automation that never arrived", async () => {
  // An earlier build marked a never-written-to bot removed when My Cloud left it out of its summary; its routine never went.
  const routine = { key: "routine:r1", kind: "routine", label: "Quiet report", id: "r1", bot: "b1", parts: { def: "d" } };
  const manifest = (side) => ({ v: 1, appVersion: "0.1.140", items: side === "here" ? [bot("b1", { soul: "" }), routine] : [bot("b1", { soul: "" })], memory: [], journal: [], learned: [], forgotten: [], teams: [],
    rooms: [], connections: [], conversations: [], attachments: [], files: [], runs: [], automations: side === "here" ? [{ key: "routine:r1", on: true }] : [] });
  const s = sides({ here: [bot("b1", { soul: "" })], there: [bot("b1", { soul: "" })], onCall: (method, route) => {
    if (route.startsWith("/api/cloud-send/manifest")) return reply(200, manifest("there"));
    if (route === "/api/cloud-send/verify-secrets") return reply(200, { v: 1, secrets: {} });
    return null;
  } });
  const local = s.deps.local;
  s.deps.local = async (route, init) => (route === "/api/cloud-send/manifest" ? json(manifest("here")) : local(route, init));
  s.deps.handoff = async (what) => (what.kind === "verify-secrets" ? { secrets: {} } : {});
  s.deps.store = stored({ v: 1, clouds: { [CLOUD]: { off: { "bot:b1": "removed" } } } });
  for (const copy of [true, false]) {
    const report = await createCloudSend(s.deps).check({ copy });
    assert.equal(report.ok, false, copy ? "the copy's check" : "the move's check");
    assert.deepEqual(report.gaps.items.map((gap) => gap.key), ["routine:r1"]);
  }
});

test("a copy leaves as it is what is different on My Cloud, a key and an app it already has too, names each, and tells My Cloud where its bots came from", async () => {
  const linear = { name: "linear", server: { type: "http", url: "https://mcp.linear.example.test/mcp", headers: {}, enabled: true } };
  const told = [];
  const make = () => sides({ here: [bot("ember", { soul: "mine" }), bot("juno", { soul: "s" })], there: [bot("ember", { soul: "theirs" })], bots: { ember: { soul: "mine" }, juno: { soul: "s" } },
    connections: [{ id: "key:openrouter", kind: "key", label: "OpenRouter", for: ["openrouter"] }, { id: "mcp:linear", kind: "mcp", label: "linear" }],
    secrets: { "key:openrouter": { connection: { config: { openrouter: { key: "sk-or-v1-fake" } } } }, "mcp:linear": { connection: { mcp: linear } } },
    onCall: (method, route, body) => {
      if (route === "/api/cloud-connections") return reply(200, { computer: { environmentId: "env-cloud", label: "My Cloud" }, connections: [{ id: "key:openrouter", kind: "key", label: "OpenRouter" }, { id: "mcp:linear", kind: "mcp", label: "linear" }], engines: ["claude"], commands: ["node"] });
      if (route === "/api/cloud-send/copied") { told.push(body); return reply(200, { v: 1, recorded: body.bots.length }); }
      return null;
    } });
  const copy = make();
  const outcome = await createCloudSend(copy.deps).send({ reason: "copy" });
  assert.deepEqual(outcome.result.failed, []);
  assert.deepEqual(outcome.result.bots, ["juno"], "the bot My Cloud lacked is added");
  assert.ok(!copy.calls.includes("PATCH /api/bots/ember"), "the bot that differs there is not written over");
  assert.deepEqual(outcome.result.notes.filter((note) => note.kind === "theirs"), [{ kind: "theirs", item: "ember" }]);
  assert.ok(!copy.calls.includes("PATCH /api/config") && !copy.calls.some((call) => call.endsWith("/api/mcp/servers") || call.includes("/api/mcp/servers/")), `My Cloud's own key and app stay: ${copy.calls.join(", ")}`);
  assert.deepEqual(told, [{ v: 1, from: { environmentId: "env-desk", label: "Amit's Mac" }, bots: ["juno"], seen: ["ember"] }], "only the bot it brought is this computer's copy");

  // My Cloud could not keep it the first time: the bot that copy made is still told as brought by the next one.
  const cut = make();
  let refuse = true;
  const answer = cut.deps.cloud.open;
  cut.deps.cloud.open = async (options) => { const session = await answer(options); const call = session.call; return { ...session, call: (method, route, body) => (refuse && route === "/api/cloud-send/copied" ? Promise.resolve(reply(503, {})) : call(method, route, body)) }; };
  const cutSend = createCloudSend(cut.deps);
  told.length = 0;
  await cutSend.send({ reason: "copy" });
  assert.deepEqual(told, []);
  refuse = false;
  await cutSend.send({ reason: "copy" });
  assert.deepEqual(told, [{ v: 1, from: { environmentId: "env-desk", label: "Amit's Mac" }, bots: ["juno"], seen: ["ember"] }], "though My Cloud has the bot by now");
  await cutSend.send({ reason: "copy" });
  assert.deepEqual(told.at(-1).bots, [], "told once");

  const move = make();
  await createCloudSend(move.deps).send({ reason: "move" });
  assert.ok(move.calls.includes("PATCH /api/config") && move.calls.includes("PUT /api/mcp/servers/linear"), "a move still carries them over My Cloud's");
  assert.ok(!move.calls.includes("POST /api/cloud-send/copied"), "and records no copy");
});

test("a routine changed on both sides keeps My Cloud's definition in a copy, even when this computer changed it last, and its runs still go", async () => {
  const routine = { key: "routine:r1", kind: "routine", label: "Morning brief", id: "r1", bot: "ember", parts: { def: "here-new", runs: "x" } };
  const sentRecords = [];
  const make = () => sides({ here: [bot("ember", { soul: "s" }), routine], there: [bot("ember", { soul: "s" }), { ...routine, parts: { def: "there-new", runs: "-" } }], bots: { ember: { soul: "s" } },
    onCall: (method, route, body) => {
      if (method === "GET" && route.startsWith("/api/cloud-send/kind?key=")) return reply(200, { v: 1, record: { id: "r1", name: "My Cloud's" }, changedAt: 100 });
      if (method === "PUT" && route === "/api/cloud-send/kind") { sentRecords.push(body.record); return reply(200, { v: 1, ok: true }); }
      return null;
    } });
  const withRecord = (s) => { const local = s.deps.local; s.deps.local = async (route, init) => (route.startsWith("/api/cloud-send/kind?key=") ? json({ v: 1, dataDir: "/desk/.openmausbot", record: { id: "r1", name: "This computer's", enabled: true }, runs: [], changedAt: 200 }) : local(route, init)); return s; };
  const copy = withRecord(make());
  copy.deps.store = stored({ v: 1, clouds: { [CLOUD]: { sent: { "routine:r1": { def: ["old", "old"], runs: ["-", "-"] } } } } });
  const outcome = await createCloudSend(copy.deps).send({ reason: "copy" });
  assert.deepEqual(outcome.result.failed, []);
  assert.ok(sentRecords.every((record) => record.name !== "This computer's"), `this computer's definition never goes over My Cloud's: ${JSON.stringify(sentRecords)}`);
  assert.deepEqual(outcome.result.notes.filter((note) => note.kind === "theirs"), [{ kind: "theirs", item: "Morning brief" }]);
  assert.deepEqual(copy.deps.store.value.clouds[CLOUD].sent["routine:r1"].def, ["old", "old"], "sending its runs does not record its definition as sent");
  const local = copy.deps.local;
  copy.deps.local = async (route, init) => (route === "/api/cloud-send?move=1" ? json(summary([bot("ember", { soul: "s" }), { ...routine, parts: { def: "here-newer", runs: "x" } }])) : local(route, init));
  const later = await createCloudSend(copy.deps).send({ reason: "copy" });
  assert.ok(sentRecords.every((record) => record.name !== "This computer's"), "changed here once more, it still never goes over My Cloud's");
  assert.deepEqual(later.result.notes.filter((note) => note.kind === "theirs"), [{ kind: "theirs", item: "Morning brief" }], "and is named again");

  sentRecords.length = 0;
  const move = withRecord(make());
  move.deps.store = stored({ v: 1, clouds: { [CLOUD]: { sent: { "routine:r1": { def: ["old", "old"], runs: ["-", "-"] } } } } });
  await createCloudSend(move.deps).send({ reason: "move" });
  assert.deepEqual(sentRecords.map((record) => record.name), ["This computer's"], "a move still takes the one changed last");
});

test("a routine whose definition a move left as My Cloud's is not this computer's to write over in a later copy", async () => {
  const routine = { key: "routine:r1", kind: "routine", label: "Morning brief", id: "r1", bot: "ember", parts: { def: "here-new", runs: "x" } };
  const sentRecords = [];
  const s = sides({ here: [bot("ember", { soul: "s" }), routine], there: [bot("ember", { soul: "s" }), { ...routine, parts: { def: "there-new", runs: "-" } }], bots: { ember: { soul: "s" } },
    onCall: (method, route, body) => {
      // My Cloud's was changed last.
      if (method === "GET" && route.startsWith("/api/cloud-send/kind?key=")) return reply(200, { v: 1, record: { id: "r1", name: "My Cloud's" }, changedAt: 300 });
      if (method === "PUT" && route === "/api/cloud-send/kind") { sentRecords.push(body.record); return reply(200, { v: 1, ok: true }); }
      return null;
    } });
  let def = "here-new";
  const local = s.deps.local;
  s.deps.local = async (route, init) => {
    if (route.startsWith("/api/cloud-send/kind?key=")) return json({ v: 1, dataDir: "/desk/.openmausbot", record: { id: "r1", name: "This computer's", enabled: true }, runs: [], changedAt: 200 });
    if (route === "/api/cloud-send?move=1") return json(summary([bot("ember", { soul: "s" }), { ...routine, parts: { def, runs: "x" } }]));
    return local(route, init);
  };
  s.deps.store = stored({ v: 1, clouds: { [CLOUD]: { sent: { "routine:r1": { def: ["old", "old"], runs: ["-", "-"] } } } } });
  await createCloudSend(s.deps).send({ reason: "move" });
  assert.deepEqual(sentRecords.map((record) => record.name), ["My Cloud's"], "the move sends My Cloud's own definition back with this computer's runs");
  assert.notEqual(s.deps.store.value.clouds[CLOUD].proof["routine:r1"]?.def, "there-new", "which is no proof that what My Cloud holds is this computer's");

  // The move's journal is gone; the routine is changed here again and copied.
  sentRecords.length = 0;
  def = "here-newer";
  const outcome = await createCloudSend(s.deps).send({ reason: "copy" });
  assert.deepEqual(outcome.result.failed, []);
  assert.ok(sentRecords.every((record) => record.name !== "This computer's"), `My Cloud's definition stays: ${JSON.stringify(sentRecords)}`);
  assert.deepEqual(outcome.result.notes.filter((note) => note.kind === "theirs"), [{ kind: "theirs", item: "Morning brief" }]);
});

/** Both sides' manifests for a copy's check, from what each side's summary holds now. */
function checkable(s, here, secrets = {}) {
  const manifest = (items) => ({ v: 1, appVersion: "0.1.140", items, memory: [], journal: [], learned: [], forgotten: [], teams: [], rooms: [], connections: [], conversations: [], attachments: [], files: [], runs: [], automations: [] });
  const local = s.deps.local;
  s.deps.local = async (route, init) => (route === "/api/cloud-send/manifest" ? json(manifest(here)) : local(route, init));
  s.deps.handoff = async (what) => (what.kind === "verify-secrets" ? { secrets } : {});
  return (method, route) => {
    if (route.startsWith("/api/cloud-send/manifest")) return reply(200, manifest([...s.cloud.values()]));
    if (route === "/api/cloud-send/verify-secrets") return reply(200, { v: 1, secrets: {} });
    return null;
  };
}

test("three copies: the same on both sides, then changed on both, then changed here again; the third leaves My Cloud's and says so", async () => {
  const here = [bot("ember", { soul: "h:a" })], bots = { ember: { soul: "a" } };
  const s = sides({ here, bots, there: [bot("ember", { soul: "h:a" })] });
  const send = createCloudSend(s.deps);
  const theirs = (outcome) => outcome.result.notes.filter((note) => note.kind === "theirs");
  assert.deepEqual(theirs(await send.send({ reason: "copy" })), []);
  s.cloud.get("bot:ember").parts.soul = "h:b";
  Object.assign(here[0].parts, { soul: "h:c" }); bots.ember.soul = "c";
  assert.deepEqual(theirs(await send.send({ reason: "copy" })), [{ kind: "theirs", item: "ember" }]);
  Object.assign(here[0].parts, { soul: "h:d" }); bots.ember.soul = "d";
  const third = await send.send({ reason: "copy" });
  assert.ok(!s.calls.includes("PATCH /api/bots/ember"), `nothing was written over My Cloud's: ${s.calls.filter((call) => !call.startsWith("GET ")).join(", ")}`);
  assert.equal(s.cloud.get("bot:ember").parts.soul, "h:b");
  assert.deepEqual(theirs(third), [{ kind: "theirs", item: "ember" }]);
  assert.deepEqual(s.deps.store.value.clouds[CLOUD].sent["bot:ember"].soul, ["h:a", "h:a"], "what both sides last agreed on is kept, not what they hold now");
});

test("a move never reads what a copy left as My Cloud's own: a part the two sides agreed on since, then changed here, goes with the move", async () => {
  const here = [bot("ember", { soul: "h:a" })], bots = { ember: { soul: "a" } };
  let answer = () => null;
  const s = sides({ here, bots, there: [bot("ember", { soul: "h:a" })], onCall: (...args) => answer(...args) });
  answer = checkable(s, here);
  const send = createCloudSend(s.deps);
  const edit = (text) => { here[0].parts.soul = `h:${text}`; bots.ember.soul = text; };
  await send.send({ reason: "copy" });
  // Changed on both sides: the copy leaves My Cloud's and keeps the part by name.
  s.cloud.get("bot:ember").parts.soul = "h:b";
  edit("c");
  const copied = await send.send({ reason: "copy" });
  assert.deepEqual(copied.result.notes.filter((note) => note.kind === "theirs"), [{ kind: "theirs", item: "ember" }]);
  assert.deepEqual(s.deps.store.value.clouds[CLOUD].theirs, { "bot:ember": ["soul"] });
  // The person makes the two the same by hand and no copy runs: the app only looks, which records that they agree.
  // Then it is changed on this computer alone.
  s.cloud.get("bot:ember").parts.soul = "h:c";
  await send.compare();
  assert.deepEqual(s.deps.store.value.clouds[CLOUD].sent["bot:ember"].soul, ["h:c", "h:c"]);
  assert.deepEqual(s.deps.store.value.clouds[CLOUD].theirs, {}, "the same on both sides, it is no longer My Cloud's own, whoever looked");
  edit("d");
  const moved = await send.send({ reason: "move" });
  assert.deepEqual(moved.result.failed, []);
  assert.ok(s.calls.includes("PATCH /api/bots/ember"), `the move sends this computer's change: ${s.calls.filter((call) => !call.startsWith("GET ")).join(", ")}`);
  assert.equal(s.cloud.get("bot:ember").parts.soul, "h:d", "My Cloud holds what this computer held when it moved");
  assert.deepEqual(s.deps.store.value.clouds[CLOUD].sent["bot:ember"].soul, ["h:d", "h:d"], "recorded as sent, not settled as My Cloud's");
  assert.equal((await send.check()).ok, true, "and the move's check finds nothing missing");

  // Left as My Cloud's by a copy and still different at the move: the move settles it as it settles any other
  // difference, the same with the copy's record as without it.
  const settle = async (kept) => {
    const other = sides({ here: [bot("ember", { soul: "h:x" })], bots: { ember: { soul: "x" } }, there: [bot("ember", { soul: "h:y" })] });
    other.deps.store = stored({ v: 1, clouds: { [CLOUD]: { sent: { "bot:ember": { soul: ["h:a", "h:a"] } }, ...kept } } });
    await createCloudSend(other.deps).send({ reason: "move" });
    return [other.calls.includes("PATCH /api/bots/ember"), other.cloud.get("bot:ember").parts.soul, other.deps.store.value.clouds[CLOUD].sent["bot:ember"].soul];
  };
  assert.deepEqual(await settle({ theirs: { "bot:ember": ["soul"] } }), await settle({}));
});

test("the send keeps when a move last planned, which a copy and a look never set", async () => {
  const s = sides({ here: [bot("ember", { soul: "h:a" })], bots: { ember: { soul: "a" } }, there: [bot("ember", { soul: "h:b" })] });
  const send = createCloudSend({ ...s.deps, now: () => 7_000 });
  assert.deepEqual(send.forCopy(), { off: {}, sent: [], chats: {}, moved: 0 });
  await send.compare();
  await send.send({ reason: "copy" });
  assert.equal(send.forCopy().moved, 0);
  await send.send({ reason: "move" });
  assert.equal(send.forCopy().moved, 7_000);
  assert.equal(createCloudSend({ ...s.deps, store: stored(s.deps.store.value) }).forCopy().moved, 7_000, "kept across a restart");
  assert.equal(send.forCopy(CLOUD).moved, 7_000);
  assert.deepEqual(send.forCopy("https://omb-u-2.fly.dev"), { off: {}, sent: [], chats: {}, moved: 0 }, "another Cloud's is its own");
  assert.equal(s.deps.store.value.clouds["https://omb-u-2.fly.dev"], undefined, "and asking keeps nothing");
});

test("a copy never writes over what was changed on My Cloud, however often this computer's is changed after, and names it every time", async () => {
  const login = (saved) => ({ key: itemKey.login("crm.example", "ops"), kind: "login", label: "crm.example", detail: "ops", id: "l1", parts: { saved } });
  const profile = (name) => ({ key: itemKey.setting("profile"), kind: "setting", label: "profile", parts: { name, email: "e", about: "a" } });
  const here = [bot("ember", { soul: "h:a" }), bot("juno", { soul: "h:mine" }), login("l1"), profile("n1")], bots = { ember: { soul: "a" }, juno: { soul: "mine" } };
  let answer = () => null;
  const s = sides({ here, bots, there: [bot("ember", { soul: "h:a" }), bot("juno", { soul: "h:theirs" }), login("c1"), profile("n1")], onCall: (...args) => answer(...args) });
  answer = checkable(s, here);
  const send = createCloudSend(s.deps);
  const edit = (id, text) => { here.find((item) => item.id === id).parts.soul = `h:${text}`; bots[id].soul = text; };
  const patches = () => s.calls.filter((call) => call.startsWith("PATCH /api/bots/") || call === "POST /api/logins" || call === "PATCH /api/config");
  const theirs = (outcome) => outcome.result.notes.filter((note) => note.kind === "theirs").map((note) => note.item).sort();
  const part = (key, name, hash) => { [here, [...s.cloud.values()]][hash.startsWith("c") || hash === "n2" ? 1 : 0].find((item) => item.key === key).parts[name] = hash; };
  const passes = async (why) => {
    const report = await send.check({ copy: true });
    assert.equal(report.ok, true, `${why}: what My Cloud keeps as its own is not something missing: ${JSON.stringify(report.gaps.parts)}`);
  };

  const first = await send.send({ reason: "copy" });
  assert.deepEqual(first.result.failed, []);
  assert.deepEqual(theirs(first), ["juno"], "a bot both sides had before the first copy is My Cloud's");
  await passes("the first copy");

  // A bot, a login and a setting, each changed on My Cloud and on this computer.
  s.cloud.get("bot:ember").parts.soul = "h:b";
  edit("ember", "c");
  part(itemKey.login("crm.example", "ops"), "saved", "c2"); part(itemKey.login("crm.example", "ops"), "saved", "l2");
  part(itemKey.setting("profile"), "name", "n2"); part(itemKey.setting("profile"), "name", "n3");
  const second = await send.send({ reason: "copy" });
  assert.deepEqual(patches(), [], "changed on both sides: My Cloud's stays");
  assert.deepEqual(theirs(second), ["crm.example", "ember", "juno", "profile"]);
  await passes("the second copy");

  edit("ember", "d");
  edit("juno", "mine2");
  part(itemKey.login("crm.example", "ops"), "saved", "l3");
  part(itemKey.setting("profile"), "name", "n4");
  const third = await send.send({ reason: "copy" });
  assert.deepEqual(patches(), [], "this computer's later change never goes over My Cloud's own");
  assert.equal(s.cloud.get("bot:ember").parts.soul, "h:b");
  assert.equal(s.cloud.get("bot:juno").parts.soul, "h:theirs");
  assert.deepEqual(theirs(third), ["crm.example", "ember", "juno", "profile"], "and each is named again");
  await passes("the third copy");

  // Changed back on My Cloud to what the last copy left there, it is still My Cloud's own: nobody chose this computer's.
  s.cloud.get("bot:ember").parts.soul = "h:a";
  const fourth = await send.send({ reason: "copy" });
  assert.deepEqual(patches(), []);
  assert.deepEqual(theirs(fourth), ["crm.example", "ember", "juno", "profile"]);

  // Both sides the same again: nothing is left to name, and from then on a change only here goes.
  s.cloud.get("bot:ember").parts.soul = "h:d";
  const fifth = await send.send({ reason: "copy" });
  assert.deepEqual(theirs(fifth), ["crm.example", "juno", "profile"]);
  edit("ember", "e");
  const sixth = await send.send({ reason: "copy" });
  assert.deepEqual(patches(), ["PATCH /api/bots/ember"]);
  assert.equal(s.cloud.get("bot:ember").parts.soul, "h:e");
  assert.deepEqual(theirs(sixth), ["crm.example", "juno", "profile"]);
  await passes("the last copy");
});

test("a copy sends nothing of a skill or of 1Password while one part of it is My Cloud's own, and all of it once that part is the same on both sides", async () => {
  const skill = (parts) => ({ key: itemKey.skill("ember", "notes"), kind: "skill", label: "notes", id: "notes", bot: "ember", parts });
  const onePassword = (parts) => ({ key: "1password", kind: "1password", label: "1Password", parts });
  const here = [bot("ember", { soul: "s" }), skill({ text: "t2", on: "on" }), onePassword({ token: "k2", vaults: "v2" })];
  let answer = () => null;
  const s = sides({ here, there: [bot("ember", { soul: "s" }), skill({ text: "t1", on: "off" }), onePassword({ token: "k1", vaults: "v3" })], bots: { ember: { soul: "s" } },
    onCall: (method, route, body, cloud) => {
      if (method === "GET" && route === "/api/bots/ember/skills") return reply(200, { skills: [{ name: "notes", description: "", enabled: false }] });
      if (method === "GET" && route === "/api/bots/ember/skills/notes") return reply(200, { text: "My Cloud's text" });
      return answer(method, route, body, cloud);
    } });
  answer = checkable(s, here);
  const local = s.deps.local, handoff = s.deps.handoff;
  s.deps.local = async (route, init) => (route === "/api/bots/ember/skills" ? json({ skills: [{ name: "notes", description: "", enabled: true }] }) : route === "/api/bots/ember/skills/notes" ? json({ text: "This computer's text" }) : local(route, init));
  s.deps.handoff = async (what) => (what.kind === "1password" ? { onePassword: { token: "ops_fake", grants: {}, itemGrants: {} } } : handoff(what));
  // The skill's text and the token changed only here; its switch and the vault choices changed on both sides.
  s.deps.store = stored({ v: 1, clouds: { [CLOUD]: { sent: { [itemKey.skill("ember", "notes")]: { text: ["t1", "t1"], on: ["off", "on"] }, "1password": { token: ["k1", "k1"], vaults: ["v1", "v1"] } } } } });
  const send = createCloudSend(s.deps);
  const writes = () => s.calls.filter((call) => !call.startsWith("GET ") && /skill|1password/u.test(call));
  const outcome = await send.send({ reason: "copy" });
  assert.deepEqual(outcome.result.failed, []);
  assert.deepEqual(writes(), [], "going whole, they would take My Cloud's own part with them");
  assert.deepEqual(outcome.result.notes.filter((note) => note.kind === "theirs").map((note) => note.item).sort(), ["1Password", "notes"]);
  assert.deepEqual(s.deps.store.value.clouds[CLOUD].theirs, { [itemKey.skill("ember", "notes")]: ["on"], "1password": ["vaults"] }, "only the parts My Cloud changed are its own");
  assert.equal((await send.check({ copy: true })).ok, true, "what is held back with them is not called missing");

  // The switch and the vault choices are made the same on both sides: what changed only here goes now.
  s.cloud.get(itemKey.skill("ember", "notes")).parts.on = "on";
  s.cloud.get("1password").parts.vaults = "v2";
  const later = await send.send({ reason: "copy" });
  assert.deepEqual(later.result.failed, []);
  assert.deepEqual(later.result.notes.filter((note) => note.kind === "theirs"), []);
  assert.ok(writes().includes("POST /api/bots/ember/skill-template") && writes().includes("POST /api/logins/1password"), `the skill's text and the token went: ${writes().join(", ")}`);
  assert.deepEqual(s.deps.store.value.clouds[CLOUD].theirs, {});
});

test("a copy leaves what the person switched off under \"Also on My Cloud\": the bot, its memory, its files and its chats, and its check misses none of it", async () => {
  const crm = itemKey.login("crm.example", "ops");
  const here = [bot("ember", { soul: "s" }), bot("juno", { soul: "s" }), bot("kit", { soul: "k2" }), { key: crm, kind: "login", label: "crm.example", detail: "ops", id: "l1", parts: { saved: "1" } }];
  const told = [], chats = [];
  let answer = () => null;
  const s = sides({ here, bots: { ember: { soul: "s" }, juno: { soul: "s" }, kit: { soul: "k2" } }, there: [bot("ember", { soul: "s" }), bot("kit", { soul: "k1" })],
    conversations: [{ bot: "ember", threadId: "t-ember", last: 1, lastId: "t-ember-1", busy: false }, { bot: "kit", threadId: "t-kit", last: 1, lastId: "t-kit-1", busy: false }],
    onCall: (method, route, body, cloud) => {
      if (route === "/api/cloud-send/copied") { told.push(body); return reply(200, { v: 1 }); }
      if (method === "POST" && route === "/api/cloud-send/chats") chats.push(...body.conversations.map((entry) => entry.threadId));
      if (method === "POST" && route === "/api/cloud-send/memory" && body.bot) told.push(`memory:${body.bot}`);
      return answer(method, route, body, cloud);
    } });
  answer = checkable(s, here, { [crm]: "f".repeat(64) });
  s.deps.store = stored({ v: 1, clouds: { [CLOUD]: { off: { "bot:juno": "you", "bot:kit": "you", [crm]: "you" }, sent: { "bot:kit": { soul: ["k1", "k1"] } } } } });
  const send = createCloudSend(s.deps);
  const outcome = await send.send({ reason: "copy" });
  assert.deepEqual(outcome.result.failed, []);
  assert.deepEqual(s.calls.filter((call) => call === "POST /api/bots" || call.startsWith("PATCH /api/bots/") || call === "POST /api/logins"), [], "neither made nor updated there, and the login stays here");
  assert.deepEqual(told, ["memory:ember", { v: 1, from: { environmentId: "env-desk", label: "Amit's Mac" }, bots: [], seen: ["ember"] }], "nor its memory, nor a word about where it came from");
  assert.deepEqual(chats, ["t-ember"], "nor its chats");
  assert.equal((await send.check({ copy: true })).ok, true, "what was kept here on purpose is not missing there");
  assert.deepEqual(s.deps.store.value.clouds[CLOUD].off, { "bot:juno": "you", "bot:kit": "you", [crm]: "you" });
  assert.equal((await send.check()).ok, false, "a move's check would still call them missing");

  const move = sides({ here, bots: { ember: { soul: "s" }, juno: { soul: "s" }, kit: { soul: "k2" } }, there: [bot("ember", { soul: "s" }), bot("kit", { soul: "k1" })] });
  move.deps.store = stored({ v: 1, clouds: { [CLOUD]: { off: { "bot:juno": "you", "bot:kit": "you", [crm]: "you" }, sent: { "bot:kit": { soul: ["k1", "k1"] } } } } });
  await createCloudSend(move.deps).send({ reason: "move" });
  assert.ok(move.calls.includes("POST /api/bots") && move.calls.includes("PATCH /api/bots/kit"), "a move still carries everything");
});

test("the offer's count is what a copy then carries: nothing of a bot that is off, and no automation that is off by itself", async () => {
  const auto = (kind, id, owner) => ({ key: `${kind}:${id}`, kind, label: id, id, bot: owner, parts: kind === "routine" ? { def: "d", runs: EMPTY } : { def: "d" } });
  const here = [bot("ember", { soul: "s" }), bot("juno", { soul: "s" }), bot("kit", { soul: "s" }), auto("routine", "r1", "ember"), auto("routine", "r2", "juno"),
    auto("webhook", "w1", "ember"), auto("call", "c1", "kit"), auto("app-event", "a1", "juno")];
  const conversations = ["ember", "juno", "kit", "ember", "never-used"].map((owner, at) => ({ bot: owner, threadId: `t-${owner}-${at}`, last: 1, lastId: `t-${owner}-${at}-1`, busy: false }));
  const made = [], kinds = [], chats = [];
  const s = sides({ here, bots: { ember: { soul: "s" }, juno: { soul: "s" }, kit: { soul: "s" } }, conversations,
    onCall: (method, route, body, cloud) => {
      if (method === "POST" && route === "/api/bots") made.push(body.id);
      if (method === "PUT" && route === "/api/cloud-send/kind" && !body.key.startsWith("bot:")) { kinds.push(body.key); cloud.set(body.key, structuredClone(here.find((item) => item.key === body.key))); }
      if (method === "POST" && route === "/api/cloud-send/chats") chats.push(...body.conversations.map((entry) => entry.threadId));
      return null;
    } });
  s.deps.store = stored({ v: 1, clouds: { [CLOUD]: { off: { "bot:juno": "you", "webhook:w1": "you" } } } });
  const send = createCloudSend(s.deps);
  const count = countCopy(here, conversations, send.forCopy());
  // A bot's automations go on the pass after the one that made the bot: the copy runs passes until nothing is left.
  for (let pass = 0; pass < 3; pass++) assert.deepEqual((await send.send({ reason: "copy" })).result.failed, []);
  assert.deepEqual([made.sort(), kinds.sort(), chats.sort()], [["ember", "kit"], ["call:c1", "routine:r1"], ["t-ember-0", "t-ember-3", "t-kit-2"]]);
  assert.deepEqual(count, { bots: made.length, chats: chats.length, automations: kinds.length });
  assert.deepEqual(countCopy(here, conversations, send.forCopy()), { bots: 0, chats: 0, automations: 0 }, "and after it nothing is left to bring");
  here.push(bot("lee", { soul: "s" }), auto("routine", "r3", "ember"));
  conversations[0].last = 2; conversations[0].lastId = "t-ember-0-2";
  assert.deepEqual(countCopy(here, conversations, send.forCopy()), { bots: 1, chats: 1, automations: 1 }, "then only what is new");
});

test("a copy never sends which bot is Chief or what it manages, when a bot first arrives or later, and never calls the difference My Cloud's own", async () => {
  const here = [bot("ember", { soul: "s", chief: "c1", pinned: "p1" }), bot("juno", { soul: "s", chief: "c2", pinned: "p1" })];
  const fields = [];
  let answer = () => null;
  const make = () => sides({ here, bots: { ember: { soul: "s" }, juno: { soul: "s" } }, there: [bot("juno", { soul: "s", chief: "c0", pinned: "p1" })],
    onCall: (method, route, body, cloud) => {
      if (method === "PUT" && route === "/api/cloud-send/kind" && body.key.startsWith("bot:")) { fields.push([body.key, Object.keys(body.record).sort()]); return reply(200, { v: 1, ok: true }); }
      return answer(method, route, body, cloud);
    } });
  const s = make();
  answer = checkable(s, here);
  const send = createCloudSend(s.deps);
  const first = await send.send({ reason: "copy" });
  assert.deepEqual(first.result.failed, []);
  assert.deepEqual(fields.map(([key]) => key), ["bot:ember"], "the bot that arrives gets its other fields");
  assert.ok(fields[0][1].includes("pinned") && fields[0][1].includes("defaultBot"), `the rest goes: ${fields[0][1].join(", ")}`);
  assert.ok(!fields[0][1].includes("chiefOfStaff") && !fields[0][1].includes("managedSections"), "never the Chief's");
  assert.deepEqual(first.result.notes.filter((note) => note.kind === "theirs"), [], "a different Chief is not something to tell the person about");
  assert.equal((await send.check({ copy: true })).ok, true, "nor something missing");

  // Another bot is made Chief on this computer: that is this computer's Chief, and nothing goes.
  fields.length = 0;
  here[0].parts.chief = "c3"; here[1].parts.chief = "c4";
  const second = await send.send({ reason: "copy" });
  assert.deepEqual(fields, []);
  assert.deepEqual(second.result.notes.filter((note) => note.kind === "theirs"), []);
  assert.equal((await send.check({ copy: true })).ok, true);

  fields.length = 0;
  answer = () => null;
  await createCloudSend(make().deps).send({ reason: "move" });
  assert.ok(fields.find(([key]) => key === "bot:ember")[1].includes("chiefOfStaff"), "a move still carries the Chief");
});

test("a copy offers the Chief's role only with this computer's own MausBot arriving for the first time, and only to a Cloud that knows the rule", async () => {
  const here = [bot("maus", { soul: "s", chief: "c1", pinned: "p1" }), bot("ember", { soul: "s", chief: "c2" })];
  const run = async ({ knows = true, there = [], reason = "copy", kept = null } = {}) => {
    const sentFields = [];
    const s = sides({ here, bots: { maus: { soul: "s" }, ember: { soul: "s" } }, there,
      onCall: (method, route, body) => {
        if (route === "/.well-known/openmausbot/environment") return reply(200, { capabilities: { cloudHome: true, move: 1, ...(knows ? { copyChief: 1 } : {}) } });
        if (method === "PUT" && route === "/api/cloud-send/kind" && body.key.startsWith("bot:")) { sentFields.push({ key: body.key, chief: Object.hasOwn(body.record, "chiefOfStaff"), manages: Object.hasOwn(body.record, "managedSections"), copy: body.copy, first: body.first, ...(body.bringing ? { bringing: [...body.bringing].sort() } : {}) }); return reply(200, { v: 1, ok: true }); }
        return null;
      } });
    if (kept) s.deps.store = stored({ v: 1, clouds: { [CLOUD]: kept } });
    const local = s.deps.local;
    s.deps.local = async (route, init) => (route === "/api/cloud-send/kind?key=bot%3Amaus" ? json({ v: 1, dataDir: "/desk/.openmausbot", record: { defaultBot: {}, chiefOfStaff: true, managedSections: ["a"] } }) : local(route, init));
    const outcome = await createCloudSend(s.deps).send({ reason });
    assert.deepEqual(outcome.result.failed, []);
    return Object.fromEntries(sentFields.map(({ key, ...rest }) => [key, rest]));
  };
  assert.deepEqual(await run(), {
    "bot:maus": { chief: true, manages: true, copy: true, first: true, bringing: ["maus"] },
    "bot:ember": { chief: false, manages: false, copy: true, first: undefined },
  }, "the MausBot's first arrival carries the Chief's fields and the bots this copy made, for My Cloud to decide; another bot's never does");
  assert.deepEqual(await run({ knows: false }), {
    "bot:maus": { chief: false, manages: false, copy: true, first: undefined },
    "bot:ember": { chief: false, manages: false, copy: true, first: undefined },
  }, "a Cloud that would make it Chief whatever it holds is sent no Chief field");
  assert.deepEqual(await run({ there: [bot("maus", { soul: "s", chief: "c0", pinned: "p0" })] }), { "bot:ember": { chief: false, manages: false, copy: true, first: undefined } },
    "already on My Cloud, the MausBot is not arriving: nothing of the Chief's goes, whatever differs");
  // Read back right after it was made (cloud-send.mjs madeAs): what My Cloud made it with is proof, so its fields go.
  const made = { soul: "starter", chief: "c0", pinned: "p0" };
  assert.deepEqual((await run({ there: [bot("maus", made)], kept: { sent: { "bot:maus": {} }, created: { "bot:maus": true }, brought: { "bot:maus": true }, proof: { "bot:maus": made } } }))["bot:maus"],
    { chief: true, manages: true, copy: true, first: true, bringing: ["maus"] }, "made by a copy that was cut short before its fields went, it is still arriving");
  assert.deepEqual(await run({ there: [bot("maus", made)], kept: { sent: { "bot:maus": {} }, created: { "bot:maus": true }, brought: { "bot:maus": true } } }), { "bot:ember": { chief: false, manages: false, copy: true, first: undefined } },
    "cut short before it was read back, nothing proves what it holds: none of its fields goes");
  assert.deepEqual((await run({ reason: "move" }))["bot:maus"], { chief: true, manages: true, copy: undefined, first: undefined }, "a move is not marked a copy");
});

/** A move whose workspace differs from My Cloud's, including a git ref: My Cloud keeps its own and the arrival goes beside it. */
function differingWorkspace() {
  const sha = (text) => createHash("sha256").update(text).digest("hex");
  const file = (path, text) => ({ path, size: Buffer.byteLength(text), sha256: sha(text) });
  const here = [file("workspaces/ember/.git/refs/heads/main", "old-ref"), file("workspaces/ember/notes.md", "mine")];
  const there = [file("workspaces/ember/.git/refs/heads/main", "new-ref"), file("workspaces/ember/notes.md", "theirs")];
  const text = { "workspaces/ember/.git/refs/heads/main": "old-ref", "workspaces/ember/notes.md": "mine" };
  const move = sides({ here: [bot("ember", { soul: "s" })], there: [bot("ember", { soul: "s" })], bots: { ember: { soul: "s" } },
    onCall: (method, route) => (method === "GET" && /^\/api\/cloud-send\/files(?:\?bot=ember)?$/u.test(route)
      ? reply(200, { v: 1, files: there, space: { freeBytes: 1e12, volumeBytes: 1e12 } }) : null) });
  const local = move.deps.local;
  move.deps.local = async (route, init) => {
    if (route === "/api/cloud-send/files" || route.startsWith("/api/cloud-send/files?")) {
      move.calls.push(`HERE GET ${route}`);
      if (route.startsWith("/api/cloud-send/files?path=")) {
        const body = text[new URL(`http://local${route}`).searchParams.get("path")];
        return body ? new Response(Buffer.from(body)) : json({}, 404);
      }
      return json({ v: 1, files: here });
    }
    return local(route, init);
  };
  return move;
}

const arrivedBeside = (calls) => calls.filter((call) => call.startsWith("UPLOAD /api/cloud-send/files"))
  .map((call) => new URL(`http://x${call.slice("UPLOAD ".length)}`).searchParams.get("path"));

test("a move sends a workspace file that differs, including under .git; a pass that leaves files does not list or send them", async () => {
  const topped = differingWorkspace();
  const outcome = await createCloudSend(topped.deps).send({ reason: "move", final: true, files: false });
  assert.deepEqual(outcome.result.files, { sent: 0, kept: 0 });
  assert.equal(topped.calls.some((call) => call.includes("/api/cloud-send/files")), false, "no listing and no copy beside My Cloud's file");
  assert.ok(topped.calls.includes("POST /api/cloud-send/memory"), "what a newer app learned to move still goes");

  const moving = differingWorkspace();
  const sent = await createCloudSend(moving.deps).send({ reason: "move", final: true });
  assert.deepEqual(sent.result.files, { sent: 2, kept: 2 });
  assert.deepEqual(arrivedBeside(moving.calls).sort(), [
    "workspaces/ember/.git/refs/heads/main (Amit's Mac)",
    "workspaces/ember/notes (Amit's Mac).md",
  ]);
});
