import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import {
  isThreadSettled,
  listedThreads,
  SETTLED_AFTER_MS,
  threadOrderAt,
  threadState,
  type ThreadListCandidate,
} from "../shared/wire.ts";
import { collectCascadeDeleteThreads, findTaskByCreationKey, runCreationKey } from "./thread-cascade.ts";
import {
  clearThreadPurgeOn,
  createThreadPurgeJob,
  enqueueThreadPurgesOn,
  listPendingPurgesOn,
  THREAD_PURGES_TABLE_SQL,
} from "./thread-purges.ts";

const dirs: string[] = [];
const makeTempDb = () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-pr13-purge-"));
  dirs.push(dir);
  const db = new DatabaseSync(join(dir, "messages.db"));
  db.exec(`
    CREATE TABLE messages (thread_id TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL, text TEXT, json TEXT NOT NULL, PRIMARY KEY (thread_id, id));
    CREATE TABLE thread_state (thread_id TEXT PRIMARY KEY, active_leaf_id TEXT);
    CREATE TABLE chat_followups (id TEXT PRIMARY KEY, kind TEXT NOT NULL, owner_id TEXT NOT NULL, thread_id TEXT NOT NULL, send_id TEXT, status TEXT NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE notification_log (id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, bot_id TEXT NOT NULL, bot_name TEXT NOT NULL, thread_id TEXT NOT NULL, group_id TEXT, title TEXT NOT NULL, body TEXT NOT NULL, avatar_url TEXT, read INTEGER NOT NULL DEFAULT 0);
    ${THREAD_PURGES_TABLE_SQL}
  `);
  return db;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

describe("Section 13 (PR 13): conversation states, derived settling, and listedThreads", () => {
  const NOW = 1_750_000_000_000;
  const OLD = NOW - SETTLED_AFTER_MS - 1_000;
  const RECENT = NOW - 60_000;

  it("classifies open, settled (closedAt / closedBy / 7d derived), archived, and deleted states", () => {
    expect(threadState({ threadId: "t1", createdAt: RECENT }, NOW)).toBe("open");
    expect(threadState({ threadId: "t2", createdAt: OLD }, NOW)).toBe("settled");
    expect(threadState({ threadId: "t3", createdAt: RECENT, closedAt: RECENT }, NOW)).toBe("settled");
    expect(threadState({ threadId: "t4", createdAt: RECENT, closedBy: { botId: "b1", name: "Nova", at: RECENT } }, NOW)).toBe("settled");
    expect(threadState({ threadId: "t5", createdAt: RECENT, archivedAt: RECENT }, NOW)).toBe("archived");
    expect(threadState({ threadId: "t6", createdAt: RECENT, deletedAt: RECENT }, NOW)).toBe("deleted");
    expect(isThreadSettled({ threadId: "t2", createdAt: OLD }, NOW)).toBe(true);
  });

  it("respects pinned, running, waiting, and armed guards against 7-day settling, but never presence", () => {
    expect(threadState({ threadId: "pin", createdAt: OLD, pinned: true }, NOW)).toBe("open");
    expect(threadState({ threadId: "run", createdAt: OLD }, NOW, { running: new Set(["run"]) })).toBe("open");
    expect(threadState({ threadId: "wait", createdAt: OLD }, NOW, { waiting: new Set(["wait"]) })).toBe("open");
    expect(threadState({ threadId: "arm", createdAt: OLD }, NOW, { armed: new Set(["arm"]) })).toBe("open");
    // Explicit closedAt/closedBy still settles even if pinned.
    expect(threadState({ threadId: "pin-closed", createdAt: RECENT, pinned: true, closedAt: RECENT }, NOW)).toBe("settled");
  });

  it("listedThreads orders pinned first, then order_at DESC, then list seq, excluding deleted and routineRunId", () => {
    const tasks: ThreadListCandidate[] = [
      { threadId: "old-a", createdAt: OLD },
      { threadId: "recent-low", createdAt: RECENT - 10_000 },
      { threadId: "recent-high", createdAt: RECENT, lastThreadOrderAt: RECENT + 5_000 },
      { threadId: "pinned-old", createdAt: OLD - 100_000, pinned: true },
      { threadId: "archived-1", createdAt: RECENT, archivedAt: RECENT },
      { threadId: "deleted-1", createdAt: RECENT, deletedAt: RECENT },
      { threadId: "routine-1", createdAt: RECENT, routineRunId: "run-1" },
      { threadId: "tie-first", createdAt: RECENT },
      { threadId: "tie-second", createdAt: RECENT },
    ];
    const result = listedThreads(tasks, NOW);
    expect(result.open.map((t) => t.threadId)).toEqual(["pinned-old", "recent-high", "tie-first", "tie-second", "recent-low"]);
    expect(result.settled.map((t) => t.threadId)).toEqual(["old-a"]);
    expect(result.archived.map((t) => t.threadId)).toEqual(["archived-1"]);
    expect(threadOrderAt({ createdAt: 10, lastThreadOrderAt: 20 })).toBe(20);
  });
});

