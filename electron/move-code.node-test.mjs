import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { codeForCloud, codeFresh, codeLine, codeLines, codeSaid, createCodeCarrier, folderOf, lookAtCode, stuckCode, takesCode } from "./move-code.mjs";

const reply = (status, body = {}) => ({ ok: status < 400, status, body });
const MANIFEST = { v: 1 }, THERE = { git: "ok" };
const PART = 8 * 1024 * 1024;

/** Two ends and a pack of `size` bytes between them; `said` answers a route of an end before its usual answer. */
function world({ size = 20, said = () => null } = {}) {
  const pack = Buffer.alloc(size, 7), sha256 = createHash("sha256").update(pack).digest("hex");
  const w = { calls: [], arrived: Buffer.alloc(0), naps: 0, project: { id: "m1" }, cwd: "/home/me/app" };
  const end = (where, usual) => async (method, route, body) => {
    const what = `${where} ${method} ${route.replace("/api/bot-moves/rover/code", "")}`;
    w.calls.push(what);
    return said(what, w, body) ?? usual(what, body);
  };
  const source = { call: end("from", (what) => (what.endsWith("/look") ? reply(200, { v: 1, goes: true }) : what.endsWith("/pack") ? reply(200, { v: 1, goes: true, manifest: MANIFEST, pack: { size, sha256 } }) : what.includes("/api/bots?") ? reply(200, { bots: [{ id: "rover", cwd: w.cwd }] }) : reply(200, { v: 1 }))),
    async fetch(route) {
      w.calls.push(`from GET ${route.replace("/api/bot-moves/rover/code", "").split("&")[1]}`);
      const query = new URL(route, "http://x").searchParams, offset = Number(query.get("offset"));
      return new Response(pack.subarray(offset, offset + Number(query.get("length"))));
    } };
  const target = { call: end("to", (what) => (what.endsWith("/there") ? reply(200, { v: 1, there: THERE }) : what.endsWith("/stage") ? reply(200, w.arrived.length === size ? { v: 1, staged: true } : { v: 1, staged: false, received: w.arrived.length })
    : what.endsWith("/place") ? reply(200, { v: 1, placed: { how: "own", folder: "/data/app" } }) : reply(200, { v: 1 }))),
  async upload(route, bytes) {
    const offset = Number(new URL(route, "http://x").searchParams.get("offset"));
    if (offset !== w.arrived.length) return reply(409, { received: w.arrived.length });
    w.arrived = Buffer.concat([w.arrived, bytes]);
    return reply(200, { received: w.arrived.length });
  } };
  w.code = createCodeCarrier({ botId: "rover", id: "m1", source: async () => source, target: async () => target, sleep: async () => { w.naps++; },
    called: (folder) => folder.replace("/home/me", "~"), refuse: (look) => Object.assign(new Error(look.why ?? look.now.join(" ")), { refused: true, look }), kept: { read: () => w.project, write: (change) => { w.project = { ...w.project, ...change }; } } });
  Object.assign(w, { pack, target });
  return w;
}

test("the pack arrives whole in parts, is unpacked there, and goes from what arrived already", async () => {
  const w = world({ size: PART * 2 + 5 });
  await w.code.prepare();
  await w.code.carry();
  assert.ok(w.arrived.equals(w.pack));
  assert.deepEqual(w.calls.filter((call) => call.includes("offset")), ["from GET offset=0", `from GET offset=${PART}`, `from GET offset=${PART * 2}`]);
  w.arrived = w.pack.subarray(0, PART);
  w.calls.length = 0;
  await w.code.carry();
  assert.deepEqual(w.calls.filter((call) => call.includes("offset")), [`from GET offset=${PART}`, `from GET offset=${PART * 2}`]);
  w.calls.length = 0;
  await w.code.carry();
  assert.deepEqual(w.calls.filter((call) => call.includes("offset")), [], "what is there whole is not carried again");
  assert.deepEqual(await w.code.place(), { how: "own", folder: "/data/app" });
});

test("an answer that takes long is asked for again under the same name", async () => {
  const asks = [];
  const w = world({ said: (what, _, body) => { if (!what.endsWith("/pack")) return null; asks.push(body.ask); return asks.length < 3 ? reply(202, { working: true }) : null; } });
  await w.code.carry();
  assert.equal(asks.length, 3);
  assert.equal(new Set(asks).size, 1);
  assert.equal(w.naps, 2);
});

