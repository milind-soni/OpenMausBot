/** Diagnostic responses keep resume metadata but not the provider's full conversation history. */
export function withoutThreadTurns(message: any): unknown {
  if (!Array.isArray(message?.result?.thread?.turns)) return message;
  const { turns, ...thread } = message.result.thread;
  return {
    ...message,
    result: { ...message.result, thread: { ...thread, turnsOmitted: turns.length } },
  };
}
