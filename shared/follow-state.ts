/** `homeOrigin` is the origin of the bot's home: the local server or My Cloud. */
interface FollowSession {
  botId: string;
  homeOrigin: string;
}

/** What the follower is doing, as the follower page receives it through `window.follow.onState`. */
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
