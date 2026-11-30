import { describe, expect, it } from "vitest";
import { acpToolEndEvents } from "./tool-items.ts";

const shot = { status: "completed", content: [{ type: "image", data: "aW1n", mimeType: "image/png" }] };
const images = (events: ReturnType<typeof acpToolEndEvents>) => events.filter((e) => e.itemType === "assistant_image");

describe("acpToolEndEvents", () => {
  it("lands a custom tool's image", () => {
    expect(images(acpToolEndEvents({ ...shot, title: "mcp__omarchy-bridge__screenshot" }, "a", new Set(), new Set()))).toHaveLength(1);
  });

  it("adds no image for OpenMausBot's own computer or browser call, named by the update or when it started", () => {
    expect(images(acpToolEndEvents({ ...shot, title: "mcp__computer__screenshot" }, "a", new Set(), new Set()))).toEqual([]);
    const own = new Set(["b"]);
    expect(acpToolEndEvents(shot, "b", new Set(), own)).toEqual([expect.objectContaining({ itemType: "tool", itemId: "b", ok: true })]);
    expect(own.has("b")).toBe(false);
  });
});
