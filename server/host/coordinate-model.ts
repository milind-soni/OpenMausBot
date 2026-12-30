import { sameModelSelection } from "../../shared/thread-model.ts";
import type { ModelSelection } from "../../shared/wire.ts";
import type { BotRecord, TaskRecord } from "../store.ts";
import type { NewThreadLevel } from "../task-record.ts";

export type CoordinateModelCheck = { ok: true; selection: ModelSelection } | { ok: false; error: string };

export function samePickedModel(choice: ModelSelection | undefined, task: Pick<TaskRecord, "openedBy"> | undefined): boolean {
  return choice !== undefined && sameModelSelection(task?.openedBy?.pickedModel, choice);
}

/** Whether the thread still runs on the model its hand-off chose: a turn of that hand-off then never recovers onto another one. */
export function pickedHandoffOnChosenModel(task: Pick<TaskRecord, "modelSelection" | "openedBy"> | undefined): boolean {
  const picked = task?.openedBy?.pickedModel;
  return picked !== undefined && sameModelSelection(task?.modelSelection, picked);
}

export function coordinateModelChoice(
  call: { modelSelection?: unknown; thread: string; answers?: string; amend?: boolean },
  options: { inRoom: boolean; check(raw: unknown): CoordinateModelCheck },
): { selection?: ModelSelection; error?: string } {
  if (call.modelSelection === undefined || call.modelSelection === null) return {};
  if (call.thread !== "new") return { error: 'coordinate_bots model_selection works only with thread "new": it picks the model of a new thread on the teammate.' };
  if (call.answers || call.amend) return { error: "coordinate_bots model_selection cannot be combined with answers or amend: it picks the model of a new thread." };
  if (options.inRoom) return { error: "coordinate_bots model_selection works only on a new direct thread, not in a room." };
  const checked = options.check(call.modelSelection);
  return checked.ok ? { selection: checked.selection } : { error: checked.error };
}

export function coordinateRecipientModelRefusal(
  selection: ModelSelection | undefined,
  recipients: readonly BotRecord[],
  refusal: (selection: ModelSelection, bot: BotRecord) => string | null,
): string | null {
  if (!selection) return null;
  for (const bot of recipients) {
    const refused = refusal(selection, bot);
    if (refused) return `coordinate_bots model_selection for @${bot.name}: ${refused}`;
  }
  return null;
}

export function newThreadStart(input: {
  ownThread?: { modelSelection?: ModelSelection; approvalMode?: NewThreadLevel };
  explicit?: ModelSelection;
  fresh: boolean;
  external: boolean;
  consult: boolean;
  recipient: BotRecord;
  address: { botId: string; threadId: string };
  startsOn(bot: BotRecord): { modelSelection?: ModelSelection; approvalMode?: NewThreadLevel };
  approvalFor(bot: BotRecord, selection: ModelSelection): NewThreadLevel | undefined;
  levelFor(bot: BotRecord, selection: ModelSelection, from: { botId: string; threadId: string }): NewThreadLevel | undefined;
  usable(selection: ModelSelection): boolean;
}): { modelSelection?: ModelSelection; approvalMode?: NewThreadLevel; pickedModel?: ModelSelection } {
  const { ownThread, explicit, fresh, recipient, address } = input;
  if (ownThread) return {
    ...(ownThread.modelSelection ? { modelSelection: ownThread.modelSelection } : {}),
    ...(ownThread.approvalMode !== undefined ? { approvalMode: ownThread.approvalMode } : {}),
  };
  const start = input.startsOn(recipient);
  const picked = fresh ? explicit ?? (start.modelSelection && input.usable(start.modelSelection) ? start.modelSelection : undefined) : undefined;
  const pickedApproval = explicit && fresh ? input.approvalFor(recipient, explicit) : start.approvalMode;
  const askCap = (input.external || input.consult) && fresh && Boolean(picked) && pickedApproval === "ask";
  const approvalMode = askCap ? "ask" : input.external || input.consult ? undefined : input.levelFor(recipient, picked ?? recipient.modelSelection, address);
  return {
    ...(picked ? { modelSelection: picked } : {}),
    ...(approvalMode !== undefined ? { approvalMode } : {}),
    ...(explicit && fresh ? { pickedModel: explicit } : {}),
  };
}
