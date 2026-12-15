import { createContext } from "react";
import { engineSignedOut } from "@/lib/failed-turn";
import type { WelcomeViewer } from "@/lib/onboarding";
import type { Bot, InstanceInfo } from "@/state/store";

/** What a Cloud's AI's last status read says of its sign-in. Unknown while it was not read, could not finish, or the AI
 * is not there to sign in to. */
export function cloudSignInState(engine: InstanceInfo | undefined): "signed-out" | "signed-in" | "unknown" {
  if (engine && !engine.readOnly && engineSignedOut(engine)) return "signed-out";
  const snapshot = engine?.snapshot;
  return snapshot?.state === "available" && snapshot.authenticated === true && snapshot.unverified !== true && snapshot.busy !== true ? "signed-in" : "unknown";
}

/** Who on a Cloud is shown that its AIs need signing in: the owner and a team's admins, who can sign them in. */
export function seesCloudSignIn(viewer: WelcomeViewer | null): boolean {
  return Boolean(viewer?.cloudHome && viewer.canSave && viewer.teamRole !== "member");
}

/** The AI the first of `bots` that needs one is waiting on to be signed in, or none. */
export function signInWanted(bots: readonly Pick<Bot, "hidden" | "modelSelection">[], instances: readonly InstanceInfo[]): InstanceInfo | undefined {
  for (const bot of bots) {
    if (bot.hidden) continue;
    const engine = instances.find((instance) => instance.instanceId === bot.modelSelection?.instanceId);
    if (cloudSignInState(engine) === "signed-out") return engine;
  }
  return undefined;
}

/** Who this page is for, as the app's shell read it once: null until known, and outside the shell. */
export const PageViewerContext = createContext<WelcomeViewer | null>(null);
