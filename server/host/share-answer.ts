// Whether a bot's answer to one requester may also answer another requester's same request (the coordinator's
// shareAnswer): only where the same people see both requesters' conversations, and only when the bot works on both in
// the same folder, since a question about files is answered from the files there. A conversation's own private folder
// starts with nothing of either requester's, so two of those count as one. When either hand-off picked a model, both
// must run on the same model now, effort and variant included, so an answer made on one model never answers a request
// made for another.
import { sep } from "node:path";

import { sameModelSelection } from "../../shared/thread-model.ts";
import type { ModelSelection } from "../../shared/wire.ts";
import type { HandoffView } from "../coordinator.ts";

export interface ShareAnswerDeps {
  /** The conversation a request came from (its requester's), if it is known. */
  askedFrom(node: HandoffView): string | undefined;
  audienceOf(threadId: string): string;
  /** The folder pinned to a bot's conversation: a path, null for its own private folder, undefined while unpinned. */
  pinned(botId: string, threadId: string): string | null | undefined;
  /** The bot's project folder, which an unpinned conversation takes. */
  botFolder(botId: string): string | undefined;
  /** Where conversations' own private folders live. */
  privateFolders: string;
  /** The model the thread runs on now, and whether a hand-off picked its model. */
  model(botId: string, threadId: string): { selection?: ModelSelection; picked: boolean };
}

export function createShareAnswer(deps: ShareAnswerDeps): (first: HandoffView, joiner: HandoffView) => boolean {
  const folder = (node: HandoffView): string | null => {
    const pinned = deps.pinned(node.botId, node.threadId);
    const cwd = pinned === undefined ? deps.botFolder(node.botId) ?? null : pinned;
    return cwd && !cwd.startsWith(deps.privateFolders + sep) ? cwd : null;
  };
  return (first, joiner) => {
    const a = deps.askedFrom(first), b = deps.askedFrom(joiner);
    if (a === undefined || b === undefined || deps.audienceOf(a) !== deps.audienceOf(b) || folder(first) !== folder(joiner)) return false;
    const firstModel = deps.model(first.botId, first.threadId), joinerModel = deps.model(joiner.botId, joiner.threadId);
    if (!firstModel.picked && !joinerModel.picked) return true;
    return firstModel.selection !== undefined && joinerModel.selection !== undefined && sameModelSelection(firstModel.selection, joinerModel.selection);
  };
}
