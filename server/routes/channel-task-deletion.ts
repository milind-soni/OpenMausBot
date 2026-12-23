import type { RequestAuth } from "../request-auth.ts";
import type { ChannelRouteDeps } from "./channels.ts";

export function channelTaskDeletion(deps: ChannelRouteDeps) {
  const { store, phoneSecretSubmissions, groupThreadIsWorking, cloudThreadRefusal, stagedSkillCleanupsForThread,
    lastReply, clearTurnDigestState, skillReview, revokeInternalCapabilitiesForThread, rejectDeletedThreadSkillStages } = deps;
  const deleteRefusal = (auth: RequestAuth, groupId: string, threadId: string): { status: 403 | 404 | 409; error: string } | null => {
    if (phoneSecretSubmissions.hasThread(threadId)) {
      return { status: 409, error: "this task is securely saving a credential — try again when it finishes" };
    }
    if (groupThreadIsWorking(groupId, threadId)) return { status: 409, error: "this task is running — stop it first" };
    if (!store.groupTaskByThread(groupId, threadId)) return { status: 404, error: "no such channel task" };
    const notYours = cloudThreadRefusal(auth, threadId);
    return notYours ? { status: 403, error: notYours } : null;
  };
  const deleteGroupTasks = (groupId: string, threadIds: string[]) => {
    const stagedSkillCleanups = new Map(threadIds.map((threadId) => [threadId, stagedSkillCleanupsForThread(threadId)]));
    const result = store.deleteGroupTasks(groupId, threadIds);
    for (const threadId of result?.deleted ?? []) {
      lastReply.delete(threadId);
      clearTurnDigestState(threadId);
      skillReview.dropThread(threadId);
      revokeInternalCapabilitiesForThread(threadId);
      rejectDeletedThreadSkillStages(stagedSkillCleanups.get(threadId) ?? []);
    }
    return result;
  };
  return { deleteRefusal, deleteGroupTasks };
}
