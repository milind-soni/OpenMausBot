import { randomUUID } from "node:crypto";

import type { ControlPlaneDb, ControlPlaneTx } from "./control-plane-db.ts";
import type { Message } from "./store.ts";
import type { Notification, NotificationLogEntry } from "../shared/notification.ts";

const NOTIFICATION_LOG_LIMIT = 500;

/** Build an IN clause with positional parameters compatible with pg-mem. */
function inClause(ids: readonly string[], startIdx: number): { sql: string; params: string[] } {
  const placeholders = ids.map((_, i) => `$${startIdx + i}`);
  return { sql: placeholders.join(", "), params: [...ids] };
}

const rowToMessage = (row: { json: unknown }): Message => {
  if (typeof row.json === "string") return JSON.parse(row.json) as Message;
  return row.json as Message;
};

const rowToNotificationLogEntry = (row: {
  id: string; at: number; kind: string; bot_id: string; bot_name: string; thread_id: string;
  group_id: string | null; title: string; body: string; avatar_url: string | null;
  read: number; for_person: string | null; read_by: unknown; cleared_by: unknown;
}): NotificationLogEntry => ({
  id: row.id,
  at: Number(row.at),
  kind: row.kind as NotificationLogEntry["kind"],
  botId: row.bot_id,
  botName: row.bot_name,
  threadId: row.thread_id,
  ...(row.group_id ? { groupId: row.group_id } : {}),
  title: row.title,
  body: row.body,
  ...(row.avatar_url ? { avatarUrl: row.avatar_url } : {}),
  ...(row.for_person ? { forPerson: row.for_person } : {}),
  read: row.read !== 0,
});

export interface StoredCommandReceipt {
  kind: string;
  key: string;
  at: number;
  result: string;
}

export interface ThreadRows {
  messages: Message[];
  activeLeafId: string | null;
}

export interface ThreadTailRows extends ThreadRows {
  hasMore?: boolean;
}

export async function upsertMessage(
  db: ControlPlaneDb,
  threadId: string,
  message: Message,
): Promise<void> {
  await db.query(
    `INSERT INTO control_plane_messages (thread_id, id, at, role, kind, text, json)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
     ON CONFLICT (thread_id, id) DO UPDATE SET
       at = EXCLUDED.at,
       role = EXCLUDED.role,
       kind = EXCLUDED.kind,
       text = EXCLUDED.text,
       json = EXCLUDED.json`,
    [threadId, message.id, message.at, message.role, message.kind,
     message.text ?? null, JSON.stringify(message)],
  );
}

async function upsertMessageTx(
  tx: ControlPlaneTx,
  threadId: string,
  message: Message,
): Promise<void> {
  await tx.query(
    `INSERT INTO control_plane_messages (thread_id, id, at, role, kind, text, json)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
     ON CONFLICT (thread_id, id) DO UPDATE SET
       at = EXCLUDED.at,
       role = EXCLUDED.role,
       kind = EXCLUDED.kind,
       text = EXCLUDED.text,
       json = EXCLUDED.json`,
    [threadId, message.id, message.at, message.role, message.kind,
     message.text ?? null, JSON.stringify(message)],
  );
}

export async function appendMessage(
  db: ControlPlaneDb,
  threadId: string,
  message: Message,
): Promise<void> {
  await db.transaction(async (tx) => {
    await upsertMessageTx(tx, threadId, message);
    await setActiveLeafTx(tx, threadId, message.id);
  });
}

export async function updateMessage(
  db: ControlPlaneDb,
  threadId: string,
  message: Message,
): Promise<boolean> {
  const res = await db.query(
    `UPDATE control_plane_messages SET
       at = $3, role = $4, kind = $5, text = $6, json = $7::jsonb
     WHERE thread_id = $1 AND id = $2
     RETURNING id`,
    [threadId, message.id, message.at, message.role, message.kind,
     message.text ?? null, JSON.stringify(message)],
  );
  return res.rows.length > 0;
}

