/** Activity for a person's turn that stopped because the AI is signed out. */
export function activityAfterSignInBlock(blocked: boolean, theirsToSignIn = true): "waiting-on-you" | "idle" {
  return blocked && theirsToSignIn ? "waiting-on-you" : "idle";
}
