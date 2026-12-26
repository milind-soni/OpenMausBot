import { randomUUID } from "node:crypto";

import type { ApprovalMode } from "../shared/approval-mode.ts";
import type { RuntimeEvent } from "../shared/runtime-events.ts";
import type { AutoVerdict } from "./auto-approve.ts";
import { activeApprovalPolicyFor, evaluateApprovalPolicy, type ApprovalPolicyResult } from "./approval-policy.ts";
import type { DecisionRow, DecisionVia } from "./decision-log.ts";
import type { RequestAuth } from "./request-auth.ts";
import { conversationLanguage, serverLine } from "./server-lines.ts";
import type { BotRecord, Store } from "./store.ts";

type RequestOpened = Extract<RuntimeEvent, { type: "request.opened" }>;

interface PendingToolApproval {
  threadId: string;
  requestId: string;
  botId: string;
  botName: string;
  tool: string;
  summary: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (allowed: boolean) => void;
}

type ApprovalAdapter = {
  respondToRequest(threadId: string, requestId: string, decision: { behavior: "allow" | "deny" | "answer"; message?: string }): Promise<unknown>;
  interruptTurn(threadId: string, turnId?: string): Promise<void>;
};

type ApprovalEngine = { driverKind?: string; adapter?: ApprovalAdapter };

export interface ApprovalPolicyGateDeps {
  store: Pick<Store, "groupByThread" | "messagesFor" | "patchMessage" | "appendMessage">;
  appendDecision: (row: Omit<DecisionRow, "at">) => void;
  redact: (text: string, botId?: string) => string;
  isUnattended: (botId?: string | null, threadId?: string) => boolean;
  liveApprovalMode: (bot: BotRecord, threadId: string, peerInitiated: boolean) => ApprovalMode;
  roomTurnLevels: { forRequest(threadId: string, botId: string, own: () => ApprovalMode): ApprovalMode };
  linkLimits: { held(threadId: string): { level(own: ApprovalMode, tool: string): ApprovalMode } | null };
  groupSpeakers: Map<string, { botId: string }>;
  runningTurnEngines: { get(instanceId: string): { instanceId: string; adapter?: ApprovalAdapter } | undefined };
  registry: { get(instanceId: string): ApprovalEngine | null | undefined };
  cloudGuestDriven: (threadId: string) => boolean;
  botApiThread: (threadId: string) => boolean;
  isInternalTurn: (threadId: string) => boolean;
  notifyApproval: (bot: BotRecord, threadId: string, summary: string) => void;
}

const INTERNAL_TOOL_APPROVAL_TIMEOUT_MS = 15 * 60_000;

