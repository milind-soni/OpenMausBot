/** Something a bot has set to happen later: a check-back due at `at`, or a wait that gives up at `at`. */
export interface BotPendingItem {
  kind: "checkBack" | "wait";
  id: string;
  threadId: string;
  text: string;
  at: number;
}