describe("Section 13 (PR 13): cascade delete & run creation keys", () => {
  it("cascades transitively through openedBy.threadId and side conversations, while excluding forks", () => {
    const bots = [
      {
        id: "b1",
        tasks: [
          { threadId: "root" },
          { threadId: "child-1", openedBy: { threadId: "root" } },
          { threadId: "fork-of-root", forkedFrom: { threadId: "root" } },
          { threadId: "unrelated" },
        ],
      },
      {
        id: "b2",
        tasks: [
          { threadId: "grandchild", openedBy: { threadId: "child-1" } },
          { threadId: "side-1" },
        ],
      },
    ];
    const groups = collectCascadeDeleteThreads(bots, "b1", ["root"], (tid) => (tid === "root" ? ["side-1"] : []));
    const byBot = new Map(groups.map((g) => [g.botId, g.threadIds.sort()]));
    expect(byBot.get("b1")).toEqual(["child-1", "root"]);
    expect(byBot.get("b2")).toEqual(["grandchild", "side-1"]);
  });

  it("derives deterministic creation keys for scheduled and webhook runs (including body hash fallback)", () => {
    expect(runCreationKey({ kind: "schedule", routineId: "r1", scheduledFor: 1000, botId: "b1" })).toBe("routine:r1:1000:b1");
    expect(runCreationKey({ kind: "webhook", webhookId: "w1", deliveryId: "deliv-1" })).toBe("webhook:w1:deliv-1");
    const k1 = runCreationKey({ kind: "webhook", webhookId: "w1", body: { event: "push", sha: "abc" } });
    const k2 = runCreationKey({ kind: "webhook", webhookId: "w1", body: { event: "push", sha: "abc" } });
    const k3 = runCreationKey({ kind: "webhook", webhookId: "w1", body: { event: "push", sha: "def" } });
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
    expect(findTaskByCreationKey([{ threadId: "t1", creationKey: k1 }], k1)?.threadId).toBe("t1");
  });
});

describe("Section 13 (PR 13): background thread_purges queue", () => {
  it("purges messages in bounded batches, cleans auxiliary tables, calls onPurged, and is idempotent", () => {
    const db = makeTempDb();
    try {
      const ins = db.prepare("INSERT INTO messages(thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, 'user', 'text', 'hi', '{}')");
      for (let i = 0; i < 5; i++) ins.run("t-del", `m-${i}`, i);
      db.prepare("INSERT INTO thread_state(thread_id, active_leaf_id) VALUES ('t-del', 'm-4')").run();
      enqueueThreadPurgesOn(db, ["t-del"], 100);
      expect(listPendingPurgesOn(db).map((e) => e.threadId)).toEqual(["t-del"]);

      const purged: string[] = [];
      const job = createThreadPurgeJob({
        db: () => db,
        stillDeleted: () => true,
        onPurged: (tid) => purged.push(tid),
        batchSize: 2,
      });

      expect(job.step()).toEqual({ threadId: "t-del", outcome: "batch", messagesRemoved: 2 });
      expect(job.step()).toEqual({ threadId: "t-del", outcome: "batch", messagesRemoved: 2 });
      expect(job.step()).toEqual({ threadId: "t-del", outcome: "purged", messagesRemoved: 1 });
      expect(job.step()).toEqual({ threadId: "", outcome: "idle", messagesRemoved: 0 });
      expect(purged).toEqual(["t-del"]);
      expect(Number((db.prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id = 't-del'").get() as { n: number }).n)).toBe(0);
      expect(Number((db.prepare("SELECT COUNT(*) AS n FROM thread_state WHERE thread_id = 't-del'").get() as { n: number }).n)).toBe(0);
      expect(job.pendingCount()).toBe(0);
    } finally {
      db.close();
    }
  });

  it("stops immediately and keeps remaining messages when a thread comes back mid-purge", () => {
    const db = makeTempDb();
    try {
      const ins = db.prepare("INSERT INTO messages(thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, 'user', 'text', 'hi', '{}')");
      for (let i = 0; i < 4; i++) ins.run("t-back", `m-${i}`, i);
      enqueueThreadPurgesOn(db, ["t-back"], 100);

      let deleted = true;
      const job = createThreadPurgeJob({
        db: () => db,
        stillDeleted: () => deleted,
        batchSize: 2,
      });

      // First batch deletes 2 messages.
      expect(job.step()).toEqual({ threadId: "t-back", outcome: "batch", messagesRemoved: 2 });
      // Thread is restored before the second step.
      deleted = false;
      expect(job.step()).toEqual({ threadId: "t-back", outcome: "restored", messagesRemoved: 0 });
      expect(job.pendingCount()).toBe(0);
      expect(Number((db.prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id = 't-back'").get() as { n: number }).n)).toBe(2);

      // clearThreadPurgeOn also clears queued entries explicitly (used by importThread).
      enqueueThreadPurgesOn(db, ["t-back"], 200);
      clearThreadPurgeOn(db, "t-back");
      expect(job.pendingCount()).toBe(0);
    } finally {
      db.close();
    }
  });
});
