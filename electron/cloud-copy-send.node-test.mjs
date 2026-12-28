// A copy, as the send runs it against the two sides of cloud-send-sides.mjs: what it carries, what it leaves as My Cloud's
// own and names, and the Chief.
import assert from "node:assert/strict";
import test from "node:test";

import { EMPTY, itemKey } from "./cloud-send-parts.mjs";
import { countCopy } from "./cloud-copy.mjs";
import { createCloudSend } from "./cloud-send.mjs";
import { CLOUD, bot, checkable, json, reply, sides, stored, summary } from "./cloud-send-sides.mjs";

const OUTDATED = "My Cloud needs an update before it can receive bots from this computer. It updates by itself; try again later.";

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
  const run = async ({ knows = true, there = [], reason = "copy", kept = null, apps = {} } = {}) => {
    const sentFields = [];
    const s = sides({ here, bots: { maus: { soul: "s" }, ember: { soul: "s" } }, there,
      onCall: (method, route, body) => {
        if (route === "/.well-known/openmausbot/environment") return reply(200, { capabilities: { cloudHome: true, move: 1, ...(knows ? { copyChief: 1 } : {}) } });
        if (route === "/api/cloud-connections") return reply(200, { computer: { environmentId: "env-cloud", label: "My Cloud" }, connections: [{ id: "composio", kind: "composio", label: "Connected apps" }], heldKeys: [], engines: [], commands: [] });
        if (route === "/api/connectors/connected") return reply(200, { configured: true, services: apps });
        if (method === "PUT" && route === "/api/cloud-send/kind" && body.key.startsWith("bot:")) { sentFields.push({ key: body.key, chief: Object.hasOwn(body.record, "chiefOfStaff"), manages: Object.hasOwn(body.record, "managedSections"), copy: body.copy, first: body.first, ...(body.bringing ? { bringing: [...body.bringing].sort() } : {}), ...(body.owned ? { owned: true } : {}) }); return reply(200, { v: 1, ok: true }); }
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
  await assert.rejects(run({ knows: false }), (error) => error.code === "outdated" && error.message === OUTDATED,
    "a Cloud that would take the copy for a move is sent nothing: its own MausBot would stay Chief beside this computer's");
  assert.deepEqual(await run({ there: [bot("maus", { soul: "s", chief: "c0", pinned: "p0" })] }), { "bot:ember": { chief: false, manages: false, copy: true, first: undefined } },
    "already on My Cloud, the MausBot is not arriving: nothing of the Chief's goes, whatever differs");
  const made = { soul: "starter", chief: "c0", pinned: "p0" }; // read back right after it was made (cloud-send.mjs madeAs): proof
  assert.deepEqual((await run({ there: [bot("maus", made)], kept: { sent: { "bot:maus": {} }, created: { "bot:maus": true }, brought: { "bot:maus": true }, proof: { "bot:maus": made } } }))["bot:maus"],
    { chief: true, manages: true, copy: true, first: true, bringing: ["maus"] }, "made by a copy that was cut short before its fields went, it is still arriving");
  assert.deepEqual(await run({ there: [bot("maus", made)], kept: { sent: { "bot:maus": {} }, created: { "bot:maus": true }, brought: { "bot:maus": true } } }), { "bot:ember": { chief: false, manages: false, copy: true, first: undefined } }, "cut short before it was read back: none of its fields goes");
  assert.deepEqual((await run({ apps: { gmail: { connected: true } } }))["bot:maus"], { chief: true, manages: true, copy: true, first: true, bringing: ["maus"], owned: true },
    "an app the person connected on My Cloud is something done there: My Cloud keeps its Chief");
  assert.deepEqual((await run({ there: [{ key: "setting:profile", kind: "setting", label: "profile", parts: { name: "-", email: "-", about: "habout" } }] }))["bot:maus"]?.owned, true, "so is a profile filled in there");
  assert.deepEqual((await run({ reason: "move" }))["bot:maus"], { chief: true, manages: true, copy: undefined, first: undefined }, "a move is not marked a copy");
});

test("a copy to a Cloud that takes a move but does not say it knows a copy (every release before copies) writes and records nothing, and says My Cloud needs an update; once it updates, the copy goes as to any Cloud that knows it", async () => {
  const here = [bot("maus", { soul: "s", chief: "c1", pinned: "p1" }), bot("ember", { soul: "s", chief: "c2" })];
  let knows = false;
  const sentFields = [];
  const s = sides({ here, bots: { maus: { soul: "s" }, ember: { soul: "s" } },
    onCall: (method, route, body) => {
      if (route === "/.well-known/openmausbot/environment") return reply(200, { capabilities: { cloudHome: true, move: 1, ...(knows ? { copyChief: 1 } : {}) } });
      if (route === "/api/cloud-connections") return reply(200, { computer: { environmentId: "env-cloud", label: "My Cloud" }, connections: [{ id: "composio", kind: "composio", label: "Connected apps" }], heldKeys: [], engines: [], commands: [] });
      if (route === "/api/connectors/connected") return reply(200, { configured: true, services: {} });
      if (method === "PUT" && route === "/api/cloud-send/kind" && body.key.startsWith("bot:")) { sentFields.push({ key: body.key, chief: Object.hasOwn(body.record, "chiefOfStaff"), first: body.first }); return reply(200, { v: 1, ok: true }); }
      return null;
    } });
  const local = s.deps.local;
  s.deps.local = async (route, init) => (route === "/api/cloud-send/kind?key=bot%3Amaus" ? json({ v: 1, dataDir: "/desk/.openmausbot", record: { defaultBot: {}, chiefOfStaff: true, managedSections: ["a"] } }) : local(route, init));
  const send = createCloudSend(s.deps);

  await assert.rejects(send.send({ reason: "copy" }), (error) => error.code === "outdated" && error.message === OUTDATED && error.began === false,
    "said as a copy that never began, so it is not the person's answer to the offer (cloud-copy.mjs)");
  assert.deepEqual(s.calls.filter((call) => !call.startsWith("HERE ")), ["GET /.well-known/openmausbot/environment", "logout"],
    "nothing is written to My Cloud, nor anything of its read, before it says it knows a copy; the session is signed out");
  assert.deepEqual(s.calls.filter((call) => call.startsWith("HERE ") && !call.startsWith("HERE GET ")), [], "nor anything here");
  const kept = s.deps.store.value?.clouds?.[CLOUD] ?? {};
  for (const field of ["sent", "created", "brought", "proof", "creating", "theirs"]) assert.deepEqual(Object.keys(kept[field] ?? {}), [], `nothing recorded as ${field}`);
  await assert.rejects(send.check({ copy: true }), (error) => error.code === "outdated" && error.message === OUTDATED, "a check of a copy says the same");

  // My Cloud updates by itself: the copy that follows is a copy's first, this computer's MausBot arriving for the first time.
  knows = true;
  s.calls.length = 0;
  const outcome = await send.send({ reason: "copy" });
  assert.deepEqual(outcome.result.failed, []);
  assert.deepEqual(s.calls.filter((call) => call === "POST /api/bots").length, 2, "both bots are made");
  assert.deepEqual(Object.fromEntries(sentFields.map(({ key, ...rest }) => [key, rest])), { "bot:maus": { chief: true, first: true }, "bot:ember": { chief: false, first: undefined } },
    "the MausBot is offered the Chief's role, as to a Cloud that always knew the rule");
});

test("a copy that stops once it began writing to My Cloud says so (`began`), and one that stops before does not", async () => {
  let failAt = null;
  const s = sides({ here: [bot("ember", { soul: "s" })], bots: { ember: { soul: "s" } },
    onCall: (method, route) => { if (failAt && `${method} ${route}` === failAt) throw new TypeError("fetch failed"); return null; } });
  failAt = "GET /api/cloud-send?move=1";
  await assert.rejects(createCloudSend(s.deps).send({ reason: "copy" }), (error) => error.began === false, "My Cloud's summary unread: nothing was written");
  let closing = 0;
  const t = sides({ here: [bot("ember", { soul: "s" })], bots: { ember: { soul: "s" } },
    onCall: (method, route) => { if (`${method} ${route}` === "GET /api/cloud-send?move=1" && ++closing > 1) throw new TypeError("fetch failed"); return null; } });
  await assert.rejects(createCloudSend(t.deps).send({ reason: "copy" }), (error) => error.began === true && error.message === "fetch failed", "stopped after its writes: it began");

  // It counts as begun before its first write: the step that writes first (apps and keys) stops as it opens.
  let connections = 0;
  const u = sides({ here: [bot("ember", { soul: "s" })], bots: { ember: { soul: "s" } },
    onCall: (method, route) => { if (`${method} ${route}` === "GET /api/cloud-connections" && ++connections > 1) throw new TypeError("fetch failed"); return null; } });
  await assert.rejects(createCloudSend(u.deps).send({ reason: "copy" }), (error) => error.began === true, "stopped at the step that writes first: it began");
  const before = u.calls.filter((call) => !call.startsWith("HERE ") && call !== "logout");
  assert.ok(connections > 1 && before.every((call) => call.startsWith("GET ")), `nothing was written before it: ${before.join(", ")}`);
});
