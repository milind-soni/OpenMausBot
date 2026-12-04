import type { ModelSelection } from "./contracts.ts";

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
