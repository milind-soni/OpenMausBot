import { describe, expect, it, vi } from "vitest";

import type { ApprovalPolicy } from "../shared/approval-policy.ts";
import type { RuntimeEvent } from "../shared/runtime-events.ts";
import { createApprovalPolicyGate, type ApprovalPolicyGateDeps } from "./approval-policy-gate.ts";
import type { DecisionRow } from "./decision-log.ts";
import type { RequestAuth } from "./request-auth.ts";
import type { BotRecord, Store } from "./store.ts";

type RequestOpened = Extract<RuntimeEvent, { type: "request.opened" }>;
type StoredMessage = ReturnType<Store["messagesFor"]>[number];

const auth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

function makeBot(policy?: ApprovalPolicy): BotRecord {
  return {
    id: "bot-1",
    name: "Scout",
    color: "blue",
    threadId: "thread-1",
    approvalMode: "custom",
    approvalPolicy: policy,
    modelSelection: { instanceId: "inst-1", model: "claude-sonnet" },
  } as BotRecord;
}

function makeFixture(overrides: Partial<ApprovalPolicyGateDeps> = {}) {
  const decisions: Array<Omit<DecisionRow, "at">> = [];
  const messages = new Map<string, StoredMessage[]>();
  const notified: Array<{ botId: string; threadId: string; summary: string }> = [];
  const respondToRequest = vi.fn(async () => ({}));
  const interruptTurn = vi.fn(async () => {});

  const deps: ApprovalPolicyGateDeps = {
    store: {
      groupByThread: () => undefined,
      messagesFor: (threadId) => messages.get(threadId) ?? [],
      appendMessage: (threadId, input) => {
        const list = messages.get(threadId) ?? [];
        const record = { id: `msg-${list.length + 1}`, ...input } as StoredMessage;
        list.push(record);
        messages.set(threadId, list);
        return record;
      },
      patchMessage: (threadId, id, patch) => {
        const list = messages.get(threadId) ?? [];
        const index = list.findIndex((item) => item.id === id);
        if (index >= 0) list[index] = { ...list[index]!, ...patch } as StoredMessage;
        return list[index];
      },
    },
    appendDecision: (row) => { decisions.push(row); },
    redact: (text) => text,
    isUnattended: () => false,
    liveApprovalMode: () => "custom",
    roomTurnLevels: { forRequest: (_t, _b, own) => own() },
    linkLimits: { held: () => null },
    groupSpeakers: new Map(),
    runningTurnEngines: new Map(),
    registry: { get: () => ({ driverKind: "claudeAgent", adapter: { respondToRequest, interruptTurn } }) },
    cloudGuestDriven: () => false,
    botApiThread: () => false,
    isInternalTurn: () => false,
    notifyApproval: (bot, threadId, summary) => { notified.push({ botId: bot.id, threadId, summary }); },
    ...overrides,
  };

  return {
    gate: createApprovalPolicyGate(deps),
    decisions,
    messages,
    notified,
    respondToRequest,
    interruptTurn,
  };
}

