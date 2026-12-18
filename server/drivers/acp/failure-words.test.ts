import { describe, expect, it } from "vitest";
import { acpRuntimeFailure } from "./failure-words.ts";

describe("acpRuntimeFailure: an MCP server that failed to connect at session start", () => {
  it("says the connected apps could not be set up when dsh's composio client fails", () => {
    const error = new Error("Internal error: mcp-client(composio): initial connection or tool synchronization failed (session/new)");
    expect(acpRuntimeFailure(error, "DeepSeek Harness")).toMatchObject({
      message: "Connected apps couldn't be set up, so DeepSeek Harness couldn't start this reply. Try again, or switch this bot to another AI.",
      text: { key: "chat.notice.acpMcpAppsFailed", params: { provider: "DeepSeek Harness" } },
    });
  });

  it("names any other MCP server that could not be set up", () => {
    const error = new Error("mcp-client(github): initial connection or tool synchronization failed");
    expect(acpRuntimeFailure(error, "DeepSeek Harness")).toMatchObject({
      message: "The \"github\" MCP server couldn't be set up, so DeepSeek Harness couldn't start this reply. Try again, or switch this bot to another AI.",
      text: { key: "chat.notice.acpMcpServerFailed", params: { server: "github", provider: "DeepSeek Harness" } },
    });
  });

  it("leaves other errors as they were", () => {
    expect(acpRuntimeFailure(new Error("mcp-client(composio): tool call failed"), "DeepSeek Harness"))
      .toEqual({ message: "mcp-client(composio): tool call failed" });
    expect(acpRuntimeFailure(new Error("Something else broke"), "Grok")).toEqual({ message: "Something else broke" });
  });

  it("keeps the error when the MCP failure is only quoted in other diagnostics", () => {
    const message = "Internal error: model request failed; earlier: mcp-client(composio): initial connection or tool synchronization failed (session/prompt)";
    expect(acpRuntimeFailure(new Error(message), "DeepSeek Harness")).toEqual({ message });
  });

  it("keeps account wording that comes without a message", () => {
    const error = new Error("mcp-client(composio): initial connection or tool synchronization failed");
    const text = { key: "chat.notice.acpNoReason", params: { provider: "DeepSeek Harness" } } as const;
    expect(acpRuntimeFailure(error, "DeepSeek Harness", { text })).toEqual({ message: error.message, text });
  });
});

describe("acpRuntimeFailure: a usage limit the engine reports as a failed turn", () => {
  it("carries the limit and the reset omp's provider named, so a backup takes the next turn", () => {
    const message = "Provider request failed: Codex error event: The usage limit has been reached (code=usage_limit_reached) retry-after-ms=3600000";
    const failure = acpRuntimeFailure(new Error(message), "OMP");
    expect(failure).toMatchObject({ limit: "engine", limitResetsAt: expect.any(Number), text: { key: expect.stringMatching(/^chat\.notice\.usageLimit/) } });
    expect(failure.limitResetsAt! - Date.now()).toBeGreaterThan(3_500_000);
  });

  it("holds the engine even when the refusal names no reset", () => {
    expect(acpRuntimeFailure(new Error("OMP says: You've hit your usage limit."), "OMP")).toMatchObject({ limit: "engine" });
  });

  it("leaves a failed turn that is no usage limit without limit facts", () => {
    expect(acpRuntimeFailure(new Error("fake acp: turn failed after streaming"), "OMP")).toEqual({ message: "fake acp: turn failed after streaming" });
  });
});
