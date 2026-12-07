import { extractMcpImages, isOwnScreenToolName } from "../../mcp-tool-images.ts";
import { toolDetailPreview } from "../../tool-summary.ts";

export type AcpToolEndEvent = { type: "item.completed" } & (
  | { itemType: "tool"; itemId: string | undefined; ok: boolean; output?: string }
  | { itemType: "assistant_image"; data: string; fromTool: true }
  | { itemType: "assistant_image"; data: string; alt: string }
);

/**
 * The events that end a finished tool item: its completion, then any images its result carries. An item already in
 * `ended` gets none, and an item that ends here joins it: ACP v1 lets an update name a tool call that already finished.
 * OpenMausBot's own computer/browser calls (named by this update or listed in `own.ids` when they started) add no images.
 * `made` reads the images the engine's own media tool made (the bot's, not a tool result's), counted like any it makes.
 */
export function acpToolEndEvents(
  update: { status?: unknown; rawOutput?: unknown; content?: unknown; title?: unknown },
  itemId: string | undefined,
  ended: Set<string>,
  own: { ids: Set<string>; servers: ReadonlySet<string> },
  made?: (update: { rawOutput?: unknown; content?: unknown }) => string[],
): AcpToolEndEvent[] {
  if (itemId !== undefined) {
    if (ended.has(itemId)) return [];
    ended.add(itemId);
  }
  const ownScreen = (itemId !== undefined && own.ids.delete(itemId)) || isOwnScreenToolName(update.title, own.servers);
  const madeImages = update.status === "failed" ? [] : made?.(update) ?? [];
  return [
    { type: "item.completed", itemType: "tool", itemId, ok: update.status !== "failed", output: toolDetailPreview(update.rawOutput ?? update.content) },
    ...madeImages.length
      ? madeImages.map((data): AcpToolEndEvent => ({ type: "item.completed", itemType: "assistant_image", data, alt: "Generated image" }))
      : (ownScreen ? [] : extractMcpImages(update.content ?? update.rawOutput)).map((img): AcpToolEndEvent => ({ type: "item.completed", itemType: "assistant_image", data: img.data, fromTool: true })),
  ];
}
