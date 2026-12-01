// What a Live call says of its own. LIVE_COPY's lines are instructions to a voice model ("Ask the user…"); a verbatim call's
// read-aloud voice says VERBATIM_COPY exactly as written instead. English only, like LIVE_COPY.
import {
  LIVE_COPY, spokenApprovalPrompt, spokenConnectorPrompt, spokenQuestionPrompt, spokenReviewPrompt, spokenSecretPrompt, spokenSignInPrompt, type LiveCardKind,
} from "../shared/live-approval.ts";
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

/** What a call says about a card: to the voice model ("voice"), to Codex's voice, or read aloud as written ("verbatim"). */
export function cardPrompt(card: OptionCardData, kind: LiveCardKind, to: "voice" | "codex" | "verbatim"): string {
  if (kind === "review") return to === "verbatim" ? VERBATIM_COPY.review(card) : spokenReviewPrompt(card);
  if (kind === "question") return to === "verbatim" ? VERBATIM_COPY.question(card) : spokenQuestionPrompt(card);
  return to === "codex" ? "The bot needs approval. Review the request in the chat."
    : to === "verbatim" ? VERBATIM_COPY.permission(card) : LIVE_COPY.permissionRequest(spokenApprovalPrompt(card));
}

/** What a call says about an app to connect, a site to sign in to, or a credential to enter, which is never asked for aloud. */
export function setupPrompt(waiting: { connector?: string; signIn?: string; secret?: string }, verbatim: boolean): string {
  if (waiting.connector !== undefined) return verbatim ? VERBATIM_COPY.connector(waiting.connector) : spokenConnectorPrompt(waiting.connector);
  if (waiting.signIn !== undefined) return verbatim ? VERBATIM_COPY.signIn(waiting.signIn) : spokenSignInPrompt(waiting.signIn);
  return verbatim ? VERBATIM_COPY.secret(waiting.secret ?? "") : spokenSecretPrompt(waiting.secret ?? "");
}
