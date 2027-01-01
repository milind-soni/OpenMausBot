// A follow-up sent while a bot works is a modification of that task. The model
// sees the original request and every modification in order; a later one wins
// where they conflict.

export const MODIFICATION_NOTE =
  "[OpenMausBot: this is a modification of the task already in progress, not a new task. Keep the original request. Apply every modification in order. Where a later modification conflicts with an earlier one or with the original request, the later one wins. The final answer must satisfy the merged intent.]";

export function modificationSteerPrompt(text: string): string {
  const body = text.trim();
  return body ? `${MODIFICATION_NOTE}\n\n${text}` : text;
}

export function modificationContinuationPrompt(original: string | undefined, modifications: readonly string[]): string {
  const request = original?.replace(/<attached-(?:image|video|file)\b[^>]*>/giu, "").trim();
  return [
    "[OpenMausBot: Apply these changes to the original request in order. Where changes conflict, the later one wins.]",
    "Original request:",
    request || "(the request already in progress)",
    "Modifications, in order:",
    ...modifications.map((text, index) => `${index + 1}. ${text.startsWith("<attached-") ? "\n" : ""}${text}`),
  ].join("\n\n");
}

export function modificationSource(messages: readonly { id: string; role: string; kind: string; steered?: boolean; originalRequestId?: string; peopleOnly?: boolean }[], owner?: { messageId?: string }) {
  const original = messages.findLast(line => line.role === "user" && line.kind === "text" && !line.steered && !line.peopleOnly && (!owner || line.id === owner.messageId));
  return { modification: true as const, originalRequestId: original?.originalRequestId ?? original?.id };
}

/** A person's own busy send is a modification unless they chose to queue it or restart the turn. */
export function busySendIsModification(followUp: string | undefined, chose: string | undefined): boolean {
  return followUp !== "queue" && followUp !== "restart" && chose !== "queue" && chose !== "restart";
}

export function personBusySendIsModification(followUp: string | undefined, chose: string | undefined, chiefInbox: boolean, personsOwn: boolean, turnCommand: boolean): boolean {
  return busySendIsModification(followUp, chose) && !chiefInbox && personsOwn && !turnCommand;
}

export function endedTurnModificationReceipt<T>(threadId: string, queued: { id: string; queuedAt: number }, message: T | undefined) {
  if (message) return { ok: true as const, threadId, message };
  return { ok: true as const, queued: true as const, queueId: queued.id, threadId, at: queued.queuedAt, modification: true as const };
}