export async function readThread(
  db: ControlPlaneDb,
  threadId: string,
): Promise<ThreadRows> {
  const res = await db.query(
    `SELECT json FROM control_plane_messages
     WHERE thread_id = $1
     ORDER BY seq`,
    [threadId],
  );
  const messages = res.rows.map(rowToMessage);
  const activeLeafId = await readStoredActiveLeaf(db, threadId);
  return { messages, activeLeafId };
}

export async function readThreadTail(
  db: ControlPlaneDb,
  threadId: string,
  limit: number,
): Promise<ThreadTailRows> {
  const res = await db.query(
    `SELECT json FROM control_plane_messages
     WHERE thread_id = $1
     ORDER BY seq DESC
     LIMIT $2`,
    [threadId, limit + 1],
  );
  const hasMore = res.rows.length > limit;
  if (hasMore) res.rows.length = limit;
  const messages = res.rows.map(rowToMessage).reverse();
  const activeLeafId = await readStoredActiveLeaf(db, threadId);
  return { messages, activeLeafId, hasMore };
}

export async function readMessage(
  db: ControlPlaneDb,
  threadId: string,
  messageId: string,
): Promise<Message | null> {
  const res = await db.query(
    `SELECT json FROM control_plane_messages
     WHERE thread_id = $1 AND id = $2`,
    [threadId, messageId],
  );
  return res.rows.length > 0 ? rowToMessage(res.rows[0]) : null;
}

export async function readStoredActiveLeaf(
  db: ControlPlaneDb,
  threadId: string,
): Promise<string | null> {
  const res = await db.query(
    `SELECT active_leaf_id FROM control_plane_thread_state
     WHERE thread_id = $1`,
    [threadId],
  );
  return res.rows.length > 0 ? res.rows[0].active_leaf_id : null;
}

async function setActiveLeafTx(
  tx: ControlPlaneTx,
  threadId: string,
  leafId: string | null,
): Promise<void> {
  await tx.query(
    `INSERT INTO control_plane_thread_state (thread_id, active_leaf_id)
     VALUES ($1, $2)
     ON CONFLICT (thread_id) DO UPDATE SET
       active_leaf_id = EXCLUDED.active_leaf_id`,
    [threadId, leafId],
  );
}

export async function setActiveLeaf(
  db: ControlPlaneDb,
  threadId: string,
  leafId: string | null,
): Promise<void> {
  await db.query(
    `INSERT INTO control_plane_thread_state (thread_id, active_leaf_id)
     VALUES ($1, $2)
     ON CONFLICT (thread_id) DO UPDATE SET
       active_leaf_id = EXCLUDED.active_leaf_id`,
    [threadId, leafId],
  );
}

export async function threadHeads(
  db: ControlPlaneDb,
): Promise<Map<string, { last: number; lastId: string; rows: number }>> {
  const res = await db.query(
    `SELECT m.thread_id, m.seq AS last, m.id AS last_id, h.rows
     FROM control_plane_messages m
     JOIN (
       SELECT thread_id, MAX(seq) AS head, COUNT(*) AS rows
       FROM control_plane_messages GROUP BY thread_id
     ) h ON m.seq = h.head`,
  );
  const out = new Map<string, { last: number; lastId: string; rows: number }>();
  for (const row of res.rows) {
    out.set(row.thread_id, {
      last: Number(row.last),
      lastId: row.last_id,
      rows: Number(row.rows),
    });
  }
  return out;
}

export async function threadRowsFrom(
  db: ControlPlaneDb,
  threadId: string,
  after: number,
  upTo: { limit: number } | { through: number },
): Promise<Array<{ at: number; bytes: number; message: Message }>> {
  let res;
  if ("limit" in upTo) {
    res = await db.query(
      `SELECT seq, json FROM control_plane_messages
       WHERE thread_id = $1 AND seq > $2
       ORDER BY seq LIMIT $3`,
      [threadId, after, upTo.limit],
    );
  } else {
    res = await db.query(
      `SELECT seq, json FROM control_plane_messages
       WHERE thread_id = $1 AND seq > $2 AND seq <= $3
       ORDER BY seq`,
      [threadId, after, upTo.through],
    );
  }
  return res.rows.map((row: { seq: number; json: string }) => ({
    at: Number(row.seq),
    bytes: Buffer.byteLength(
      typeof row.json === "string" ? row.json : JSON.stringify(row.json),
      "utf8",
    ),
    message: rowToMessage(row),
  }));
}

