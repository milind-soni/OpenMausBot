import { noticeFailure } from "../../chat-notices.ts";
import type { ProviderErrorCode } from "../../contracts.ts";
import { AcpReportedFailure, type AcpLimitFacts } from "../acp/failure-words.ts";
import { engineFailure, engineFailureKind, refusalResetsAt } from "../engine-errors.ts";
import { isCorruptCheckpointError } from "./agent-store.ts";

const AUTH = new Set([
  "BAD_API_KEY", "BAD_USER_API_KEY", "NOT_LOGGED_IN", "INVALID_AUTH_ID", "AGENT_REQUIRES_LOGIN",
  "AUTH_TOKEN_NOT_FOUND", "AUTH_TOKEN_EXPIRED", "UNAUTHORIZED", "unauthenticated", "ACCOUNT_CLOSED",
]);
const BLOCKED = new Set(["MODEL_BLOCKED", "MODEL_NO_LONGER_SUPPORTED", "BAD_MODEL_NAME", "MAX_MODE_REQUIRED", "DEPRECATED"]);
const PLAN = new Set(["plan_required", "PRO_USER_ONLY", "FREE_TIER_UPGRADE_REQUIRED"]);
const PRICING = new Set(["USAGE_PRICING_REQUIRED", "USAGE_PRICING_REQUIRED_CHANGEABLE"]);
const CREDITS = new Set([
  "INSUFFICIENT_FUNDS", "insufficient_funds", "insufficient_credits", "insufficient_balance",
  "payment_required", "prepaid_balance_exhausted", "spend_limit_reached",
]);
const USAGE = new Set(["PRO_USER_USAGE_LIMIT", "FREE_USER_USAGE_LIMIT", "USAGE_LIMIT_EXCEEDED", "usage_limit_exceeded"]);
const RESOURCE_EXHAUSTED = new Set(["RESOURCE_EXHAUSTED", "resource_exhausted"]);
const REGION = new Set(["UNSUPPORTED_REGION", "TENANT_RESTRICTION_VIOLATION"]);

const MODEL_EXCLUDED = /\bnot included in (?:your )?(?:weekly |included )?(?:usage|plan)\b|\bmodel (?:is )?not (?:available|included|enabled) (?:on|in|for) (?:your )?(?:current )?(?:plan|subscription|tier|weekly usage)\b|\bdoes not include this model\b|\bcannot use this model:/i;
const ADD_CREDITS = /\b(?:buy|add) (?:prepaid )?credits?\b/i;
const PREPAID = /(?<!\b(?:if|when|once|unless|whether|in case)\s+(?:your\s+|the\s+|its\s+)?)\bprepaid (?:balance|credits?) (?:(?:is|are|has been|have been) )?(?:used up|exhausted|empty|insufficient|too low|low|depleted)\b|\bspend(?:ing)? limit (?:(?:is|was|has been) )?(?:reached|exceeded)\b/i;
const WEEKLY_LIMIT = /\bweekly usage\b.*\b(?:limit|reached|exhausted|used up|exceeded)\b|\b(?:reached|exceeded|hit|used up) your (?:weekly |monthly |daily |included )?usage\b|\busage[_ ]limit[_ ]exceeded\b/i;
const API_STATUS = /^(?:internal error:\s*)?API error \(status (\d{3})\b[^)]*\)/i;
const MODEL_REQUIRES_CREDITS = "This model isn't included in your weekly subscription usage and requires prepaid credits.";

function apiErrorStatus(text: string): number {
  const status = Number(API_STATUS.exec(text.trim())?.[1]);
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : 0;
}

export type GrokBuildFailureClass =
  | "corrupt_checkpoint" | "invalid_credentials" | "model_unavailable" | "model_not_in_plan"
  | "free_tier_plan_required" | "prepaid_credits_exhausted" | "weekly_usage_exhausted"
  | "unsupported_region" | "rate_limit" | "network";

