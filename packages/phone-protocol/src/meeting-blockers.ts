/** A snapshot for the call window. The next question stays on the server until it is asked. */
export interface MeetingBlockersView {
  /** Changes on every transition, including a return to a previous question. */
  token: string;
  /** This acknowledgement is followed by other replies to the same spoken line. */
  continuing?: true;
  total: number;
  /** `number` names the question in an action; `place` is where it comes among the `total` this meeting counts. */
  current: { number: number; place?: number; botId: string; question: string; choices: string[]; nextBotId?: string; allowsCustom?: boolean } | null;
  results: Array<{ number: number; botId: string; question: string; answer: string | null; withdrawn?: true }>;
}

/** Choice and question numbers start at one, in the order shown in the call. */
export type MeetingBlockerAction = { pick: number } | { later: true } | { review: number } | { stop: true };

/** On a bot's line in a room meeting: the open questions as they stood when it was said. */
export interface MeetingBlockersField {
  meetingBlockers?: MeetingBlockersView;
}
