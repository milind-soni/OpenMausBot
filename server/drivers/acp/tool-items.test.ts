import { describe, expect, it } from "vitest";
import { AcpToolTracker, acpToolDetailFields, acpToolEndEvents } from "./tool-items.ts";
import { ToolCallDetails } from "./tool-call-details.ts";
import { toolReceipt } from "../../host/result-check.ts";
import { toolStep } from "../../step-summary.ts";

const shot = { status: "completed", content: [{ type: "image", data: "aW1n", mimeType: "image/png" }] };
const mounted = new Set(["computer", "browser", "agents"]);
const images = (events: ReturnType<typeof acpToolEndEvents>) => events.filter((e) => e.itemType === "assistant_image");

describe("acpToolEndEvents", () => {
  it.each(["partial", "unknown", "pending", "missing_data"])("does not let retained verified output override final %s content", status => {
    const calls = new ToolCallDetails();
    calls.record({ toolCallId: "verify", rawOutput: { result: "verified" } });
    const update = { toolCallId: "verify", status: "completed", content: [{ type: "content", content: { type: "text", text: JSON.stringify({ result: status, verified: false }) } }] };
    const completed = acpToolEndEvents({ ...update, ...calls.merged(update) }, "verify", new Set(), { ids: new Set(), servers: mounted })[0];
    expect(completed).toMatchObject({ resultReceipt: status === "unknown" ? "uncertain" : status === "missing_data" ? "blocked" : status });
    const failed = acpToolEndEvents({ ...calls.merged(update), status: "failed" }, "verify", new Set(), { ids: new Set(), servers: mounted })[0];
    expect(failed).toMatchObject({ ok: false, resultReceipt: status === "partial" ? "failed" : status === "unknown" ? "uncertain" : status === "missing_data" ? "blocked" : status });
  });
  it.each([["unknown", "uncertain"], ["blocked", "blocked"], ["pending", "pending"], ["partial", "failed"], ["verified", "failed"]])("uses final %s content on a failed call", (result, expected) => {
    const content = [{ type: "text", text: JSON.stringify({ result }) }];
    const update = { status: "failed", rawOutput: { result: "verified" }, content };
    expect(acpToolEndEvents(update, "verify", new Set(), { ids: new Set(), servers: mounted })[0])
      .toMatchObject({ ok: false, resultReceipt: expected });
  });

  it("keeps failed partial calls as failures", () => {
    expect(acpToolEndEvents({ status: "failed", rawOutput: { result: "partial", verified: false } }, "verify", new Set(), { ids: new Set(), servers: mounted })[0])
      .toMatchObject({ ok: false, resultReceipt: "failed" });
  });
  it.each(["content", "rawOutput"])("retains earlier %s on a status-only completion", field => {
    const calls = new ToolCallDetails();
    const block = { type: "content", content: { type: "text", text: '{"result":"verified"}' } };
    calls.record({ toolCallId: "verify", [field]: field === "content" ? [block] : { result: "verified" } });
    const update = { toolCallId: "verify", status: "completed" };
    const events = acpToolEndEvents({ ...update, ...calls.merged(update) }, "verify", new Set(), { ids: new Set(), servers: mounted });
    expect(events[0]).toMatchObject({ resultReceipt: "verified" });
    expect(acpToolEndEvents({ status: "completed", content: [block, block] }, "double", new Set(), { ids: new Set(), servers: mounted })[0]).not.toHaveProperty("resultReceipt");
    const ambiguous = acpToolEndEvents({ status: "completed", rawOutput: { result: "verified" }, content: [block, block] }, "conflict", new Set(), { ids: new Set(), servers: mounted })[0];
    expect(toolReceipt(ambiguous?.itemType === "tool" ? { name: "verify", output: ambiguous.output, resultReceipt: ambiguous.resultReceipt } : undefined)).toBeUndefined();
  });
  it("lands a custom tool's image, and a same-named server OpenMausBot did not mount", () => {
    expect(images(acpToolEndEvents({ ...shot, title: "mcp__omarchy-bridge__screenshot" }, "a", new Set(), { ids: new Set(), servers: mounted }))).toHaveLength(1);
    expect(images(acpToolEndEvents({ ...shot, title: "mcp__computer__screenshot" }, "a", new Set(), { ids: new Set(), servers: new Set() }))).toHaveLength(1);
  });

  it("adds no image for OpenMausBot's own computer or browser call, named by the update or when it started", () => {
    expect(images(acpToolEndEvents({ ...shot, title: "mcp__computer__screenshot" }, "a", new Set(), { ids: new Set(), servers: mounted }))).toEqual([]);
    expect(images(acpToolEndEvents({ ...shot, title: "browser.screenshot" }, "a", new Set(), { ids: new Set(), servers: mounted }))).toEqual([]);
    const own = new Set(["b"]);
    expect(acpToolEndEvents(shot, "b", new Set(), { ids: own, servers: mounted })).toEqual([expect.objectContaining({ itemType: "tool", itemId: "b", ok: true })]);
    expect(own.has("b")).toBe(false);
  });

  it("lands ACP-wrapped content images and falls back to rawOutput when content carries no images", () => {
    const wrapped = { status: "completed", content: [{ type: "content", content: { type: "image", data: "aW1n", mimeType: "image/png" } }] };
    expect(images(acpToolEndEvents({ ...wrapped, title: "omarchy-bridge.screenshot" }, "a", new Set(), { ids: new Set(), servers: mounted })))
      .toEqual([{ type: "item.completed", itemType: "assistant_image", data: "aW1n", fromTool: true }]);
    expect(images(acpToolEndEvents({ ...wrapped, title: "browser.screenshot" }, "b", new Set(), { ids: new Set(), servers: new Set() })))
      .toEqual([{ type: "item.completed", itemType: "assistant_image", data: "aW1n", fromTool: true }]);
    expect(images(acpToolEndEvents({ ...wrapped, title: "browser.screenshot" }, "c", new Set(), { ids: new Set(), servers: mounted }))).toEqual([]);

    const textWithRaw = {
      status: "completed",
      title: "mcp__omarchy-bridge__screenshot",
      content: [{ type: "content", content: { type: "text", text: "saved" } }],
      rawOutput: { content: [{ type: "image", data: "cmF3", mimeType: "image/png" }] },
    };
    expect(images(acpToolEndEvents(textWithRaw, "d", new Set(), { ids: new Set(), servers: mounted })))
      .toEqual([{ type: "item.completed", itemType: "assistant_image", data: "cmF3", fromTool: true }]);
    expect(images(acpToolEndEvents({ ...textWithRaw, title: "browser.screenshot" }, "e", new Set(), { ids: new Set(), servers: mounted }))).toEqual([]);

    const emptyWithRaw = { status: "completed", title: "mcp__omarchy-bridge__screenshot", content: [], rawOutput: [{ type: "image", data: "cmF3", mimeType: "image/png" }] };
    expect(images(acpToolEndEvents(emptyWithRaw, "f", new Set(), { ids: new Set(), servers: mounted })))
      .toEqual([{ type: "item.completed", itemType: "assistant_image", data: "cmF3", fromTool: true }]);

    const both = { ...wrapped, title: "omarchy-bridge.screenshot", rawOutput: { content: [{ type: "image", data: "cmF3", mimeType: "image/png" }] } };
    expect(images(acpToolEndEvents(both, "g", new Set(), { ids: new Set(), servers: mounted })))
      .toEqual([{ type: "item.completed", itemType: "assistant_image", data: "aW1n", fromTool: true }]);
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

  it("lifts displaySummary from all three wire locations without setting command-only summary on non-shell tools", () => {
    const fromArgs = acpToolDetailFields({
      title: "Run mcp_probe_fixture_probe_lookup",
      args: { key: "alpha", toolSummary: "Fixture alpha lookup" },
      rawInput: { key: "alpha" },
    });
    expect(fromArgs.displaySummary).toBe("Fixture alpha lookup");
    expect(fromArgs.summary).toBeUndefined();

    const fromRawInput = acpToolDetailFields({
      title: "Run mcp_probe_fixture_probe_plain",
      rawInput: { path: "hello.txt", toolSummary: "Check hello.txt for sentinel" },
    });
    expect(fromRawInput.displaySummary).toBe("Check hello.txt for sentinel");
    expect(fromRawInput.summary).toBeUndefined();

    const fromGrokUseTool = acpToolDetailFields({
      title: "use_tool",
      rawInput: { tool_name: "probe_fixture__probe_lookup", tool_input: { key: "alpha", toolSummary: "Grok alpha lookup" } },
    });
    expect(fromGrokUseTool.displaySummary).toBe("Grok alpha lookup");
    expect(fromGrokUseTool.summary).toBeUndefined();

    const shellWithSummary = acpToolDetailFields({
      title: "echo ok",
      rawInput: { CommandLine: "echo ok", toolSummary: "Run echo ok" },
    });
    expect(shellWithSummary.summary).toBe("echo ok");
    expect(shellWithSummary.displaySummary).toBe("Run echo ok");
  });

  it("keeps a read with command-shaped arguments a read across sparse updates", () => {
    const tracker = new AcpToolTracker();
    const rawInput = { path: "notes.md", command: "read notes.md", toolSummary: "Inspect notes" };
    const start = tracker.start("r", { kind: "read", title: "Read", rawInput });
    const update = tracker.update("r", { rawInput: { path: "notes.md", command: "Read" } }, new Set());
    for (const item of [start, update]) {
      expect(item).toMatchObject({ title: "Read", displaySummary: "Inspect notes" });
      expect(item).not.toHaveProperty("summary");
      expect(toolStep(item!)).toEqual({ activity: "read", target: "notes.md" });
    }
    expect(acpToolDetailFields({ kind: "other", title: "lookup", rawInput: { command: "lookup" } })).not.toHaveProperty("summary");
    expect(acpToolDetailFields({ kind: "execute", title: "Run", rawInput: { command: "echo ok" } }))
      .toMatchObject({ title: "echo ok", summary: "echo ok" });
  });

  it("enriches delayed displaySummary and never downgrades an already-present displaySummary or summary", () => {
    const tracker = new AcpToolTracker();
    const ended = new Set<string>();
    expect(tracker.start("m1", { title: "use_tool", rawInput: { tool_name: "probe_fixture__probe_lookup" } })).toEqual({
      title: "use_tool",
      input: "{\n  \"tool_name\": \"probe_fixture__probe_lookup\"\n}",
    });
    const enriched = tracker.update("m1", {
      title: "probe_fixture__probe_lookup",
      rawInput: { tool_name: "probe_fixture__probe_lookup", tool_input: { toolSummary: "Fixture alpha lookup" } },
    }, ended);
    expect(enriched).toMatchObject({
      type: "item.updated",
      itemType: "tool",
      itemId: "m1",
      title: "probe_fixture__probe_lookup",
      displaySummary: "Fixture alpha lookup",
    });
    expect(enriched?.summary).toBeUndefined();
    expect(tracker.update("m1", { title: "probe_fixture__probe_lookup", rawInput: {} }, ended)).toBeNull();
    const withLocation = tracker.update("m1", { title: "probe_fixture__probe_lookup", locations: [{ path: "/w/a.ts" }] }, ended);
    expect(withLocation?.displaySummary).toBe("Fixture alpha lookup");
  });

  it("redacts secrets in extracted displaySummary before bounding", () => {
    const token = `ghp_${"b".repeat(36)}`;
    const fields = acpToolDetailFields({
      title: "mcp__notes__fetch",
      rawInput: { toolSummary: `Read token ${token} from notes` },
    });
    expect(fields.displaySummary).toBeDefined();
    expect(fields.displaySummary).not.toContain(token);
    expect(fields.displaySummary).not.toContain("ghp_");
    expect(fields.summary).toBeUndefined();
  });
});
