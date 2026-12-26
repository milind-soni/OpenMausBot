export type SeatState = "speaking" | "asking" | "working" | "next" | "has-something" | "away" | "present";

export interface MeetingNow {
  /** The member whose reply is being read aloud. */
  speakingId: string | null;
  /** The member whose question or request waits for the person's answer. */
  askingId: string | null;
  /** The member the room is waiting on for its answer. */
  workingId: string | null;
  /** The members waiting their turn to answer or to be read aloud, first in line first. */
  queuedIds: readonly string[];
  /** The members with something in their other conversations that waits on the person. */
  hasSomethingIds?: readonly string[];
  /** The members who cannot answer in this meeting: on hold, or living in another place. */
  awayIds?: readonly string[];
}

/** What one member of a room meeting is doing. A member that is speaking is shown speaking whatever else is true of it:
 * what it says is what the person hears. */
export function seatState(botId: string, now: MeetingNow): SeatState {
  if (now.speakingId === botId) return "speaking";
  if (now.askingId === botId) return "asking";
  if (now.workingId === botId) return "working";
  if (now.queuedIds.includes(botId)) return "next";
  if (now.awayIds?.includes(botId)) return "away";
  if (now.hasSomethingIds?.includes(botId)) return "has-something";
  return "present";
}
