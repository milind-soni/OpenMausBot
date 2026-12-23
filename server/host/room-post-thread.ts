import { PRIVATE_CHAT_ROOM_WRITE, type RoomTalksVerdict } from "./room-access.ts";
import type { BotRecord, GroupRecord, Store } from "../store.ts";

/** Membership comes from the record, never a tool argument. */
export function createRoomPostEligibility(deps: { roomTalks(bot: BotRecord, group: GroupRecord, fromThreadId: string): RoomTalksVerdict }) {
  return (bot: BotRecord, group: GroupRecord, fromThreadId: string): { ok: true } | { ok: false; status: number; error: string } => {
    const verdict = deps.roomTalks(bot, group, fromThreadId);
    if (verdict.ok) return verdict;
    if (verdict.problem === "dm") {
      return { ok: false, status: 400, error: "that is a one-to-one bot channel, not a room — use coordinate_bots to reach a single bot" };
    }
    if (verdict.problem === "not-member") return { ok: false, status: 403, error: "you are not a member of that room" };
    if (verdict.problem === "private") return { ok: false, status: 403, error: PRIVATE_CHAT_ROOM_WRITE };
    // A bot must never settle whether a room's unfinished setup still counts as pending.
    return { ok: false, status: 409, error: "that room is still being set up — it cannot receive messages yet" };
  };
}

/** The room thread a post names: "" when it names none, null when `roomThreadId` is there but is not a thread id. */
export function askedRoomThreadId(body: { roomThreadId?: unknown }): string | null {
  if (body.roomThreadId === undefined) return "";
  if (typeof body.roomThreadId !== "string") return null;
  return body.roomThreadId.trim() || null;
}

export type RoomThreadAdmission = { ok: true } | { ok: false; status: number; error: string };

/** Whether a post that names a room thread may go into it: a thread of that room the turn can see, one the turn may
 * reach, and one that is not archived. */
export function admitRoomThread(input: {
  askedThreadId: string;
  store: Pick<Store, "groupTaskByThread">;
  room: { id: string };
  fromThreadId: string;
  sees(threadId: string): boolean;
  guestDriven(threadId: string): boolean;
  mayReach(from: string, to: string): boolean;
  outsideStaysHere: string;
}): RoomThreadAdmission {
  if (!input.askedThreadId) return { ok: true };
  const askedTask = input.store.groupTaskByThread(input.room.id, input.askedThreadId);
  if (!askedTask || !input.sees(input.askedThreadId)) {
    return { ok: false, status: 404, error: "no such thread in that room — call list_threads with group_id for the ones you can see" };
  }
  if (input.guestDriven(input.fromThreadId) || !input.mayReach(input.fromThreadId, input.askedThreadId)) return { ok: false, status: 403, error: input.outsideStaysHere };
  if (askedTask.archivedAt !== undefined) return { ok: false, status: 409, error: "that room thread is archived — post without thread_id to start a new one" };
  return { ok: true };
}

/** A confined poster keeps posting into the current thread: a fresh thread would carry none of its confinement. */
export function roomPostThread(
  store: Pick<Store, "activeGroupTask" | "createGroupTask">,
  room: { id: string },
  confined: boolean,
  openerId?: string,
): string | undefined {
  if (confined) return undefined;
  return store.createGroupTask(room.id, undefined, Boolean(store.activeGroupTask(room.id)?.archivedAt), undefined, openerId)?.threadId;
}

/** OMB_TEST_POST_TITLE_FAILS names a post whose title save a real-server test makes fail; production never sets it. */
export function titlePostThread(store: Pick<Store, "titleGroupTaskFromFirstMessage">, roomId: string, threadId: string, text: string): void {
  try {
    if (process.env.OMB_TEST_POST_TITLE_FAILS === text) throw new Error("OMB_TEST_POST_TITLE_FAILS");
    store.titleGroupTaskFromFirstMessage(roomId, text, threadId);
  } catch (error) {
    console.warn(`[rooms] a post's thread kept no title: ${error instanceof Error ? error.message : String(error)}`);
  }
}
