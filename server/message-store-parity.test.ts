import { mkdirSync, rmSync } from "node:fs";
import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import {
  closeMessageDb,
  insertMessage,
  updateMessage as sqliteUpdateMessage,
  readThread as sqliteReadThread,
  readThreadTail as sqliteReadThreadTail,
  deleteThreads as sqliteDeleteThreads,
  insertNotificationLog as sqliteInsertNotificationLog,
  recentNotificationLog as sqliteRecentNotificationLog,
  markNotificationLogRead as sqliteMarkNotificationLogRead,
  clearNotificationLog as sqliteClearNotificationLog,
  forgetNotificationReader as sqliteForgetNotificationReader,
  threadRowNumbers as sqliteThreadRowNumbers,
} from "./message-db.ts";

import { createPgMem } from "./runtime/testing/pg-mem-helper.ts";
import { openControlPlaneDb } from "./control-plane-db.ts";
import {
  upsertMessage,
  updateMessage as pgUpdateMessage,
  readThread as pgReadThread,
  readThreadTail as pgReadThreadTail,
  deleteThreads as pgDeleteThreads,
  insertNotificationLog as pgInsertNotificationLog,
  recentNotificationLog as pgRecentNotificationLog,
  markNotificationLogRead as pgMarkNotificationLogRead,
  clearNotificationLog as pgClearNotificationLog,
  forgetNotificationReader as pgForgetNotificationReader,
  threadRowNumbers as pgThreadRowNumbers,
} from "./message-store-pg.ts";

import type { Message } from "./store.ts";
import type { NotificationLogEntry } from "../shared/notification.ts";

const msg = (id: string, text: string, extra: Partial<Message> = {}): Message => ({
  id,
  role: "user",
  kind: "text",
  text,
  at: Date.now(),
  ...extra,
});

const notificationEntry = (overrides: Partial<NotificationLogEntry> = {}): NotificationLogEntry => ({
  id: "n1",
  at: 1000,
  kind: "mention",
  botId: "b1",
  botName: "Bot",
  threadId: "t1",
  title: "Title",
  body: "Body",
  read: false,
  ...overrides,
});

const legacy = (threadId: string) => `${DATA_DIR}/messages-${threadId}.json`;

