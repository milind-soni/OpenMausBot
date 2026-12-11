import { describe, expect, it } from "vitest";
import { AcpToolTracker, acpToolDetailFields, acpToolEndEvents } from "./tool-items.ts";

const shot = { status: "completed", content: [{ type: "image", data: "aW1n", mimeType: "image/png" }] };
const mounted = new Set(["computer", "browser", "agents"]);
const images = (events: ReturnType<typeof acpToolEndEvents>) => events.filter((e) => e.itemType === "assistant_image");

describe("acpToolEndEvents", () => {
  it("lands a custom tool's image, and a same-named server OpenMausBot did not mount", () => {
    expect(images(acpToolEndEvents({ ...shot, title: "mcp__omarchy-bridge__screenshot" }, "a", new Set(), { ids: new Set(), servers: mounted }))).toHaveLength(1);
    expect(images(acpToolEndEvents({ ...shot, title: "mcp__computer__screenshot" }, "a", new Set(), { ids: new Set(), servers: new Set() }))).toHaveLength(1);
  });

  it("adds no image for OpenMausBot's own computer or browser call, named by the update or when it started", () => {
    expect(images(acpToolEndEvents({ ...shot, title: "mcp__computer__screenshot" }, "a", new Set(), { ids: new Set(), servers: mounted }))).toEqual([]);
    const own = new Set(["b"]);
    expect(acpToolEndEvents(shot, "b", new Set(), { ids: own, servers: mounted })).toEqual([expect.objectContaining({ itemType: "tool", itemId: "b", ok: true })]);
    expect(own.has("b")).toBe(false);
  });
});

describe("AcpToolTracker", () => {
  it("emits item.updated when a generic tool_call gains details and skips empty or ended updates", () => {
    const tracker = new AcpToolTracker();
    const ended = new Set<string>();
    expect(tracker.start("c1", { title: "shell", rawInput: { cwd: "/w" } })).toEqual({
      title: "shell",
      input: "{\n  \"cwd\": \"/w\"\n}",
    });
    expect(tracker.update("c1", { title: "grep -n foo notes.md", rawInput: { command: "grep -n foo notes.md", cwd: "/w" } }, ended)).toEqual({
      type: "item.updated",
      itemType: "tool",
      itemId: "c1",
      title: "grep -n foo notes.md",
      summary: "grep -n foo notes.md",
      input: "{\n  \"command\": \"grep -n foo notes.md\",\n  \"cwd\": \"/w\"\n}",
    });
    expect(tracker.update("c1", { title: "shell", rawInput: {} }, ended)).toBeNull();
    expect(tracker.update("unknown", { title: "Read", rawInput: { path: "/a" } }, ended)).toBeNull();
    ended.add("c1");
    expect(tracker.update("c1", { title: "ls", rawInput: { command: "ls" } }, ended)).toBeNull();
  });

  it("preserves location targets on updates even when rawInput already carries other fields like cwd", () => {
    const tracker = new AcpToolTracker();
    const ended = new Set<string>();
    tracker.start("r1", { title: "Read", rawInput: { cwd: "/work" } });
    const update = tracker.update("r1", { title: "Read", rawInput: { cwd: "/work" }, locations: [{ path: "/work/notes.md" }] }, ended);
    expect(update).not.toBeNull();
    expect(update?.input).toContain("/work/notes.md");
    expect(update?.input).toContain("/work");
  });

  it("falls back to locations when rawInput is empty and redacts secrets before cutting", () => {
    const fields = acpToolDetailFields({ title: "Read", rawInput: {}, locations: [{ path: "/work/README.md" }] });
    expect(fields.input).toContain("/work/README.md");
    const token = "ghp_" + "a".repeat(36);
    const secretFields = acpToolDetailFields({ title: "shell", rawInput: { command: "x".repeat(72) + " " + token } });
    expect(secretFields.title).not.toContain("ghp_");
    expect(secretFields.summary).not.toContain("ghp_");
  });
});
