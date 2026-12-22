import { SendSequencer } from "../send-idempotency.ts";
import { createAgentCard } from "../chat-widgets.ts";
import { queuedChannelMessage } from "../channel-queue.ts";

import { mkdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { Store } from "../store.ts";
import { createChannelRoutes, type ChannelRouteDeps } from "./channels.ts";
import { dispatchRoutes } from "./table.ts";

const selection: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const servers: Server[] = [];

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))));
});

async function serve(store: Store, overrides: Partial<ChannelRouteDeps>): Promise<string> {
  const routes = [createChannelRoutes({
    store,
    cfg: {}, desktopManaged: true, sendSequencer: new SendSequencer(), usageTriggerFor: () => ({ kind: "owner" }), groupThreadIsWorking: () => false, ...overrides,
    routines: () => null,
    broadcast: () => {},
    messageSender: () => undefined,
    cloudThreadRefusal: () => null,
  } as unknown as ChannelRouteDeps)];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const auth = { kind: "loopback", desktopViewer: true, scopes: ["admin"] } as RequestAuth;
    try {
      const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
      if (!handled) json(res, 404, { error: "no such route" });
    } catch (error) {
      json(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function setup(options: Partial<ChannelRouteDeps> = {}) {
  const store = new Store(() => selection);
  const bot = store.createBot({ name: "Scout" });
  const room = store.createGroup("Launch", [bot.id]);
  const threadId = store.createGroupTask(room.id, "Plan", false)!.threadId;
  const card = createAgentCard({ store, bot, threadId, input: { tool: "show_widget", widget: {
    type: "Card", children: [{ type: "Input", name: "topic", label: "Topic", required: true }],
    confirm: { label: "Choose", action: { type: "choose" } },
  } } });
  if (!card.ok) throw new Error(card.error);
  const messageId = card.messageId;
  const delivered: string[] = [];
  const targets: unknown[] = [];
  const presses: unknown[] = [];
  const base = await serve(store, {
    resolveReplyTarget: (id, value) => store.messagesFor(id).find(m => m.id === value),
    startGroupTurn: (id, text, target, sendId, channelMode, _, opts) => {
      expect([id, opts.threadId, opts.widgetBotId, target?.id]).toEqual([room.id, threadId, bot.id, messageId]);
      delivered.push(text); targets.push(target); presses.push(opts.widgetPress);
      return store.appendMessage(threadId, { role: "user", kind: "text", text, sendId, channelMode, widgetPress: opts.widgetPress, replyToId: target?.id });
    }, ...options,
  });
  const action = { messageId, ref: "confirm", rev: 0, values: { topic: "@everyone" } };
  const post = (extra = {}) => fetch(base + "/api/groups/" + room.id + "/messages", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ threadId, sendId: "room-widget-0001", widgetAction: action, ...extra }),
  });
  return { post, room, threadId, delivered, targets, presses, action, bot, base, store };
}