export async function threadRowNumbers(
  db: ControlPlaneDb,
  threadId: string,
): Promise<Map<string, number>> {
  const res = await db.query(
    `SELECT seq, id FROM control_plane_messages
     WHERE thread_id = $1`,
    [threadId],
  );
  return new Map(
    res.rows.map((row: { seq: number; id: string }) => [row.id, Number(row.seq)]),
  );
}

export async function lastRowAt(
  db: ControlPlaneDb,
  threadId: string,
): Promise<number | undefined> {
  const res = await db.query(
    `SELECT at FROM control_plane_messages
     WHERE thread_id = $1
     ORDER BY seq DESC LIMIT 1`,
    [threadId],
  );
  return res.rows.length > 0 ? Number(res.rows[0].at) : undefined;
}

export async function deleteThread(
  db: ControlPlaneDb,
  threadId: string,
): Promise<void> {
  await deleteThreads(db, [threadId]);
}

export async function deleteThreads(
  db: ControlPlaneDb,
  threadIds: readonly string[],
): Promise<void> {
  if (threadIds.length === 0) return;
  await db.transaction(async (tx) => {
    for (const id of threadIds) {
      await tx.query("DELETE FROM control_plane_messages WHERE thread_id = $1", [id]);
      await tx.query("DELETE FROM control_plane_thread_state WHERE thread_id = $1", [id]);
      await tx.query("DELETE FROM notification_log WHERE thread_id = $1", [id]);
    }
  });
}

