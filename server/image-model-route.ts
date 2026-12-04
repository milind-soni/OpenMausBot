import type { ModelSelection, ProviderInstance } from "./contracts.ts";
import type { Message } from "./store.ts";
import { extractContinuationImages, extractTurnImages } from "./turn-images.ts";

export function selectionForInitialMedia(
  bot: { modelSelection: ModelSelection; imageModelSelection?: ModelSelection },
  mediaPresent: boolean,
): ModelSelection {
  return mediaPresent && bot.imageModelSelection ? bot.imageModelSelection : bot.modelSelection;
}

export function botForInitialMedia<T extends { modelSelection: ModelSelection; imageModelSelection?: ModelSelection }>(bot: T, mediaPresent: boolean): T {
  const selection = selectionForInitialMedia(bot, mediaPresent);
  return selection === bot.modelSelection ? bot : { ...bot, modelSelection: structuredClone(selection) };
}

export function beginTurnBot<T extends { modelSelection: ModelSelection; imageModelSelection?: ModelSelection }>(bot: T, text: string) {
  const resolved = extractTurnImages(text);
  return { bot: botForInitialMedia(bot, resolved.images.length > 0 || resolved.videos.length > 0), resolved };
}

export function modelAcceptsImageInput(target: ProviderInstance, model: string): boolean {
  if (target.adapter.capabilities.nativeImageInput !== true) return false;
  const listed = target.models.options.find((option) => option.id === model)
    ?? target.models.options.find((option) => option.id === `${model}:latest`);
  return listed !== undefined && listed.local?.vision !== false;
}

const hasMedia = (resolved: { images: readonly unknown[]; videos: readonly unknown[] }) => resolved.images.length > 0 || resolved.videos.length > 0;

/** Whether a room turn starts with media: its continuation notes, or the user line it answers. */
export function roomTurnMedia(input: {
  messages: readonly Message[];
  latestUser: Message | undefined;
  cardContinuation: string | undefined;
  continuationTexts: readonly (string | undefined)[];
  burstIds: ReadonlySet<string>;
  replayRequestMedia: boolean;
}): { hasMedia: boolean; requestMedia: boolean } {
  const continuationHasMedia = [input.cardContinuation, ...input.continuationTexts].some((text) => hasMedia(extractContinuationImages(text, true)));
  const requestMedia = input.replayRequestMedia && Boolean(input.latestUser?.text && hasMedia(extractTurnImages(input.latestUser.text)));
  const initialMedia = continuationHasMedia || requestMedia || (!input.cardContinuation && input.messages.some((message) =>
    message.role === "user" && message.kind === "text" && message.text &&
    (message.id === input.latestUser?.id || (message.queueId !== undefined && input.burstIds.has(message.queueId))) &&
    hasMedia(extractTurnImages(message.text))));
  return { hasMedia: initialMedia, requestMedia };
}

/** The media a turn takes from its latest user line, or none when a continuation or a burst already carried it. */
export function latestTurnImages(latestUser: Message | undefined, cardContinuation: string | undefined, requestMedia: boolean, latestInBurst: boolean) {
  return latestUser?.text && (!cardContinuation || requestMedia) && !latestInBurst
    ? extractTurnImages(latestUser.text) : { text: latestUser?.text ?? "", images: [], videos: [] };
}
