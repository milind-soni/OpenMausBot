// When the key may not use the small model a turn started on, quick-model-fallback.ts runs the turn again. This says on
// which model, and keeps the thread, its message and the session record on the model that answers.
import type { ModelSelection } from "../contracts.ts";
import type { Handoffs } from "../delta-context.ts";
import type { BotRecord, Store, TaskRecord } from "../store.ts";
import type { createResumeCheck } from "./resume-check.ts";

export interface RefusedModelRetryDeps {
  store: Pick<Store, "patchMessage" | "switchTaskModel">;
  botForThread(botId: string, threadId: string): Pick<BotRecord, "modelSelection"> | null;
  requestOwners: { get(threadId: string): { generation: string; dispatchedSelection?: ModelSelection } | undefined };
  handoffs: Pick<Handoffs, "dispatching">;
  sessionConfigFor: ReturnType<typeof createResumeCheck>["sessionConfigFor"];
}

export function createRefusedModelRetry(deps: RefusedModelRetryDeps) {
  const { store } = deps;

  /** The bot's own model, or for a swarm part the model of the chat that asked. */
  function retryOn(bot: BotRecord, task: Pick<TaskRecord, "openedBy">, instanceId: string, turn: { model: string; quickModel?: string; peerAsk: boolean }): ModelSelection | undefined {
    if (turn.quickModel) return bot.modelSelection;
    const swarmChat = turn.peerAsk && task.openedBy?.burstId ? task.openedBy.threadId : undefined;
    const chatModel = swarmChat ? deps.botForThread(bot.id, swarmChat)?.modelSelection : undefined;
    return chatModel?.instanceId === instanceId && chatModel.model !== turn.model ? chatModel : undefined;
  }

  /** `quickMessageId`: the message that names the small model. `codexSoul`: set when the next turn resumes this Codex session. */
  function runsAgain(bot: BotRecord, own: ModelSelection, turn: { threadId: string; generation: string; quickMessageId?: string; codexSoul?: { soul?: string } }): void {
    const { threadId, generation } = turn;
    if (turn.quickMessageId) store.patchMessage(threadId, turn.quickMessageId, { quickModel: undefined });
    else {
      store.switchTaskModel(bot.id, threadId, own, false, false);
      const owner = deps.requestOwners.get(threadId);
      if (owner?.generation === generation) owner.dispatchedSelection = own;
    }
    if (turn.codexSoul) {
      deps.handoffs.dispatching(threadId, generation, {
        model: own.model || null,
        effort: own.effort ?? null,
        config: deps.sessionConfigFor(bot, "codex", own.model, own.effort)(turn.codexSoul.soul),
      });
    }
  }

  return { retryOn, runsAgain };
}
