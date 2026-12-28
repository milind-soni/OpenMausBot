import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { json, readBody } from "../harness/http.ts";
import { messagePages, pageSize } from "../host/message-pages.ts";
import { closeMessageDb } from "../message-db.ts";
import type { RequestAuth } from "../request-auth.ts";
import { Store, type BotRecord, type GroupRecord } from "../store.ts";
import { dispatchRoutes } from "./table.ts";
import { createThreadRoutes, type ThreadRouteDeps } from "./threads.ts";

type WireRow = { id: string; text?: string };
type Listed = { id: string; threadId: string; messages: WireRow[]; hasMore: boolean; activeLeafId: string | null };
type Body = { bots: Listed[]; groups: Listed[]; error?: string };
const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const servers: Server[] = [];

beforeEach(() => {
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

async function serve(store: Store, overrides: Partial<ThreadRouteDeps> = {}): Promise<string> {
  const deps = {
    store, viewerFor: () => ({}),
    visibleTo: () => ({ everything: true, bot: () => true, group: () => true, thread: () => true, sections: () => [] }),
    workspaceAccess: () => null, desktopMutationToken: () => undefined, companionMutationToken: () => undefined, cliOwnerToken: () => undefined,
    groupUsageReader: { refresh: () => {} },
    pageSize, defaultPage: 50, ...messagePages(store),
    wireBot: (bot: BotRecord) => ({ id: bot.id, threadId: bot.threadId, name: bot.name }),
    publicBotQueuedMessages: () => ({}),
    publicGroupState: (room: GroupRecord) => ({ id: room.id, threadId: room.threadId, name: room.name, lastReadMessageId: room.lastReadMessageId }),
    botComputerControlSnapshot: () => ({ held: false, helpReason: null }),
    ...overrides,
  } as unknown as ThreadRouteDeps;
  const routes = [createThreadRoutes(deps)];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const auth = { kind: "loopback", scopes: ["admin"], desktopViewer: true } as RequestAuth;
    const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
    if (!handled) json(res, 404, { from: "inline routes" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function fleet(bots: number, rows: number) {
  const store = new Store(() => sonnet);
  const made = Array.from({ length: bots }, (_, index) => store.createBot({ name: `Bot ${index}` }, { seedMessages: false }));
  for (const bot of made) {
    for (let index = 0; index < rows; index++) {
      store.appendMessage(bot.threadId, index % 10 === 0 ? { role: "user", kind: "text", text: `ask ${index}` } : { role: "bot", kind: "text", text: `reply ${index}` });
    }
  }
  return { store, made };
}

describe("GET /api/bots with a tail for the conversations not open", () => {
  it("sends one page of the open bots and a tail of the rest, with nothing else changed", async () => {
    const { store, made } = fleet(4, 260);
    const base = await serve(store);
    const get = async (query: string) => (await (await fetch(`${base}/api/bots?${query}`)).json()) as Body;
    const whole = await get("messages=200");
    const tailed = await get(`messages=200&tail=20&open=${made[1]!.id},${made[3]!.id}`);

    const byId = (body: Body) => new Map(body.bots.map((bot) => [bot.id, bot]));
    const [wholeBots, tailedBots] = [byId(whole), byId(tailed)];
    for (const bot of made) {
      const full = wholeBots.get(bot.id)!, sent = tailedBots.get(bot.id)!;
      const { messages: _a, ...fullRest } = full, { messages: _b, ...sentRest } = sent;
      expect(sentRest).toEqual(fullRest);
      expect(full.messages).toHaveLength(200);
      if (bot === made[1] || bot === made[3]) expect(sent.messages).toEqual(full.messages);
      else {
        expect(sent.messages).toEqual(full.messages.slice(-sent.messages.length));
        expect(sent.messages.map((row) => row.text)).toContain("ask 250");
        expect(sent.messages).toHaveLength(20);
        expect(sent.hasMore).toBe(true);
      }
    }
    expect(Object.keys(tailed).sort()).toEqual(Object.keys(whole).sort());
    expect(JSON.stringify(tailed).length).toBeLessThan(JSON.stringify(whole).length * 0.6);
  });

  it("answers a client that sends no tail exactly as before", async () => {
    const { store } = fleet(3, 120);
    const base = await serve(store);
    const get = async (query: string) => (await (await fetch(`${base}/api/bots?${query}`)).json()) as Body;
    for (const query of ["messages=200", "messages=50", ""]) {
      const answer = await get(query);
      for (const bot of answer.bots) expect(bot.messages).toHaveLength(query === "messages=50" ? 50 : 120);
    }
    expect(await get("messages=200&tail=500")).toEqual(await get("messages=200"));
    expect(await get("tail=20")).toEqual(await get(""));
  });

  it("refuses a tail that is not a whole number", async () => {
    const base = await serve(fleet(1, 3).store);
    const answer = await fetch(`${base}/api/bots?messages=200&tail=-1`);
    expect(answer.status).toBe(400);
  });
});

describe("GET /api/bots with a tail for the rooms not open", () => {
  const ROWS = 260;
  /** Rooms where the person writes every tenth row, or only once, at `ask`. */
  function rooms(count: number, ask?: number) {
    const { store, made } = fleet(2, 3);
    const groups = Array.from({ length: count }, (_, index) => store.createGroup(`Room ${index}`, made.map((bot) => bot.id)));
    const rows = groups.map((group) => Array.from({ length: ROWS }, (_, index) => store.appendMessage(group.threadId,
      (ask === undefined ? index % 10 === 0 : index === ask) ? { role: "user", kind: "text", text: `ask ${index}` }
        : { role: "bot", kind: "text", text: `reply ${index}`, from: { botId: made[index % 2]!.id, name: "Bot", color: "green" } }).id));
    return { store, groups, rows };
  }
  const reader = (base: string) => async (query: string) => (await (await fetch(`${base}/api/bots?${query}`)).json()) as Body;

  it("sends a tail of each room, a whole page of the open one, and the rest one page at a time with no gap", async () => {
    const { store, groups, rows } = rooms(3);
    const base = await serve(store);
    const get = reader(base);
    const whole = await get("messages=200&tail=20");
    const tailed = await get(`messages=200&tail=20&rooms=tail&open=${groups[1]!.id}`);
    expect(tailed.bots).toEqual(whole.bots);
    expect(new Map(tailed.groups.map((room) => [room.id, room.messages.length]))).toEqual(new Map([[groups[0]!.id, 20], [groups[1]!.id, 200], [groups[2]!.id, 20]]));
    for (const [index, room] of tailed.groups.entries()) {
      const { messages, ...rest } = room, { messages: full, ...wholeRest } = whole.groups[index]!;
      expect(rest).toEqual(wholeRest);
      expect(messages).toEqual(full.slice(-messages.length));
      expect(room.hasMore).toBe(true);
    }
    const held = tailed.groups.find((room) => room.id === groups[0]!.id)!;
    const older = await (await fetch(`${base}/api/threads/${held.threadId}/messages?limit=200&before=${held.messages[0]!.id}`)).json() as Listed;
    expect([...older.messages, ...held.messages].map((row) => row.id)).toEqual(rows[0]!.slice(-220));
  });

  it("sends whole rooms to a client that asks for a tail without naming rooms", async () => {
    const { store } = rooms(2);
    const get = reader(await serve(store));
    expect((await get("messages=200&tail=20")).groups).toEqual((await get("messages=200")).groups);
    expect((await get("messages=200&rooms=tail")).groups).toEqual((await get("messages=200")).groups);
    expect((await get("rooms=tail")).groups.map((room) => room.messages.length)).toEqual([ROWS, ROWS]);
  });

  it("reaches back to the person's last line, and to where this reader left off", async () => {
    const { store, rows } = rooms(1, 90);
    const query = "messages=200&tail=20&rooms=tail";
    const shared = await reader(await serve(store))(query);
    expect(shared.groups[0]!.messages[0]!.id).toBe(rows[0]![90]);

    const cursor = rows[0]![150]!;
    const own = await serve(store, { groupFor: (_auth, group) => ({ ...group, lastReadMessageId: cursor }) });
    const mine = await reader(own)(query);
    expect(mine.groups[0]!.messages.map((row) => row.id)).toContain(cursor);
  });

  it("answers the app's whole question: short rooms, and bots without their finished runs", async () => {
    const { store, groups } = rooms(2);
    const wireBot = (bot: BotRecord) => ({ id: bot.id, threadId: bot.threadId, name: bot.name, tasks: [
      { threadId: bot.threadId, title: "Main" }, { threadId: `${bot.id}-run`, title: "Run", routineRunId: "run-1", activity: "idle" },
    ] });
    const get = reader(await serve(store, { wireBot: wireBot as unknown as ThreadRouteDeps["wireBot"] }));
    const app = await get(`messages=200&tail=20&runs=active&rooms=tail&open=${groups[1]!.id}`);
    expect(app.groups.map((room) => room.messages.length).sort()).toEqual([20, 200]);
    for (const bot of app.bots) expect(bot).toMatchObject({ tasks: [{ title: "Main" }], threadCounts: { runs: 1 } });
    expect(app.groups).toEqual((await get(`messages=200&tail=20&rooms=tail&open=${groups[1]!.id}`)).groups);
    expect(app.bots).toEqual((await get("messages=200&tail=20&runs=active")).bots);
  });
});

it("confirms only an unchanged workspace and gives the current live cursor, falling back to a full reply on edits", async () => {
  const { store, made } = fleet(2, 25);
  let seq = 1;
  const base = await serve(store, { streamCursor: () => "run:" + seq });
  const get = (tag?: string) => fetch(base + "/api/bots?messages=200&tail=20&runs=active&rooms=tail", {
    headers: tag ? { "x-omb-warm": tag } : {},
  });
  const plain = await get();
  expect(plain.headers.has("x-omb-warm")).toBe(false);
  const first = await get("v1");
  const data = await first.text();
  expect(data).toBe(await plain.text());
  const key = first.headers.get("x-omb-warm")!;
  expect(key).toMatch(/^[a-f0-9]{64}$/);
  const validator = createHash("sha256").update(key).digest("hex");
  seq++;
  const same = await get(validator);
  expect(same.status).toBe(204);
  expect(same.headers.get("cache-control")).toContain("no-store");
  expect(same.headers.get("x-omb-cursor")).toBe("run:2");
  expect(same.headers.get("x-omb-digest")).toBe(createHash("sha256").update(data.slice(data.indexOf(",") + 1)).digest("hex"));
  expect(await same.text()).toBe("");
  made[0]!.name = "Edited while away";
  const changed = await get(validator);
  expect(changed.status).toBe(200);
  expect(changed.headers.get("x-omb-warm")).not.toBe(key);
  expect(await changed.text()).toContain("Edited while away");
});
