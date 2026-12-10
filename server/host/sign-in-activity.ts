/** Activity for a person's turn that stopped because the AI is signed out. */
export function activityAfterSignInBlock(blocked: boolean): "waiting-on-you" | "idle" {
  return blocked ? "waiting-on-you" : "idle";
}
