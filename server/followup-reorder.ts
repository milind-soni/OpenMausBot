import { preparedOn, writeFollowups, type ChatFollowup } from "./message-db.ts";

export function reorderChatFollowups(kind: ChatFollowup["kind"], ownerId: string, threadId: string, orderedIds: readonly string[]): void {
  if (!orderedIds.length) return;
  writeFollowups((connection) => {
    const rows = preparedOn(
      connection,
      "SELECT rowid, id, send_id, payload FROM chat_followups WHERE kind = ? AND owner_id = ? AND thread_id = ? AND status = 'pending' ORDER BY rowid",
    ).all(kind, ownerId, threadId) as Array<{ rowid: number; id: string; send_id: string | null; payload: string }>;
    if (!rows.length) return;
    const byId = new Map(rows.map((row) => [row.id, row]));
    const placed = new Set<string>();
    const next: typeof rows = [];
    for (const id of orderedIds) {
      const row = byId.get(id);
      if (!row || placed.has(id)) continue;
      placed.add(id);
      next.push(row);
    }
    for (const row of rows) {
      if (!placed.has(row.id)) next.push(row);
    }
    preparedOn(
      connection,
      "DELETE FROM chat_followups WHERE kind = ? AND owner_id = ? AND thread_id = ? AND status = 'pending'",
    ).run(kind, ownerId, threadId);
    const insert = preparedOn(
      connection,
      "INSERT INTO chat_followups(rowid, id, kind, owner_id, thread_id, send_id, status, payload) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)",
    );
    for (const [slot, row] of next.entries()) {
      const parsed = JSON.parse(row.payload) as Record<string, unknown>;
      if (kind === "bot" && parsed.modification === true) parsed.first = false;
      else delete parsed.first;
      delete parsed.aheadOfOthers;
      insert.run(rows[slot]!.rowid, row.id, kind, ownerId, threadId, row.send_id, JSON.stringify(parsed));
    }
  });
}