test("code that can't go stops the move for good, before the copy or after it; a place that doesn't answer only fails the try", async () => {
  const why = async (work) => work.then(() => null, (error) => (error.refused ? error.look.why : `failed: ${error.message}`));
  assert.equal(await why(world({ said: (what) => (what.endsWith("/look") ? reply(200, { goes: false, why: "busy" }) : null) }).code.prepare()), "busy");
  assert.equal(await why(world({ said: (what) => (what === "to GET /there" ? reply(404) : null) }).code.prepare()), "update");
  assert.match(await why(world({ said: (what) => (what === "to GET /there" ? reply(503, { error: "asleep" }) : null) }).code.prepare()), /^failed: asleep/u);
  assert.equal(await why(world({ said: (what) => (what.endsWith("/pack") ? reply(200, { goes: false, why: "tooLarge", params: { size: "1 GB", odd: 3 } }) : null) }).code.carry()), "tooLarge");
  assert.equal(await why(world({ said: (what) => (what.endsWith("/pack") ? reply(200, { goes: null }) : null) }).code.carry()), "none", "the bot was taken out of its folder");
  assert.equal(await why(world({ said: (what) => (what.endsWith("/stage") ? reply(200, { goes: false, why: "noRoom" }) : null) }).code.carry()), "noRoom");
  assert.match(await why(world({ said: (what) => (what.endsWith("/stage") ? reply(200, { staged: false, received: 0 }) : null) }).code.carry()), /did not arrive/u, "a pack never whole there is given up, not sent forever");
});

test("a carrying that fails by itself twice stops the move at its next look; a place out of reach is asked for as long as it takes", async () => {
  const fails = async (work) => assert.rejects(work);
  const own = world({ said: (what) => (what.endsWith("/stage") ? reply(500, { error: "disk" }) : null) });
  await own.code.prepare();
  await fails(own.code.carry());
  assert.equal(stuckCode(own.project), null);
  await own.code.prepare();
  await fails(own.code.carry());
  assert.deepEqual(stuckCode(own.project), { why: "failed", params: {} });
  await assert.rejects(own.code.prepare(), (error) => error.refused && error.look.why === "failed");
  const refused = world({ said: (what) => (what.endsWith("/stage") ? reply(200, { goes: false, why: "names", params: { file: "a:b" } }) : null) });
  for (let tries = 0; tries < 2; tries++) await fails(refused.code.carry());
  await assert.rejects(refused.code.prepare(), (error) => error.look.why === "names" && error.look.params.file === "a:b", "what the look doesn't see and the other side refuses each time");
  for (const status of [0, 401, 403, 429, 502, 503, 504]) for (const side of ["from", "to"]) {
    const away = world({ said: (what) => (what.startsWith(side) ? { ok: false, status, body: null } : null) });
    for (let tries = 0; tries < 8; tries++) { await fails(away.code.prepare()); await fails(away.code.carry()); if (side === "to") await assert.rejects(away.code.ready(), { restart: true }); }
    assert.deepEqual(away.project, { id: "m1" }, `${side} ${status}`);
  }
  const lapsed = world({ said: (what) => (what.endsWith("/place") ? reply(409, { held: false }) : null) });
  for (let tries = 0; tries < 4; tries++) await fails(lapsed.code.place());
  assert.equal(stuckCode(lapsed.project), null, "a hold that lapsed is held again");
});

test("a step that both ends keep breaking off, though they answered a moment before, stops the move after five tries", async () => {
  for (const [route, status] of [["to POST /stage", 502], ["to POST /stage", 503], ["to POST /stage", 0], ["from POST /pack", 408], ["to GET /there", 503], ["to POST /place", 504]]) {
    const w = world({ said: (what) => (what === route ? { ok: false, status, body: null } : null) }), step = route.endsWith("/place") ? w.code.place : w.code.carry;
    for (let tries = 0; tries < 4; tries++) await assert.rejects(step(), (error) => !error.refused);
    assert.equal(stuckCode(w.project), null, route);
    await assert.rejects(step());
    assert.deepEqual(stuckCode(w.project), { why: "failed", params: {} }, route);
    await assert.rejects(w.code.prepare(), (error) => error.refused && error.look.why === "failed");
  }
  const thrown = world({ said: (what) => { if (what === "to POST /stage") throw new Error("socket hang up"); return null; } });
  for (let tries = 0; tries < 5; tries++) await assert.rejects(thrown.code.carry(), /hang up/u);
  assert.equal(stuckCode(thrown.project)?.why, "failed");
  const looks = world({ said: (what) => (what === "to GET /there" ? reply(500) : null) });
  for (let tries = 0; tries < 2; tries++) await assert.rejects(looks.code.prepare(), (error) => !error.refused);
  await assert.rejects(looks.code.prepare(), (error) => error.refused && error.look.why === "failed", "one that breaks as it is asked about itself, twice");
  const signedOut = world({ said: (what) => (what.endsWith("/stage") ? reply(401) : null) });
  for (let tries = 0; tries < 8; tries++) await assert.rejects(signedOut.code.carry());
  assert.equal(stuckCode(signedOut.project), null);
});

