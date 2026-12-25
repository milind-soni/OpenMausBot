import { ORDERING_ROW, prepared } from "./message-db.ts";
import { ROOM_THREAD_FIRST_CHARS, ROOM_THREAD_LATEST, ROOM_THREAD_LATEST_CHARS, ROOM_THREAD_REPLIERS, ROOM_THREAD_SPOKEN_CHARS, type RoomThreadLine,
  type RoomThreadSpeaker, type RoomThreadSummary } from "../shared/room-threads.ts";
import type { WireMessage } from "../shared/wire.ts";

/** A thread's conversation lines: a person's text that no bot asked or slipped into a running turn for them, and each
 * bot turn's final answer.
 * ORDERING_ROW is repeated verbatim so SQLite can read messages_thread_order, whose partial WHERE it is. */
const IN_THREADS = "thread_id IN (SELECT value FROM json_each(?))";
const LINE_ROWS = `FROM messages INDEXED BY messages_thread_order WHERE ${IN_THREADS} AND ${ORDERING_ROW}`;
const LINES = `${LINE_ROWS} AND (role = 'bot' OR (kind = 'text' AND json_extract(json, '$.aside') IS NULL))`;
const BOT = "json_extract(json, '$.from.botId')";
const SENDER_ID = "json_extract(json, '$.sender.id')";
const SENDER_NAME = "json_extract(json, '$.sender.name')";
/** `serverPrompt` (shared/room-threads.ts) as SQL. */
const PROMPT = `(role = 'user' AND ${SENDER_ID} IS NULL AND json_extract(json, '$.via') IS NULL AND json_extract(json, '$.relayed') IS NULL ` +
  `AND (${SENDER_NAME} IS NOT NULL OR COALESCE(json_extract(json, '$.origin'), '') = 'routine'))`;
const SPOKEN_LINES = `${LINES} AND NOT ${PROMPT}`;
const ATTACHED = "json_array_length(json, '$.attachments') > 0 AS attached";

/** Threads an edit, Regenerate or Try again branched: only those send a person's line beside an earlier one
 * (store.branchMessage), so two of their person lines share a parent. A first line has an explicit null parent, which
 * counts as one; a row stored with no parent at all links nothing and is left out. Person lines are small, so this stays cheap. */
const PARENT = "CASE json_type(json, '$.parentId') WHEN 'null' THEN '' WHEN 'text' THEN json_extract(json, '$.parentId') END";
const BRANCHED = `SELECT thread_id AS threadId ${LINE_ROWS} AND role = 'user' AND kind = 'text' GROUP BY thread_id ` +
  `HAVING COUNT(${PARENT}) > COUNT(DISTINCT ${PARENT})`;
/** The rows on a thread's shown branch, walked from its active leaf up its parents. Each step parses a row's JSON,
 * so only branched threads take this walk. */
const ON_PATH = `WITH RECURSIVE path(thread_id, id) AS (SELECT thread_id, active_leaf_id FROM thread_state WHERE ${IN_THREADS} ` +
  "AND active_leaf_id IS NOT NULL UNION ALL SELECT m.thread_id, json_extract(m.json, '$.parentId') FROM path p " +
  "JOIN messages m ON m.thread_id = p.thread_id AND m.id = p.id WHERE json_extract(m.json, '$.parentId') IS NOT NULL)";
const PATH_ONLY = " AND id IN (SELECT path.id FROM path WHERE path.thread_id = messages.thread_id)";

/** SQLite takes the bare columns of a MIN() aggregate from the row that holds the minimum. */
const firsts = (lines: string) => `SELECT thread_id AS threadId, MIN(rowid) AS row, id, at, role, substr(text, 1, ${ROOM_THREAD_FIRST_CHARS + 1}) AS text, ` +
  `${BOT} AS botId, ${SENDER_ID} AS senderId, ${SENDER_NAME} AS senderName, ${ATTACHED} ${lines} GROUP BY thread_id`;
/** Each line's speaker is read out of its JSON once, in a materialized step, before grouping: grouping on the
 * json_extract calls themselves parses every line's JSON several times, about three times slower on long answers. */
