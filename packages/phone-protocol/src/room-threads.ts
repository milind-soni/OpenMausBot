import type { WireTool } from "./wire-tool.ts";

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

/** A line the server wrote in a person's place to start a bot's turn: a board brief, a meeting's recap, a routine's
 * prompt. It carries a made-up name or none, never a person's `id`; a person away from the app has a name and `via`. */
export function serverPrompt(line: { role: string; origin?: string; via?: string; relayed?: boolean; sender?: { id?: string } }): boolean {
  return line.role === "user" && !line.sender?.id && !line.via && !line.relayed && (Boolean(line.sender) || line.origin === "routine");
}

/** One line of a room thread as its feed shows it: its text clamped to a limit (`clipped` when cut), and whether files
 * or pictures came with it. */
export interface RoomThreadLine {
  text: string;
  clipped?: true;
  attached?: true;
  /** With ?spoken=1: the message's own id. */
  id?: string;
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
  /** With ?spoken=1: what stands at the thread's end in place of an answer (a limit reached, a bot paused, a failure). */
  excuse?: { speaker?: RoomThreadSpeaker; at: number; tool: WireTool };
}

/** The newest thing said in a room, in any of its threads, for the room's line in a list. `name`: the speaker's; `id`: a
 * person's key. */
export interface RoomSaid {
  text: string;
  at: number;
  botId?: string;
  id?: string;
  name?: string;
}

/** GET /api/groups/:id/threads/summary: the room's threads that are not archived, and with ?archived=1 the archived ones
 * too. ?spoken=1 leaves out the lines the server wrote in a person's place (`serverPrompt`), carries the latest lines up
 * to ROOM_THREAD_SPOKEN_CHARS and adds `excuse`. */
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
export const ROOM_THREAD_SPOKEN_CHARS = 1_000;
