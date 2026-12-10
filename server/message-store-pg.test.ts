import { describe, it, expect } from "vitest";
import { createPgMem } from "./runtime/testing/pg-mem-helper.ts";
import { openControlPlaneDb } from "./control-plane-db.ts";
import {
  upsertMessage,
  appendMessage,
  updateMessage,
  readThread,
  readThreadTail,
  readMessage,
  deleteThreads,
  threadHeads,
  threadRowsFrom,
  threadRowNumbers,
  lastRowAt,
  insertNotificationLog,
  recentNotificationLog,
  markNotificationLogRead,
  clearNotificationLog,
  forgetNotificationReader,
  readCommandReceipt,
  withCommandReceipt,
} from "./message-store-pg.ts";
import type { Message } from "./store.ts";
import type { NotificationLogEntry } from "../shared/notification.ts";

function makeTestDb() {
  const client = createPgMem();
  return openControlPlaneDb(
    { host: "localhost", port: 5432, database: "test", user: "test", password: "test" },
    {
      connect: async () => client,
    },
  );
}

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

describe("message-store-pg", () => {
  describe("ordered inserts and stable monotonic seq", () => {
    it("assigns increasing seq on insert", async () => {
      const db = await makeTestDb();
      try {
        await upsertMessage(db, "t1", msg("m1", "first"));
        await upsertMessage(db, "t1", msg("m2", "second"));
        await upsertMessage(db, "t1", msg("m3", "third"));

        const rows = await db.query(
          "SELECT id, seq FROM control_plane_messages WHERE thread_id = $1 ORDER BY seq",
          ["t1"],
        );
        expect(rows.rows).toHaveLength(3);
        expect(Number(rows.rows[0].seq)).toBeLessThan(Number(rows.rows[1].seq));
        expect(Number(rows.rows[1].seq)).toBeLessThan(Number(rows.rows[2].seq));
      } finally {
        await db.close();
      }
    });

    it("preserves seq on upsert (ON CONFLICT does not change seq)", async () => {
      const db = await makeTestDb();
      try {
        await upsertMessage(db, "t1", msg("m1", "original"));
        const rows1 = await db.query(
          "SELECT seq FROM control_plane_messages WHERE thread_id = $1 AND id = $2",
          ["t1", "m1"],
        );
        const originalSeq = Number(rows1.rows[0].seq);

        await upsertMessage(db, "t1", msg("m1", "updated"));
        const rows2 = await db.query(
          "SELECT seq FROM control_plane_messages WHERE thread_id = $1 AND id = $2",
          ["t1", "m1"],
        );
        expect(Number(rows2.rows[0].seq)).toBe(originalSeq);
      } finally {
        await db.close();
      }
    });

    it("preserves seq on updateMessage", async () => {
      const db = await makeTestDb();
      try {
        await upsertMessage(db, "t1", msg("m1", "original"));
        const rows1 = await db.query(
          "SELECT seq FROM control_plane_messages WHERE thread_id = $1 AND id = $2",
          ["t1", "m1"],
        );
        const originalSeq = Number(rows1.rows[0].seq);

        const updated = await updateMessage(db, "t1", msg("m1", "edited"));
        expect(updated).toBe(true);

        const rows2 = await db.query(
          "SELECT seq FROM control_plane_messages WHERE thread_id = $1 AND id = $2",
          ["t1", "m1"],
        );
        expect(Number(rows2.rows[0].seq)).toBe(originalSeq);
      } finally {
        await db.close();
      }
    });
  });

  describe("read tail", () => {
    it("returns newest messages first with hasMore", async () => {
      const db = await makeTestDb();
      try {
        await upsertMessage(db, "t1", msg("m1", "a"));
        await upsertMessage(db, "t1", msg("m2", "b"));
        await upsertMessage(db, "t1", msg("m3", "c"));
        await upsertMessage(db, "t1", msg("m4", "d"));
        await upsertMessage(db, "t1", msg("m5", "e"));

        const tail = await readThreadTail(db, "t1", 3);
        expect(tail.messages).toHaveLength(3);
        expect(tail.messages.map((m) => m.id)).toEqual(["m3", "m4", "m5"]);
        expect(tail.hasMore).toBe(true);
      } finally {
        await db.close();
      }
    });

    it("returns all when fewer than limit", async () => {
      const db = await makeTestDb();
      try {
        await upsertMessage(db, "t1", msg("m1", "a"));
        await upsertMessage(db, "t1", msg("m2", "b"));

        const tail = await readThreadTail(db, "t1", 10);
        expect(tail.messages).toHaveLength(2);
        expect(tail.hasMore).toBe(false);
      } finally {
        await db.close();
      }
    });
  });

  describe("updateMessage", () => {
    it("returns true when row exists", async () => {
      const db = await makeTestDb();
      try {
        await upsertMessage(db, "t1", msg("m1", "original"));
        const result = await updateMessage(db, "t1", msg("m1", "edited"));
        expect(result).toBe(true);
      } finally {
        await db.close();
      }
    });

    it("returns false when row does not exist (does not insert)", async () => {
      const db = await makeTestDb();
      try {
        const result = await updateMessage(db, "t1", msg("nonexistent", "ghost"));
        expect(result).toBe(false);

        const found = await readMessage(db, "t1", "nonexistent");
        expect(found).toBeNull();
      } finally {
        await db.close();
      }
    });

    it("actually updates the stored text", async () => {
      const db = await makeTestDb();
      try {
        await upsertMessage(db, "t1", msg("m1", "original"));
        await updateMessage(db, "t1", msg("m1", "edited"));

        const thread = await readThread(db, "t1");
        expect(thread.messages[0].text).toBe("edited");
      } finally {
        await db.close();
      }
    });
  });

  describe("deleteThreads", () => {
    it("removes messages, thread state, and notification_log", async () => {
      const db = await makeTestDb();
      try {
        await upsertMessage(db, "t1", msg("m1", "a"));
        await upsertMessage(db, "t1", msg("m2", "b"));
        await appendMessage(db, "t2", msg("m3", "c"));

        await insertNotificationLog(db, notificationEntry({ id: "n1", threadId: "t1" }));
        await insertNotificationLog(db, notificationEntry({ id: "n2", threadId: "t2" }));

        await deleteThreads(db, ["t1"]);

        const t1Msgs = await db.query(
          "SELECT COUNT(*) AS cnt FROM control_plane_messages WHERE thread_id = $1",
          ["t1"],
        );
        expect(Number(t1Msgs.rows[0].cnt)).toBe(0);

        const t1State = await db.query(
          "SELECT COUNT(*) AS cnt FROM control_plane_thread_state WHERE thread_id = $1",
          ["t1"],
        );
        expect(Number(t1State.rows[0].cnt)).toBe(0);

        const t1Notifs = await db.query(
          "SELECT COUNT(*) AS cnt FROM notification_log WHERE thread_id = $1",
          ["t1"],
        );
        expect(Number(t1Notifs.rows[0].cnt)).toBe(0);

        const t2Msgs = await db.query(
          "SELECT COUNT(*) AS cnt FROM control_plane_messages WHERE thread_id = $1",
          ["t2"],
        );
        expect(Number(t2Msgs.rows[0].cnt)).toBe(1);
      } finally {
        await db.close();
      }
    });

    it("does nothing for empty array", async () => {
      const db = await makeTestDb();
      try {
        await expect(deleteThreads(db, [])).resolves.toBeUndefined();
      } finally {
        await db.close();
      }
    });
  });

  describe("notification log", () => {
    it("inserts and reads back", async () => {
      const db = await makeTestDb();
      try {
        await insertNotificationLog(db, notificationEntry({ id: "n1", at: 100 }));
        const recent = await recentNotificationLog(db, 10);
        expect(recent).toHaveLength(1);
        expect(recent[0].id).toBe("n1");
        expect(recent[0].read).toBe(false);
      } finally {
        await db.close();
      }
    });

    it("orders by seq DESC (newest first)", async () => {
      const db = await makeTestDb();
      try {
        await insertNotificationLog(db, notificationEntry({ id: "n1", at: 100 }));
        await insertNotificationLog(db, notificationEntry({ id: "n2", at: 200 }));
        await insertNotificationLog(db, notificationEntry({ id: "n3", at: 300 }));

        const recent = await recentNotificationLog(db, 10);
        expect(recent.map((r) => r.id)).toEqual(["n3", "n2", "n1"]);
      } finally {
        await db.close();
      }
    });

    it("enforces retention limit", { timeout: 60000 }, async () => {
      const db = await makeTestDb();
      try {
        for (let i = 0; i < 503; i++) {
          await insertNotificationLog(db, notificationEntry({ id: `n${i}`, at: i }));
        }
        const recent = await recentNotificationLog(db, 1000);
        expect(recent).toHaveLength(500);
        const ids = recent.map((r) => Number(r.id.slice(1)));
        expect(Math.min(...ids)).toBe(3);
        expect(Math.max(...ids)).toBe(502);
      } finally {
        await db.close();
      }
    });

    it("marks as read (global)", async () => {
      const db = await makeTestDb();
      try {
        await insertNotificationLog(db, notificationEntry({ id: "n1", at: 100 }));
        await markNotificationLogRead(db, ["n1"]);
        const recent = await recentNotificationLog(db, 10);
        expect(recent[0].read).toBe(true);
      } finally {
        await db.close();
      }
    });

    it("clears (global)", async () => {
      const db = await makeTestDb();
      try {
        await insertNotificationLog(db, notificationEntry({ id: "n1", at: 100 }));
        await clearNotificationLog(db, ["n1"]);
        const recent = await recentNotificationLog(db, 10);
        expect(recent).toHaveLength(0);
      } finally {
        await db.close();
      }
    });

    it("reader-specific read/clear/forget", async () => {
      const db = await makeTestDb();
      try {
        await insertNotificationLog(db, notificationEntry({ id: "n1", at: 100 }));
        await insertNotificationLog(db, notificationEntry({ id: "n2", at: 200 }));

        await markNotificationLogRead(db, ["n1"], "alice");
        const recentAlice = await recentNotificationLog(db, 10, "alice");
        expect(recentAlice).toHaveLength(2);
        const n1 = recentAlice.find((r) => r.id === "n1")!;
        expect(n1.read).toBe(true);

        await clearNotificationLog(db, ["n2"], "alice");
        const recentAlice2 = await recentNotificationLog(db, 10, "alice");
        expect(recentAlice2).toHaveLength(1);
        expect(recentAlice2[0].id).toBe("n1");

        const recentBob = await recentNotificationLog(db, 10, "bob");
        expect(recentBob).toHaveLength(2);

        await forgetNotificationReader(db, "alice");
        const recentAlice3 = await recentNotificationLog(db, 10, "alice");
        expect(recentAlice3).toHaveLength(2);
      } finally {
        await db.close();
      }
    });
  });

  describe("command receipts", () => {
    it("stores and replays a receipt", async () => {
      const db = await makeTestDb();
      try {
        let applied = false;
        const result = await withCommandReceipt(
          db, "test", "key1",
          async (_tx) => {
            applied = true;
            return "result1";
          },
          1000,
        );
        expect(result).toEqual({ result: "result1", replayed: false });
        expect(applied).toBe(true);

        const stored = await readCommandReceipt(db, "test", "key1");
        expect(stored).toBeDefined();
        expect(stored!.result).toBe("result1");
      } finally {
        await db.close();
      }
    });

    it("replays without applying on second call", async () => {
      const db = await makeTestDb();
      try {
        let applyCount = 0;
        await withCommandReceipt(
          db, "test", "key1",
          async (_tx) => {
            applyCount++;
            return "result1";
          },
          1000,
        );

        const result = await withCommandReceipt(
          db, "test", "key1",
          async (_tx) => {
            applyCount++;
            return "result1";
          },
          1000,
        );
        expect(result).toEqual({ result: "result1", replayed: true });
        expect(applyCount).toBe(1);
      } finally {
        await db.close();
      }
    });

    it("apply callback receives ControlPlaneTx and can write in same transaction", async () => {
      const db = await makeTestDb();
      try {
        const result = await withCommandReceipt(
          db, "test", "tx-key",
          async (tx) => {
            await tx.query(
              `INSERT INTO control_plane_documents (name, doc, updated_at) VALUES ($1, $2::jsonb, $3)`,
              ["receipt-tx-test", JSON.stringify({ from: "apply" }), 100],
            );
            return "tx-result";
          },
          1000,
        );
        expect(result).toEqual({ result: "tx-result", replayed: false });

        const doc = await db.getDocument("receipt-tx-test");
        expect(doc).toEqual({ from: "apply" });
      } finally {
        await db.close();
      }
    });

    it("replay does not re-run apply or its side effects", async () => {
      const db = await makeTestDb();
      try {
        await withCommandReceipt(
          db, "test", "side-effect-key",
          async (tx) => {
            await tx.query(
              `INSERT INTO control_plane_documents (name, doc, updated_at) VALUES ($1, $2::jsonb, $3)`,
              ["side-effect-doc", JSON.stringify({ run: 1 }), 100],
            );
            return "original";
          },
          1000,
        );

        const result = await withCommandReceipt(
          db, "test", "side-effect-key",
          async (tx) => {
            await tx.query(
              `INSERT INTO control_plane_documents (name, doc, updated_at) VALUES ($1, $2::jsonb, $3)`,
              ["side-effect-doc", JSON.stringify({ run: 2 }), 200],
            );
            return "second";
          },
          2000,
        );
        expect(result).toEqual({ result: "original", replayed: true });

        const doc = await db.getDocument("side-effect-doc");
        expect(doc).toEqual({ run: 1 });
      } finally {
        await db.close();
      }
    });
  });

  describe("thread metadata helpers", () => {
    it("threadHeads returns per-thread latest seq and count", async () => {
      const db = await makeTestDb();
      try {
        await upsertMessage(db, "t1", msg("m1", "a"));
        await upsertMessage(db, "t1", msg("m2", "b"));
        await upsertMessage(db, "t2", msg("m3", "c"));

        const heads = await threadHeads(db);
        expect(heads.size).toBe(2);
        expect(heads.get("t1")!.rows).toBe(2);
        expect(heads.get("t2")!.rows).toBe(1);
      } finally {
        await db.close();
      }
    });

    it("threadRowsFrom returns rows after a seq", async () => {
      const db = await makeTestDb();
      try {
        await upsertMessage(db, "t1", msg("m1", "a"));
        await upsertMessage(db, "t1", msg("m2", "b"));
        await upsertMessage(db, "t1", msg("m3", "c"));

        const rows = await threadRowNumbers(db, "t1");
        const seq1 = rows.get("m1")!;

        const after = await threadRowsFrom(db, "t1", seq1, { limit: 2 });
        expect(after).toHaveLength(2);
        expect(after[0].message.id).toBe("m2");
        expect(after[1].message.id).toBe("m3");
      } finally {
        await db.close();
      }
    });

    it("lastRowAt returns the at value of the newest row", async () => {
      const db = await makeTestDb();
      try {
        await upsertMessage(db, "t1", msg("m1", "a", { at: 100 }));
        await upsertMessage(db, "t1", msg("m2", "b", { at: 200 }));

        const last = await lastRowAt(db, "t1");
        expect(last).toBe(200);
      } finally {
        await db.close();
      }
    });

    it("lastRowAt returns undefined for empty thread", async () => {
      const db = await makeTestDb();
      try {
        const last = await lastRowAt(db, "nonexistent");
        expect(last).toBeUndefined();
      } finally {
        await db.close();
      }
    });
  });

  describe("readThread", () => {
    it("returns messages in seq order (oldest first)", async () => {
      const db = await makeTestDb();
      try {
        await upsertMessage(db, "t1", msg("m3", "c"));
        await upsertMessage(db, "t1", msg("m1", "a"));
        await upsertMessage(db, "t1", msg("m2", "b"));

        const thread = await readThread(db, "t1");
        expect(thread.messages.map((m) => m.id)).toEqual(["m3", "m1", "m2"]);
      } finally {
        await db.close();
      }
    });

    it("returns activeLeafId", async () => {
      const db = await makeTestDb();
      try {
        await appendMessage(db, "t1", msg("m1", "a"));
        const thread = await readThread(db, "t1");
        expect(thread.activeLeafId).toBe("m1");
      } finally {
        await db.close();
      }
    });
  });
});