const spoken = (lines: string) => `spoken AS MATERIALIZED (SELECT thread_id AS threadId, role, ${BOT} AS botId, ${SENDER_ID} AS senderId, ` +
  `${SENDER_NAME} AS senderName, rowid AS row, at ${lines}) SELECT threadId, role, botId, senderId, senderName, COUNT(*) AS lines, ` +
  "MAX(row) AS lastRow, MAX(at) AS lastAt FROM spoken GROUP BY threadId, role, botId, senderId, senderName";
/** Each thread's last lines, one more than the feed shows since the first line may be among them. Lines are ranked by
 * rowid alone, and only the few kept are read whole. */
const lasts = (lines: string, chars: number) => `SELECT ranked.threadId, ranked.row, id, at, role, substr(text, 1, ${chars + 1}) AS text, ` +
  `${BOT} AS botId, ${SENDER_ID} AS senderId, ${SENDER_NAME} AS senderName, ${ATTACHED} FROM (SELECT thread_id AS threadId, rowid AS row, ` +
  `ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY rowid DESC) AS rank ${lines}) AS ranked ` +
  `JOIN messages ON messages.rowid = ranked.row WHERE ranked.rank <= ${ROOM_THREAD_LATEST + 1}`;
/** The three reads of a room's lines, and the same kept to the shown branch: the path's thread list is the first
 * parameter, the lines' the second. */
const reads = (lines: string, latestChars: number) => ({
  latestChars, firsts: firsts(lines), speakers: `WITH ${spoken(lines)}`, lasts: lasts(lines, latestChars),
  onPath: { firsts: `${ON_PATH} ${firsts(lines + PATH_ONLY)}`, speakers: `${ON_PATH}, ${spoken(lines + PATH_ONLY)}`, lasts: `${ON_PATH} ${lasts(lines + PATH_ONLY, latestChars)}` },
});
const EVERY_LINE = reads(LINES, ROOM_THREAD_LATEST_CHARS);
const SPOKEN = reads(SPOKEN_LINES, ROOM_THREAD_SPOKEN_CHARS);
/** A thread's newest row, where it is a bot's line that stands in place of an answer. A tool step carries its `itemId`. */
const EXCUSES = "SELECT m.thread_id AS threadId, m.at AS at, m.role AS role, json_extract(m.json, '$.from.botId') AS botId, json_extract(m.json, '$.tool') AS tool " +
  "FROM json_each(?) AS listed JOIN messages AS m ON m.rowid = (SELECT rowid FROM messages INDEXED BY messages_thread_at WHERE thread_id = listed.value " +
  "AND kind NOT IN ('digest', 'screen', 'compaction') ORDER BY at DESC, rowid DESC LIMIT 1) WHERE m.role = 'bot' AND m.kind = 'activity' " +
  "AND json_extract(m.json, '$.tool.ok') = 0 AND json_extract(m.json, '$.tool.itemId') IS NULL AND json_extract(m.json, '$.tool.partial') IS NULL";

type Who = { role: string; botId: string | null; senderId: string | null; senderName: string | null };
type LineRow = Who & { threadId: string; row: number; id: string; at: number; text: string | null; attached: number | null };
type SpeakerRow = Who & { threadId: string; lines: number; lastRow: number; lastAt: number };

function speakerOf(who: Who): RoomThreadSpeaker {
  if (who.role === "bot" && who.botId) return { botId: who.botId };
  return { person: { ...(who.senderId ? { id: who.senderId } : {}), ...(who.senderName ? { name: who.senderName } : {}) } };
}

function clamp(row: LineRow, chars: number, named: boolean): RoomThreadLine {
  // SQLite's substr counts characters, not UTF-16 units: cut the same way so an emoji at the limit stays whole.
  const text = [...(row.text ?? "")];
  return { text: text.slice(0, chars).join(""), ...(text.length > chars ? { clipped: true as const } : {}), ...(row.attached ? { attached: true as const } : {}), speaker: speakerOf(row), at: Number(row.at), ...(named ? { id: row.id } : {}) };
}

