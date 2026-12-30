/** Withhold provisional output while a field is pinned. Lifecycle events still settle the turn. */
export function mayPublish(
  event: { threadId: string; type: string; itemType?: string },
  allow: (threadId: string, streaming?: boolean) => boolean,
): boolean {
  if (event.type === "content.delta") return allow(event.threadId, true);
  if (event.type === "item.completed" && (event.itemType === "assistant_text" || event.itemType === "assistant_image")) {
    return allow(event.threadId);
  }
  return true;
}
