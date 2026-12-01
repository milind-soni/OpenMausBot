// What a verbatim Live call says in the bot's read-aloud voice, exactly as written. LIVE_COPY's lines are instructions to a
// voice model ("Ask the user…"), which read aloud as they stand would be wrong. English only, like LIVE_COPY.
import { spokenApprovalPrompt } from "../shared/live-approval.ts";
import type { OptionCardData } from "../shared/wire.ts";

function brief(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, " ").trim().replace(/[.!?]+$/, "");
  return flat.length <= limit ? flat : `${flat.slice(0, limit).replace(/\s+\S*$/, "")}…`;
}

export const VERBATIM_COPY = {
  goodbye: "Goodbye.",
  notClear: "Sorry, was that a yes or a no?",
  saveFailed: (detail: string) => `I couldn't save that${detail ? `: ${detail}` : "."} Please try again.`,
  permission: (card: OptionCardData) => `${spokenApprovalPrompt(card)} Please say yes or no.`,
  review: (card: OptionCardData) => `I need your decision in the chat: ${brief(card.title || "a proposal", 200)}. Please review it on screen.`,
  question: (card: OptionCardData) => {
    const detail = brief(card.subtitle || card.title, 400);
    const choices = card.options.length ? ` The options are ${card.options.join(", ")}.` : "";
    return `${detail}${detail.endsWith("？") ? "" : "?"}${choices}`;
  },
  connector: (label: string) => `Please connect ${brief(label || "an app", 80)} in the chat, then I can go on.`,
  secret: (label: string) => `Please enter ${brief(label || "a credential", 80)} in the chat on screen, then I can go on. Don't say it aloud.`,
  signIn: (site: string) => `Please sign in to ${brief(site || "a website", 80)} yourself on screen, then press Done in the chat. Don't say a password or code aloud.`,
};

/** Said before an update the bot posts on its own during a call: a teammate's result, a check-back, a routine's post. */
export const UPDATE_LEAD = "Here's an update:";
