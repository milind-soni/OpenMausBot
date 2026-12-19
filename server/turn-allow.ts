// In-memory turn-scoped tool permissions ("Allow for this request").
//
// Grants live only for the single active turn on one thread and are cleared as soon as that turn completes,
// is interrupted, or its session exits. They are never persisted to disk and never cover outbound actions,
// ask-a-person tools, sandbox widenings, local-computer actions, or guest/link-held turns.
import { isOutboundTool } from "../shared/outbound.ts";

const ASKS_A_PERSON = new Set(["askuserquestion", "ask_user"]);

function bareToolName(tool: string): string {
  return tool.replace(/^mcp__.+?__/, "").toLowerCase();
}

export interface TurnAllowCandidateInput {
  permission: boolean;
  turnId?: string;
  tool?: string;
  summary?: string;
  providerInstanceId?: string;
  toolAllowKey?: string | null;
  requiresExplicitApproval?: boolean;
  approvalScope?: string;
  guestDriven?: boolean;
  linkHeld?: boolean;
}

/** Canonical tool key eligible for a turn-scoped allow, or null when the request must always ask. */
export function turnAllowToolKey(input: TurnAllowCandidateInput): string | null {
  if (!input.permission) return null;
  const turnId = input.turnId?.trim();
  const tool = input.tool?.trim();
  if (!turnId || !tool) return null;
  if (input.requiresExplicitApproval || input.guestDriven || input.linkHeld) return null;
  if (input.approvalScope === "local-computer") return null;
  if (ASKS_A_PERSON.has(bareToolName(tool))) return null;
  if (isOutboundTool(tool, input.summary)) return null;
  if (input.toolAllowKey) return input.toolAllowKey;
  if (!["read", "glob", "grep", "list", "ls"].includes(tool.toLowerCase())) return null;
  const provider = input.providerInstanceId?.trim();
  if (!provider) return null;
  return `tool:${provider}:${tool.toLowerCase()}`;
}

/** Extract turn-allow eligibility directly from a runtime request event. */
export function turnAllowKeyForRequest(
  event: { requestId?: string; tool?: string; summary?: string; requiresExplicitApproval?: boolean; approvalScope?: string },
  turnId: string | undefined,
  permission: boolean,
  hasAsker: boolean,
  providerInstanceId: string,
  toolAllowKey: string | null,
  guestDriven: boolean,
  linkHeld: boolean,
): string | null {
  return turnAllowToolKey({
    permission: Boolean(permission && hasAsker && event.requestId),
    turnId,
    tool: event.tool,
    summary: event.summary,
    providerInstanceId,
    toolAllowKey,
    requiresExplicitApproval: event.requiresExplicitApproval,
    approvalScope: event.approvalScope,
    guestDriven,
    linkHeld,
  });
}

export interface PendingTurnAllow {
  threadId: string;
  turnId: string;
  toolKey: string;
}

export class TurnAllowStore {
  private readonly grantsByTurn = new Map<string, Set<string>>();
  private readonly pendingByRequest = new Map<string, PendingTurnAllow>();

  private turnKey(threadId: string, turnId: string): string {
    return JSON.stringify([threadId, turnId]);
  }

  private requestKey(threadId: string, requestId: string): string {
    return JSON.stringify([threadId, requestId]);
  }

  stagePending(threadId: string, requestId: string, turnId: string, toolKey: string): void {
    if (!threadId || !requestId || !turnId || !toolKey) return;
    this.pendingByRequest.set(this.requestKey(threadId, requestId), { threadId, turnId, toolKey });
  }

  consumePending(threadId: string, requestId: string): PendingTurnAllow | undefined {
    const key = this.requestKey(threadId, requestId);
    const entry = this.pendingByRequest.get(key);
    if (entry) this.pendingByRequest.delete(key);
    return entry;
  }

  grant(threadId: string, turnId: string, toolKey: string): void {
    if (!threadId || !turnId || !toolKey) return;
    const key = this.turnKey(threadId, turnId);
    let tools = this.grantsByTurn.get(key);
    if (!tools) {
      tools = new Set<string>();
      this.grantsByTurn.set(key, tools);
    }
    tools.add(toolKey);
  }

  grantIfAllowed(
    pending: PendingTurnAllow | undefined,
    allowTurn: boolean | undefined,
    outcome: string,
    behavior: string,
    cardAllowsTurn: boolean | undefined,
  ): void {
    if (allowTurn && pending && outcome === "allowed-once" && behavior === "allow" && cardAllowsTurn === true) {
      this.grant(pending.threadId, pending.turnId, pending.toolKey);
    }
  }

  allows(threadId: string, turnId: string | undefined, toolKey: string | null | undefined): boolean {
    if (!threadId || !turnId || !toolKey) return false;
    return this.grantsByTurn.get(this.turnKey(threadId, turnId))?.has(toolKey) === true;
  }

  clearTurn(threadId: string, turnId?: string): void {
    if (!threadId) return;
    if (turnId) {
      this.grantsByTurn.delete(this.turnKey(threadId, turnId));
      for (const [reqKey, entry] of this.pendingByRequest) {
        if (entry.threadId === threadId && entry.turnId === turnId) this.pendingByRequest.delete(reqKey);
      }
      return;
    }
    for (const key of this.grantsByTurn.keys()) {
      if (JSON.parse(key)[0] === threadId) this.grantsByTurn.delete(key);
    }
    for (const [reqKey, entry] of this.pendingByRequest) {
      if (entry.threadId === threadId) this.pendingByRequest.delete(reqKey);
    }
  }

  clearAll(): void {
    this.grantsByTurn.clear();
    this.pendingByRequest.clear();
  }
}
