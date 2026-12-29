import { rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import { messagePages, pageSize } from "../host/message-pages.ts";
import { createPersonRooms, createRoomReads } from "../host/room-reads.ts";
import { closeMessageDb } from "../message-db.ts";
import { personKey } from "../person-key.ts";
import { Store, type BotRecord, type GroupRecord, type Message } from "../store.ts";
import { WorkspaceBackupMaintenance } from "../workspace-backup-maintenance.ts";
import { createThreadRoutes, type ThreadRouteDeps } from "./threads.ts";

type Shown = { name: string; messages: { text: string }[] };
type Page = { cursor?: number; code?: string; bots?: Shown[]; groups?: Shown[] };
type Send = (res: unknown, status: number, body: Page) => void;

const newStore = () => new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
const sessionOf = (person: string) => ({ id: `s-${person}`, email: `${person}@acme.test`, scopes: ["client"] });
const wireRoom = ({ id, name, threadId, unread }: GroupRecord) => ({ id, name, threadId, unread });
const quiet = { idle: () => true, pause: () => {}, resume: () => {}, flush: async () => {} };

/** The routes of a place where everybody sees everything, but for what `deps` says. */
const routesOf = (store: Store, deps: object) => createThreadRoutes({
  store, viewerFor: () => ({}), visibleTo: () => ({ everything: true, bot: () => true, group: () => true, thread: () => true, sections: () => [] }),
  sessions: { authenticate: (token: string) => sessionOf(token.slice("omb_sess_".length)), renew: () => false },
  workspaceAccess: () => null, desktopMutationToken: () => undefined, companionMutationToken: () => undefined, cliOwnerToken: () => undefined,
  groupUsageReader: { refresh: () => {} }, pageSize, defaultPage: 50, ...messagePages(store), lendingEnabled: () => false, loopback: { localBrowsers: false },
  wireBot: ({ id, threadId, name }: BotRecord) => ({ id, threadId, name }), publicGroupState: wireRoom, publicBotQueuedMessages: () => ({}),
  botComputerControlSnapshot: () => ({ held: false, helpReason: null }), maintenance: new WorkspaceBackupMaintenance(), ...deps,
} as unknown as ThreadRouteDeps);

const asks = (person: string, json: Send, { res = {}, query = "messages=20" }: { res?: object; query?: string } = {}) => ({
  req: { headers: { authorization: `Bearer omb_sess_${person}` } }, res, url: new URL(`http://localhost/api/bots?${query}`), path: "/api/bots", method: "GET",
  auth: { kind: "session", scopes: ["client"], session: sessionOf(person) }, json, readBody: async () => ({}),
}) as unknown as Parameters<ReturnType<typeof createThreadRoutes>>[0];

beforeEach(() => { closeMessageDb(); rmSync(DATA_DIR, { recursive: true, force: true }); });
afterEach(() => { vi.restoreAllMocks(); });

/** The first page of a person who sees every bot but Other. `meanwhile` runs while it is read ahead. */
function firstPage(meanwhile?: (world: ReturnType<typeof firstPage>["world"]) => void) {
  const store = newStore();
  for (const name of ["Scout", "Atlas", "Other"]) store.createBot({ name }, { seedMessages: false });
  const named = (name: string) => store.bots.find((bot) => bot.name === name)!;
  const world = { store, named, hidden: new Set([named("Other").id]), live: true, cursor: 1, gate: new WorkspaceBackupMaintenance(), res: { destroyed: false } };
  const wireBot = vi.fn(({ id, threadId, name }: BotRecord) => ({ id, threadId, name }));
  const marksOf = vi.fn(function* () { meanwhile?.(world); yield; });
  const sent: { status: number; body: Page }[] = [];
  const handle = routesOf(store, {
    sessions: { authenticate: () => world.live ? sessionOf("ada") : null, renew: () => false, sessionEnd: () => "team_left" }, streamCursor: () => world.cursor,
    visibleTo: () => { const hidden = new Set(world.hidden); return { everything: true, bot: (id: string) => !hidden.has(id), group: () => true, thread: () => true, sections: () => [] }; },
    wireBot, maintenance: world.gate, ...(meanwhile ? { marksOf } : {}),
  });
  const answered = handle(asks("ada", (_res, status, body) => { sent.push({ status, body }); }, { res: world.res })).finally(world.gate.request());
  return { world, sent, answered, wireBot, marksOf };
}

it("reads what a Team Cloud's page shows before it makes it, and only what the person sees", async () => {
  const { sent, answered, wireBot, marksOf, world } = firstPage(() => {});
  expect(sent).toEqual([]);
  await answered;
  expect(sent.map(({ status, body }) => [status, body.bots?.map((bot) => bot.name)])).toEqual([[200, ["Atlas", "Scout"]]]);
  expect(wireBot.mock.calls.map(([bot]) => bot.name)).toEqual(["Atlas", "Scout", "Atlas", "Scout"]);
  const [, sees] = marksOf.mock.calls[0] as unknown as [unknown, { bot(id: string): boolean }];
  expect(sees.bot(world.named("Other").id)).toBe(false);
});

it("makes the page of what holds when it is sent: new messages with their place in the stream, and the person's access", async () => {
  const { sent, answered } = firstPage((world) => {
    world.store.appendMessage(world.named("Scout").threadId, { role: "bot", kind: "text", text: "Just in" });
    world.cursor = 2;
    world.hidden.add(world.named("Atlas").id);
  });
  await answered;
  expect(sent[0]!.body).toMatchObject({ cursor: 2, bots: [{ name: "Scout", messages: [{ text: "Just in" }] }] });
  expect(sent[0]!.body.bots).toHaveLength(1);
});

it("sends nothing to a person whose session ended meanwhile, and says why it did", async () => {
  const { sent, answered } = firstPage((world) => { world.live = false; });
  await answered;
  expect(sent).toMatchObject([{ status: 401, body: { code: "team_left" } }]);
  expect(sent[0]!.body.bots).toBeUndefined();
});

it("lets a backup run while it waits, and is refused like a new request while one runs or a restore is ready", async () => {
  const ran: string[] = [];
  const pageDuring = (work: () => Promise<unknown>, restore = false) => firstPage((world) => { void world.gate.run(work, quiet, restore).then(() => ran.push("done"), (error: Error) => ran.push(error.message)); });
  const after = pageDuring(async () => {});
  await after.answered;
  expect([ran, after.sent.map(({ status }) => status)]).toEqual([["done"], [200]]);
  const during = pageDuring(() => new Promise(() => {})), restored = pageDuring(async () => {}, true);
  for (const { answered } of [during, restored]) await expect(answered).rejects.toMatchObject({ status: 503 });
  expect([ran, during.sent, restored.sent]).toEqual([["done", "done"], [], []]);
});

/** A first page that is read ahead for five seconds unless that is stopped. */
function longRead() {
  const store = newStore(), wireBot = vi.fn(), send = vi.fn(), gate = new WorkspaceBackupMaintenance();
  store.createBot({ name: "Scout" }, { seedMessages: false });
  let begin = () => {}, end = (_early: boolean) => {};
  const begun = new Promise<void>((resolve) => { begin = resolve; }), stoppedEarly = new Promise<boolean>((resolve) => { end = resolve; });
  const handle = routesOf(store, { wireBot, maintenance: gate, marksOf: function* () {
    begin();
    const last = performance.now() + 5_000;
    try { while (performance.now() < last) yield; } finally { end(performance.now() < last); }
  } });
  return { gate, begun, stoppedEarly, ask: (res: object) => handle(asks("ada", send, { res })).finally(gate.request()), made: () => [...wireBot.mock.calls, ...send.mock.calls] };
}

it("stops reading for a person who closed the app, and makes no page for them", async () => {
  const { begun, stoppedEarly, ask, made } = longRead();
  let handled: Promise<unknown> | undefined;
  const server = createServer((_req, res) => { handled = ask(res); });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const closing = new AbortController(), page = fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { signal: closing.signal });
  await begun;
  closing.abort();
  await expect(page).rejects.toThrow();
  expect(await stoppedEarly).toBe(true);
  await handled;
  expect(made()).toEqual([]);
  await new Promise((done) => server.close(done));
});