export async function insertNotificationLog(
  db: ControlPlaneDb,
  entry: NotificationLogEntry,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO notification_log
       (id, at, kind, bot_id, bot_name, thread_id, group_id, title, body, avatar_url, for_person, read)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 0)`,
      [
        entry.id, entry.at, entry.kind, entry.botId, entry.botName,
        entry.threadId, entry.groupId ?? null, entry.title, entry.body,
        entry.avatarUrl ?? null, entry.forPerson ?? null,
      ],
    );
    await tx.query(
      `DELETE FROM notification_log WHERE seq NOT IN (
        SELECT seq FROM notification_log ORDER BY at DESC, seq DESC LIMIT $1
      )`,
      [NOTIFICATION_LOG_LIMIT],
    );
  });
}

export async function logNotification(
  db: ControlPlaneDb,
  notification: Notification,
): Promise<NotificationLogEntry> {
  const entry: NotificationLogEntry = {
    ...notification,
    id: randomUUID(),
    at: Date.now(),
    read: false,
  };
  try {
    await insertNotificationLog(db, entry);
  } catch (error) {
    console.error("[notify] could not save the notification to the feed:", error);
  }
  return entry;
}

export async function recentNotificationLog(
  db: ControlPlaneDb,
  limit = NOTIFICATION_LOG_LIMIT,
  reader?: string,
): Promise<NotificationLogEntry[]> {
  let res;
  if (reader === undefined) {
    res = await db.query(
      `SELECT id, at, kind, bot_id, bot_name, thread_id, group_id, title, body,
              avatar_url, for_person, read, read_by, cleared_by
       FROM notification_log
       ORDER BY at DESC, seq DESC
       LIMIT $1`,
      [limit],
    );
  } else {
    res = await db.query(
      `SELECT id, at, kind, bot_id, bot_name, thread_id, group_id, title, body,
              avatar_url, for_person,
              (read = 1 OR COALESCE(read_by, '[]'::jsonb) @> $3::jsonb)::int AS read,
              read_by, cleared_by
       FROM notification_log
       WHERE NOT (COALESCE(cleared_by, '[]'::jsonb) @> $3::jsonb)
       ORDER BY at DESC, seq DESC
       LIMIT $2`,
      [reader, limit, JSON.stringify([reader])],
    );
  }
  return res.rows.map(rowToNotificationLogEntry);
}

export async function markNotificationLogRead(
  db: ControlPlaneDb,
  ids: readonly string[],
  reader?: string,
): Promise<void> {
  if (ids.length === 0) return;
  if (reader === undefined) {
    const { sql, params } = inClause(ids, 1);
    await db.query(
      `UPDATE notification_log SET read = 1
       WHERE read = 0 AND id IN (${sql})`,
      params,
    );
  } else {
    await db.transaction(async (tx) => {
      const { sql, params } = inClause(ids, 1);
      const rows = await tx.query(
        `SELECT id, read_by FROM notification_log
         WHERE id IN (${sql})
         FOR UPDATE`,
        params,
      );
      for (const row of rows.rows) {
        const readBy: string[] = row.read_by ?? [];
        if (readBy.includes(reader)) continue;
        readBy.push(reader);
        await tx.query(
          `UPDATE notification_log SET read_by = $1::jsonb WHERE id = $2`,
          [JSON.stringify(readBy), row.id],
        );
      }
    });
  }
}

export async function clearNotificationLog(
  db: ControlPlaneDb,
  ids: readonly string[],
  reader?: string,
): Promise<void> {
  if (ids.length === 0) return;
  if (reader === undefined) {
    const { sql, params } = inClause(ids, 1);
    await db.query(
      `DELETE FROM notification_log WHERE id IN (${sql})`,
      params,
    );
  } else {
    await db.transaction(async (tx) => {
      const { sql, params } = inClause(ids, 1);
      const rows = await tx.query(
        `SELECT id, cleared_by FROM notification_log
         WHERE id IN (${sql})
         FOR UPDATE`,
        params,
      );
      for (const row of rows.rows) {
        const clearedBy: string[] = row.cleared_by ?? [];
        if (clearedBy.includes(reader)) continue;
        clearedBy.push(reader);
        await tx.query(
          `UPDATE notification_log SET cleared_by = $1::jsonb WHERE id = $2`,
          [JSON.stringify(clearedBy), row.id],
        );
      }
    });
  }
}

export async function forgetNotificationReader(
  db: ControlPlaneDb,
  person: string,
): Promise<void> {
  await db.query(
    `UPDATE notification_log SET
       read_by = COALESCE(read_by, '[]'::jsonb) - $1,
       cleared_by = COALESCE(cleared_by, '[]'::jsonb) - $1
     WHERE read_by IS NOT NULL OR cleared_by IS NOT NULL`,
    [person],
  );
}

export async function readCommandReceipt(
  db: ControlPlaneDb,
  kind: string,
  key: string,
): Promise<StoredCommandReceipt | null> {
  const res = await db.query(
    `SELECT kind, key, at, result FROM command_receipts
     WHERE kind = $1 AND key = $2`,
    [kind, key],
  );
  return res.rows.length > 0
    ? { kind: res.rows[0].kind, key: res.rows[0].key, at: Number(res.rows[0].at), result: res.rows[0].result }
    : null;
}

export async function withCommandReceipt(
  db: ControlPlaneDb,
  kind: string,
  key: string,
  apply: (tx: ControlPlaneTx) => Promise<string>,
  at: number,
): Promise<{ result: string; replayed: boolean }> {
  return db.transaction(async (tx) => {
    const existing = await tx.query(
      `SELECT result FROM command_receipts WHERE kind = $1 AND key = $2`,
      [kind, key],
    );
    if (existing.rows.length > 0) {
      return { result: existing.rows[0].result, replayed: true };
    }
    const result = await apply(tx);
    await tx.query(
      `INSERT INTO command_receipts (kind, key, at, result)
       VALUES ($1, $2, $3, $4)`,
      [kind, key, at, result],
    );
    return { result, replayed: false };
  });
}