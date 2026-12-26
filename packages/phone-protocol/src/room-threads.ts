/** Who said a line in a room: one of its bots, or a person (`id` and `name` from their `sender`; neither for the
 * server's own profile person). */
export type RoomThreadSpeaker = { botId: string } | { person: { id?: string; name?: string } };

/** Who closed a room thread: a person who can post in the room (`id`: their person key, "owner" for the server's own
 * profile person) or one of its bots (`id`: the bot's id). */
export interface RoomThreadCloser {
  kind: "person" | "bot";
  id: string;
  name: string;
}

/** Who owns a room thread: the person currently accountable for seeing it through. */
export interface RoomThreadOwner {
  id: string;
  name: string;
  email?: string;
}

/** One line of a room thread as its feed shows it: its text clamped to a limit (`clipped` when cut). */
export interface RoomThreadLine {
  text: string;
  clipped?: true;
  speaker: RoomThreadSpeaker;
  at: number;
}

/** One of a room's threads as its feed shows it. `first` is the thread's first conversation line, its text clamped to
 * ROOM_THREAD_FIRST_CHARS; null while the thread has no line yet. `replies` counts the conversation lines after it, on
 * the branch the thread shows; `repliers` are the latest distinct speakers of those, newest first, at most
 * ROOM_THREAD_REPLIERS. `latest` holds the last ROOM_THREAD_LATEST of those lines, oldest first, each clamped to
 * ROOM_THREAD_LATEST_CHARS; left out while the thread has no reply, and by servers older than it. */
export interface RoomThreadSummary {
  threadId: string;
  first: RoomThreadLine | null;
  replies: number;
  lastReplyAt: number | null;
  repliers: RoomThreadSpeaker[];
  latest?: RoomThreadLine[];
}

/** GET /api/groups/:id/threads/summary: the room's threads that are not archived, and with ?archived=1 the archived ones too. */
export interface RoomThreadSummariesResponse {
  threads: RoomThreadSummary[];
}

/** POST /api/groups/:id/read. No `threadId`: the room's main thread (a DM's only one). `unread: true` marks that one room
 * thread unread instead (never a DM; computers advertising `capabilities.roomUnread`, older ones mark it read). */
export interface RoomReadBody {
  threadId?: string;
  unread?: true;
}

export const ROOM_THREAD_FIRST_CHARS = 400;
export const ROOM_THREAD_REPLIERS = 5;
export const ROOM_THREAD_LATEST = 2;
export const ROOM_THREAD_LATEST_CHARS = 200;
