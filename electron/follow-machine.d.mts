interface Session {
  botId: string;
  home: string;
}

export type FollowState =
  | { kind: "off" }
  | ({ kind: "flying-out" } & Session)
  | ({ kind: "following" } & Session)
  | ({ kind: "pointing" } & Session)
  | ({ kind: "sending" } & Session)
  | ({ kind: "replying"; threadId: string } & Session)
  | ({ kind: "needs-you"; threadId: string } & Session)
  | ({ kind: "recording" } & Session)
  | ({ kind: "flying-home" } & Session);

export type FollowEvent =
  | { type: "start"; botId: string; home: string }
  | { type: "stop" }
  | { type: "arrived" }
  | { type: "pointStart" }
  | { type: "released" }
  | { type: "posted"; threadId: string }
  | { type: "reply" }
  | { type: "needsYou" }
  | { type: "done" }
  | { type: "recordStart" }
  | { type: "recordStop" }
  | { type: "error" };

export interface FollowTransition {
  state: FollowState;
  leaving: string | null;
}

export const OFF: FollowState;
export function transition(state: FollowState, event: FollowEvent): FollowTransition;
