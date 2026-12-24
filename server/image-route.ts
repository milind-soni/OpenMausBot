import { allowsImageInput, type ImageInputModel } from "../shared/image-input.ts";
import { sameModelSelection } from "../shared/thread-model.ts";
import type { ModelSelection, ProviderAdapter } from "./contracts.ts";

/** The engine facts an image route needs, without the registry. */
export interface ImageRouteEngine {
  driverKind: string;
  capabilities: ProviderAdapter["capabilities"];
  /** The models the engine offers now, when known. */
  models?: readonly ImageInputModel[];
  /** False when the engine is switched off or its last read said unavailable. */
  available?: boolean;
}

export interface ImageRouteChoiceInput {
  bot: { modelSelection: ModelSelection; imageModelSelection?: ModelSelection };
  task: { modelSelection?: ModelSelection };
  images: number;
  engine: (instanceId: string) => ImageRouteEngine | undefined;
  /** Whether this engine can keep the bot's current approval level; the same rule the route applies at save time. */
  supportsApproval: (selection: ModelSelection) => boolean;
  /** Whether the route can keep the bot's project folder and tools; `recoveryCapabilityError` answers this. */
  compatible: (route: ImageRouteEngine, primary: ImageRouteEngine) => boolean;
}

export type ImageRouteChoice =
  | { kind: "none" }
  | { kind: "route"; selection: ModelSelection }
  | { kind: "fallback"; selection: ModelSelection; reason: string }
  | { kind: "refuse"; reason: string };

/** A thread's own model always wins. A bot's image route is used only for an image-bearing turn that would follow the bot's model. */
export function imageRouteChoice(input: ImageRouteChoiceInput): ImageRouteChoice {
  const { bot, task, images, engine } = input;
  if (images <= 0 || task.modelSelection !== undefined) return { kind: "none" };
  const route = bot.imageModelSelection;
  if (!route || sameModelSelection(route, bot.modelSelection)) return { kind: "none" };
  const primary = engine(bot.modelSelection.instanceId);
  const mainTakesImages = primary?.available !== false && primary?.capabilities.images === true && primary.capabilities.nativeImageInput === true
    && allowsImageInput(primary.models?.find((model) => model.id === bot.modelSelection.model));
  const unavailable = (reason: string): ImageRouteChoice => mainTakesImages
    ? { kind: "fallback", selection: bot.modelSelection, reason }
    : { kind: "refuse", reason: `The image model cannot take this turn (${reason}), and the main model cannot receive images.` };
  const target = engine(route.instanceId);
  if (!target || target.available === false) return unavailable("its engine is unavailable");
  if (target.capabilities.images !== true || target.capabilities.nativeImageInput !== true) return unavailable("it does not receive images");
  const selected = target.models?.find((model) => model.id === route.model);
  if (target.models && !selected) return unavailable("its model is no longer offered");
  if (!allowsImageInput(selected)) return unavailable("its model does not receive images");
  if (!input.supportsApproval(route)) return unavailable("it does not support this bot's approval level");
  if (primary && !input.compatible(target, primary)) return unavailable("it cannot use this bot's project folder or tools");
  return { kind: "route", selection: route };
}
