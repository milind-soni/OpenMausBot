import assert from "node:assert/strict";
import test from "node:test";

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { accountUnknown, freezeAnswer, installOneHome, noCloudYet } from "./one-home-main.mjs";
import nativeText from "./native-text.cjs";

const json = (value, status = 200) => new Response(JSON.stringify(value), { status });

/** A main window whose page takes keys: `type()` is the person pressing one. */
function fakeWindow() {
  const listeners = [];
  const webContents = { on: (event, listener) => { if (event === "before-input-event") listeners.push(listener); }, id: 1 };
  return { isDestroyed: () => false, webContents, type: () => { for (const listener of listeners) listener({}, { type: "keyDown", key: "a" }); } };
}

test("the move's quiet moment counts keys pressed before it first asks, so it never freezes this computer mid-sentence", async () => {
  // Seen in the real app on Oct 22: real keys every second in a bot's message box, and this computer froze 1 s after one,
  // because the key watch was only set up the first time the wait asked, which then read "never typed".
  const win = fakeWindow();
  let kept = null;
  const main = installOneHome({
    ipcMain: { handle: () => {} }, cloudPage: () => "local", server: () => null, home: () => null, cookieFetch: async () => json({}, 401),
    reconnect: async () => false, power: { asleep: () => false }, file: () => "/nonexistent/cloud-send.json", window: () => win, localOrigin: () => "http://127.0.0.1:4100",
    fetch: async () => json({}, 404), localRequest: async () => json({}, 404), account: () => null, journalFile: () => "/nonexistent/one-home.json",
    tempRoot: () => "/nonexistent", journal: { read: () => kept, write: (value) => { kept = value; } },
  });
  try {
    await main.kick();
    const before = Date.now();
    win.type();
    assert.ok(main.lastInput() >= before, `a key pressed once the move has looked is counted: ${main.lastInput()}`);
  } finally { main.close(); }
});

test("a key watch set up only as it is first asked knows nothing yet, so it counts as a key just now and the reload or freeze waits its quiet time", () => {
  // The window can open after the launch's first look; then My Cloud's version reload asks first. Seen in the real app:
  // the reload came 2 s after a key, mid-sentence, and the draft was lost.
  const win = fakeWindow();
  let kept = null;
  const main = installOneHome({
    ipcMain: { handle: () => {} }, cloudPage: () => "local", server: () => null, home: () => null, cookieFetch: async () => json({}, 401),
    reconnect: async () => false, power: { asleep: () => false }, file: () => "/nonexistent/cloud-send.json", window: () => win, localOrigin: () => "http://127.0.0.1:4100",
    fetch: async () => json({}, 404), localRequest: async () => json({}, 404), account: () => null, journalFile: () => "/nonexistent/one-home.json",
    tempRoot: () => "/nonexistent", journal: { read: () => kept, write: (value) => { kept = value; } },
  });
  try {
    const before = Date.now();
    assert.ok(main.lastInput() >= before, `never "typed long ago": ${main.lastInput()}`);
  } finally { main.close(); }
});

