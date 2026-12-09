interface PendingToolMessages {
  instanceId?: string;
  messages: Map<string, string>;
}

type ToolMessagesByTurn = Map<string, PendingToolMessages>;

export function createToolTurnMessages() {
  const threads = new Map<string, ToolMessagesByTurn>();

  function start(threadId: string, turnId: string | undefined, itemId: string, messageId: string, instanceId?: string): void {
    if (turnId === undefined) return;
    const turns: ToolMessagesByTurn = threads.get(threadId) ?? new Map();
    const pending = turns.get(turnId) ?? { instanceId, messages: new Map<string, string>() };
    pending.messages.set(itemId, messageId);
    turns.set(turnId, pending);
    threads.set(threadId, turns);
  }

  function end(threadId: string, turnId: string | undefined): void {
    if (turnId === undefined) return;
    const turns = threads.get(threadId);
    if (!turns) return;
    turns.delete(turnId);
    if (turns.size === 0) threads.delete(threadId);
  }

  function take(threadId: string, turnId: string | undefined, itemId: string): string | undefined {
    if (turnId === undefined) return undefined;
    const messages = threads.get(threadId)?.get(turnId)?.messages;
    const messageId = messages?.get(itemId);
    if (messages?.delete(itemId) && messages.size === 0) end(threadId, turnId);
    return messageId;
  }

  function retire(turnId: string): void {
    for (const threadId of threads.keys()) end(threadId, turnId);
  }

  function detach(instanceId: string): void {
    for (const [threadId, turns] of threads) {
      for (const [turnId, pending] of turns) {
        if (pending.instanceId === instanceId) end(threadId, turnId);
      }
    }
  }

  return { start, take, end, retire, detach };
}
