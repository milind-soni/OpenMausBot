import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";

import { createAgentCard, type AgentCardStore } from "./chat-widgets.ts";
import { createDraftBlockRoutes, type DraftBlockRouteDeps } from "./draft-block.ts";
import type { RequestAuth } from "./request-auth.ts";
import type { RouteContext } from "./routes/table.ts";
import type { Message } from "./store.ts";

const auth = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;
const bot = { id: "b1", name: "Writer", color: "blue" as const };

function memoryStore(): AgentCardStore & { rows: Message[] } {
  const rows: Message[] = [];
  return {
    rows,
    groupByThread: () => null,
    messagesFor: () => rows,
    appendMessage: (_threadId, message) => { const row = { ...message, id: `m${rows.length + 1}`, at: 1 } as Message; rows.push(row); return row; },
    patchMessage: (_threadId, id, patch) => { const row = rows.find((one) => one.id === id); if (!row) return null; Object.assign(row, patch); return row; },
  };
}

function request(body: unknown) {
  const sent: { status?: number; body?: unknown } = {};
  const res = Object.assign(new EventEmitter(), { writableFinished: false, writableEnded: false, destroyed: false });
  const context = { req: {} as RouteContext["req"], res: res as unknown as RouteContext["res"], url: new URL("http://x/api/draft-block"), path: "/api/draft-block", method: "POST", auth,
    json: ((_res: unknown, status: number, value: unknown) => { sent.status = status; sent.body = value; }) as unknown as RouteContext["json"],
    readBody: (async () => body) as unknown as RouteContext["readBody"] } as RouteContext;
  return { context, sent };
}

describe("show_draft", () => {
  it("writes a draft block the person can edit, with its text as the message text", () => {
    const store = memoryStore();
    const authored: string[] = [];
    const made = createAgentCard({ store, bot, threadId: "t1", input: { tool: "show_draft", title: "LinkedIn post", text: "We shipped it." }, authored: (id) => authored.push(id) });
    expect(made).toEqual({ ok: true, messageId: "m1" });
    expect(authored).toEqual(["m1"]);
    expect(store.rows[0]).toMatchObject({ role: "bot", kind: "text", text: "LinkedIn post\n\nWe shipped it.", draftBlock: { botId: "b1", title: "LinkedIn post", text: "We shipped it." } });
  });

  it("refuses an empty or oversized draft and masks a secret", () => {
    const store = memoryStore();
    expect(createAgentCard({ store, bot, threadId: "t1", input: { tool: "show_draft", text: "  " } })).toMatchObject({ ok: false, status: 400 });
    expect(createAgentCard({ store, bot, threadId: "t1", input: { tool: "show_draft", text: "x".repeat(100_001) } })).toMatchObject({ ok: false, status: 400 });
    expect(createAgentCard({ store, bot, threadId: "t1", input: { tool: "show_draft", text: "hi", title: 5 } })).toMatchObject({ ok: false, status: 400 });
    const made = createAgentCard({ store, bot, threadId: "t1", input: { tool: "show_draft", text: "key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" } });
    expect(made).toMatchObject({ ok: true, masked: true });
    expect(store.rows[0]!.draftBlock!.text).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
  });
});

describe("saving a draft block", () => {
  const setup = (over: Partial<DraftBlockRouteDeps> = {}) => {
    const store = memoryStore();
    createAgentCard({ store, bot, threadId: "t1", input: { tool: "show_draft", title: "Post", text: "First go." } });
    const route = createDraftBlockRoutes({ store, sees: () => true, inRoom: () => false, mayChat: () => true, now: () => 42, ...over });
    return { store, route };
  };

  it("keeps the person's version as the block and the message text", async () => {
    const { store, route } = setup();
    const { context, sent } = request({ threadId: "t1", messageId: "m1", text: "My own words." });
    await route(context);
    expect(sent.status).toBe(200);
    expect(store.rows[0]).toMatchObject({ text: "Post\n\nMy own words.", draftBlock: { botId: "b1", title: "Post", text: "My own words.", editedAt: 42 } });
  });

  it("saves nothing for someone who can't write here, in a room, or on another message", async () => {
    for (const over of [{ sees: () => false }, { inRoom: () => true }, { mayChat: () => false }] as Array<Partial<DraftBlockRouteDeps>>) {
      const { store, route } = setup(over);
      const { context, sent } = request({ threadId: "t1", messageId: "m1", text: "Changed." });
      await route(context);
      expect(sent.status).toBe(404);
      expect(store.rows[0]!.draftBlock!.text).toBe("First go.");
    }
    const { route } = setup();
    const { context, sent } = request({ threadId: "t1", messageId: "nope", text: "Changed." });
    await route(context);
    expect(sent.status).toBe(404);
  });

  it("refuses an empty save", async () => {
    const { route } = setup();
    const { context, sent } = request({ threadId: "t1", messageId: "m1", text: " " });
    await route(context);
    expect(sent.status).toBe(400);
  });
});
