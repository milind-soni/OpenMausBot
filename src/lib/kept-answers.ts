// What a person has filled in on a question card and not sent. Security: in this page's memory only, never in the
// browser's storage. Leaving out secrets is a best effort: one asked for in unusual words stays until the question closes
// or the page reloads.
import type { ServerFrame } from "../../shared/wire";
import type { Message } from "@/state/store";
import { listenLiveFrames } from "./live-events";
import { placeKeyOf } from "../../shared/place-ids";
import { decidedByBot, questionWaits } from "./question-card";
import { onSessionEnded } from "./session-ended";

/** `card`: the card's own answers. `inbox`: the inbox panel's. `own`: the person's answer to a question a bot decided. */
export type AnswerPart = "card" | "inbox" | "own";
/** A conversation of another place carries that place in its id. */
export interface AnswerSpot { threadId: string; requestId: string; part: AnswerPart }

export const MAX_KEPT_ANSWERS = 200;
const kept = new Map<string, AnswerSpot & { value: unknown }>();
const keyOf = ({ threadId, requestId, part }: AnswerSpot) => JSON.stringify([threadId, requestId, part]);

export const keptAnswer = (spot: AnswerSpot): unknown => kept.get(keyOf(spot))?.value;

export function keepAnswer(spot: AnswerSpot, value: unknown): void {
  const key = keyOf(spot);
  kept.delete(key);
  if (value === undefined) return;
  kept.set(key, { ...spot, value });
  if (kept.size > MAX_KEPT_ANSWERS) kept.delete(kept.keys().next().value!);
}

function forget(gone: (spot: AnswerSpot) => boolean): void {
  for (const [key, spot] of kept) if (gone(spot)) kept.delete(key);
}

export const forgetKeptAnswers = (): void => kept.clear();

/** Whether a card still takes what was written in that part of it. */
export const takesAnswer = (card: NonNullable<Message["card"]>, part: AnswerPart): boolean => (part === "own" ? decidedByBot(card) : questionWaits(card));

/** A question and its copy in the inbox stand in two conversations of one place and share the request. */
function forgetSettled(threadId: string, card: Message["card"]): void {
  if (!card?.requestId) return;
  forget((spot) => spot.requestId === card.requestId && placeKeyOf(spot.threadId) === placeKeyOf(threadId) && !takesAnswer(card, spot.part));
}

function onFrame(frame: ServerFrame): void {
  if (frame.kind === "message" || frame.kind === "message.patch") forgetSettled(frame.threadId, (frame.message as Message | undefined)?.card);
  else if (frame.kind === "thread.deleted") forget((spot) => frame.threadIds.includes(spot.threadId));
}

/** Forgets what is settled, on whatever device, what is deleted, and everything once another account is in use. */
export function followKeptAnswers(): () => void {
  const accounts = window.ogb?.accounts;
  let signedIn: string | null | undefined;
  const readAccount = () => void accounts?.list().then(({ active }) => {
    const now = active?.id ?? null;
    if (signedIn !== undefined && signedIn !== now) forgetKeptAnswers();
    signedIn = now;
  }).catch(() => {});
  readAccount();
  const stops = [listenLiveFrames({ onFrame }), onSessionEnded(forgetKeptAnswers), accounts?.onChanged(readAccount)];
  return () => { for (const stop of stops) stop?.(); forgetKeptAnswers(); };
}
