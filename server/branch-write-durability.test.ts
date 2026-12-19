import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { closeMessageDb, readThread } from "./message-db.ts";
import { Store } from "./store.ts";

const selection = () => ({ instanceId: "fake", model: "fake" });

describe("conversation branch write durability", () => {
  it.each(["message", "leaf"] as const)("keeps the durable branch when the branch %s write is refused", (failure) => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Durability" });
    const original = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "First request" });
    const answer = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "First answer" });
    const before = structuredClone(store.messagesFor(bot.threadId));
    const activity = structuredClone(store.taskByThread(bot.id, bot.threadId));
    const events: unknown[] = [];
    const stop = store.onChange((event) => events.push(event));
    const db = new DatabaseSync(join(DATA_DIR, "messages.db"));
    db.exec(failure === "message"
      ? "CREATE TRIGGER reject_branch BEFORE INSERT ON messages WHEN NEW.text = 'Rejected edit' BEGIN SELECT RAISE(ABORT, 'write refused'); END"
      : "CREATE TRIGGER reject_branch BEFORE UPDATE ON thread_state BEGIN SELECT RAISE(ABORT, 'write refused'); END");
    try {
      expect(() => store.branchMessage(bot.threadId, original.id, "Rejected edit", "edit-receipt")).toThrow("write refused");
      expect(readThread(bot.threadId, "").messages).toEqual(before);
      expect(store.messagesFor(bot.threadId)).toEqual(before);
      expect(store.activeLeaf(bot.threadId)).toBe(answer.id);
      expect(store.taskByThread(bot.id, bot.threadId)).toEqual(activity);
      expect(events).toEqual([]);
    } finally {
      db.exec("DROP TRIGGER reject_branch");
      db.close();
      stop();
    }
    const next = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Follow-up" });
    expect(next.parentId).toBe(answer.id);
    const path = store.activePath(bot.threadId);
    closeMessageDb();
    const restarted = new Store(selection);
    expect(restarted.messagesFor(bot.threadId)).toEqual([...before, next]);
    expect(restarted.activePath(bot.threadId)).toEqual(path);
  });

  it("keeps the selected branch when its leaf update fails", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Leaf durability" });
    const original = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "First request" });
    const answer = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "First answer" });
    const fork = store.branchMessage(bot.threadId, original.id, "Edited request");
    if (!fork) throw new Error("Branch was not created");
    const before = structuredClone(store.activePath(bot.threadId));
    const events: unknown[] = [];
    const stop = store.onChange((event) => events.push(event));
    const db = new DatabaseSync(join(DATA_DIR, "messages.db"));
    db.exec("CREATE TRIGGER reject_leaf BEFORE UPDATE ON thread_state BEGIN SELECT RAISE(ABORT, 'leaf refused'); END");
    try {
      expect(() => store.setActiveLeaf(bot.threadId, original.id)).toThrow("leaf refused");
      expect(store.activeLeaf(bot.threadId)).toBe(fork.id);
      expect(store.activePath(bot.threadId)).toEqual(before);
      expect(events).toEqual([]);
    } finally {
      db.exec("DROP TRIGGER reject_leaf");
      db.close();
      stop();
    }
    const next = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "Edited answer" });
    expect(next.parentId).toBe(fork.id);
    closeMessageDb();
    const restarted = new Store(selection);
    expect(restarted.activePath(bot.threadId)).toEqual([...before, next]);
    expect(restarted.setActiveLeaf(bot.threadId, original.id)).toBe(answer.id);
  });
});