test("the switch that keeps this computer's bots here: only on this app's pages, and shown only to someone with a Cloud of their own the move applies to", async () => {
  const handlers = new Map();
  let state = null, kept = null, choice = null;
  const main = installOneHome({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, cloudPage: (event) => event.page ?? null, server: () => null, home: () => null,
    cookieFetch: async () => json({}, 401), reconnect: async () => false, power: { asleep: () => false }, file: () => "/nonexistent/cloud-send.json", window: () => null,
    localOrigin: () => "http://127.0.0.1:4100", fetch: async () => json({}, 404), localRequest: async () => json({ frozen: false }), account: () => (state ? { state: () => state } : null),
    journalFile: () => "/nonexistent/one-home.json", tempRoot: () => "/nonexistent", journal: { read: () => kept, write: (value) => { kept = value; } },
    keep: { read: () => choice, write: (value) => { choice = value; } },
  });
  const ask = (channel, page, ...args) => handlers.get(channel)({ page }, ...args);
  const hidden = { shown: false, on: false, moved: false, coming: false };
  const account = { id: "acct-1", email: "person@example.test" };
  const machine = { status: "ready", origin: "https://omb-t-1.fly.dev", moves: true };
  try {
    for (const channel of ["one-home:keep", "one-home:keep-set"]) assert.throws(() => ask(channel, null, true), /only available/u, channel);
    assert.deepEqual(ask("one-home:keep", "local"), hidden, "signed out");
    state = { status: "connected", account, entitlement: { plan: "free", status: "inactive" } };
    assert.deepEqual(ask("one-home:keep", "local"), hidden, "no Cloud");
    state = { status: "connected", account, entitlement: { plan: "pro", tier: "team", status: "active" }, teams: [{ id: "team-1", name: "Acme", role: "owner", machine }] };
    assert.deepEqual(ask("one-home:keep", "cloud"), hidden, "only a team's Cloud");
    assert.throws(() => ask("one-home:keep-set", "local", true), { message: "This computer has no My Cloud to keep its bots from." });
    assert.equal(choice, null);
    state = { status: "connected", account, entitlement: { plan: "pro", tier: "personal", status: "active" }, machine: { ...machine, moves: false } };
    assert.deepEqual(ask("one-home:keep", "local"), hidden, "a Cloud the move doesn't apply to yet");
    state = { ...state, machine };
    assert.deepEqual(ask("one-home:keep", "local"), { shown: true, on: false, moved: false, coming: false });
    assert.deepEqual(ask("one-home:keep-set", "cloud", true), { shown: true, on: true, moved: false, coming: false });
    assert.equal(choice.on, true, "kept on this computer");
    await main.oneHome.kick();
    assert.equal(kept, null, "and no move starts");
    state = { ...state, machine: { ...machine, moves: false } };
    assert.deepEqual(ask("one-home:keep", "local"), { shown: true, on: true, moved: false, coming: false }, "switched on, it stays shown, so it can be switched off");
  } finally { main.close(); }
});

test("a sign-in is not known yet while it is read, signs in or can't be checked, and is known once it is signed out or has to sign in again", () => {
  const account = { id: "a1", email: "person@example.test" };
  for (const state of [null, { status: "signed-out", message: "restoring" }, { status: "connecting" }, { status: "unavailable", account }]) assert.equal(accountUnknown(state), true, JSON.stringify(state));
  for (const state of [{ status: "signed-out" }, { status: "reauth-required", account }, { status: "connected", account }]) assert.equal(accountUnknown(state), false, JSON.stringify(state));
});