const sameSpeaker = (a: Who, b: Who) => a.role === b.role && a.botId === b.botId && a.senderId === b.senderId && a.senderName === b.senderName;

/** Each listed thread's first line, how many lines came after it and from whom. Only the branch the thread shows
 * counts: a line an edit or a retry left on an older branch is not a reply. Unbranched threads, nearly all of them,
 * take two statements together; branched ones take the same two kept to their shown branch. `spoken`: only what people
 * and bots said, with what stands in place of an answer. */
export function roomThreadSummaries(threadIds: readonly string[], spoken = false): RoomThreadSummary[] {
  const ids = [...new Set(threadIds.filter((id) => id.length > 0))];
  if (ids.length === 0) return [];
  const branched = new Set((prepared(BRANCHED).all(JSON.stringify(ids)) as Array<{ threadId: string }>).map((row) => row.threadId));
  const plain = JSON.stringify(ids.filter((id) => !branched.has(id)));
  const onPath = JSON.stringify([...branched]);
  const read = spoken ? SPOKEN : EVERY_LINE;
  const firstRows = prepared(read.firsts).all(plain) as LineRow[];
  const speakerRows = prepared(read.speakers).all(plain) as SpeakerRow[];
  const lastRows = prepared(read.lasts).all(plain) as LineRow[];
  if (branched.size > 0) {
    firstRows.push(...(prepared(read.onPath.firsts).all(onPath, onPath) as LineRow[]));
    speakerRows.push(...(prepared(read.onPath.speakers).all(onPath, onPath) as SpeakerRow[]));
    lastRows.push(...(prepared(read.onPath.lasts).all(onPath, onPath) as LineRow[]));
  }
  const firsts = new Map(firstRows.map((row) => [row.threadId, row]));
  const speakers = new Map<string, SpeakerRow[]>();
  for (const row of speakerRows) speakers.set(row.threadId, [...(speakers.get(row.threadId) ?? []), row]);
  const latestRows = new Map<string, LineRow[]>();
  for (const row of lastRows) (latestRows.get(row.threadId) ?? latestRows.set(row.threadId, []).get(row.threadId)!).push(row);
  const excuses = new Map(spoken ? (prepared(EXCUSES).all(JSON.stringify(ids)) as Array<{ threadId: string; at: number; botId: string | null; tool: string }>)
    .map((row) => [row.threadId, { ...(row.botId ? { speaker: { botId: row.botId } } : {}), at: Number(row.at), tool: JSON.parse(row.tool) as NonNullable<WireMessage["tool"]> }]) : []);
  return ids.map((threadId) => {
    const first = firsts.get(threadId), excuse = excuses.get(threadId);
    if (!first) return { threadId, first: null, replies: 0, lastReplyAt: null, repliers: [], ...(excuse ? { excuse } : {}) };
    const after = (speakers.get(threadId) ?? []).flatMap((row) => {
      const lines = sameSpeaker(row, first) ? Number(row.lines) - 1 : Number(row.lines);
      return lines > 0 ? [{ ...row, lines }] : [];
    }).sort((a, b) => Number(b.lastRow) - Number(a.lastRow));
    const latest = (latestRows.get(threadId) ?? []).filter((row) => Number(row.row) !== Number(first.row))
      .sort((a, b) => Number(a.row) - Number(b.row)).slice(-ROOM_THREAD_LATEST).map((row) => clamp(row, read.latestChars, spoken));
    return {
      threadId,
      first: clamp(first, ROOM_THREAD_FIRST_CHARS, spoken),
      replies: after.reduce((sum, row) => sum + row.lines, 0),
      lastReplyAt: after.length > 0 ? Math.max(...after.map((row) => Number(row.lastAt))) : null,
      repliers: after.slice(0, ROOM_THREAD_REPLIERS).map(speakerOf),
      ...(latest.length > 0 ? { latest } : {}),
      ...(excuse ? { excuse } : {}),
    };
  });
}
