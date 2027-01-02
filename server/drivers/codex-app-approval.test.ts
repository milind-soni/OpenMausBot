import { describe, expect, it } from "vitest";

import { codexStoppedServerReply, mcpAppApprovalForm } from "./codex-app-approval.ts";

const request = (message?: unknown) => ({
  mode: "form", message, _meta: { app_name: "Safari" },
  requestedSchema: { properties: { approval: { enum: ["once"] } }, required: ["approval"] },
});

describe("MCP app-access summary", () => {
  it.each([undefined, "", "\n", "x".repeat(161)])("codes only its own fallback for %j", (message) => {
    expect(mcpAppApprovalForm(request(message))).toEqual({
      tool: "Safari", summary: "App access requested", summaryCode: "chat.notice.appAccessRequested",
      allowResult: { action: "accept", content: { approval: "once" } },
    });
  });

  it("leaves a provider's message and inferred app name as data", () => {
    const form = request("Allow ChatGPT to use Safari?");
    expect(mcpAppApprovalForm({ ...form, _meta: {} })).toEqual({
      tool: "Safari", summary: "Allow ChatGPT to use Safari?",
      allowResult: { action: "accept", content: { approval: "once" } },
    });
  });
});

describe("codexStoppedServerReply", () => {
  it("returns typed decline or empty replies for every Codex server request after stop", () => {
    expect(codexStoppedServerReply({ id: 1, method: "mcpServer/elicitation/request" })).toEqual({ jsonrpc: "2.0", id: 1, result: { action: "decline" } });
    expect(codexStoppedServerReply({ id: 2, method: "item/permissions/requestApproval" })).toEqual({ jsonrpc: "2.0", id: 2, result: { permissions: {}, scope: "turn" } });
    expect(codexStoppedServerReply({ id: 3, method: "execCommandApproval" })).toEqual({ jsonrpc: "2.0", id: 3, result: { decision: "abort" } });
    expect(codexStoppedServerReply({ id: 4, method: "applyPatchApproval" })).toEqual({ jsonrpc: "2.0", id: 4, result: { decision: "abort" } });
    expect(codexStoppedServerReply({ id: 5, method: "item/commandExecution/requestApproval" })).toEqual({ jsonrpc: "2.0", id: 5, result: { decision: "decline" } });
    expect(codexStoppedServerReply({ id: 6, method: "item/fileChange/requestApproval" })).toEqual({ jsonrpc: "2.0", id: 6, result: { decision: "decline" } });
    expect(codexStoppedServerReply({ id: 7, method: "item/tool/requestUserInput" })).toEqual({ jsonrpc: "2.0", id: 7, result: { answers: {} } });
    expect(codexStoppedServerReply({ id: 8, method: "unknown/method" })).toEqual({
      jsonrpc: "2.0",
      id: 8,
      error: { code: -32601, message: "Unsupported server request: unknown/method" },
    });
  });
});
