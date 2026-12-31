// A follow-up sent while a bot works is a modification of that task. The model
// sees the original request and every modification in order; a later one wins
// where they conflict.

export const MODIFICATION_NOTE =
  "[OpenMausBot: this is a modification of the task already in progress, not a new task. Keep the original request. Apply every modification in order. Where a later modification conflicts with an earlier one or with the original request, the later one wins. The final answer must satisfy the merged intent.]";

export function modificationSteerPrompt(text: string): string {
  const body = text.trim();
  return body ? `${MODIFICATION_NOTE}\n\n${text}` : text;
}

/** The person's words inside a steer the harness wrapped, for fixtures that echo what they were handed. */
export function steeredWords(text: string): string {
  const at = text.indexOf(MODIFICATION_NOTE);
  if (at < 0) return text;
  return `${text.slice(0, at)}${text.slice(at + MODIFICATION_NOTE.length).replace(/^\s+/, "")}`;
}

export function modificationContinuationPrompt(original: string | undefined, modifications: readonly string[]): string {
  const lines = modifications.map((text, index) => `${index + 1}. ${text}`);
  const request = original?.trim() ? original : "(the request this turn was already answering)";
  return [
    "[OpenMausBot: the previous turn ended before these modifications could join it. Continue that task.",
    "Original request:",
    request,
    "Modifications, in order:",
    ...lines,
    "Apply every modification in order. Where a later modification conflicts with an earlier one or with the original request, the later one wins. The final answer must satisfy both the original request and every modification.]",
    "",
    modifications.join("\n\n"),
  ].join("\n");
}

export function originalTaskRequest(
  messages: ReadonlyArray<{ role: string; kind: string; text?: string; steered?: boolean }> | undefined,
): string | undefined {
  if (!messages) return undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "user" && message.kind === "text" && !message.steered && message.text?.trim()) return message.text;
  }
  return undefined;
}

/** A person's own busy send is a modification unless they chose to queue it or restart the turn. */
export function busySendIsModification(followUp: string | undefined, chose: string | undefined): boolean {
  return followUp !== "queue" && followUp !== "restart" && chose !== "queue" && chose !== "restart";
}

export function personBusySendIsModification(followUp: string | undefined, chose: string | undefined, chiefInbox: boolean, personsOwn: boolean, turnCommand: boolean): boolean {
  return busySendIsModification(followUp, chose) && !chiefInbox && personsOwn && !turnCommand;
}

export function endedTurnModificationReceipt<T>(threadId: string, queued: { id: string; queuedAt: number }, message: T | undefined) {
  if (message) return { ok: true as const, threadId, message, steered: true as const };
  return { ok: true as const, queued: true as const, queueId: queued.id, threadId, at: queued.queuedAt, modification: true as const };
}