test("a line that drops while parts still arrive is no failure: each try goes on from there", async () => {
  let sent = 0;
  const dropping = world({ size: PART * 8 }), { upload } = dropping.target;
  dropping.target.upload = async (...args) => (++sent % 2 ? upload(...args) : { ok: false, status: 0, body: null });
  let tries = 0;
  for (; dropping.arrived.length < PART * 8; tries++) await dropping.code.carry().catch((error) => assert.ok(!error.refused));
  assert.ok(tries >= 7, String(tries));
  assert.equal(stuckCode(dropping.project), null);
});

test("what the other side said of itself is kept when the code can't go there, and not else", async () => {
  const w = world({ said: (what) => (what.endsWith("/look") ? reply(200, { goes: false, why: "ahead", params: { branch: "main" } }) : null) });
  await assert.rejects(w.code.prepare(), (error) => error.refused && error.look.why === "ahead");
  assert.deepEqual(w.project, { id: "m1", there: THERE });
  const goes = world();
  await goes.code.prepare();
  assert.deepEqual(goes.project, { id: "m1" });
});

test("a look that got no answer fails the try, and is not taken for code that can't be read", async () => {
  await assert.rejects(world({ said: (what) => (what.endsWith("/look") ? reply(503) : null) }).code.prepare(), (error) => !error.refused);
  await assert.rejects(world({ said: (what) => (what.endsWith("/look") ? reply(500) : null) }).code.prepare(), (error) => error.refused && error.look.why === "unread");
});

test("what older commits hold that would stay behind is a line of its own, only when they do", () => {
  const names = { folder: "~/code/app", from: null, place: "Garage" };
  assert.equal(codeLines({ goes: true }, names).length, 1);
  assert.deepEqual(codeLines({ goes: true, history: "config/.env" }, names).slice(1), ["Older commits in ~/code/app contain config/.env, and those go along."]);
  assert.deepEqual(codeLines({ goes: true, unchecked: true }, names).slice(1), ["Older commits in ~/code/app go along too. There wasn't time to check them for .env files."]);
  assert.equal(codeLines({ goes: false, why: "busy", history: ".env" }, names).length, 1);
});

test("a copy no longer there when it is to be placed starts the move again from the copy", async () => {
  const w = world({ said: (what) => (what.endsWith("/place") ? reply(409, { error: "none here" }) : null) });
  await assert.rejects(w.code.place(), (error) => error.restart === true && /none here/u.test(error.message));
});

test("what the carrying left is removed at both ends, also when one can't be reached", async () => {
  const w = world({ said: (what) => { if (what.startsWith("from DELETE")) throw new Error("offline"); return null; } });
  await w.code.drop();
  assert.deepEqual(w.calls, ["from DELETE ?id=m1", "to DELETE ?id=m1"]);
});

test("the line names the place that is meant", () => {
  const out = { folder: "~/code/app", from: null, place: "Garage" }, back = { folder: "app", from: "Garage", place: null };
  assert.equal(codeLine({ goes: true }, out), "The code in ~/code/app goes along, with its uncommitted edits. Files Git ignores and .env files stay behind.");
  assert.equal(codeLine({ goes: false, why: "git" }, out), "~/code/app stays where it is: Git on this computer is missing or too old.");
  assert.equal(codeLine({ goes: false, why: "gitThere" }, out), "~/code/app stays where it is: Git on Garage is missing or too old.");
  assert.equal(codeLine({ goes: false, why: "git" }, back), "app stays where it is: Git on Garage is missing or too old.");
  assert.equal(codeLine({ goes: false, why: "gitThere" }, back), "app stays where it is: Git on this computer is missing or too old.");
  assert.equal(codeLine({ goes: false, why: "tooLarge", params: { size: "1 GB", limit: "500 MB" } }, out), "~/code/app stays where it is: its history is about 1 GB, and a move carries up to 500 MB. Push its branch first, then try again.");
  assert.equal(codeLine({ goes: false, why: "from a later version" }, out), "~/code/app stays where it is: its code couldn't be read.");
});

