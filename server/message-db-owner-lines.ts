import { prepared } from "./message-db.ts";

/** What a line tells about whose conversation it is in. */
export interface OwnerLine {
  at: number;
  /** Written by a person: neither another bot's request nor an automation's. */
  person: boolean;
  bot: boolean;
  sender?: string;
  automated: boolean;
  helperIntro: boolean;
}

/** A conversation's lines on every branch, oldest first, read without loading the conversation. */
export function ownerLines(threadId: string, limit = -1): OwnerLine[] {
  // What a bot did along the way tells nothing more, and is most of what is stored.
  const rows = prepared("SELECT at, role, CASE kind WHEN 'activity' THEN '[]' ELSE json_extract(json, '$.sender.id', '$.peerAsk', '$.automated', '$.helperIntro') END AS told FROM messages WHERE thread_id = ? ORDER BY rowid LIMIT ?")
    .all(threadId, limit) as Array<{ at: number; role: string; told: string }>;
  return rows.map(({ at, role, told }) => {
    const [sender, peerAsk, automated, helperIntro] = JSON.parse(told) as Array<unknown>;
    return { at, person: role === "user" && !peerAsk && !automated, bot: role === "bot", ...(typeof sender === "string" && sender ? { sender } : {}), automated: Boolean(automated), helperIntro: helperIntro === true };
  });
}
