import { afterEach, describe, expect, it, vi } from "vitest";
import { signedOutStop } from "../../host/limit-takeover.ts";
import { AcpReportedFailure, acpUsageLimit } from "../acp/failure-words.ts";
import { engineFailureKind } from "../engine-errors.ts";
import { GrokBuildAccountError } from "./account.ts";
import { BridgeError, sdkErrorKind } from "./agent-host.ts";
import { CorruptCheckpointError } from "./agent-store.ts";
import { GROK_BUILD_SUPPORT, planRefusal } from "./driver.ts";
import { classifyGrokBuildFailure, grokBuildLimitFacts, grokBuildReportedFailure } from "./errors.ts";
import { PlanVerdicts } from "./plan.ts";

const excluded = "This model is not included in your weekly usage";
const free = "Cloud Agent is not available for free users.";
const corrupt = new CorruptCheckpointError("Corrupt local agent checkpoint: not available for free users [plan_required]");
const run = (code?: string, message = "Request refused.", grokBuild = "run_error") => new BridgeError(-32000, message, { grokBuild, code });
const account = (status: number, message: string, code?: string) => new GrokBuildAccountError(status, message, code);

afterEach(() => { vi.restoreAllMocks(); });

describe("Grok Build failures through the ACP hooks", () => {
  it.each([
    [run("PRO_USER_ONLY", free, "rate_limit"), "free_tier_plan_required", "inactive_subscription", undefined],
    [run("FREE_TIER_UPGRADE_REQUIRED"), "free_tier_plan_required", "inactive_subscription", undefined],
    [account(403, "[plan_required]"), "free_tier_plan_required", "inactive_subscription", undefined],
    [run(undefined, excluded), "model_not_in_plan", "insufficient_funds", true],
    [run("PRO_USER_ONLY", excluded), "model_not_in_plan", "insufficient_funds", true],
    [run("USAGE_PRICING_REQUIRED", excluded), "model_not_in_plan", "insufficient_funds", true],
    [run("MODEL_BLOCKED", excluded), "model_unavailable", undefined, false],
    [run("USAGE_PRICING_REQUIRED"), "prepaid_credits_exhausted", "insufficient_funds", true],
    [run("INSUFFICIENT_FUNDS"), "prepaid_credits_exhausted", "insufficient_funds", true],
    [account(402, free), "prepaid_credits_exhausted", "insufficient_funds", true],
    [account(402, excluded, "plan_required"), "prepaid_credits_exhausted", "insufficient_funds", true],
    [account(429, "Prepaid balance exhausted"), "prepaid_credits_exhausted", "insufficient_funds", true],
    [run("PRO_USER_USAGE_LIMIT", free, "rate_limit"), "weekly_usage_exhausted", "quota_or_region_restriction", true],
    [run("UNSUPPORTED_REGION"), "unsupported_region", "quota_or_region_restriction", undefined],
    [run("RATE_LIMITED", free), "rate_limit", undefined, false],
    [account(429, free, "plan_required"), "rate_limit", undefined, false],
    [account(401, free, "plan_required"), "invalid_credentials", "invalid_credentials", undefined],
    [run(undefined, "Rejected", "auth"), "invalid_credentials", "invalid_credentials", undefined],
    [corrupt, "corrupt_checkpoint", undefined, false],
    [run("BAD_API_KEY", free, "corrupt_checkpoint"), "corrupt_checkpoint", undefined, false],
    [run(undefined, "Offline", "network"), "network", "upstream_outage", undefined],
    [run("CUSTOM_MESSAGE", free), undefined, undefined, undefined],
    [run("CUSTOM_MESSAGE", "Tool call failed: HTTP 401 Unauthorized"), undefined, undefined, undefined],
    [run(undefined, "Tool call failed: HTTP 401 Unauthorized"), undefined, undefined, undefined],
    [run("CUSTOM_MESSAGE", "Upstream webhook returned HTTP 402"), undefined, undefined, undefined],
    [run(undefined, "Upstream webhook returned HTTP 402"), undefined, undefined, undefined],
    [run(undefined, "Internal error: API error (status 401 Unauthorized): Invalid key"), "invalid_credentials", "invalid_credentials", undefined],
    [run(undefined, "API error (status 402 Payment Required): Insufficient credits"), "prepaid_credits_exhausted", "insufficient_funds", true],
    [run(undefined, "User asked about free tier plan pricing"), undefined, undefined, undefined],
    [run(undefined, "Error while checking your free plan notes"), undefined, undefined, undefined],
    [run(undefined, "Command failed while searching docs for how to buy credits"), undefined, undefined, undefined],
    [run(undefined, "You've reached your weekly usage limit (resets in 2 hours). Buy credits to continue."), "weekly_usage_exhausted", "quota_or_region_restriction", true],
    [run("rate_limited", "Too many requests"), "rate_limit", undefined, false],
    [run("USAGE_LIMIT_EXCEEDED", "Limit reached", "rate_limit"), "weekly_usage_exhausted", "quota_or_region_restriction", true],
    [account(403, "[plan_required] Cloud Agent is not available for free users.", ""), "free_tier_plan_required", "inactive_subscription", undefined],
    [account(403, excluded, "  "), "model_not_in_plan", "insufficient_funds", true],
    [account(429, "Prepaid balance exhausted", ""), "prepaid_credits_exhausted", "insufficient_funds", true],
  ] as const)("classifies %s as %s without losing the provider code", (error, kind, providerCode, usageLimit) => {
    const forget = vi.spyOn(PlanVerdicts.prototype, "forget");
    const failure = classifyGrokBuildFailure(error);
    expect(failure?.kind).toBe(kind);
    expect(failure?.providerCode).toBe(providerCode);
    expect(planRefusal(error)).toBe(kind === "free_tier_plan_required");
    const reported = GROK_BUILD_SUPPORT.reportedFailure!(error);
    if (usageLimit === undefined) expect(reported).toBeUndefined();
    else {
      expect(reported).toBeInstanceOf(AcpReportedFailure);
      expect(reported).toMatchObject({ acpUsageLimit: usageLimit, grokBuildCode: providerCode });
      expect(GROK_BUILD_SUPPORT.classifyError!(error)).toBe(providerCode);
    }
    expect(forget).not.toHaveBeenCalled();
    expect(GROK_BUILD_SUPPORT.classifyError!(reported ?? error)).toBe(providerCode);
    expect(forget).toHaveBeenCalledTimes(kind === "free_tier_plan_required" ? 1 : 0);
  });

  it("marks a broken checkpoint for a fresh session even when it quotes a plan refusal", () => {
    expect(grokBuildReportedFailure(corrupt)).toMatchObject({ acpSessionBroken: true, acpSessionFailure: true, acpUsageLimit: false });
  });

  it.each(["BAD_API_KEY", "BAD_USER_API_KEY"])("recognizes a ConfigurationError carrying %s", (code) => {
    const error = Object.assign(new Error("[plan_required]"), { name: "ConfigurationError", code });
    expect(sdkErrorKind(error)).toBe("config");
    expect(GROK_BUILD_SUPPORT.classifyError!(run(code, error.message, sdkErrorKind(error)))).toBe("invalid_credentials");
  });

  it.each(["insufficient_funds", "quota_or_region_restriction"] as const)("keeps the reported wording for %s", (code) => {
    expect(GROK_BUILD_SUPPORT.describeAccountError!(code)).toBeUndefined();
  });
});