test("a place takes code only when it says so, and a bot with no folder has none", async () => {
  assert.deepEqual([{ capabilities: { botCode: 1 } }, { capabilities: {} }, {}, null].map(takesCode), [true, false, false, false]);
  assert.equal(await lookAtCode({ botId: "rover", source: { call: async () => reply(200, { goes: null }) }, there: THERE }), null);
  assert.deepEqual(await lookAtCode({ botId: "rover", source: { call: async () => reply(500) }, there: THERE }), { goes: false, why: "unread", params: {} });
});

test("only what the person agreed to goes: looked at before the copy, and again in the pack itself, before any of it is sent", async () => {
  const older = "Older commits in ~/app contain .env, and those go along.", asked = (w) => w.calls.filter((call) => /look|bots|pack/u.test(call)).map((call) => call.split("/").at(-1).split("?")[0]);
  // A server from before a pack said what it holds is asked once more.
  for (const [step, old, calls] of [["prepare", false, ["look", "bots"]], ["carry", false, ["pack"]], ["carry", true, ["pack", "look", "bots"]]]) {
    const said = (what, w) => (what.endsWith("/look") || (what.endsWith("/pack") && !old) ? reply(200, { goes: true, ...(w.history ? { history: w.history } : {}), ...(what.endsWith("/pack") ? { folder: w.cwd, manifest: MANIFEST, pack: { size: w.pack.length, sha256: createHash("sha256").update(w.pack).digest("hex") } } : {}) }) : null);
    for (const [change, now] of [[{ cwd: "/home/me/other" }, GOES("~/other")], [{ history: ".env" }, older], [{ history: "a/.env" }, older.replace(".env", "a/.env")]]) {
      const w = world({ said });
      w.project.agreed = [GOES("~/app"), older.replace(".env", "b/.env")];
      await w.code[step]();
      assert.deepEqual(asked(w), calls);
      w.calls.length = 0;
      w.arrived = Buffer.alloc(0);
      Object.assign(w, change);
      await assert.rejects(w.code[step](), (error) => error.refused && error.message === now);
      assert.equal(w.calls.some((call) => call.includes("/stage") || call.includes("offset")), false, "nothing was sent");
      assert.deepEqual(Object.keys(w.project), ["id", "agreed"], "no failure of the carrying");
      // Agreed to as it is now, it goes.
      w.project.agreed = [GOES("~/app"), GOES("~/other"), now];
      await w.code[step]();
    }
    const less = world({ said });
    less.project.agreed = [GOES("~/app"), older];
    await less.code[step]();
    const before = world({ said });
    before.history = ".env";
    await before.code[step]();
    assert.equal(before.calls.some((call) => call.includes("/api/bots")), false, "a move written down before the lines were kept goes on");
    if (!calls.includes("bots")) continue;
    const away = world({ said: (what, w) => (what.includes("/api/bots") ? { ok: false, status: 503, body: null } : said(what, w)) });
    away.project.agreed = [GOES("~/app")];
    await assert.rejects(away.code[step](), (error) => !error.refused);
  }
});

test("a yes to older commits that there wasn't time to check holds when a move, which has longer, finds an environment file in them", async () => {
  const names = { folder: "~/app", from: null, place: "Garage" }, unchecked = codeSaid({ goes: true, unchecked: true }, names, "/home/me/app");
  const holds = { goes: true, history: ".env" };
  const said = (what, w) => (what.endsWith("/look") ? reply(200, holds) : what.endsWith("/pack") ? reply(200, { ...holds, folder: w.cwd, manifest: MANIFEST, pack: { size: w.pack.length, sha256: createHash("sha256").update(w.pack).digest("hex") } }) : null);
  for (const step of ["prepare", "carry"]) {
    const w = world({ said });
    w.project.agreed = unchecked;
    await w.code[step]();
    // Only for the folder it was said of, and not for another of its name.
    w.cwd = "/home/me/other";
    await assert.rejects(w.code[step](), (error) => error.refused && error.look.now.length === 2);
    w.cwd = "/home/me/app";
    w.project.agreed = codeSaid({ goes: true, unchecked: true }, names, "/home/you/app");
    await assert.rejects(w.code[step](), (error) => error.refused && error.look.now.length === 2);
    w.cwd = "/home/me/app";
    w.project.agreed = codeSaid({ goes: true }, names, w.cwd);
    await assert.rejects(w.code[step](), (error) => error.refused && error.look.now.length === 1);
  }
});

