/**
 * React keys for a transcript's rows. A sent message is keyed by its sendId, which its optimistic stand-in and the
 * server's copy share, so the copy replaces the stand-in in place: one row from Enter to the echo, its entrance played
 * once. A reply's streamed and saved rows share its itemId. Rows with an ambiguous key fall back to their ids.
 */
export function transcriptRowKeys(messages: readonly { id: string; sendId?: string; itemId?: string; role?: string; kind?: string }[]): ReadonlyMap<string, string> {
  const owners = new Map<string, string | null>();
  for (const message of messages) {
    const key = message.sendId ? `send:${message.sendId}`
      : message.role === "bot" && message.kind === "text" && message.itemId ? `item:${message.itemId}` : null;
    if (key) owners.set(key, owners.has(key) ? null : message.id);
  }
  const keys = new Map<string, string>();
  for (const [key, id] of owners) if (id !== null) keys.set(id, key);
  return keys;
}
