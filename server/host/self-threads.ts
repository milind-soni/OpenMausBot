// Who may open a job on itself with start_thread: work a person, or their routine, asked for in this conversation. A
// teammate's hand-off, or a job the bot opened on itself, finishes its own work: a new thread is a new request, outside
// the depth, budget and stop of the one it would serve, so a chain could grow there without end. This was the rule until
// every hand-off moved onto the runtime (Oct 12), and the tool's description still says it.

export const SELF_THREAD_REFUSAL = "Only a person's own request can open separate threads on yourself, and this turn works on a teammate's hand-off or on a thread you opened yourself. Do the work here, and end with what is still left, so whoever asked can decide. Do not retry.";

/** `handoff`: this turn runs a teammate's hand-off. `requestLine`: the latest line from the user role in this conversation,
 * which a bot's own opening or a teammate's ask marks with `peerAsk`; a person's or a routine's line has none. */
export function selfThreadRefusal({ handoff, requestLine }: { handoff: boolean; requestLine: { peerAsk?: unknown; steered?: boolean; automated?: boolean } | undefined }): string | undefined {
  if (handoff && requestLine?.steered && !requestLine.peerAsk && !requestLine.automated) {
    return "This turn is still handling a teammate's hand-off, so it cannot open a new thread. If the person asked for a new chat, tell them to ask again once this turn ends. Do not retry.";
  }
  return handoff || requestLine?.peerAsk ? SELF_THREAD_REFUSAL : undefined;
}