test("a folder of the same name elsewhere is not the one agreed to, and a yes from before folders were marked is held to its lines", async () => {
  const names = { folder: "app", from: "Garage", place: null }, look = { goes: true, unchecked: true }, said = codeSaid(look, names, "/srv/a/app");
  assert.deepEqual([said.length, folderOf(said), folderOf(codeSaid(look, names))], [3, said[2], undefined]);
  assert.match(said[2], /^folder:[0-9a-f]{64}$/u);
  const lines = ["Es kommt mit.", "Auch Älteres."], now = (cwd) => ({ lines, said: codeSaid(look, names, cwd), folder: names.folder });
  assert.deepEqual(codeFresh(now("/srv/a/app"), said), []);
  assert.deepEqual(codeFresh(now("/srv/b/app"), said), [lines[0]]);
  assert.deepEqual(codeFresh(now("/srv/b/app"), said.slice(0, 2)), []);
  assert.deepEqual(codeFresh(now("/srv/a/app"), []), lines);
  for (const step of ["prepare", "carry"]) {
    const w = world();
    w.project.agreed = codeSaid({ goes: true }, { folder: "~/app", from: null, place: "Garage" }, "/home/me/app");
    await w.code[step]();
    w.project.agreed = codeSaid({ goes: true }, { folder: "~/app", from: null, place: "Garage" }, "/home/you/app");
    await assert.rejects(w.code[step](), (error) => error.refused && error.message === GOES("~/app"));
  }
});

test("code that can't go any more is spoken of with the folder the bot works in now, also when the tries before it said why", async () => {
  const refusal = async (work) => work.then(() => assert.fail(), (error) => error.look);
  const other = (said) => Object.assign(world({ said }), { cwd: "/home/me/other" });
  assert.deepEqual(await refusal(other((what) => (what.endsWith("/look") ? reply(200, { goes: false, why: "busy" }) : null)).code.prepare()), { goes: false, why: "busy", params: {}, folder: "~/other" });
  const old = other((what) => (what === "to GET /there" ? reply(404) : null));
  assert.equal((await refusal(old.code.prepare())).folder, "~/other");
  assert.equal((await refusal(old.code.prepare())).folder, "~/other");
  assert.deepEqual([old.project.folder, stuckCode(old.project)], [undefined, { why: "update", params: {} }], "what was agreed to is left as it was");
  const full = other((what) => (what.endsWith("/stage") ? reply(200, { goes: false, why: "noRoom" }) : null));
  for (let tries = 0; tries < 2; tries++) assert.equal((await refusal(full.code.carry())).folder, "~/other");
  assert.deepEqual(await refusal(full.code.prepare()), { why: "noRoom", params: {}, folder: "~/other" });
  const silent = other((what) => (what.endsWith("/look") ? reply(200, { goes: false, why: "busy" }) : what.includes("/api/bots") ? reply(503) : null));
  assert.equal("folder" in await refusal(silent.code.prepare()), false);
});

test("a look during a move says that nobody waits for it, and a step's does not", async () => {
  const bodies = [], w = world({ said: (what, _, body) => { if (what.endsWith("/look")) bodies.push(body.moving); return null; } });
  await w.code.prepare();
  await lookAtCode({ botId: "rover", source: { call: async (_method, _route, body) => { bodies.push(body.moving); return reply(200, { goes: true }); } }, there: THERE });
  assert.deepEqual(bodies, [true, undefined]);
});