describe("Grok Build limit boundaries", () => {
  it.each([
    "Your prepaid balance is used up...", "Prepaid credits are empty", "Prepaid balance exhausted",
    "Prepaid credit is depleted", "Your prepaid balance is insufficient",
  ])("recognizes %s as credit exhaustion even on a 429", (message) => {
    expect(engineFailureKind(message, 429)).toBe("credits");
    const reported = grokBuildReportedFailure(account(429, message))!;
    expect(reported.facts.message).toContain("out of credits");
    expect(grokBuildLimitFacts(reported.message)).toEqual({ limit: "credits" });
  });

  it.each([
    "insufficient_funds", "insufficient_credits", "insufficient_balance", "payment_required",
    "prepaid_balance_exhausted", "spend_limit_reached", "USAGE_PRICING_REQUIRED_CHANGEABLE",
  ])("prefers %s to quoted account wording", (code) => {
    expect(classifyGrokBuildFailure(run(code, free))?.kind).toBe("prepaid_credits_exhausted");
  });

  it.each(["MODEL_BLOCKED", "MODEL_NO_LONGER_SUPPORTED", "BAD_MODEL_NAME", "MAX_MODE_REQUIRED", "DEPRECATED"])("offers a model switch for %s", (code) => {
    expect(grokBuildReportedFailure(run(code, excluded))).toMatchObject({
      acpUsageLimit: false, facts: { text: { key: "chat.notice.modelNoRouteUnnamed" } },
    });
  });

  it.each(["This model is not enabled on your current plan", "Your subscription does not include this model", "Cannot use this model: retired"])("keeps %s model-specific", (message) => {
    expect(classifyGrokBuildFailure(run("PRO_USER_ONLY", message))?.kind).toBe("model_unavailable");
  });

  it.each(["FREE_USER_USAGE_LIMIT", "USAGE_LIMIT_EXCEEDED", "usage_limit_exceeded"])("holds the engine for %s despite conflicting credit wording", (code) => {
    const reported = grokBuildReportedFailure(run(code, "Out of credits", "rate_limit"))!;
    expect(reported.acpUsageLimit).toBe(true);
    expect(grokBuildLimitFacts(reported.message)).toEqual({ limit: "engine" });
    expect("limitResetsAt" in reported.facts).toBe(false);
  });

  it.each(["RESOURCE_EXHAUSTED", "resource_exhausted"])("keeps %s as a transient rate limit without quota or credit evidence and classifies explicit usage or credit evidence", (code) => {
    const transient = grokBuildReportedFailure(run(code, "Too many requests", "rate_limit"))!;
    expect(classifyGrokBuildFailure(run(code, "Too many requests", "rate_limit"))?.kind).toBe("rate_limit");
    expect(transient.acpUsageLimit).toBe(false);
    expect(transient.grokBuildCode).toBeUndefined();
    expect(classifyGrokBuildFailure(run(code, "Too many requests. If your prepaid balance is exhausted, add credits.", "rate_limit"))?.kind).toBe("rate_limit");
    expect(classifyGrokBuildFailure(run(code, "Too many requests. Your prepaid balance is not exhausted.", "rate_limit"))?.kind).toBe("rate_limit");
    const credits = grokBuildReportedFailure(run(code, "Your prepaid balance is exhausted.", "rate_limit"))!;
    expect(classifyGrokBuildFailure(run(code, "Your prepaid balance is exhausted.", "rate_limit"))?.kind).toBe("prepaid_credits_exhausted");
    expect(credits.acpUsageLimit).toBe(true);
    expect(credits.grokBuildCode).toBe("insufficient_funds");
    expect(grokBuildLimitFacts(credits.message)).toEqual({ limit: "credits" });
    const exhausted = grokBuildReportedFailure(run(code, "You've reached your weekly usage limit", "rate_limit"))!;
    expect(exhausted.acpUsageLimit).toBe(true);
    expect(exhausted.grokBuildCode).toBe("quota_or_region_restriction");
    expect(grokBuildLimitFacts(exhausted.message)).toEqual({ limit: "engine" });
  });

  it("uses neutral credit-requirement wording for excluded models without triggering false sign-out", () => {
    const reported = grokBuildReportedFailure(run(undefined, excluded))!;
    expect(reported.facts.message).not.toContain("out of credits");
    expect(reported.acpUsageLimit).toBe(true);
    expect(reported.grokBuildCode).toBe("insufficient_funds");
    expect(grokBuildLimitFacts(reported.message)).toEqual({ limit: "credits" });
    expect(signedOutStop("auth_required", reported.message)).toBe(false);
  });

  it("does not misclassify a conditional prepaid-credit sentence on a 429 as credit exhaustion", () => {
    const msg = "Too many requests. If your prepaid balance is exhausted, add credits.";
    expect(classifyGrokBuildFailure(account(429, msg))?.kind).toBe("rate_limit");
  });

  it.each(["Weekly usage exhausted", "You've reached your weekly usage", "Usage_limit_exceeded", "You hit your monthly limit", "You've reached your weekly usage limit (resets in 2 hours). Buy credits to continue."])("recognizes %s without a code", (message) => {
    expect(classifyGrokBuildFailure(run(undefined, message))?.kind).toBe("weekly_usage_exhausted");
  });

  it.each(["RATE_LIMITED_CHANGEABLE", "PRO_USER_RATE_LIMIT_EXCEEDED", "API_KEY_RATE_LIMIT", "rate_limited", "SLOW_POOL"])("does not hold an account for %s even with misleading words", (code) => {
    const reported = grokBuildReportedFailure(run(code, "You've hit your usage limit"))!;
    expect(reported.message).toContain("rate limit");
    expect(acpUsageLimit(reported, reported.message, reported.grokBuildCode)).toBe(false);
  });
});
