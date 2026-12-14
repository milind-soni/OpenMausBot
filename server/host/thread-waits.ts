import type { Store } from "../store.ts";
import { threadWaitState, type ThreadWaitTarget } from "../wait-thread.ts";

export function createThreadWaitHost(deps: {
  store: Pick<Store, "botByThread" | "messagesFor" | "activePath">;
  directChat(botId: string, threadId: string): boolean;
  readable(source: string, target: string): boolean;
  current(threadId: string): string | undefined;
  busy(botId: string, threadId: string): boolean;
}) {
  const target = (source: string, threadId: string, messageId?: string) => {
    const bot = deps.store.botByThread(threadId);
    if (!bot || !deps.directChat(bot.id, threadId) || !deps.readable(source, threadId)) return null;
    const request = messageId ? deps.store.messagesFor(threadId).find(message => message.id === messageId) : deps.store.activePath(threadId).findLast(message => message.role === "user" && !message.steered && !message.peerAsk && !message.peopleOnly);
    return request?.role === "user" && !request.peerAsk && !request.steered ? { botId: bot.id, threadId, messageId: request.id } : null;
  };
  return {
    target,
    state(condition: ThreadWaitTarget, source: string) {
      if (!target(source, condition.threadId, condition.messageId)) return "missing" as const;
      return threadWaitState(deps.store.messagesFor(condition.threadId), condition.messageId, deps.current(condition.threadId), deps.busy(condition.botId, condition.threadId));
    },
  };
}