const GOES = (folder) => `The code in ${folder} goes along, with its uncommitted edits. Files Git ignores and .env files stay behind.`;
test("to My Cloud: one line for all the code that goes, one for each that stays, and none read for a large choice", async () => {
  const stays = { b: "busy" }, asked = [];
  const source = { call: async (_, route) => { const id = route.split("/")[3]; asked.push(id); return reply(200, stays[id] ? { goes: false, why: stays[id] } : { goes: true }); } };
  const described = { capabilities: { botCode: 1 } }, name = "My Cloud";
  const bots = ["a", "b", "c", "d"].map((id) => ({ id, folder: id === "d" ? null : `~/${id}` }));
  assert.deepEqual(await codeForCloud({ bots, source, described, name }), { goes: { a: { folder: "~/a", said: [GOES("~/a")] }, c: { folder: "~/c", said: [GOES("~/c")] } }, lines: ["The code in ~/a, ~/c goes along, with its uncommitted edits. Files Git ignores and .env files stay behind.",
    "~/b stays where it is: a merge or rebase in it isn't finished."], said: ["The code in ~/a, ~/c goes along, with its uncommitted edits. Files Git ignores and .env files stay behind."] });
  assert.deepEqual(asked, ["a", "b", "c"]);
  assert.deepEqual(await codeForCloud({ bots: bots.slice(0, 1), source: { call: async () => reply(200, { goes: true, history: ".env" }) }, described, name }), { goes: { a: { folder: "~/a", said: [GOES("~/a"), "Older commits in ~/a contain .env, and those go along."] } }, lines: ["The code in ~/a goes along, with its uncommitted edits. Files Git ignores and .env files stay behind.",
    "Older commits in ~/a contain .env, and those go along."], said: ["The code in ~/a goes along, with its uncommitted edits. Files Git ignores and .env files stay behind.", "Older commits in ~/a contain .env, and those go along."] });
  const inWords = await codeForCloud({ bots: bots.slice(0, 1), source: { call: async () => reply(200, { goes: true, history: ".env" }) }, described, name, t: (key) => key });
  assert.deepEqual([inWords.lines, inWords.said.length], [["native.moveCode.goes", "native.moveCode.history"], 2], "what a yes keeps is in one language, line for line");
  assert.match(inWords.said[1], /contain \.env/u);
  assert.deepEqual(await codeForCloud({ bots: bots.slice(0, 1), source, described, name, stuck: (id) => (id === "a" ? { why: "failed", params: {} } : null) }), { goes: {}, lines: ["~/a stays where it is: taking its code to My Cloud didn't work."], said: [] });
  const seen = [], ahead = { tip: "abc", roots: ["r"] };
  const looks = { call: async (_, route, body) => { seen.push(body.there); return reply(200, body.there.tip ? { goes: false, why: "ahead", params: { branch: "main" } } : { goes: true, unchecked: true }); } };
  assert.deepEqual(await codeForCloud({ bots: [bots[0], bots[2]], source: looks, described, name, there: (id) => (id === "a" ? ahead : null) }), { goes: { c: { folder: "~/c", said: [GOES("~/c"), "Older commits in ~/c go along too. There wasn't time to check them for .env files."] } }, lines: ["The code in ~/c goes along, with its uncommitted edits. Files Git ignores and .env files stay behind.",
    "Older commits in ~/c go along too. There wasn't time to check them for .env files.", "~/a stays where it is: My Cloud has commits on main that it doesn't."],
    said: ["The code in ~/c goes along, with its uncommitted edits. Files Git ignores and .env files stay behind.", "Older commits in ~/c go along too. There wasn't time to check them for .env files."] });
  assert.deepEqual([seen[0], seen[1].tip, seen[1].roots], [ahead, null, []], "what My Cloud said of itself when that code last could not go there");
  assert.deepEqual(await codeForCloud({ bots: bots.slice(0, 1), source, described: { capabilities: {} }, name }), { goes: {}, lines: ["~/a stays where it is: My Cloud needs an update first."], said: [] });
  const marked = await codeForCloud({ bots: bots.slice(0, 1).map((bot) => ({ ...bot, cwd: "/home/me/a" })), source: { call: async () => reply(200, { goes: true, history: ".env" }) }, described, name });
  assert.deepEqual([marked.lines.length, marked.said, marked.goes.a.said], [2, [...marked.lines, folderOf(marked.said)], marked.said], "the folder's mark comes after the lines");
  assert.deepEqual(await codeForCloud({ bots: Array.from({ length: 11 }, (_, n) => ({ id: `x${n}`, folder: "~/x" })), source, described, name }), { goes: {}, lines: [], said: [] });
});
