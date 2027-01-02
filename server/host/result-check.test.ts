import { describe, expect, it } from "vitest";
import { toolDetailPreview, toolResultPreview } from "../tool-summary.ts";
import { toolResult } from "../tool-result-receipt.ts";
import { isRuntimeEvent } from "../thread-events.ts";
import { createClaudeSubagents, handleClaudeUserFrame } from "../drivers/claude-subagents.ts";
import type { RoutineRun } from "../routines.ts";
import type { Message } from "../store.ts";
import { routineResultCheck, toolReceipt } from "./result-check.ts";

describe("tool result receipts", () => {
  it.each(["partial", "pending", "unknown", "missing_data"])("includes Claude failed-call evidence without replaying %s", result => {
    const events: Array<Message["tool"]> = [];
    handleClaudeUserFrame({ frame: { message: { content: [{ type: "tool_result", tool_use_id: "call", is_error: true, content: JSON.stringify({ result, verified: false }) }] } },
      subagents: createClaudeSubagents(() => {}), ownScreenToolIds: new Set(), emit: event => events.push(event) });
    expect(events[0]).toMatchObject({ ok: false, resultReceipt: result === "partial" ? "failed" : result === "unknown" ? "uncertain" : result === "missing_data" ? "blocked" : result });
  });
  it("checks legacy scheduled runs but leaves manual and webhook runs alone", () => {
    const run = { routineId: "job", target: "bot", threadId: "thread", resultTurnId: "turn", createdAt: 10 } as RoutineRun;
    const check = routineResultCheck("routine:job=verify", () => []);
    expect(check?.(run)).toMatchObject({ status: "failed" });
    expect(check?.({ ...run, manual: true })).toBeUndefined();
    expect(check?.({ ...run, triggerSource: "webhook" })).toBeUndefined();
  });

  it.each(["verified", "pending", "unknown"])("keeps the raw Claude receipt before shortening (%s)", result => {
    const events: Array<Message["tool"]> = [];
    handleClaudeUserFrame({ frame: { message: { content: [{ type: "tool_result", tool_use_id: "call", content: JSON.stringify({ padding: "x".repeat(300_000), result }) }] } },
      subagents: createClaudeSubagents(() => {}), ownScreenToolIds: new Set(), emit: event => events.push(event) });
    expect(events[0]?.output).toMatch(/preview shortened|large content omitted/);
    expect(toolReceipt(events[0])).toBe(result === "unknown" ? "uncertain" : result);
  });

  it.each(["completed", "pending", "failed", "unknown", "missing_data"])("reads one MCP receipt (%s)", status => {
    const receipt = { status, verified: status === "completed" };
    const expected = status === "completed" ? "verified" : status === "unknown" ? "uncertain" : status === "missing_data" ? "blocked" : status;
    for (const output of [receipt, { output: JSON.stringify(receipt), exitCode: 0 },
      { structuredContent: receipt }, { structuredContent: null, content: [{ type: "text", text: JSON.stringify(receipt) }] }, { content: [{ type: "text", text: JSON.stringify(receipt) }] },
      [{ type: "text", text: receipt }]]) expect(toolResult(toolDetailPreview(output))).toBe(expected);
  });

  it("rejects ambiguous or conflicting MCP evidence", () => {
    const receipt = { status: "completed", verified: true };
    expect(toolResult({ ...receipt, result: "unknown" })).toBe("uncertain");
    expect(toolResult({ status: "verified", result: "failed" })).toBe("failed");
    expect(toolResult(toolDetailPreview({ isError: true, structuredContent: receipt }))).toBe("failed");
    expect(toolResult(toolDetailPreview({ content: [{ type: "text", text: receipt }, { type: "text", text: receipt }] }))).toBeUndefined();
    expect(toolResult(toolDetailPreview({ structuredContent: "invalid", content: [{ type: "text", text: receipt }] }))).toBeUndefined();
    expect(toolResult({ structuredContent: receipt, content: [{ type: "text", text: receipt }, { type: "text", text: receipt }] })).toBeUndefined();
    expect(toolReceipt({ name: "verify", output: toolDetailPreview({ structuredContent: { ...receipt, note: "[additional data omitted]" } }) })).toBeUndefined();
    const raw = toolResultPreview({ structuredContent: { ...receipt, note: "[details omitted]" } });
    expect(toolReceipt({ name: "verify", ...raw })).toBe("verified");
    expect(toolReceipt({ name: "verify", output: toolDetailPreview({ ...receipt, note: "[additional data omitted]" }) })).toBeUndefined();
    expect(toolResult({ exitCode: 1, output: JSON.stringify({ status: "unknown" }) })).toBe("uncertain");
    expect(toolResult({ exitCode: 1, output: "not JSON" })).toBe("failed");
    expect(toolResult({ result: "partial", verified: false })).toBe("partial");
    expect(toolResult({ exitCode: 1, output: JSON.stringify({ result: "partial", verified: false }) })).toBe("failed");
    expect(toolResult({ result: "partial", verified: false, error: "Source failed" })).toBe("failed");
  });

  it("keeps only a compact verdict when a command preview is shortened", () => {
    for (const status of ["source_unavailable", "pending", "unknown", "completed", undefined]) {
      const output = { exitCode: 0, output: JSON.stringify({ padding: "x".repeat(300_000), status, verified: status === "completed" ? true : undefined }) };
      const saved = toolResultPreview(output);
      expect(saved.output).toMatch(/preview shortened|large content omitted/);
      expect(saved.resultReceipt).toBe(status === "source_unavailable" ? "failed" : status === "unknown" ? "uncertain" : status === "completed" ? "verified" : status);
    }
  });

  it.each(["failed", "pending", "unknown", "completed", "plain", "unclassified"])("does not ignore a conflicting text receipt (%s)", status => {
    const verified = { status: "completed", verified: true };
    const text = status === "plain" ? "a report" : JSON.stringify(status === "unclassified" ? { count: 3 } : { status, verified: status === "completed" });
    const expected = status === "failed" ? "failed" : status === "pending" ? "pending" : status === "unknown" ? "uncertain" : "verified";
    expect(toolResult({ structuredContent: verified, content: [{ type: "text", text }] })).toBe(expected);
    expect(toolResult({ structuredContent: { status: "failed" }, content: [{ type: "text", text: JSON.stringify(verified) }] })).toBe("failed");
  });

  it("validates the optional verdict in persisted tool events", () => {
    const event = { eventId: "call", provider: "codex", threadId: "thread", createdAt: "2026-12-31T00:00:00Z", type: "item.completed", itemType: "tool", ok: true };
    for (const resultReceipt of [undefined, "verified", "failed", "blocked", "pending", "uncertain", "partial", "invalid", 3, ["verified"]]) {
      expect(isRuntimeEvent({ ...event, resultReceipt })).toBe(resultReceipt === undefined || typeof resultReceipt === "string" && resultReceipt !== "invalid");
    }
  });
});

it("does not treat a failed provider call as partially or fully verified", () => {
  for (const resultReceipt of ["partial", "verified"] as const) {
    expect(toolReceipt({ name: "verify", ok: false, resultReceipt })).toBe("failed");
  }
});
