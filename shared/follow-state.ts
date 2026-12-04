/** The bot that follows the cursor and the origin of the home it lives on: the local server or My Cloud. */
interface FollowSession {
  botId: string;
  homeOrigin: string;
}

/** What the follower is doing. The desktop app sends it to the follower page on `follow:state` after every change. */
export type FollowState =
  | { kind: "off" }
  | ({ kind: "flying-out" } & FollowSession)
  | ({ kind: "following" } & FollowSession)
  | ({ kind: "pointing" } & FollowSession)
  | ({ kind: "sending" } & FollowSession)
  | ({ kind: "replying"; threadId: string } & FollowSession)
  | ({ kind: "needs-you"; threadId: string } & FollowSession)
  | ({ kind: "recording" } & FollowSession)
  | ({ kind: "flying-home" } & FollowSession);
