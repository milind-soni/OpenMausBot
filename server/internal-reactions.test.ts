import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { createInternalReactionRoutes } from "./internal-reactions.ts";
import { createReactions } from "./reactions.ts";
import { Store } from "./store.ts";

beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

function fixture() {
  const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  const scout = store.createBot({ name: "Scout" });
  const otter = store.createBot({ name: "Otter" });
  const room = store.createGroup("Launch", [scout.id, otter.id]);
  const text = store.appendMessage(room.threadId, { role: "bot", kind: "text", text: "The draft is ready.", from: { botId: otter.id, name: otter.name, color: otter.color } });
  const { note } = createReactions({ store, noted: vi.fn(), reply: vi.fn(), answerCard: vi.fn(), withdraw: vi.fn() });
  const requireActive = vi.fn();
  const handler = createInternalReactionRoutes({
    group: (threadId) => store.groupByThread(threadId),
    eligible: (bot, group) => group.memberIds.includes(bot.id) ? { ok: true } : { ok: false, status: 403, error: "not a room member" },
    note,
  });
  const call = async (body: unknown, bot = scout, threadId = room.threadId) => await handler({
    method: "POST", path: "/api/internal/reactions", req: {}, res: {}, readBody: async () => body,
    json: (_res: unknown, status: number, payload: { message?: typeof text; changed?: boolean; error?: string }) => ({ status, body: payload }), bot, threadId, requireActive,
  } as never) as unknown as { status: number; body: { message?: typeof text; changed?: boolean; error?: string } };
  return { store, scout, otter, room, text, requireActive, call };
}

describe("the internal bot reaction route", () => {
  it("uses the authenticated bot identity, preserves other reactions, and removes only its own", async () => {
    const { store, scout, room, text, requireActive, call } = fixture();
    store.setReaction(room.threadId, text.id, "user", { emoji: "👀", at: 1 });
    const added = await call({ messageId: text.id, emoji: "❤️", on: true, by: "user", name: "spoofed" });
    expect(added.status).toBe(200);
    expect(added.body.message?.reactions).toEqual([
      { emoji: "👀", by: "user", at: 1 },
      { emoji: "❤️", by: scout.id, name: scout.name, at: expect.any(Number) },
    ]);
    expect(requireActive).toHaveBeenCalledOnce();
    const again = await call({ messageId: text.id, emoji: "❤️", on: true });
    expect(again.body).toMatchObject({ changed: false, message: added.body.message });
    const different = await call({ messageId: text.id, emoji: "🎉", on: false });
    expect(different.body).toMatchObject({ changed: false, message: added.body.message });
    const removed = await call({ messageId: text.id, emoji: "❤️", on: false });
    expect(removed.body).toMatchObject({ changed: true });
    expect(removed.body.message?.reactions).toEqual([{ emoji: "👀", by: "user", at: 1 }]);
    const removedAgain = await call({ messageId: text.id, emoji: "❤️", on: false });
    expect(removedAgain.body).toMatchObject({ changed: false, message: removed.body.message });
  });

  it("rejects a non-member before touching the turn or message", async () => {
    const { store, room, text, requireActive, call } = fixture();
    const outsider = store.createBot({ name: "Outside" });
    const result = await call({ messageId: text.id, emoji: "👍", on: true }, outsider, room.threadId);
    expect(result).toMatchObject({ status: 403, body: { error: "not a room member" } });
    expect(requireActive).not.toHaveBeenCalled();
    expect(store.messagesFor(room.threadId).find((message) => message.id === text.id)?.reactions).toBeUndefined();
  });

  it("rejects unsupported input and card answers", async () => {
    const { store, scout, room, text, call } = fixture();
    expect(await call({ messageId: text.id, emoji: "❤️" })).toMatchObject({ status: 400 });
    expect(await call({ messageId: text.id, emoji: "not-an-emoji", on: true })).toMatchObject({ status: 400 });
    const card = store.appendMessage(room.threadId, { role: "bot", kind: "options", card: { title: "Approve?", subtitle: "Run the command", options: ["Allow", "Deny"], requestId: "r1" }, from: { botId: scout.id, name: scout.name, color: scout.color } });
    const signIn = store.appendMessage(room.threadId, { role: "bot", kind: "signin", signIn: { url: "https://example.com", site: "example.com", place: "browser" }, from: { botId: scout.id, name: scout.name, color: scout.color } });
    const connector = store.appendMessage(room.threadId, { role: "bot", kind: "connector", connector: { slug: "gmail", label: "Gmail", description: "", status: "required", resumeKey: "resume-1" }, from: { botId: scout.id, name: scout.name, color: scout.color } });
    for (const target of [card, signIn, connector]) {
      expect(await call({ messageId: target.id, emoji: "👍", on: true })).toMatchObject({ status: 409 });
      expect(store.messagesFor(room.threadId).find((message) => message.id === target.id)?.reactions).toBeUndefined();
    }
  });

  it("cannot leave the current room thread or react from a direct conversation", async () => {
    const { store, scout, text, call } = fixture();
    const elsewhere = store.appendMessage(scout.threadId, { role: "bot", kind: "text", text: "Private reply." });
    expect(await call({ messageId: elsewhere.id, emoji: "❤️", on: true })).toMatchObject({ status: 404 });
    expect(elsewhere.reactions).toBeUndefined();
    expect(await call({ messageId: text.id, emoji: "❤️", on: true }, scout, scout.threadId)).toMatchObject({ status: 400 });
    expect(text.reactions).toBeUndefined();
  });
});
