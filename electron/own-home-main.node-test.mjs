import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { handSaved, installOwnHome, openServerSession, OWNER_KNOWN_MS, OWNER_RETRY_MS, parseChoice, SAVED_HOME_OWNER_MS } from "./own-home-main.mjs";

const ID = "7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f";
const garage = { id: "g", kind: "remote", name: "Garage server", origin: "https://garage.example.test" };
const family = { id: "f", kind: "remote", name: "Family server", origin: "https://family.example.test" };

function memory(initial = null) {
  let value = initial;
  return { read: () => value, write: (next) => { value = next; } };
}

/** Servers as their own routes answer this window's sign-in: `own` by their own word, `move` when they take one. */
function servers(answers) {
  const asked = [];
  const fetch = async (url, init) => {
    const { origin, pathname } = new URL(url);
    asked.push({ origin, path: pathname, headers: init?.headers ?? {} });
    const server = answers[origin];
    if (server?.silent) return new Promise(() => {});
    if (server?.down) throw new TypeError("fetch failed");
    if (!server) return new Response("", { status: 502 });
    if (pathname === "/api/auth/session") return Response.json(server.signedIn === false ? { error: "unauthorized" } : { kind: "session", scopes: ["admin"], ...(server.own ? { own: true } : {}) }, { status: server.signedIn === false ? 401 : 200 });
    if (pathname === "/.well-known/openmausbot/environment") return Response.json({ environmentId: server.environmentId ?? ID, capabilities: server.move === false ? {} : { move: 1 } });
    return new Response("", { status: 404 });
  };
  return { fetch, asked };
}

function install({ answers, cloudJournal = null, journal = null, choice = null, now = () => 1_000, onChange = () => {}, localRequest = async () => new Response("", { status: 503 }), version }) {
  const { fetch, asked } = servers(answers);
  const changes = [];
  const own = installOwnHome({
    localRequest,
    fetch,
    environments: () => [garage, family, { id: "home", kind: "remote", name: "My Cloud", origin: "https://omb-u-1.fly.dev", home: true }],
    handoff: async () => null,
    journal: memory(journal),
    choice: memory(choice),
    sendState: memory(),
    cloudJournal: () => cloudJournal,
    onChange: place => { changes.push(1); onChange(place); },
    version,
    now,
  });
  return { own, asked, changes };
}

test("a choice is kept only whole: the server's address, identity and name", () => {
  const good = { v: 1, id: "g", origin: garage.origin, environmentId: ID, name: "Garage server", at: 1 };
  assert.equal(parseChoice(good), good);
  for (const broken of [{ ...good, origin: "https://garage.example.test/pair" }, { ...good, environmentId: "not-an-id" }, { ...good, name: " " }, { ...good, v: 2 }, null]) {
    assert.equal(parseChoice(broken), null);
  }
});

test("only a server connected by hand can be made home: never This computer, My Cloud or a team's Cloud", () => {
  assert.equal(handSaved(garage), true);
  for (const place of [{ id: "local", kind: "local", name: "This computer" }, { ...garage, home: true }, { ...garage, cloud: { id: "c" } }, { ...garage, team: { id: "t" } }]) {
    assert.equal(handSaved(place), false);
  }
});

test("a server's circle offers Make my home only once it said it is this person's alone, while that word is fresh and nothing moves", async () => {
  let at = 1_000;
  const { own, changes } = install({ answers: { [garage.origin]: { own: true }, [family.origin]: { own: false } }, now: () => at });
  assert.equal(own.offers(garage), false, "not asked yet");
  own.refresh();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(own.offers(garage), true);
  assert.equal(own.offers(family), false, "others sign in there");
  assert.ok(changes.length > 0, "the rail hears that its word changed");
  at += OWNER_KNOWN_MS;
  assert.equal(own.offers(garage), false, "an old word is asked again first");
  own.close();

  const moving = install({ answers: { [garage.origin]: { own: true } }, cloudJournal: { v: 1, phase: "copy", cloud: { origin: "https://omb-u-1.fly.dev", account: "acct" } } });
  moving.own.refresh();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(moving.own.offers(garage), false, "this computer's bots are on their way to My Cloud");
  moving.own.close();
});