it("reads no more of messages.db once a backup runs", async () => {
  const { gate, begun, stoppedEarly, ask, made } = longRead(), page = ask({});
  await begun;
  void gate.run(() => new Promise(() => {}), quiet);
  await expect(page).rejects.toMatchObject({ status: 503 });
  expect([await stoppedEarly, made()]).toEqual([true, []]);
});

/** Two bots and a room with 300 messages each, none of them loaded, on a Team Cloud. */
function team() {
  const saved = newStore();
  const talked = (threadId: string, line: (index: number) => Partial<Message>) => {
    const lines = Array.from({ length: 300 }, (_, index) => ({ id: `${threadId}-${index}`, at: 1_000 + index, parentId: index ? `${threadId}-${index - 1}` : null, role: "bot", kind: "text", text: `Line ${index}`, ...line(index) }) as Message);
    saved.importTranscript(threadId, lines, lines.at(-1)!.id);
  };
  for (const name of ["Scout", "Atlas"]) {
    const bot = saved.createBot({ name }, { seedMessages: false });
    talked(bot.threadId, (index) => index % 50 ? {} : { role: "user", text: `Ask ${index}` });
    saved.patchTask(bot.id, bot.threadId, { unread: true });
  }
  const launch = saved.createGroup("Launch", saved.bots.map((bot) => bot.id));
  talked(launch.threadId, () => ({}));
  const store = newStore(), reads = createRoomReads(DATA_DIR);
  const rooms = createPersonRooms({ reads, store: () => store, shared: () => true, wireBot: () => null, broadcast: () => {}, newestMessageId: (threadId) => store.newestMessageId(threadId), publicGroupState: (room) => wireRoom(room) as never });
  const handle = routesOf(store, { groupFor: rooms.groupForAuth, marksOf: rooms.marksOf });
  const parse = vi.spyOn(JSON, "parse");
  return {
    store, launch, readTo: (person: string, key: string, messageId: string) => reads.read(key, personKey(sessionOf(person)), messageId),
    /** The first and the last line the person's page shows of each, and how many messages were read from messages.db for it. */
    async open(person: string) {
      let page: Page = {};
      parse.mockClear();
      await handle(asks(person, (_res, _status, body) => { page = body; }, { query: "messages=200&tail=20&rooms=tail" }));
      const read = parse.mock.calls.filter(([text]) => typeof text === "string" && text.includes('"parentId"')).length;
      return { read, lines: Object.fromEntries([...page.bots!, ...page.groups!].map(({ name, messages }) => [name, [messages[0]!.text, messages.at(-1)!.text]])) };
    },
  };
}

