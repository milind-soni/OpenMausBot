import { describe, expect, it, vi } from "vitest";
import type { RuntimeEvent } from "../shared/runtime-events.ts";
import type { RequestOutcome } from "./contracts.ts";
import { oneAnswerPerRequest, runtimeRequestCardFields } from "./request-card.ts";

type RequestOpened = Extract<RuntimeEvent, { type: "request.opened" }>;
const event = (fields: Partial<RequestOpened> = {}): RequestOpened => ({
  eventId: "event", provider: "fixture", threadId: "thread", createdAt: "2026-11-04T12:00:00Z",
  type: "request.opened", requestId: "request", requestType: "permission", tool: "Bash", summary: "ls memory",
  ...fields,
});

const context = { permission: true, guestDriven: false };

describe("runtime request-card projection", () => {
  it("keeps MCP question context without offering a grant", () => {
    const request = event({ requestType: "question", tool: "mcp__gmail", summary: "Read thread A?", allowSession: true });
    const card = runtimeRequestCardFields(request, { permission: false, guestDriven: false });
    expect(card).toMatchObject({ tool: "mcp__gmail", subtitle: "Read thread A?", requestType: "question" });
    expect(card.allowSession).toBeUndefined();
  });

  it("keeps the native command, grant and held note without turning the display summary into a command", () => {
    const command = { command: "ls memory", cwd: "/workspace", providerInstanceId: "fixture" };
    expect(runtimeRequestCardFields(event({ approvalScope: "local-computer", allowSession: true }), {
      ...context, commandAllowlist: command, allowKey: "exact-tool", held: "Held note", heldCode: "approval.held.fixture",
    })).toEqual({
      subtitle: "ls memory", options: ["Allow", "Deny"],
      requestId: "request", requestType: "permission", tool: "Bash", questionRequest: undefined,
      commandAllowlist: command, allowKey: "exact-tool", allowSession: true,
      held: "Held note", heldCode: "approval.held.fixture", approvalScope: "local-computer",
    });
  });

  it.each([
    { guestDriven: true, requiresExplicitApproval: false, asksAPerson: false },
    { guestDriven: false, requiresExplicitApproval: true, asksAPerson: false },
    { guestDriven: false, requiresExplicitApproval: false, asksAPerson: true },
  ])("never offers a session grant for %j", ({ guestDriven, requiresExplicitApproval, asksAPerson }) => {
    expect(runtimeRequestCardFields(event({ allowSession: true, requiresExplicitApproval }), { ...context, guestDriven, asksAPerson }).allowSession)
      .toBeUndefined();
  });

  it("never offers a durable grant for an ask-a-person tool", () => {
    expect(runtimeRequestCardFields(event({ allowSession: true }), { ...context, allowKey: "exact-tool", asksAPerson: true }).allowKey)
      .toBeUndefined();
  });

  it("keeps structured questions and their origin without offering permission grants", () => {
    const questions = [{ question: "Which color?", options: [{ label: "Blue" }] }];
    expect(runtimeRequestCardFields(event({ requestType: "question", choices: ["Blue"], questions, origin: "output", allowSession: true }), {
      permission: false, guestDriven: false,
    })).toMatchObject({
      subtitle: "ls memory", options: ["Blue"], requestType: "question",
      tool: undefined, allowSession: undefined, questionRequest: { version: 1, questions, origin: "output" },
    });
  });

  it("keeps old uncoded requests free of summary metadata", () => {
    expect(runtimeRequestCardFields(event(), context)).not.toHaveProperty("summaryCode");
    expect(runtimeRequestCardFields(event({ summaryParams: { message: "External words" } }), context)).not.toHaveProperty("summaryParams");
  });
});

describe("one answer at a time for each request", () => {
  it("leaves the card to the first response while it is on its way, then lets a later response through", async () => {
    let settle!: (outcome: RequestOutcome) => void;
    const deliver = vi.fn(async (): Promise<RequestOutcome> => "rejected")
      .mockImplementationOnce(() => new Promise<RequestOutcome>((resolve) => { settle = resolve; }));
    const answer = oneAnswerPerRequest(deliver);
    const first = answer("thread", "engine", "request", "allow");
    expect(await answer("thread", "engine", "request", "deny"), "a banner Deny while the in-chat answer is delivered").toBe("unavailable");
    expect(deliver, "it never reaches the engine, so it cannot dismiss the card").toHaveBeenCalledOnce();
    expect(await answer("thread", "engine", "other", "deny"), "another request of the thread is not held").toBe("rejected");
    expect(await answer("other", "engine", "request", "deny"), "the same request id in another thread is not held").toBe("rejected");
    settle("allowed-once");
    expect(await first).toBe("allowed-once");
    expect(await answer("thread", "engine", "request", "deny"), "the request is free once the first response ends").toBe("rejected");
  });

  it("frees the request when a delivery throws", async () => {
    const deliver = vi.fn(async (): Promise<RequestOutcome> => "rejected").mockRejectedValueOnce(new Error("socket closed"));
    const answer = oneAnswerPerRequest(deliver);
    await expect(answer("thread", "engine", "request", "deny")).rejects.toThrow("socket closed");
    expect(await answer("thread", "engine", "request", "deny")).toBe("rejected");
  });
});