test("starting asks the server once more, and keeps this computer's bots here when it isn't theirs alone, isn't signed in or is too old", async () => {
  const cases = [
    [{ own: false }, "Garage server has other people on it, so your bots stay here."],
    [{ signedIn: false }, "This app isn't signed in to Garage server."],
    [{ own: true, move: false }, "Update OpenMausBot on Garage server first"],
  ];
  for (const [answer, words] of cases) {
    const { own } = install({ answers: { [garage.origin]: answer } });
    await assert.rejects(own.start("g"), (error) => error.message.includes(words));
    assert.equal(own.chosen(), null);
    own.close();
  }
  const cloud = install({ answers: { [garage.origin]: { own: true } }, cloudJournal: { v: 1, phase: "done", cloud: { origin: "https://omb-u-1.fly.dev", account: "acct" } } });
  await assert.rejects(cloud.own.start("g"), /moving to My Cloud/u);
  cloud.own.close();
  const unknown = install({ answers: {} });
  await assert.rejects(unknown.own.start("home"), /isn't in this app/u, "My Cloud is never made home this way");
  unknown.own.close();

  const { own, asked } = install({ answers: { [garage.origin]: { own: true } } });
  assert.deepEqual(await own.start("g"), { started: true });
  assert.deepEqual({ ...own.chosen(), at: 0 }, { v: 1, id: "g", origin: garage.origin, environmentId: ID, name: "Garage server", at: 0 });
  assert.ok(asked.every((ask) => ask.origin === garage.origin && ask.headers.origin === garage.origin), "only that server, same-origin, with the window's sign-in");
  assert.equal(own.active(), true, "no move to My Cloud starts now");
  await assert.rejects(own.start("g"), /already moving/u);
  own.close();
});

test("each pass goes over the window's sign-in only to the server chosen, while it is still that person's alone, and never signs it out", async () => {
  const chosen = { v: 1, id: "g", origin: garage.origin, environmentId: ID, name: "Garage server", at: 1 };
  const session = await openServerSession(chosen, servers({ [garage.origin]: { own: true } }).fetch);
  await session.close();
  await assert.rejects(openServerSession(chosen, servers({ [garage.origin]: { own: true, environmentId: "0d9e8f7a-6b5c-4d3e-9f8a-7b6c5d4e3f2a" } }).fetch), (error) => error.code === "other_server");
  await assert.rejects(openServerSession(chosen, servers({ [garage.origin]: { own: false } }).fetch), (error) => error.code === "not_own" && /other people on it now/u.test(error.message));
  await assert.rejects(openServerSession(chosen, servers({ [garage.origin]: { signedIn: false } }).fetch), (error) => error.code === "signed_out" && error.status === 401);
  const { fetch, asked } = servers({ [garage.origin]: { own: true } });
  await (await openServerSession(chosen, fetch)).close();
  assert.ok(!asked.some((ask) => ask.path === "/api/auth/logout"), "the window's own sign-in stays");
});

test("the chosen home's own word is read again within a minute, so gaining other people stops automatic lending", async () => {
  let at = 1_000, listener = () => {};
  const choice = { v: 1, id: "g", origin: garage.origin, environmentId: ID, name: "Garage server", at: 1 };
  const answers = { [garage.origin]: { own: true } };
  let first; const heardFirst = new Promise(resolve => { first = resolve; });
  const { own, asked } = install({ answers, choice, now: () => at, onChange: place => listener(place) });
  const asks = () => asked.filter((ask) => ask.origin === garage.origin).length;
  listener = place => { if (place?.id === garage.id) first(); };
  own.refresh();
  await heardFirst;
  assert.equal(asks(), 2, "its session and its environment");
  assert.equal(own.owns(garage), true);

  answers[garage.origin] = { own: false };
  let second; const heardAgain = new Promise(resolve => { second = resolve; });
  listener = place => { if (place?.id === garage.id) second(); };
  at += SAVED_HOME_OWNER_MS;
  own.refresh();
  await heardAgain;
  assert.equal(asks(), 4, "asked again within a minute, not after the ten-minute cache");
  assert.equal(own.owns(garage), false, "automatic lending stops when other people sign in there");
  own.close();
});

test("a saved home that stops being single-owner keeps its choice, its finished move and its frozen copy", async () => {
  const choice = { v: 1, id: "g", origin: garage.origin, environmentId: ID, name: "Garage server", at: 1 };
  const cloud = { origin: garage.origin, account: `own:${ID}`, machine: garage.origin, name: "Garage server" };
  const journal = { v: 1, phase: "done", cloud, doneAt: 1_000, version: "0.1.151", lent: true, told: true };
  let heard;
  const changed = new Promise(resolve => { heard = place => { if (place?.id === garage.id) resolve(); }; });
  const local = [];
  const { own } = install({ answers: { [garage.origin]: { own: false } }, choice, journal, onChange: heard, version: "0.1.200",
    localRequest: async route => { local.push(route); return new Response("", { status: 503 }); } });
  own.refresh();
  await changed;
  await own.kick();
  assert.equal(own.owns(garage), false, "other people sign in there now");
  assert.deepEqual(own.chosen(), choice, "the person's home choice is kept");
  assert.equal(own.journal().phase, "done", "the finished move is kept");
  assert.deepEqual(own.home(), { id: "g", origin: garage.origin, environmentId: ID, name: "Garage server" });
  assert.equal(own.origin(), garage.origin);
  assert.deepEqual(local.filter(route => route.includes("/api/move/freeze")), [], "nothing unfreezes or rewrites this computer's copy");
  own.close();
});

test("a different server at the saved home's address is not still that home's owner", async () => {
  const choice = { v: 1, id: "g", origin: garage.origin, environmentId: ID, name: "Garage server", at: 1 };
  const other = "0d9e8f7a-6b5c-4d3e-9f8a-7b6c5d4e3f2a";
  let heard;
  const changed = new Promise(resolve => { heard = place => { if (place?.id === garage.id) resolve(); }; });
  const { own } = install({ answers: { [garage.origin]: { own: true, environmentId: other } }, choice, onChange: heard });
  own.refresh();
  await changed;
  assert.equal(own.owns(garage), false, "the chosen environment is what makes it home, never just the address");
  own.close();
});

test("while the move goes, this computer's screen names the server; once home is there, This computer is no place of its own", () => {
  const choice = { v: 1, id: "g", origin: garage.origin, environmentId: ID, name: "Garage server", at: 1 };
  const cloud = { origin: garage.origin, account: `own:${ID}`, machine: garage.origin, name: "Garage server" };
  const moving = install({ answers: {}, choice, journal: { v: 1, phase: "final", cloud } });
  assert.deepEqual(moving.own.underWay(), { phase: "final", name: "Garage server" });
  assert.equal(moving.own.origin(), null);
  assert.equal(moving.own.home(), null, "nothing is lent before the switch");
  moving.own.close();
  const done = install({ answers: {}, choice, journal: { v: 1, phase: "done", cloud, doneAt: 1 } });
  assert.equal(done.own.underWay(), null);
  assert.equal(done.own.origin(), garage.origin);
  assert.deepEqual(done.own.home(), { id: "g", origin: garage.origin, environmentId: ID, name: "Garage server" });
  assert.equal(done.own.offers(garage), false);
  done.own.close();
});

test("a server that does not say who owns it is asked once at a time, and again only after OWNER_RETRY_MS", async () => {
  let at = 1_000;
  const { own, asked } = install({ answers: { [garage.origin]: { down: true }, [family.origin]: { silent: true } }, now: () => at });
  const to = (origin) => asked.filter((ask) => ask.origin === origin).length;
  own.refresh(); own.refresh(); own.refresh();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(to(garage.origin), 2, "its session and its environment, once");
  assert.equal(to(family.origin), 2, "a server still being asked is not asked again");
  own.refresh();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(to(garage.origin), 2, "a server that did not say is left alone for a while");
  assert.equal(own.offers(garage), false);
  at += OWNER_RETRY_MS;
  own.refresh();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(to(garage.origin), 4, "then asked again");
  assert.equal(to(family.origin), 2, "while its first ask still waits");
  own.close();
});

test("after an own-home move is done, an app update does not send the old workspace files, and the copy is never deleted", async () => {
  const sha = (text) => createHash("sha256").update(text).digest("hex");
  const file = (path, text) => ({ path, size: Buffer.byteLength(text), sha256: sha(text) });
  const oldFiles = [file("workspaces/ember/.git/refs/heads/main", "old-ref"), file("workspaces/ember/notes.md", "mine")];
  const serverFiles = [file("workspaces/ember/.git/refs/heads/main", "new-ref"), file("workspaces/ember/notes.md", "theirs")];
  const bytes = { "workspaces/ember/.git/refs/heads/main": "old-ref", "workspaces/ember/notes.md": "mine" };
  const botItem = { key: "bot:ember", kind: "bot", label: "Ember", id: "ember", parts: { soul: "s" } };
  const summary = { v: 1, appVersion: "0.1.151", items: [botItem], chats: 1 };
  const choice = { v: 1, id: "g", origin: garage.origin, environmentId: ID, name: "Garage server", at: 1 };
  const cloud = { origin: garage.origin, account: `own:${ID}`, machine: garage.origin, name: "Garage server" };
  const journal = memory({ v: 1, phase: "done", cloud, doneAt: 1_000, version: "0.1.151", lent: true, told: true });
  const asked = [];
  const lines = [];
  const localRequest = async (route) => {
    const path = route.split("?")[0];
    const query = route.includes("?") ? route.slice(route.indexOf("?") + 1) : "";
    asked.push(`local ${route}`);
    if (path === "/api/cloud-send/files" && query.startsWith("path=")) {
      const body = bytes[new URLSearchParams(query).get("path")];
      return body ? new Response(Buffer.from(body)) : Response.json({}, { status: 404 });
    }
    if (path === "/api/cloud-send/files") return Response.json({ v: 1, files: oldFiles });
    if (path === "/api/cloud-send") return Response.json(summary);
    if (path === "/api/cloud-connections") return Response.json({ computer: { environmentId: "env-mac", label: "MacBook" }, connections: [], engines: [], commands: [] });
    if (path === "/api/bots") return Response.json({ bots: [{ id: "ember", name: "Ember", threadId: "t-ember" }] });
    if (path === "/api/cloud-send/memory") return Response.json(query.startsWith("bot=") ? { v: 1, files: [], journal: [] } : { v: 1, about: { learned: [], removed: [] }, teams: [] });
    if (path.endsWith("/skills")) return Response.json({ skills: [] });
    if (path.endsWith("/memory")) return Response.json({ topics: [] });
    if (path === "/api/cloud-send/chats") return Response.json({ v: 1, dataDir: "/desk/.openmausbot", conversations: [], attachments: [] });
    return Response.json({ v: 1 });
  };
  const fetch = async (url, init) => {
    const { pathname, search } = new URL(url);
    const method = init?.method ?? "GET";
    asked.push(`${method} ${pathname}${search}`);
    if (pathname === "/api/auth/session") return Response.json({ kind: "session", scopes: ["admin"], own: true });
    if (pathname === "/.well-known/openmausbot/environment") return Response.json({ environmentId: ID, capabilities: { move: 1 } });
    if (pathname === "/api/cloud-connections") return Response.json({ computer: { environmentId: "env-srv", label: "Garage" }, connections: [], engines: [], commands: [] });
    if (pathname === "/api/cloud-send/files" && method === "POST") return Response.json({ stored: true }, { status: 201 });
    if (pathname === "/api/cloud-send/files") return Response.json({ v: 1, files: serverFiles, space: { freeBytes: 1e12, volumeBytes: 1e12 } });
    if (pathname === "/api/cloud-send") return Response.json(summary);
    if (pathname === "/api/cloud-send/memory") return Response.json({ v: 1, files: 0, journal: 0, about: 0, teams: 0 });
    if (pathname === "/api/cloud-send/chats") return Response.json({ v: 1, conversations: [] });
    return Response.json({ v: 1 });
  };
  const open = (version) => installOwnHome({
    localRequest, fetch, environments: () => [garage], handoff: async () => ({}), journal, choice: memory(choice), sendState: memory(), cloudJournal: () => null,
    version, log: (line) => lines.push(line), now: () => 5_000_000,
  });
  const files = () => asked.filter((line) => line.includes("/api/cloud-send/files"));
  const first = open("0.1.152");
  await first.kick();
  assert.equal(first.journal().version, "0.1.152", lines.join("\n"));
  assert.equal(first.journal().phase, "done");
  assert.equal(first.journal().forgot, undefined, "a server of the person's own is never paid, so this copy is not deleted");
  assert.deepEqual(files(), [], "the version change does not list or send the old workspace, including .git");
  first.close();

  const second = open("0.1.153");
  await second.kick();
  assert.equal(second.journal().version, "0.1.153", lines.join("\n"));
  assert.deepEqual(files(), []);
  second.close();
});

test("once home is on a server that was then removed from the list, this computer's own copy opens again and the choice is let go", async () => {
  const choice = memory({ v: 1, id: "g", origin: garage.origin, environmentId: ID, name: "Garage server", at: 1 });
  const cloud = { origin: garage.origin, account: `own:${ID}`, machine: garage.origin, name: "Garage server" };
  const journal = memory({ v: 1, phase: "done", cloud, doneAt: 1_000, version: "0.1.151", lent: true, told: true });
  let frozen = true, saved = [garage];
  const asked = [], lines = [];
  const localRequest = async (route, init) => {
    asked.push(`${init?.method ?? "GET"} ${route}`);
    if (route === "/api/move/freeze" && init?.method === "DELETE") { frozen = false; return Response.json({ frozen: false }); }
    if (route === "/api/move/freeze") return Response.json({ frozen });
    return Response.json({ v: 1 });
  };
  const fetch = async (url) => { asked.push(`server ${new URL(url).pathname}`); return Response.json({ error: "forbidden" }, { status: 403 }); };
  const own = installOwnHome({
    localRequest, fetch, environments: () => saved, handoff: async () => ({}), journal, choice, sendState: memory(), cloudJournal: () => null,
    version: "0.1.151", log: (line) => lines.push(line), now: () => 5_000_000,
  });
  await own.kick();
  assert.equal(frozen, true, "a server still on the list keeps home, whether or not it answers");
  assert.equal(own.origin(), garage.origin);
  saved = [];
  await own.kick();
  assert.equal(frozen, false, lines.join("\n"));
  assert.equal(own.journal().phase, "back");
  assert.equal(own.origin(), null);
  assert.equal(own.chosen(), null, "nothing still points at the removed server");
  assert.deepEqual(asked.filter((line) => line.startsWith("server ")), [], "nothing is asked of a server this app signed out of");
  own.close();
});
