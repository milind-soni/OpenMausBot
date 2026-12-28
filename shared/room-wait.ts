/**
 * The code on the chat row a turn writes when it starts waiting for room (the row's `tool.nameCode`), so the app can tell
 * that wait from any other notice whatever language its words are in: a Cloud's memory, a Cloud plan's turns at once, or a
 * self-hosted server's own room and turns.
 */
export const ROOM_WAIT_CODES = ["server.memory.wait", "server.planTurns.wait", "server.room.wait", "server.room.turns"] as const;
export type RoomWaitCode = (typeof ROOM_WAIT_CODES)[number];

export function roomWaitCode(wait: { limit?: number; server?: boolean }): RoomWaitCode {
  if (wait.server) return wait.limit !== undefined ? "server.room.turns" : "server.room.wait";
  return wait.limit !== undefined ? "server.planTurns.wait" : "server.memory.wait";
}
