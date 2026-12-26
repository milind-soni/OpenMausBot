import { isHandoff, signInCardWaits } from "../../shared/sign-in-request";
import type { Message } from "@/state/store";

/** A site sign-in card that still waits. A handoff card keeps its place in the chat, live picture and all. */
export function isPinnedSignIn(message: Message): boolean {
  return message.kind === "signin" && message.signIn !== undefined && !isHandoff(message.signIn) && signInCardWaits(message.signIn);
}