describe("createApprovalPolicyGate", () => {
  it("evaluates provider verdicts for allow, forbid, prompt, and explicit approval", () => {
    const { gate } = makeFixture();
    const policy: ApprovalPolicy = {
      version: 1,
      preset: "routine",
      rules: [{ kind: "tool", tool: "mcp__prod__drop", decision: "forbid" }],
    };
    const asker = makeBot(policy);
    const baseEvent: RequestOpened = {
      type: "request.opened",
      eventId: "evt-1",
      provider: "claudeAgent",
      createdAt: "2026-12-24T00:00:00Z",
      threadId: "thread-1",
      turnId: "turn-1",
      requestId: "req-1",
      requestType: "permission",
      tool: "Bash",
      summary: "git status",
      commandLine: "git status",
    };

    expect(gate.providerVerdict({ asker, approvalMode: "full", driverKind: "claudeAgent", event: baseEvent })).toBeNull();
    expect(gate.providerVerdict({ asker, approvalMode: "custom", driverKind: "claudeAgent", event: baseEvent }))
      .toMatchObject({ verdict: { source: "approval-policy", approve: expect.stringContaining("approved Bash") } });
    expect(gate.providerVerdict({
      asker,
      approvalMode: "custom",
      driverKind: "claudeAgent",
      event: { ...baseEvent, tool: "mcp__prod__drop", commandLine: undefined, summary: "drop" },
    })).toEqual({ forbid: "custom:tool:mcp__prod__drop" });
    expect(gate.providerVerdict({
      asker,
      approvalMode: "custom",
      driverKind: "claudeAgent",
      event: { ...baseEvent, commandLine: "rm -rf build", summary: "rm -rf build" },
    })).toMatchObject({ verdict: { approve: null, source: "approval-policy" } });
    expect(gate.providerVerdict({
      asker,
      approvalMode: "custom",
      driverKind: "claudeAgent",
      event: { ...baseEvent, requiresExplicitApproval: true },
    })).toEqual({});
  });

  it("denies forbidden provider requests and falls back to interrupting the turn if respondToRequest fails", async () => {
    const f = makeFixture();
    const asker = makeBot();
    const activity = vi.fn();
    const release = vi.fn();
    f.respondToRequest.mockRejectedValueOnce(new Error("transport closed"));

    f.gate.denyProvider({
      asker,
      rule: "tool:mcp__prod__drop",
      activity,
      release,
      event: {
        type: "request.opened",
        eventId: "evt-9",
        provider: "claudeAgent",
        createdAt: "2026-12-24T00:00:00Z",
        threadId: "thread-1",
        turnId: "turn-9",
        requestId: "req-9",
        requestType: "permission",
        tool: "mcp__prod__drop",
        summary: "drop",
      },
    });

    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    expect(activity).toHaveBeenCalledWith("Blocked by approval policy: mcp__prod__drop");
    expect(f.decisions).toMatchObject([{ decision: "auto-denied", source: "approval-policy", rule: "tool:mcp__prod__drop" }]);
    expect(f.interruptTurn).toHaveBeenCalledWith("thread-1", "turn-9");
  });

  it("validates, auto-decides, and resolves interactive internal tool approvals", async () => {
    const f = makeFixture();
    const bot = makeBot({
      version: 1,
      preset: "routine",
      rules: [{ kind: "tool", tool: "forbidden_tool", decision: "forbid" }],
    });

    expect(await f.gate.internalToolApproval(bot, "thread-1", null)).toMatchObject({ status: 400 });
    expect(await f.gate.internalToolApproval(bot, "thread-1", { tool: "  " })).toMatchObject({ status: 400 });
    expect(await f.gate.internalToolApproval(bot, "thread-1", { tool: "list_bots" }))
      .toEqual({ status: 200, body: expect.objectContaining({ decision: "allow" }) });
    expect(await f.gate.internalToolApproval(bot, "thread-1", { tool: "forbidden_tool" }))
      .toEqual({ status: 200, body: expect.objectContaining({ decision: "deny", rule: "custom:tool:forbidden_tool" }) });

    const pending = f.gate.internalToolApproval(bot, "thread-1", { tool: "Bash", command: "rm -rf build", shell: true });
    const card = f.messages.get("thread-1")?.[0]?.card;
    expect(card?.requestId).toMatch(/^policy-/);
    expect(f.notified).toHaveLength(1);

    expect(await f.gate.answerCard({
      auth,
      threadId: "thread-1",
      requestId: card!.requestId!,
      behavior: "answer",
      answeringCardAs: async (_a, _t, _r, work) => { await work(); },
    })).toEqual({ ok: false, status: 409, error: "Allow or deny this approval." });

    expect(await f.gate.answerCard({
      auth,
      threadId: "thread-1",
      requestId: card!.requestId!,
      behavior: "allow",
      answeringCardAs: async (_a, _t, _r, work) => { await work(); },
    })).toEqual({ ok: true });

    expect(await pending).toEqual({ status: 200, body: { decision: "allow", rule: "user" } });
    expect(f.messages.get("thread-1")?.[0]?.card?.answered).toBe("allow");

    const cancelled = f.gate.internalToolApproval(bot, "thread-1", { tool: "Bash", command: "rm -rf dist", shell: true });
    f.gate.cancelThread("thread-1");
    expect(await cancelled).toEqual({
      status: 200,
      body: { decision: "deny", rule: "user", message: "The person denied this tool call." },
    });
  });

  it("auto-denies prompting internal tool calls when unattended", async () => {
    const f = makeFixture({ isUnattended: () => true });
    const bot = makeBot({ version: 1, preset: "routine", rules: [] });
    const res = await f.gate.internalToolApproval(bot, "thread-1", { tool: "Bash", command: "rm -rf build", shell: true });
    expect(res).toEqual({
      status: 200,
      body: expect.objectContaining({
        decision: "deny",
        message: "This tool call needs a person's approval, but nobody is at the keyboard.",
      }),
    });
    expect(f.decisions).toMatchObject([{ decision: "auto-denied", unattended: true }]);
  });
});