export function createApprovalPolicyGate(deps: ApprovalPolicyGateDeps) {
  const pendingToolApprovals = new Map<string, PendingToolApproval>();

  function providerPolicy(input: {
    asker: BotRecord;
    approvalMode: ApprovalMode;
    driverKind?: string;
    event: RequestOpened;
  }): ApprovalPolicyResult | null {
    const policy = activeApprovalPolicyFor({
      approvalMode: input.approvalMode,
      driverKind: input.driverKind,
      policy: input.asker.approvalPolicy,
    });
    if (!policy) return null;
    return evaluateApprovalPolicy(policy, {
      tool: input.event.tool,
      summary: input.event.summary,
      command: input.event.commandLine ?? input.event.command?.command,
      shell: Boolean(input.event.commandLine || input.event.command),
      requiresExplicitApproval: input.event.requiresExplicitApproval,
      isQuestion: input.event.requestType !== "permission" || Boolean(input.event.questions?.length),
    });
  }

  function providerVerdict(input: {
    asker: BotRecord;
    approvalMode: ApprovalMode;
    driverKind?: string;
    event: RequestOpened;
  }): { verdict?: AutoVerdict; forbid?: string } | null {
    const result = providerPolicy(input);
    if (!result) return null;
    if (result.decision === "forbid") return { forbid: result.rule };
    if (result.decision === "allow") {
      return {
        verdict: {
          approve: `approved ${input.event.tool} (${result.rule})`,
          source: "approval-policy",
          rule: result.rule,
        },
      };
    }
    if (result.rule === "explicit-approval" || result.rule === "outbound") return {};
    return { verdict: { approve: null, source: "approval-policy", rule: result.rule } };
  }

  function denyProvider(input: {
    event: RequestOpened;
    asker: BotRecord;
    rule: string;
    activity: (name: string) => void;
    release: () => void;
  }): void {
    const instanceId = input.event.providerInstanceId ?? input.asker.modelSelection.instanceId;
    const running = deps.runningTurnEngines.get(input.event.threadId);
    const adapter = (running?.instanceId === instanceId ? running : deps.registry.get(instanceId))?.adapter;
    input.activity(`Blocked by approval policy: ${input.event.tool}`);
    deps.appendDecision({
      threadId: input.event.threadId,
      requestId: input.event.requestId,
      botId: input.asker.id,
      botName: input.asker.name,
      tool: input.event.tool,
      summary: input.event.summary,
      decision: "auto-denied",
      source: "approval-policy",
      rule: input.rule,
    });
    void (async () => {
      try {
        if (input.event.requestId) await adapter?.respondToRequest(input.event.threadId, input.event.requestId, {
          behavior: "deny", message: `Blocked by the bot's custom approval policy (${input.rule}).`,
        });
      } catch {
        if (input.event.turnId) await adapter?.interruptTurn(input.event.threadId, input.event.turnId).catch(() => {});
      } finally {
        input.release();
      }
    })().catch(() => {});
  }

  async function internalToolDecision(
    sender: BotRecord,
    threadId: string,
    input: { tool: string; command?: string; summary?: string; shell?: boolean },
  ): Promise<{ decision: "allow" | "deny"; rule?: string; message?: string }> {
    const guest = deps.cloudGuestDriven(threadId) || deps.botApiThread(threadId);
    const own = deps.liveApprovalMode(sender, threadId, deps.isInternalTurn(threadId));
    const held = deps.linkLimits.held(threadId);
    const group = deps.store.groupByThread(threadId);
    const speaker = deps.groupSpeakers.get(threadId);
    const mode = guest ? "ask" : held ? held.level(own, input.tool)
      : group && speaker?.botId === sender.id ? deps.roomTurnLevels.forRequest(threadId, sender.id, () => own) : own;
    const instanceId = deps.runningTurnEngines.get(threadId)?.instanceId ?? sender.modelSelection.instanceId;
    const policy = activeApprovalPolicyFor({
      approvalMode: mode,
      driverKind: deps.registry.get(instanceId)?.driverKind,
      policy: sender.approvalPolicy,
    });
    if (!policy) return { decision: "allow" };
    const requestId = `policy-${randomUUID()}`;
    const summary = deps.redact(input.summary?.trim() || input.command?.trim() || input.tool).replace(/\s+/g, " ").slice(0, 300);
    const result = evaluateApprovalPolicy(policy, {
      tool: input.tool, command: input.command, summary: input.summary, shell: input.shell,
      requiresExplicitApproval: false, isQuestion: false,
    });
    if (result.decision === "allow") {
      deps.appendDecision({
        threadId, requestId, botId: sender.id, botName: sender.name, tool: input.tool, summary,
        decision: "auto-approved", source: "approval-policy", rule: result.rule,
      });
      return { decision: "allow", rule: result.rule };
    }
    if (result.decision === "forbid" || deps.isUnattended(sender.id, threadId)) {
      deps.appendDecision({
        threadId, requestId, botId: sender.id, botName: sender.name, tool: input.tool, summary,
        decision: "auto-denied", source: "approval-policy", rule: result.rule,
        ...(result.decision === "prompt" ? { unattended: true } : {}),
      });
      return {
        decision: "deny", rule: result.rule,
        message: result.decision === "forbid"
          ? `Blocked by the bot's custom approval policy (${result.rule}).`
          : "This tool call needs a person's approval, but nobody is at the keyboard.",
      };
    }
    const card = {
      title: serverLine(conversationLanguage(threadId), "server.approvals.cardTitle"), subtitle: summary, options: ["Allow", "Deny"],
      requestId, requestType: "permission" as const, tool: input.tool,
    };
    const message = deps.store.appendMessage(threadId, {
      role: "bot", kind: "options", card,
      ...(group ? { from: { botId: sender.id, name: sender.name, color: sender.color } } : {}),
    });
    deps.appendDecision({
      threadId, requestId, botId: sender.id, botName: sender.name, tool: input.tool, summary,
      decision: "card-shown", source: "approval-policy", rule: result.rule,
    });
    deps.notifyApproval(sender, threadId, summary);
    let decided!: (allowed: boolean) => void;
    const answer = new Promise<boolean>((resolve) => { decided = resolve; });
    const timer = setTimeout(() => {
      if (!pendingToolApprovals.has(`${threadId}:${requestId}`)) return;
      pendingToolApprovals.delete(`${threadId}:${requestId}`);
      const current = deps.store.messagesFor(threadId).find((line) => line.id === message.id)?.card;
      if (current) deps.store.patchMessage(threadId, message.id, { card: { ...current, answered: "unavailable", dismissed: true, expired: true } });
      decided(false);
    }, INTERNAL_TOOL_APPROVAL_TIMEOUT_MS);
    timer.unref?.();
    pendingToolApprovals.set(`${threadId}:${requestId}`, {
      threadId, requestId, botId: sender.id, botName: sender.name, tool: input.tool, summary, timer, resolve: decided,
    });
    const allowed = await answer;
    return allowed
      ? { decision: "allow", rule: "user" }
      : { decision: "deny", rule: "user", message: "The person denied this tool call." };
  }

  async function internalToolApproval(
    sender: BotRecord,
    threadId: string,
    raw: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { status: 400, body: { error: "tool-approval requires a JSON object" } };
    }
    const body = raw as Record<string, unknown>;
    const tool = typeof body.tool === "string" ? body.tool.trim() : "";
    if (!tool || tool.length > 256) return { status: 400, body: { error: "tool-approval requires one tool name" } };
    const command = typeof body.command === "string" ? body.command.slice(0, 16_384) : undefined;
    const summary = typeof body.summary === "string" ? body.summary.slice(0, 2_000) : undefined;
    const answer = await internalToolDecision(sender, threadId, {
      tool, command, summary, shell: body.shell === true || tool === "vm_exec",
    });
    return { status: 200, body: answer };
  }

  async function answerCard(input: {
    auth: RequestAuth;
    threadId: string;
    requestId: string;
    behavior: "allow" | "deny" | "answer";
    via?: DecisionVia;
    answeringCardAs: (auth: RequestAuth, threadId: string, requestId: string, work: () => Promise<unknown>, via?: DecisionVia) => Promise<void>;
  }): Promise<{ ok: true } | { ok: false; status: number; error: string } | null> {
    const key = `${input.threadId}:${input.requestId}`;
    const pending = pendingToolApprovals.get(key);
    if (!pending) return null;
    if (input.behavior === "answer") return { ok: false, status: 409, error: "Allow or deny this approval." };
    await input.answeringCardAs(input.auth, input.threadId, input.requestId, async () => {
      clearTimeout(pending.timer);
      pendingToolApprovals.delete(key);
      pending.resolve(input.behavior === "allow");
      const cardMessage = deps.store.messagesFor(input.threadId).find((message) => message.card?.requestId === input.requestId);
      const card = cardMessage?.card;
      if (cardMessage && card && !card.answered) deps.store.patchMessage(input.threadId, cardMessage.id, { card: { ...card, answered: input.behavior } });
      deps.appendDecision({
        threadId: input.threadId, requestId: input.requestId, botId: pending.botId, botName: pending.botName,
        tool: pending.tool, summary: pending.summary,
        decision: input.behavior === "allow" ? "user-approved" : "user-denied", source: "user",
      });
    }, input.via);
    return { ok: true };
  }

  function cancelThread(threadId: string): void {
    for (const [key, pending] of pendingToolApprovals) {
      if (pending.threadId !== threadId) continue;
      clearTimeout(pending.timer);
      pending.resolve(false);
      pendingToolApprovals.delete(key);
    }
  }

  return { providerPolicy, providerVerdict, denyProvider, internalToolApproval, answerCard, cancelThread };
}