test("an account that may move single bots only: one bot can go, and nothing asks about, starts or shows the move of everything", async () => {
  const CLOUD = "https://omb-t-1.fly.dev", folder = mkdtempSync(join(tmpdir(), "omb-single-bots-"));
  const launch = (allowed) => {
    const handlers = new Map(), froze = [], reported = [];
    let kept = null;
    const main = installOneHome({
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, cloudPage: (event) => event.page ?? null, server: () => null, home: () => ({ origin: CLOUD, grant: async () => ({ origin: CLOUD, code: "x" }) }),
      cookieFetch: async () => json({}, 401), reconnect: async () => false, power: { asleep: () => false }, file: () => join(folder, "cloud-send.json"), window: () => null, localOrigin: () => "http://127.0.0.1:4100",
      fetch: async () => json({}, 404), localRequest: async (route, init) => { if (route.startsWith("/api/move/freeze") && init?.method && init.method !== "GET") froze.push(route); return route === "/api/bots?messages=0" ? json({ bots: [{ id: "b0", name: "Rover" }] }) : json({ frozen: false }); },
      account: () => ({ state: () => ({ status: "connected", account: { id: "acct-1", email: "person@example.test" }, entitlement: { plan: "pro", tier: "personal", status: "active" }, machine: { status: "ready", origin: CLOUD, ...allowed } }),
        pairHome: async () => { throw new Error("not in this test"); }, reportMove: async (move) => { reported.push(move); return true; } }),
      journalFile: () => join(folder, "one-home.json"), tempRoot: () => folder, journal: { read: () => kept, write: (value) => { kept = value; } }, keep: { read: () => null, write: () => {} }, chooses: true,
    });
    return { main, ask: (channel, ...args) => handlers.get(channel)({ page: "local" }, ...args), seen: () => ({ kept, froze, reported }) };
  };
  const single = launch({ botMoves: true }), none = launch({}), both = launch({ moves: true, botMoves: true });
  try {
    for (const { main, ask, seen } of [single, none]) {
      await main.kick();
      await main.kick();
      assert.equal(ask("cloud-send:notice").move ?? null, null, "no choice, line or status of the move of everything");
      assert.deepEqual(ask("one-home:keep"), { shown: false, on: false, moved: false, coming: false });
      assert.throws(() => ask("cloud-send:move-everything"), { message: "This computer has no My Cloud to keep its bots from." });
      assert.equal(main.keep.takesAll(), false);
      await main.kick();
      assert.deepEqual(seen(), { kept: null, froze: [], reported: [] }, "with one bot everything would have started by itself: it didn't");
    }
    assert.deepEqual([single, none, both].map(({ ask }) => ask("cloud-send:bot-move-state").available), [true, false, true]);
    await both.main.kick();
    assert.equal(both.seen().kept?.phase, "copy", "with `moves` it starts as before");
  } finally { for (const { main } of [single, none, both]) main.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("My Cloud is offered to someone who can get one of their own, signed in or not, and to nobody else", () => {
  const free = { status: "connected", account: { id: "a1", email: "person@example.test" }, entitlement: { plan: "free", status: "inactive" }, clouds: [] };
  const pro = { ...free, entitlement: { plan: "pro", tier: "personal", status: "active" } };
  const own = (status) => [{ id: "c1", teamId: null, managed: true, status }];
  for (const [name, state] of Object.entries({
    "signed out": { status: "signed-out" }, "signing in": { status: "connecting" }, "signed in with no plan": free,
    "paying for one": { ...free, checkout: { plan: "pro" }, clouds: own("checkout") }, "just paid": { ...free, purchase: { state: "confirming" } },
    "a plan, and no Cloud yet": pro, "being set up": { ...pro, machine: { status: "provisioning" }, clouds: own("setting_up") }, "one that ended": { ...free, clouds: own("ended") },
  })) assert.equal(noCloudYet(state), true, name);
  for (const [name, state] of Object.entries({
    "nothing known": null, "the sign-in is being read": { status: "signed-out", message: "restoring" }, "no answer": { status: "unavailable", account: free.account },
    "signed in again first": { status: "reauth-required", account: free.account }, "has one": { ...pro, machine: { status: "ready", origin: "https://omb-t-1.fly.dev" }, clouds: own("ready") },
    "a plan that stopped": { ...free, entitlement: { plan: "pro", status: "inactive" }, clouds: own("payment_problem") }, "a Cloud that stopped": { ...free, clouds: own("stopped") },
    "in a team": { ...pro, entitlement: { plan: "pro", tier: "team", status: "active" }, teams: [{ id: "t1", name: "Acme", role: "member" }] }, "a team's member": { ...free, teams: [{ id: "t1", name: "Acme", role: "member" }] },
  })) assert.equal(noCloudYet(state), false, name);
});

test("the switch's refusal follows the app's language", () => {
  const handlers = new Map();
  const { t } = nativeText.createNativeText({ saved: "pt-br" });
  const main = installOneHome({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, cloudPage: (event) => event.page ?? null, server: () => null, home: () => null,
    cookieFetch: async () => json({}, 401), reconnect: async () => false, power: { asleep: () => false }, file: () => "/nonexistent/cloud-send.json", window: () => null,
    localOrigin: () => "http://127.0.0.1:4100", fetch: async () => json({}, 404), localRequest: async () => json({ frozen: false }), account: () => null,
    journalFile: () => "/nonexistent/one-home.json", tempRoot: () => "/nonexistent", journal: { read: () => null, write: () => {} },
    keep: { read: () => null, write: () => {} }, t,
  });
  try {
    assert.throws(() => handlers.get("one-home:keep-set")({ page: "local" }, true), { message: "Este computador não tem um Cloud para receber seus bots." });
  } finally { main.close(); }
});

test("the freeze's answer carries what holds the move, by name or, with none, what it is", () => {
  assert.deepEqual(freezeAnswer({ ok: false, status: 409, body: { error: "A bot is still working.", busy: "Scout", what: "bot" } }), { busy: "Scout", what: "bot" });
  assert.deepEqual(freezeAnswer({ ok: false, status: 409, body: { busy: "", what: "sign-in" } }), { busy: "", what: "sign-in" });
  assert.deepEqual(freezeAnswer({ ok: true, status: 200, body: { frozen: true } }), { frozen: true });
  assert.throws(() => freezeAnswer({ ok: false, status: 500, body: {} }), /could not pause/u);
});

test("while a server of the person's own is chosen as home, no move to My Cloud starts, and this computer's page shows that move's line", async () => {
  const handlers = new Map();
  const install = (other) => {
    let kept = null;
    const main = installOneHome({
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, cloudPage: () => "local", server: () => null, home: () => null, cookieFetch: async () => json({}, 401),
      reconnect: async () => false, power: { asleep: () => false }, file: () => "/nonexistent/cloud-send.json", window: () => null, localOrigin: () => "http://127.0.0.1:4100",
      fetch: async () => json({}, 404), localRequest: async (route) => (route === "/api/move/freeze" ? json({ frozen: false }) : json({}, 404)),
      account: () => ({ state: () => ({ status: "connected", account: { id: "acct-1" }, machine: { status: "ready", origin: "https://omb-u-1.fly.dev", moves: true } }),
        pairHome: async () => { throw new Error("no code in this test"); } }),
      journalFile: () => "/nonexistent/one-home.json", tempRoot: () => "/nonexistent", journal: { read: () => kept, write: (value) => { kept = value; } }, other,
    });
    return { main, journal: () => kept };
  };
  const own = { active: () => true, view: () => ({ phase: "copy", place: "Garage server" }), seen: () => null, retry: async () => {} };
  const chosen = install(() => own);
  try {
    await chosen.main.kick();
    assert.equal(chosen.journal(), null, "My Cloud's move never starts");
    assert.deepEqual((await handlers.get("cloud-send:notice")({})).move, { phase: "copy", place: "Garage server" });
  } finally { chosen.main.close(); }
  const none = install(() => null);
  try {
    await none.main.kick();
    assert.equal(none.journal()?.cloud.origin, "https://omb-u-1.fly.dev", "without one, My Cloud's move starts as before");
  } finally { none.main.close(); }
});

test("the team bring handlers receive the same dynamic translator as one home", async () => {
  const handlers = new Map();
  let language = "en";
  const main = installOneHome({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, cloudPage: () => "local", server: () => null, home: () => null,
    cookieFetch: async () => json({}, 401), reconnect: async () => false, power: { asleep: () => false }, file: () => "/nonexistent/cloud-send.json", window: () => null,
    localOrigin: () => "http://127.0.0.1:4100", fetch: async () => json({}, 404), localRequest: async () => json({}, 404), account: () => null,
    journalFile: () => "/nonexistent/one-home.json", tempRoot: () => "/nonexistent", journal: { read: () => null, write: () => {} },
    t: (key) => `${language}:${key}`,
  });
  try {
    const move = handlers.get("cloud-send:team-bring-move");
    await assert.rejects(move({}, "atlas-bot-1"), { message: "en:native.teamMove.openTeam" });
    language = "pt-br";
    await assert.rejects(move({}, "atlas-bot-1"), { message: "pt-br:native.teamMove.openTeam" });
  } finally { main.close(); }
});

test("a first move waits for the person's choice, asked on whichever page is open; with one bot there is nothing to choose", async () => {
  const CLOUD = "https://omb-t-1.fly.dev";
  const folder = mkdtempSync(join(tmpdir(), "omb-move-choice-"));
  const launch = (bots) => {
    const handlers = new Map();
    let kept = null, url = "http://127.0.0.1:4100/";
    const main = installOneHome({
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, cloudPage: (event) => event.page ?? null, server: () => null, home: () => ({ origin: CLOUD, grant: async () => ({ origin: CLOUD, code: "x" }) }),
      cookieFetch: async () => json({}, 401), reconnect: async () => false, power: { asleep: () => false }, file: () => join(folder, "cloud-send.json"),
      window: () => ({ isDestroyed: () => false, webContents: { on: () => {}, send: () => {}, get mainFrame() { return { url }; } } }), localOrigin: () => "http://127.0.0.1:4100", fetch: async () => json({}, 404),
      localRequest: async (route) => (route === "/api/bots?messages=0" ? json({ bots }) : json({ frozen: false })),
      account: () => ({ state: () => ({ status: "connected", account: { id: "acct-1", email: "person@example.test" }, machine: { status: "ready", origin: CLOUD, moves: true } }), pairHome: async () => { throw new Error("not in this test"); } }),
      journalFile: () => join(folder, `${bots.length}-one-home.json`), tempRoot: () => folder, journal: { read: () => kept, write: (value) => { kept = value; } }, keep: { read: () => null, write: () => {} }, chooses: true,
    });
    return { main, ask: (channel, page, ...args) => handlers.get(channel)({ page }, ...args), kept: () => kept, show: (next) => { url = next; } };
  };
  const named = (count) => Array.from({ length: count }, (_, i) => ({ id: `b${i}`, name: `Bot ${i}` }));
  const asked = launch([...named(3), { id: "maus", name: "Maus", defaultBot: { v: 1 } }]);
  const alone = launch([...named(1), { id: "maus", name: "Maus", defaultBot: { v: 1 } }]);
  try {
    await asked.main.kick();
    assert.equal(asked.kept(), null, "nothing starts by itself");
    assert.deepEqual(asked.ask("cloud-send:notice", "local").move, { phase: "choose" });
    asked.show(`${CLOUD}/`);
    assert.deepEqual(asked.ask("cloud-send:notice", "cloud").move, { phase: "choose" }, "someone back from buying My Cloud is looking at it, and is asked there");
    assert.deepEqual((await asked.ask("cloud-send:bot-choices", "cloud")).bots.map((bot) => bot.id), ["b0", "b1", "b2"], "this computer's bots, whichever page asks");
    assert.throws(() => asked.ask("cloud-send:bot-move-state", "cloud"), /only available on this computer's page/u);
    assert.throws(() => asked.ask("cloud-send:move-everything", null), /only available/u);
    asked.ask("cloud-send:move-everything", "cloud");
    await asked.main.kick();
    assert.equal(asked.kept()?.phase, "copy", "Move everything starts the one-time move");

    await alone.main.kick();
    assert.equal(alone.kept()?.phase, "copy", "with one bot there is nothing to choose");
  } finally { asked.main.close(); alone.main.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("the move step's commands: main's own dialog is asked only when the person asked for them and they aren't lent yet, before the move starts; a failure goes on the move's line", async () => {
  const CLOUD = "https://omb-t-1.fly.dev";
  const root = mkdtempSync(join(tmpdir(), "omb-move-commands-"));
  let n = 0;
  const launch = ({ terminal = false, allow = async () => {} } = {}) => {
    const handlers = new Map(), asked = [];
    const folder = join(root, String(n++));
    mkdirSync(folder);
    let kept = null;
    const main = installOneHome({
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, cloudPage: (event) => event.page ?? null, server: () => null, home: () => ({ origin: CLOUD, grant: async () => ({ origin: CLOUD, code: "x" }) }),
      cookieFetch: async () => json({}, 401), reconnect: async () => false, power: { asleep: () => false }, file: () => join(folder, "cloud-send.json"),
      window: () => ({ isDestroyed: () => false, webContents: { on: () => {}, send: () => {}, get mainFrame() { return { url: "http://127.0.0.1:4100/" }; } } }),
      localOrigin: () => "http://127.0.0.1:4100", fetch: async () => json({}, 404),
      localRequest: async (route) => (route === "/api/bots?messages=0" ? json({ bots: [{ id: "b0", name: "Bot 0" }, { id: "b1", name: "Bot 1" }] }) : json({ frozen: false })),
      account: () => ({ state: () => ({ status: "connected", account: { id: "acct-1", email: "person@example.test" }, machine: { status: "ready", origin: CLOUD, moves: true } }), pairHome: async () => { throw new Error("not in this test"); } }),
      journalFile: () => join(folder, "one-home.json"), tempRoot: () => folder, journal: { read: () => kept, write: (value) => { kept = value; } }, keep: { read: () => null, write: () => {} }, chooses: true,
      moveLending: () => ({ state: { enabled: true, folders: [], terminal }, paused: false }),
      allowCommands: async () => { asked.push({ moveStarted: existsSync(join(folder, "bot-moves.json")) }); await allow(); },
    });
    return { main, asked, move: (options) => handlers.get("cloud-send:move-bots")({ page: "local" }, ["b0"], options),
      line: () => handlers.get("cloud-send:notice")({ page: "local" })?.botMove ?? null };
  };
  const off = launch(), unsaid = launch(), on = launch(), lent = launch({ terminal: true });
  const failing = launch({ allow: async () => { throw new Error("Sign in to the Cloud before lending it the terminal."); } });
  try {
    await off.move({ folder: true, commands: false });
    await unsaid.move(undefined);
    assert.deepEqual([...off.asked, ...unsaid.asked], [], "never asked without the person's switch");
    await on.move({ commands: true });
    assert.deepEqual(on.asked, [{ moveStarted: false }], "asked once, before this move starts");
    assert.equal(on.line()?.commandsError, undefined);
    await lent.move({ commands: true });
    assert.deepEqual(lent.asked, [], "not asked again when the Clouds may run commands already");
    await failing.move({ commands: true });
    assert.equal(failing.asked.length, 1);
    assert.equal(failing.line()?.commandsError, "Sign in to the Cloud before lending it the terminal.", "the move goes on, and its line says why");
  } finally { for (const one of [off, unsaid, on, lent, failing]) one.main.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a computer whose bots live on My Cloud hands its MCP link over from its own copy's folder, and a link record it can't write never stops the move", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-link-handover-"));
  const origin = "https://omb-u-1.fly.dev", secret = "k".repeat(43), keyFile = join(dir, "own-copy", "grok-connector-key");
  mkdirSync(join(dir, "own-copy"));
  writeFileSync(keyFile, `${secret}\n`);
  const install = () => {
    const sent = [], logs = [];
    // Done a moment ago, so the move only waits: its next look is days away.
    let journal = { v: 1, phase: "done", doneAt: Date.now(), switched: true, cloud: { origin, account: "acct-1" } };
    const main = installOneHome({
      ipcMain: { handle: () => {} }, cloudPage: () => "local", server: () => null, home: () => null, cookieFetch: async () => json({}, 401),
      reconnect: async () => false, power: { asleep: () => false }, file: () => join(dir, "cloud-send.json"), window: () => null, localOrigin: () => "http://127.0.0.1:4100",
      fetch: async (url, init) => {
        const route = new URL(url).pathname;
        sent.push({ route, body: init.body ? JSON.parse(init.body) : undefined, auth: init.headers.authorization });
        if (route === "/api/auth/pair") return json({ token: "omb_sess_1" });
        if (route === "/api/setup-import/grok/connector") return json({ link: { url: "https://mcp.test/mcp/move/abc", reach: "connected" } });
        return json({});
      },
      localRequest: async (route) => (route === "/api/move/freeze" ? json({ frozen: true, cloud: origin }) : json({}, 404)),
      account: () => ({ state: () => ({ status: "connected", account: { id: "acct-1" }, machine: { status: "ready", origin, moves: true } }), pairHome: async () => ({ origin, code: "c1" }) }),
      journalFile: () => join(dir, "one-home.json"), tempRoot: () => dir, journal: { read: () => journal, write: (value) => { journal = value; } },
      linkKeyFile: () => keyFile, keep: { read: () => ({ v: 1, on: false }), write: () => {} }, log: (line) => logs.push(line),
    });
    return { main, sent, logs };
  };
  try {
    const moved = install();
    await moved.main.kick();
    await moved.main.link();
    assert.deepEqual(moved.sent.filter((one) => one.route !== "/api/auth/pair"), [
      { route: "/api/setup-import/grok/connector", body: { adopt: secret }, auth: "Bearer omb_sess_1" },
      { route: "/api/auth/logout", body: {}, auth: "Bearer omb_sess_1" },
    ]);
    const handed = JSON.parse(readFileSync(join(dir, "mcp-link-handed.json"), "utf8"));
    assert.deepEqual({ ...handed, at: typeof handed.at }, { v: 1, origin, url: "https://mcp.test/mcp/move/abc", at: "number" });
    moved.main.close();

    rmSync(join(dir, "mcp-link-handed.json"));
    mkdirSync(join(dir, "mcp-link-handed.json"));
    const broken = install();
    await broken.main.kick();
    await broken.main.link();
    assert.match(broken.logs.join("\n"), /mcp link:/u, "the record that could not be written is logged");
    broken.main.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("bots taken as home in a profile are never offered to move to My Cloud one by one: that would read the frozen copy", async () => {
  const CLOUD = "https://omb-t-1.fly.dev";
  const folder = mkdtempSync(join(tmpdir(), "omb-move-stayed-"));
  const handlers = new Map();
  let kept = { v: 1, phase: "back", kept: true, cloud: { origin: CLOUD, account: "acct-1", machine: CLOUD } };
  const main = installOneHome({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, cloudPage: (event) => event.page ?? null, server: () => null, home: () => ({ origin: CLOUD, grant: async () => ({ origin: CLOUD, code: "x" }) }),
    cookieFetch: async () => json({}, 401), reconnect: async () => false, power: { asleep: () => false }, file: () => join(folder, "cloud-send.json"),
    window: () => null, localOrigin: () => "http://127.0.0.1:4100", fetch: async () => json({}, 404), localRequest: async () => json({ frozen: true }),
    account: () => ({ state: () => ({ status: "connected", account: { id: "acct-1", email: "person@example.test" }, machine: { status: "ready", origin: CLOUD, moves: true } }), pairHome: async () => { throw new Error("not in this test"); } }),
    journalFile: () => join(folder, "one-home.json"), tempRoot: () => folder, journal: { read: () => kept, write: (value) => { kept = value; } }, keep: { read: () => ({ v: 1, on: true }), write: () => {} },
  });
  try {
    const state = () => handlers.get("cloud-send:bot-move-state")({ page: "local" });
    assert.equal(state().available, true, "home here as any bring-home leaves it: offered as before");
    kept = { ...kept, profile: "default" };
    assert.equal(state().available, false);
    assert.equal(main.stayed(), "default");
    assert.equal(handlers.get("one-home:keep")({ page: "local" }).stayed, true);
  } finally { main.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("the keep switch, turned on while My Cloud sleeps, takes the profile that holds the moved bots from this computer's own files", async () => {
  const CLOUD = "https://omb-t-1.fly.dev";
  const folder = mkdtempSync(join(tmpdir(), "omb-keep-profile-"));
  const own = join(folder, ".openmausbot"), profile = join(`${own}-profiles`, "default");
  mkdirSync(own, { recursive: true });
  mkdirSync(profile, { recursive: true });
  const bots = JSON.stringify([{ id: "b1" }, { id: "b2" }]);
  writeFileSync(join(own, "bots.json"), bots);
  writeFileSync(join(own, "moved.json"), JSON.stringify({ v: 1, at: 1, cloud: CLOUD }));
  writeFileSync(join(profile, "bots.json"), bots);
  // The profile changed after the freeze: its bots file is newer than the marker.
  utimesSync(join(own, "moved.json"), 1, 1);
  const handlers = new Map(), asked = [];
  let kept = { v: 1, phase: "done", cloud: { origin: CLOUD, account: "acct-1", machine: CLOUD }, doneAt: 1, lent: true }, choice = null;
  const main = installOneHome({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, cloudPage: (event) => event.page ?? null, server: () => null, home: () => null,
    cookieFetch: async () => json({}, 401), reconnect: async () => false, power: { asleep: () => true }, file: () => join(folder, "cloud-send.json"), window: () => null,
    localOrigin: () => "http://127.0.0.1:4100", fetch: async (url) => { asked.push(String(url)); return json({}, 404); }, localRequest: async () => json({ frozen: true }),
    clean: { profile: () => "default", ownCopy: () => false, realCopy: (request) => request, holding: (work) => work() }, dataDir: () => own,
    account: () => ({ state: () => ({ status: "connected", account: { id: "acct-1", email: "person@example.test" }, entitlement: { plan: "pro", tier: "personal", status: "active" },
      machine: { status: "stopped", origin: CLOUD, moves: true } }), pairHome: async () => { throw new Error("My Cloud is asleep"); } }),
    journalFile: () => join(folder, "one-home.json"), tempRoot: () => folder, journal: { read: () => kept, write: (value) => { kept = value; } },
    keep: { read: () => choice, write: (value) => { choice = value; } },
  });
  try {
    handlers.get("one-home:keep-set")({ page: "local" }, true);
    await main.kick();
    assert.equal(choice?.on, true);
    assert.equal(kept.phase, "keeping");
    assert.equal(kept.profile, "default", "chosen as the switch turned on, while My Cloud sleeps");
    assert.equal(kept.cloudCopy, undefined, "nothing taken from a sleeping Cloud yet");
  } finally { main.close(); rmSync(folder, { recursive: true, force: true }); }
});
