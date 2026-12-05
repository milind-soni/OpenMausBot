import { supportsApprovalMode } from "../shared/approval-mode.ts";
import { recoveryCapabilityError } from "./automatic-recovery.ts";
import type { ModelSelection } from "./contracts.ts";
import { imageRouteChoice, type ImageRouteEngine } from "./image-route.ts";

export interface ImageRouteTurnHost {
  engine(id: string): ImageRouteEngine | undefined;
  changing(id: string): boolean;
  refusal(selection: ModelSelection): string | null;
  fallback(threadId: string): void;
}

/** The route a turn uses: throws a 409 refusal, reports a fallback, and otherwise returns the bot's selection. */
export function chooseImageRoute(
  bot: { modelSelection: ModelSelection; imageModelSelection?: ModelSelection },
  task: { modelSelection?: ModelSelection },
  images: number,
  host: ImageRouteTurnHost,
  approvalMode: Parameters<typeof supportsApprovalMode>[1],
  threadId: string,
): ModelSelection {
  const choice = imageRouteChoice({
    bot, task, images, engine: host.engine,
    supportsApproval: (selection) => supportsApprovalMode(host.engine(selection.instanceId)?.driverKind, approvalMode),
    compatible: (route, primary) => !recoveryCapabilityError(route, primary),
  });
  if (choice.kind === "refuse") throw Object.assign(new Error(choice.reason), { status: 409, code: "image_route" });
  if (choice.kind === "fallback") host.fallback(threadId);
  const selection = choice.kind === "route" ? choice.selection : bot.modelSelection;
  if (selection.instanceId !== bot.modelSelection.instanceId && host.changing(selection.instanceId)) {
    throw Object.assign(new Error("this provider account is being updated — try again shortly"), { status: 409, code: "settling" });
  }
  const refusal = host.refusal(selection);
  if (refusal) throw Object.assign(new Error(refusal), { status: 409 });
  return selection;
}