describe("room widget answers", () => {
  it.each([true, false])("settles on retry without a second answer after a failed card write (queued: %s)", async queued => {
    const { store, threadId, post, delivered, action } = await setup({ groupThreadIsWorking: () => queued });
    const card = () => store.messagesFor(threadId).find(row => row.id === action.messageId)?.widget;
    const write = vi.spyOn(store, "patchMessage").mockImplementationOnce(() => { throw new Error("card write failed"); });
    expect((await post()).status).toBe(500);
    write.mockRestore();
    expect(card()?.settled).toBeUndefined();
    expect((await post()).status).toBe(202);
    expect(card()?.settled?.sendId).toBe("room-widget-0001");
    expect(delivered).toHaveLength(queued ? 0 : 1);
    expect((await post({ sendId: "room-widget-0002" })).status).toBe(409);
  });

  it("leaves the answer cancellable if reopening its card fails", async () => {
    const { store, post, room, threadId, base } = await setup({ groupThreadIsWorking: () => true });
    expect((await post()).status).toBe(202);
    const queued = () => queuedChannelMessage(room.id, threadId, "room-widget-0001");
    const url = base + "/api/groups/" + room.id + "/queue/" + queued()!.id;
    const write = vi.spyOn(store, "patchMessage").mockImplementationOnce(() => { throw new Error("card write failed"); });
    expect((await fetch(url, { method: "DELETE" })).status).toBe(500);
    write.mockRestore();
    expect(queued()).toBeTruthy();
    expect((await fetch(url, { method: "DELETE" })).status).toBe(200);
    expect((await post({ sendId: "room-widget-0002" })).status).toBe(202);
  });

  it("binds the answer to the card and counts retries once", async () => {
    const { post, room, delivered, action } = await setup();
    expect((await post({ threadId: room.threadId })).status).toBe(404);
    expect((await post({ widgetAction: { ...action, rev: 3 } })).status).toBe(409);
    expect((await post({ widgetAction: { ...action, values: {} } })).status).toBe(400);
    expect((await post()).status).toBe(202);
    expect((await post()).status).toBe(202);
    expect((await post({ sendId: "room-widget-0002" })).status).toBe(409);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("Topic: @everyone");
  });

  it("does not answer hidden threads", async () => {
    const { post, delivered } = await setup({ threadShown: () => false });
    expect((await post()).status).toBe(404);
    expect(delivered).toEqual([]);
  });

  it("keeps the author in the queue and restores the card on cancellation", async () => {
    const { post, room, threadId, bot, base } = await setup({ groupThreadIsWorking: () => true });
    expect((await post()).status).toBe(202);
    const item = queuedChannelMessage(room.id, threadId, "room-widget-0001");
    expect(item?.widgetBotId).toBe(bot.id);
    expect((await fetch(base + "/api/groups/" + room.id + "/queue/" + item!.id, { method: "DELETE" })).status).toBe(200);
    expect((await post({ sendId: "room-widget-0003" })).status).toBe(202);
  });

  it("hands the pressed control to the room turn, sent at once or queued", async () => {
    const pressed = { label: "Choose", action: { type: "choose" } };
    const now = await setup();
    expect((await now.post()).status).toBe(202);
    expect(now.targets).toEqual([expect.objectContaining({ id: expect.any(String), widgetPress: pressed })]);
    expect(now.presses).toEqual([pressed]);
    const later = await setup({ groupThreadIsWorking: () => true });
    expect((await later.post()).status).toBe(202);
    expect(queuedChannelMessage(later.room.id, later.threadId, "room-widget-0001")?.widgetPress).toEqual(pressed);
  });

  it("does not mark a typed reply to an earlier card answer as a card answer, sent at once or queued", async () => {
    const pressed = { label: "Choose", action: { type: "choose" } };
    const typed = { widgetAction: undefined, text: "@Scout thanks", sendId: "room-widget-0009" };
    const presses: unknown[] = [];
    const holds = { applyRoomHoldsFromMessage: () => {} };
    const now = await setup({ ...holds, startGroupTurn: (_id, text, target, sendId, channelMode, _, opts) => {
      presses.push(opts.widgetPress);
      return now.store.appendMessage(now.threadId, { role: "user", kind: "text", text, sendId, channelMode, replyToId: target?.id });
    } });
    const answered = now.store.appendMessage(now.threadId, { role: "user", kind: "text", text: "Topic: launch", widgetPress: pressed });
    expect((await now.post({ ...typed, replyToId: answered.id })).status).toBe(202);
    expect(presses).toEqual([undefined]);
    const later = await setup({ ...holds, groupThreadIsWorking: () => true });
    const earlier = later.store.appendMessage(later.threadId, { role: "user", kind: "text", text: "Topic: launch", widgetPress: pressed });
    expect((await later.post({ ...typed, replyToId: earlier.id })).status).toBe(202);
    expect(queuedChannelMessage(later.room.id, later.threadId, "room-widget-0009")?.widgetPress).toBeUndefined();
  });
});