it("reads no message again for the page itself, for the person's next page or for somebody else's", async () => {
  const { open } = team(), lines = { Scout: ["Ask 250", "Line 299"], Atlas: ["Ask 250", "Line 299"], Launch: ["Line 280", "Line 299"] };
  // The newest 200 of each conversation, and the room's last line for what was said there.
  expect(await open("ada")).toEqual({ lines, read: 3 * 200 + 1 });
  expect(await open("ada")).toEqual({ lines, read: 0 });
  expect(await open("bob")).toEqual({ lines, read: 0 });
});

it("shows what changed since, and each person where they left off", async () => {
  const { open, store, launch, readTo } = team(), [atlas, scout] = store.bots as [BotRecord, BotRecord];
  await open("ada");
  store.appendMessage(atlas.threadId, { role: "bot", kind: "text", text: "Just in" });
  store.patchMessage(scout.threadId, `${scout.threadId}-299`, { text: "Edited" });
  readTo("bob", launch.id, `${launch.threadId}-150`);
  expect((await open("ada")).lines).toEqual({ Atlas: ["Ask 250", "Just in"], Scout: ["Ask 250", "Edited"], Launch: ["Line 280", "Line 299"] });
  expect((await open("bob")).lines.Launch).toEqual(["Line 150", "Line 299"]);
  expect(await open("ada")).toMatchObject({ lines: { Launch: ["Line 280", "Line 299"] }, read: 0 });
  store.deleteBot(atlas.id);
  expect(Object.keys((await open("ada")).lines)).toEqual(["Scout", "Launch"]);
});

it("answers without a pause anywhere but on a Team Cloud", async () => {
  let paused = false;
  setImmediate(() => { paused = true; });
  const { sent, answered } = firstPage();
  await answered;
  expect(sent.map(({ status }) => status)).toEqual([200]);
  expect(paused).toBe(false);
});