export function classifyGrokBuildFailure(error: unknown) {
  const source = error as { message?: unknown; status?: unknown; code?: unknown; data?: { grokBuild?: unknown; code?: unknown } } | null;
  const sdkKind = source?.data?.grokBuild;
  const rawMessage = typeof source?.message === "string" ? source.message : typeof error === "string" ? error : "";
  const code = source?.data?.code ?? source?.code;
  const rawCode = typeof code === "string" && code.trim() ? code.trim() : undefined;
  const status = typeof source?.status === "number" ? source.status : rawCode === undefined ? apiErrorStatus(rawMessage) : 0;
  const failure = (kind: GrokBuildFailureClass, providerCode?: ProviderErrorCode) => ({ kind, providerCode, rawMessage, rawCode });

  if (sdkKind === "corrupt_checkpoint" || isCorruptCheckpointError(error instanceof Error ? error : rawMessage)) return failure("corrupt_checkpoint");
  if (status === 401 || (rawCode && AUTH.has(rawCode))) return failure("invalid_credentials", "invalid_credentials");
  if (rawCode && BLOCKED.has(rawCode)) return failure("model_unavailable");

  const plan = rawCode !== undefined && PLAN.has(rawCode);
  const pricing = rawCode !== undefined && PRICING.has(rawCode);
  if (status !== 402 && (rawCode === undefined || plan || pricing) && MODEL_EXCLUDED.test(rawMessage)) {
    return pricing || /\b(?:weekly|included) usage\b/i.test(rawMessage) || ADD_CREDITS.test(rawMessage)
      ? failure("model_not_in_plan", "insufficient_funds")
      : failure("model_unavailable");
  }
  const planStatus = status === 0 || status === 403;
  if (planStatus && (plan || (rawCode === undefined && /\[plan_required\]|\bnot available for free users\b/i.test(rawMessage)))) {
    return failure("free_tier_plan_required", "inactive_subscription");
  }

  const words = rawCode === undefined || RESOURCE_EXHAUSTED.has(rawCode) ? engineFailureKind(rawMessage, null) : null;
  const prepaid = rawCode === undefined
    ? (planStatus || status === 429) && (words === "credits" || PREPAID.test(rawMessage))
    : pricing || CREDITS.has(rawCode)
      || (RESOURCE_EXHAUSTED.has(rawCode) && (words === "credits" || PREPAID.test(rawMessage)));
  if (status === 402 || prepaid) {
    return failure("prepaid_credits_exhausted", "insufficient_funds");
  }
  if (sdkKind === "auth") return failure("invalid_credentials", "invalid_credentials");
  const hasUsageWords = () => words === "usage_limit" || WEEKLY_LIMIT.test(rawMessage);
  if (rawCode === undefined ? hasUsageWords() : USAGE.has(rawCode) || (RESOURCE_EXHAUSTED.has(rawCode) && hasUsageWords())) {
    return failure("weekly_usage_exhausted", "quota_or_region_restriction");
  }
  if (rawCode && REGION.has(rawCode)) return failure("unsupported_region", "quota_or_region_restriction");
  if (status === 429 || sdkKind === "rate_limit" || (rawCode && (RESOURCE_EXHAUSTED.has(rawCode) || rawCode === "SLOW_POOL" || /(?:^|_)RATE_LIMIT/i.test(rawCode)))) {
    return failure("rate_limit");
  }
  return sdkKind === "network" ? failure("network", "upstream_outage") : null;
}

export function refusesPlan(code: unknown, message?: unknown, status?: number): boolean {
  return classifyGrokBuildFailure({ code, message, status })?.kind === "free_tier_plan_required";
}

export class GrokBuildReportedFailure extends AcpReportedFailure {
  readonly grokBuildCode?: ProviderErrorCode;
  constructor(facts: AcpReportedFailure["facts"], usageLimit: boolean, code?: ProviderErrorCode) {
    super(facts, usageLimit);
    this.grokBuildCode = code;
  }
}

export function grokBuildReportedFailure(error: unknown): GrokBuildReportedFailure | undefined {
  if (error instanceof GrokBuildReportedFailure) return error;
  const failure = classifyGrokBuildFailure(error);
  if (!failure) return undefined;
  const { kind, providerCode, rawMessage } = failure;
  switch (kind) {
    case "corrupt_checkpoint":
      return Object.assign(new GrokBuildReportedFailure({
        message: "Grok Build's saved session checkpoint could not be read, so this conversation could not continue in that session. Send your message again to continue in a new session.",
      }, false), { acpSessionBroken: true, acpSessionFailure: true });
    case "model_unavailable":
      return new GrokBuildReportedFailure(noticeFailure("chat.notice.modelNoRouteUnnamed", { provider: "Grok Build" }), false);
    case "model_not_in_plan":
      return new GrokBuildReportedFailure({
        message: `${MODEL_REQUIRES_CREDITS} Add prepaid credits or switch this bot to a Grok or Composer model.`,
      }, true, providerCode);
    case "prepaid_credits_exhausted":
      return new GrokBuildReportedFailure(engineFailure("Grok Build", rawMessage, { kind: "credits", status: null })!, true, providerCode);
    case "weekly_usage_exhausted": {
      const resetsAt = refusalResetsAt(rawMessage);
      const detail = engineFailureKind(rawMessage) === "credits" ? "" : rawMessage;
      const facts = engineFailure("Grok Build", detail, { kind: "usage_limit", status: null, resetsAt })!;
      return new GrokBuildReportedFailure({ ...facts, ...(resetsAt !== undefined ? { limitResetsAt: resetsAt } : {}) }, true, providerCode);
    }
    case "rate_limit": {
      const words = engineFailureKind(rawMessage);
      const detail = words === "credits" || words === "usage_limit" ? "" : rawMessage;
      return new GrokBuildReportedFailure(engineFailure("Grok Build", detail, { kind: "rate_limit", status: null })!, false);
    }
  }
}

export function grokBuildLimitFacts(text: string, _model?: string): AcpLimitFacts {
  return { limit: text.startsWith(MODEL_REQUIRES_CREDITS) || engineFailureKind(text) === "credits" ? "credits" : "engine" };
}