describe("message-store parity", () => {
  let pgDb: Awaited<ReturnType<typeof openControlPlaneDb>>;

  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
  });

  beforeAll(async () => {
    const client = createPgMem();
    pgDb = await openControlPlaneDb(
      { host: "localhost", port: 5432, database: "test", user: "test", password: "test" },
      { connect: async () => client },
    );
  });

  afterAll(async () => {
    await pgDb.close();
  });

  describe("insertion order and stable row numbers across update", () => {
    it("both assign increasing row numbers on insert and preserve them on update", async () => {
      insertMessage("t-rows", msg("m1", "first"));
      insertMessage("t-rows", msg("m2", "second"));
      insertMessage("t-rows", msg("m3", "third"));
      const sqliteRows1 = sqliteThreadRowNumbers("t-rows");
      expect(sqliteRows1.get("m1")).toBe(1);
      expect(sqliteRows1.get("m2")).toBe(2);
      expect(sqliteRows1.get("m3")).toBe(3);

      sqliteUpdateMessage("t-rows", msg("m1", "first-edited"));
      const sqliteRows2 = sqliteThreadRowNumbers("t-rows");
      expect(sqliteRows2.get("m1")).toBe(1);
      expect(sqliteRows2.get("m2")).toBe(2);
      expect(sqliteRows2.get("m3")).toBe(3);

      await upsertMessage(pgDb, "t-rows-pg", msg("m1", "first"));
      await upsertMessage(pgDb, "t-rows-pg", msg("m2", "second"));
      await upsertMessage(pgDb, "t-rows-pg", msg("m3", "third"));
      const pgRows1 = await pgThreadRowNumbers(pgDb, "t-rows-pg");
      expect(pgRows1.get("m1")).toBe(1);
      expect(pgRows1.get("m2")).toBe(2);
      expect(pgRows1.get("m3")).toBe(3);

      await pgUpdateMessage(pgDb, "t-rows-pg", msg("m1", "first-edited"));
      const pgRows2 = await pgThreadRowNumbers(pgDb, "t-rows-pg");
      expect(pgRows2.get("m1")).toBe(1);
      expect(pgRows2.get("m2")).toBe(2);
      expect(pgRows2.get("m3")).toBe(3);
    });
  });

  describe("update-missing does not insert", () => {
    it("both do not create a row when updating a nonexistent message", async () => {
      sqliteUpdateMessage("t-upd-miss", msg("ghost", "nowhere"));
      const sqliteThread = sqliteReadThread("t-upd-miss", legacy("t-upd-miss"));
      expect(sqliteThread.messages).toHaveLength(0);

      const updated = await pgUpdateMessage(pgDb, "t-upd-miss", msg("ghost", "nowhere"));
      expect(updated).toBe(false);
      const pgThread = await pgReadThread(pgDb, "t-upd-miss");
      expect(pgThread.messages).toHaveLength(0);
    });
  });

  describe("deletion includes notifications", () => {
    it("both remove messages, thread state, and notification_log entries", async () => {
      insertMessage("t-del", msg("m1", "a"));
      sqliteInsertNotificationLog(notificationEntry({ id: "n1", threadId: "t-del" }));
      sqliteDeleteThreads(["t-del"]);
      const sqliteThread = sqliteReadThread("t-del", legacy("t-del"));
      expect(sqliteThread.messages).toHaveLength(0);
      const sqliteNotifs = sqliteRecentNotificationLog(10);
      expect(sqliteNotifs.find((n) => n.threadId === "t-del")).toBeUndefined();

      await upsertMessage(pgDb, "t-del-pg", msg("m2", "b"));
      await pgInsertNotificationLog(pgDb, notificationEntry({ id: "n2", threadId: "t-del-pg" }));
      await pgDeleteThreads(pgDb, ["t-del-pg"]);
      const pgThread = await pgReadThread(pgDb, "t-del-pg");
      expect(pgThread.messages).toHaveLength(0);
      const pgNotifs = await pgRecentNotificationLog(pgDb, 10);
      expect(pgNotifs.find((n) => n.threadId === "t-del-pg")).toBeUndefined();
    });
  });

  describe("reader-specific read/clear/forget", () => {
    it("both support reader-scoped mark, clear, and forget", async () => {
      sqliteInsertNotificationLog(notificationEntry({ id: "n1", at: 100, threadId: "t-r" }));
      sqliteInsertNotificationLog(notificationEntry({ id: "n2", at: 200, threadId: "t-r" }));

      sqliteMarkNotificationLogRead(["n1"], "alice");
      const sqliteAlice = sqliteRecentNotificationLog(10, "alice");
      expect(sqliteAlice).toHaveLength(2);
      expect(sqliteAlice.find((r) => r.id === "n1")!.read).toBe(true);

      sqliteClearNotificationLog(["n2"], "alice");
      const sqliteAlice2 = sqliteRecentNotificationLog(10, "alice");
      expect(sqliteAlice2).toHaveLength(1);
      expect(sqliteAlice2[0].id).toBe("n1");

      const sqliteBob = sqliteRecentNotificationLog(10, "bob");
      expect(sqliteBob).toHaveLength(2);

      sqliteForgetNotificationReader("alice");
      const sqliteAlice3 = sqliteRecentNotificationLog(10, "alice");
      expect(sqliteAlice3).toHaveLength(2);

      await pgInsertNotificationLog(pgDb, notificationEntry({ id: "n3", at: 100, threadId: "t-r" }));
      await pgInsertNotificationLog(pgDb, notificationEntry({ id: "n4", at: 200, threadId: "t-r" }));

      await pgMarkNotificationLogRead(pgDb, ["n3"], "alice");
      const pgAlice = await pgRecentNotificationLog(pgDb, 10, "alice");
      expect(pgAlice).toHaveLength(2);
      expect(pgAlice.find((r) => r.id === "n3")!.read).toBe(true);

      await pgClearNotificationLog(pgDb, ["n4"], "alice");
      const pgAlice2 = await pgRecentNotificationLog(pgDb, 10, "alice");
      expect(pgAlice2).toHaveLength(1);
      expect(pgAlice2[0].id).toBe("n3");

      const pgBob = await pgRecentNotificationLog(pgDb, 10, "bob");
      expect(pgBob).toHaveLength(2);

      await pgForgetNotificationReader(pgDb, "alice");
      const pgAlice3 = await pgRecentNotificationLog(pgDb, 10, "alice");
      expect(pgAlice3).toHaveLength(2);
    });
  });

  describe("readThreadTail hasMore", () => {
    it("both return hasMore as boolean (true when more rows exist, false otherwise)", async () => {
      insertMessage("t-tail", msg("m1", "a"));
      insertMessage("t-tail", msg("m2", "b"));
      insertMessage("t-tail", msg("m3", "c"));

      const sqliteTail = sqliteReadThreadTail("t-tail", legacy("t-tail"), 2);
      expect(sqliteTail.messages).toHaveLength(2);
      expect(sqliteTail.hasMore).toBe(true);

      const sqliteTail2 = sqliteReadThreadTail("t-tail", legacy("t-tail"), 10);
      expect(sqliteTail2.messages).toHaveLength(3);
      expect(sqliteTail2.hasMore).toBe(false);

      await upsertMessage(pgDb, "t-tail-pg", msg("m1", "a"));
      await upsertMessage(pgDb, "t-tail-pg", msg("m2", "b"));
      await upsertMessage(pgDb, "t-tail-pg", msg("m3", "c"));

      const pgTail = await pgReadThreadTail(pgDb, "t-tail-pg", 2);
      expect(pgTail.messages).toHaveLength(2);
      expect(pgTail.hasMore).toBe(true);

      const pgTail2 = await pgReadThreadTail(pgDb, "t-tail-pg", 10);
      expect(pgTail2.messages).toHaveLength(3);
      expect(pgTail2.hasMore).toBe(false);
    });
  });
});