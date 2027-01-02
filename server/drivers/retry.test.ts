import { describe, expect, it } from "vitest";

import { BACKOFF_BASE_MS, NO_TRY_IN_TIME, RETRY_AFTER_MAX_MS, RETRY_MAX_ATTEMPTS, classifyError, computeBackoff, mayResendTurn, providerRetryDelay } from "./retry.ts";

describe("classifyError", () => {
  it.each([
    ["HTTP 429: retry after 400 seconds", "rate_limited"],
    ["xAI HTTP 503: request 401 could not be completed", "server_error"],
    ["API Error: 503: exceeded 422 concurrent connections", "server_error"],
    ["(status 503 Service Unavailable): request 404 failed", "server_error"],
    ["(status 503 Service Unavailable: request 401 failed)", "server_error"],
  ])("does not read body numbers as terminal statuses: %s", (text, reason) => {
    for (const error of [new Error(text), { text }, { exitCode: 1, stderr: text }]) {
      expect(classifyError(error)).toEqual({ transient: true, reason });
    }
  });

  it.each([
    ["HTTP 503: invalid API key for account 400", "auth"],
    ["HTTP 429: weekly limit reached; retry after 400 seconds", "quota"],
    ["HTTP 503: upstream returned HTTP 401", "auth"],
    ["(status 503 Service Unavailable: upstream returned HTTP 401)", "auth"],
    ["API Error: 503: interrupted", "interrupted"],
    ["unexpected status 401", "auth"],
    ["400 invalid request body", "invalid_request"],
  ])("keeps explicit terminal failures terminal: %s", (text, reason) => {
    expect(classifyError({ text })).toEqual({ transient: false, reason });
  });

  it("does not read a link as the failure: Groq's per-minute limit links to its billing page", () => {
    const limited = "Rate limit reached for model `openai/gpt-oss-120b` in organization `org_fixture` service tier `on_demand` on tokens per minute (TPM): Limit 8000, Used 5511, Requested 6414. Please try again in 29.4375s. Need more tokens? Upgrade to Dev Tier today at https://console.groq.com/settings/billing";
    for (const text of [limited, `Groq HTTP 429: ${limited}`, `HTTP 429: {"error":{"message":"${limited}","type":"tokens","code":"rate_limit_exceeded"}}`,
      'HTTP 429: {"detail":"Rate limit reached, see https:\\/\\/console.groq.com\\/settings\\/billing"}']) {
      expect(classifyError({ text }), text).toEqual({ transient: true, reason: "rate_limited" });
    }
    for (const text of [
      "HTTP 429: You exceeded your current quota, please check your plan and billing details. See https://example.com/docs/errors",
      'HTTP 429: {"error":{"message":"See https://example.com/docs","status":"quota exceeded"}}',
      'HTTP 429: {"detail":"See https://example.com/docs\\n(quota exceeded)"}',
      'HTTP 429: {"detail":"See https://example.com/billing\\nQuota exceeded"}',
      "HTTP 429: See https://example.com/docs(quota exceeded)",
    ]) expect(classifyError({ text }), text).toEqual({ transient: false, reason: "quota" });
  });

  it("does not retry a provider safety block even inside a 503 or rate-limit error", () => {
    for (const text of ["HTTP 503: blocked by our safety systems", "429: safety monitoring paused this task"]) {
      expect(classifyError({ text })).toEqual({ transient: false, reason: "provider_safety" });
      expect(classifyError({ exitCode: 1, stderr: text })).toEqual({ transient: false, reason: "provider_safety" });
    }
    expect(classifyError({ text: "503: checking deployment safety" }).reason).toBe("server_error");
  });
  it("calls provider rate limits transient", () => {
    expect(classifyError(new Error("xAI HTTP 429: Too Many Requests"))).toEqual({
      transient: true,
      reason: "rate_limited",
    });
    expect(classifyError({ text: "rate limit exceeded, slow down" })).toEqual({
      transient: true,
      reason: "rate_limited",
    });
  });

  it("calls 5xx and overloaded transient", () => {
    expect(classifyError(new Error("xAI HTTP 503: Service Unavailable"))).toEqual({
      transient: true,
      reason: "server_error",
    });
    expect(classifyError(new Error("Internal Server Error"))).toEqual({ transient: true, reason: "server_error" });
    expect(classifyError(new Error("The API is temporarily overloaded"))).toEqual({
      transient: true,
      reason: "overloaded",
    });
    expect(classifyError(new Error("upstream error (529 overloaded)"))).toEqual({
      transient: true,
      reason: "overloaded",
    });
  });

  it.each([
    [429, "rate_limited"],
    [500, "server_error"],
    [502, "server_error"],
    [503, "server_error"],
    [504, "server_error"],
  ])("retries unexpected status %s from both streamed errors and CLI exits", (status, reason) => {
    const text = `unexpected status ${status}`;
    expect(classifyError(new Error(text))).toEqual({ transient: true, reason });
    expect(classifyError({ text })).toEqual({ transient: true, reason });
    expect(classifyError({ exitCode: 1, stderr: text })).toEqual({ transient: true, reason });
  });

  it.each([
    [400, "invalid_request"],
    [401, "auth"],
    [403, "auth"],
    [404, "not_found"],
    [422, "invalid_request"],
  ])("keeps unexpected status %s terminal", (status, reason) => {
    expect(classifyError({ text: `unexpected status ${status}` })).toEqual({ transient: false, reason });
  });

  it("calls Codex's failed workspace routing discovery transient, but not a refused sign-in", () => {
    expect(classifyError({ text: "stream error: workspace routing discovery failed: error sending request" })).toEqual({ transient: true, reason: "server_error" });
    expect(classifyError(new Error("workspace routing discovery timed out"))).toEqual({ transient: true, reason: "server_error" });
    expect(classifyError({ exitCode: 1, stderr: "Error: workspace routing discovery failed" })).toEqual({ transient: true, reason: "server_error" });
    expect(classifyError({ text: "workspace routing discovery unauthorized (401)" })).toEqual({ transient: false, reason: "auth" });
  });

  it("calls connection failures and timeouts transient", () => {
    expect(classifyError(new Error("fetch failed"))).toMatchObject({ transient: true });
    expect(classifyError(new Error("read ECONNRESET"))).toMatchObject({ transient: true, reason: "connection_reset" });
    expect(classifyError(new Error("request timed out after 120000ms"))).toMatchObject({
      transient: true,
      reason: "timeout",
    });
  });

  it("calls a provider stream cut transient with reason stream_cut", () => {
    // undici ends a cut stream read with the bare word "terminated"; the provider's SSE error chunk wraps the same word.
    expect(classifyError(new Error("terminated"))).toEqual({ transient: true, reason: "stream_cut" });
    expect(classifyError(new Error("terminated", { cause: new Error("other side closed") })))
      .toEqual({ transient: true, reason: "stream_cut" });
    expect(classifyError({ text: "provider returned a streaming completion error: terminated" }))
      .toEqual({ transient: true, reason: "stream_cut" });
    expect(classifyError(new Error("Stream ended before completion"))).toEqual({ transient: true, reason: "stream_cut" });
  });

  it.each([
    ["Internal error: Internal service failure (session/new, ServiceUnavailableError)", "server_error"],
    ["ServiceUnavailableError: upstream unavailable", "server_error"],
    ["Internal error: fetchAvailableModels failed: [SSL: UNEXPECTED_EOF_WHILE_READING] EOF occurred in violation of protocol (_ssl.c:1082) (session/new)", "connection_reset"],
  ])("recognizes provider startup failures without an HTTP status: %s", (text, reason) => {
    for (const error of [new Error(text), { text }, { exitCode: 1, stderr: text }]) {
      expect(classifyError(error)).toEqual({ transient: true, reason });
    }
  });

  it.each([
    ["Internal service failure: 401 Unauthorized", "auth"],
    ["ServiceUnavailableError: quota exceeded", "quota"],
    ["UNEXPECTED_EOF_WHILE_READING: cancelled by user", "interrupted"],
    ["Internal service failure: blocked by our safety systems", "provider_safety"],
    ["SSL: CERTIFICATE_VERIFY_FAILED", "unknown"],
    ["Internal error: OpenCode service failure", "unknown"],
  ])("does not make a permanent or unknown failure retryable: %s", (text, reason) => {
    expect(classifyError({ text })).toEqual({ transient: false, reason });
  });

  it.each([
    "ServiceUnavailableError: SSL: CERTIFICATE_VERIFY_FAILED",
    "Internal service failure: certificate verify failed",
    "UNEXPECTED_EOF_WHILE_READING: [SSL: CERTIFICATE_VERIFY_FAILED]",
  ])("keeps wrapped certificate-verification failures terminal: %s", (text) => {
    for (const error of [new Error(text), { text }, { exitCode: 1, stderr: text }]) {
      expect(classifyError(error)).toEqual({ transient: false, reason: "unknown" });
    }
    expect(classifyError(new Error("ServiceUnavailableError", { cause: new Error(text) })))
      .toEqual({ transient: false, reason: "unknown" });
  });

  it("never retries auth, quota, unknown model, or invalid request", () => {
    expect(classifyError(new Error("unexpected status 401 Unauthorized: Missing bearer"))).toEqual({
      transient: false,
      reason: "auth",
    });
    expect(classifyError(new Error("invalid api key"))).toEqual({ transient: false, reason: "auth" });
    expect(classifyError(new Error("quota exceeded for this plan"))).toEqual({ transient: false, reason: "quota" });
    expect(classifyError(new Error("model not found: grok-99"))).toEqual({
      transient: false,
      reason: "unknown_model",
    });
    expect(classifyError(new Error("400 invalid request body"))).toEqual({
      transient: false,
      reason: "invalid_request",
    });
  });

  it("classes a local provider's no-model-loaded refusal as an unknown model, not a malformed request", () => {
    const text = "upstream HTTP 400: No models loaded. Please load a model in the developer page or use the 'lms load' command.";
    for (const error of [new Error(text), { text }, { exitCode: 1, stderr: text }]) {
      expect(classifyError(error)).toEqual({ transient: false, reason: "unknown_model" });
    }
  });

  it("classes a multiline no-model-loaded refusal as an unknown model", () => {
    const text = "upstream HTTP 400: Error:\nNo models loaded. Load a model and try again.";
    for (const error of [new Error(text), { text }, { exitCode: 1, stderr: text }]) {
      expect(classifyError(error)).toEqual({ transient: false, reason: "unknown_model" });
    }
  });

  it.each([
    "upstream HTTP 404: The model `gpt-5` does not exist or you do not have access to it. (model_not_found)",
    "upstream HTTP 400: Unknown model gpt-5 (model_not_found)",
  ])("classes a refusal that carries the code model_not_found as an unknown model: %s", (text) => {
    expect(classifyError({ text })).toEqual({ transient: false, reason: "unknown_model" });
  });

  it.each([
    ["upstream HTTP 503: No available channel for model gpt-5.6-sol under group default (model_not_found)", "server_error"],
    ["upstream HTTP 429: The upstream load is saturated (model_not_found)", "rate_limited"],
  ])("waits out a gateway that sends that code while its model is only busy: %s", (text, reason) => {
    expect(classifyError({ text })).toEqual({ transient: true, reason });
  });

  it("keeps a transient no-model provider response retryable", () => {
    const text = "upstream HTTP 503: No models loaded, warming up";
    for (const error of [new Error(text), { text }, { exitCode: 1, stderr: text }]) {
      expect(classifyError(error)).toEqual({ transient: true, reason: "server_error" });
    }
  });

  it("classifies repeated HTTP 400 text without rescanning it quadratically", () => {
    const text = "HTTP 400 ".repeat(30_000);
    expect(classifyError({ text })).toEqual({ transient: false, reason: "invalid_request" });
  });

  it("treats invalid_request_error and invalid_encrypted_content as terminal even with no 400 status", () => {
    expect(classifyError({ text: "invalid_request_error: bad input" })).toEqual({ transient: false, reason: "invalid_request" });
    expect(classifyError({ text: "The encrypted content for item rs_123 could not be verified. (invalid_encrypted_content)" })).toEqual({ transient: false, reason: "invalid_request" });
    expect(classifyError({ text: "The encrypted content for item rs_123 could not be decrypted or parsed." })).toEqual({ transient: false, reason: "invalid_request" });
  });

  it("treats a bare nonzero CLI exit as terminal", () => {
    expect(classifyError({ exitCode: 3 })).toEqual({ transient: false, reason: "terminal_exit" });
  });

  it("never retries a signal kill or interrupt", () => {
    expect(classifyError({ exitCode: -1 })).toEqual({ transient: false, reason: "interrupted" });
    expect(classifyError(new Error("interrupted"))).toEqual({ transient: false, reason: "interrupted" });
    expect(classifyError(new Error("turn cancelled by user"))).toEqual({ transient: false, reason: "interrupted" });
  });

  it("prefers the transient reading when stderr carries both shapes", () => {
    expect(classifyError({ exitCode: 1, stderr: "error: 429 too many requests" })).toEqual({
      transient: true,
      reason: "rate_limited",
    });
  });

  it("classifies unrecognizable input as terminal", () => {
    expect(classifyError(null)).toEqual({ transient: false, reason: "unknown" });
    expect(classifyError(new Error(""))).toEqual({ transient: false, reason: "unknown" });
  });
});

describe("mayResendTurn", () => {
  const failed = { endedBeforeTurn: false, exitCode: 5, transient: true, streamed: false, answered: false, attempt: 0 };

  it("resends a launch that never took the prompt, and a transient failure before anything answered", () => {
    expect(mayResendTurn({ ...failed, endedBeforeTurn: true, answered: true, transient: false })).toBe(true);
    expect(mayResendTurn(failed)).toBe(true);
  });

  it("never resends once a model call answered or text streamed", () => {
    expect(mayResendTurn({ ...failed, answered: true })).toBe(false);
    expect(mayResendTurn({ ...failed, streamed: true })).toBe(false);
  });

  it("never resends a clean exit, a terminal failure, or past the attempt cap", () => {
    expect(mayResendTurn({ ...failed, exitCode: 0 })).toBe(false);
    expect(mayResendTurn({ ...failed, transient: false })).toBe(false);
    expect(mayResendTurn({ ...failed, attempt: RETRY_MAX_ATTEMPTS - 1 })).toBe(false);
  });
});

describe("computeBackoff", () => {
  it("follows the capped exponential schedule", () => {
    expect(BACKOFF_BASE_MS).toHaveLength(RETRY_MAX_ATTEMPTS);
    for (const [attempt, base] of BACKOFF_BASE_MS.entries()) {
      const mid = computeBackoff(attempt, () => 0.5);
      expect(mid).toBe(base);
    }
  });

  it("jitter stays within ±25% of the schedule", () => {
    for (const attempt of [0, 1, 2, 5]) {
      const low = computeBackoff(attempt, () => 0);
      const high = computeBackoff(attempt, () => 1);
      const base = BACKOFF_BASE_MS[Math.min(attempt, BACKOFF_BASE_MS.length - 1)];
      expect(low).toBeGreaterThanOrEqual(base * 0.75);
      expect(high).toBeLessThanOrEqual(base * 1.25 + 1);
    }
  });
});

describe("classifyError — usage limits", () => {
  it("keeps a generic short-lived 429 transient in both transport shapes", () => {
    const text = "HTTP 429: rate limit reached; retry after 1s";
    expect(classifyError({ text })).toEqual({ transient: true, reason: "rate_limited" });
    expect(classifyError({ exitCode: 1, stderr: text })).toEqual({ transient: true, reason: "rate_limited" });
    expect(classifyError({ exitCode: 1, stderr: "API Error: 429 Rate limit reached: weekly limit reached" })).toEqual({ transient: false, reason: "quota" });
  });
  it("calls a subscription usage limit a quota problem, not a retry", () => {
    for (const text of [
      "You've hit your usage limit for this session. Try again at 7pm.",
      "Usage limit reached for Claude Max",
      "Rate limit reached: weekly limit reached",
      "You are out of credits",
      // Claude Code 2.1.295 names what ran out; the first matched no pattern
      "You've hit your weekly limit \u00b7 resets Oct 12 at 2:30pm (Asia/Calcutta)",
      "You've hit your session limit \u00b7 resets 3pm",
      "You've hit your Opus limit",
      "You've hit your org's monthly spend limit.",
      "You've hit your team's shared budget. /model to switch models.",
      "You're out of usage credits. Contact your admin to add more.",
      "You're out of extra usage",
      // An Anthropic API key at the spend limit its owner set answers HTTP 400
      'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits. You will regain access on 2026-12-01 at 00:00 UTC."}}',
      'Claude stopped with an error (HTTP 400; Claude says: "You have reached your specified API usage limits").',
    ]) {
      expect(classifyError({ text }), text).toEqual({ transient: false, reason: "quota" });
      expect(classifyError({ exitCode: 1, stderr: text }), text).toEqual({ transient: false, reason: "quota" });
    }
  });

  it("keeps a per-minute rate limit transient, however it is worded", () => {
    for (const text of ["You've hit your rate limit, retry in 5s", "You hit your API rate limit"]) {
      expect(classifyError({ text }), text).toEqual({ transient: true, reason: "rate_limited" });
    }
  });
});

describe("classifyError — Antigravity transient vs permanent HTTP 404", () => {
  it.each([
    "NOT_FOUND (code 404): Requested entity was not found.",
    "⚠ NOT_FOUND (code 404): Requested entity was not found.",
    "Internal error: NOT_FOUND (code 404): Requested entity was not found. (authenticate)",
    "Error 404, Message: Requested entity was not found., Status: NOT_FOUND, Details: []",
    'HTTP 404 Not Found\n\n{"error":{"code":404,"message":"Requested entity was not found.","status":"NOT_FOUND"}}',
    'Google Gemini (Antigravity) had a temporary server problem (HTTP 404; Google Gemini (Antigravity) says: "Requested entity was not found"). Try again in a few minutes.',
  ])("classifies transient Antigravity entity-not-found as server_error: %s", (text) => {
    for (const error of [new Error(text), { text }, { exitCode: 1, stderr: text }]) {
      expect(classifyError(error)).toEqual({ transient: true, reason: "server_error" });
    }
  });

  it.each([
    ["NOT_FOUND (code 404): model not found", "unknown_model"],
    ["HTTP 404: model not found: gemini-99", "unknown_model"],
    ["NOT_FOUND (code 404): Requested entity was not found. model not found", "unknown_model"],
    ["HTTP 404 Not Found: invalid endpoint URL", "not_found"],
    ["NOT_FOUND (code 404): Requested entity was not found (invalid endpoint URL)", "not_found"],
    ['Google Gemini (Antigravity) stopped with an error (HTTP 404; Google Gemini (Antigravity) says: "Requested entity was not found").', "not_found"],
    ["NOT_FOUND (code 404): Requested entity was not found. no such thread", "not_found"],
    ["NOT_FOUND (code 404): Requested entity was not found. cancelled by user", "interrupted"],
    ["API Error: 410: NOT_FOUND (code 404): Requested entity was not found.", "invalid_request"],
  ])("keeps permanent 404 or explicit terminal failure non-transient: %s", (text, reason) => {
    expect(classifyError({ text })).toEqual({ transient: false, reason });
  });

  it("reads a later standalone transient 404 report after a nested 410 clause", () => {
    expect(classifyError({ text: "API Error: 410: resource gone\nHTTP 404 NOT_FOUND: Requested entity was not found." }))
      .toEqual({ transient: true, reason: "server_error" });
  });

  it("recognizes a transient entity-not-found body when status 404 is supplied separately while keeping terminal and contradictory statuses final", () => {
    const body = '{"error":{"message":"Requested entity was not found.","status":"NOT_FOUND"}}';
    expect(classifyError({ text: body, status: 404 })).toEqual({ transient: true, reason: "server_error" });
    expect(classifyError({ text: body })).toEqual({ transient: false, reason: "unknown" });
    expect(classifyError({ text: body, status: 410 })).toEqual({ transient: false, reason: "unknown" });
    expect(classifyError({ text: `API Error: 410: ${body}`, status: 404 })).toEqual({ transient: false, reason: "invalid_request" });
    expect(classifyError({ text: `HTTP 403 Forbidden: ${body}`, status: 404 })).toEqual({ transient: false, reason: "auth" });
    expect(classifyError({ text: '{"error":{"message":"Requested entity was not found. model not found","status":"NOT_FOUND"}}', status: 404 }))
      .toEqual({ transient: false, reason: "unknown_model" });
    expect(classifyError({ text: '{"error":{"message":"Requested entity was not found (invalid endpoint URL)","status":"NOT_FOUND"}}', status: 404 }))
      .toEqual({ transient: false, reason: "unknown" });
  });
});

describe("providerRetryDelay", () => {
  const now = Date.parse("2026-12-15T12:00:00Z");
  const headers = (entries: Record<string, string>) => new Headers(entries);

  it.each([429, 503])("reads Retry-After seconds on HTTP %i", (status) => {
    expect(providerRetryDelay(status, headers({ "retry-after": "20" }), now)).toBe(20_000);
  });

  it("prefers retry-after-ms and reads an HTTP date", () => {
    expect(providerRetryDelay(429, headers({ "retry-after-ms": "1500", "retry-after": "20" }), now)).toBe(1_500);
    expect(providerRetryDelay(429, headers({ "retry-after": "Tue, 15 Dec 2026 12:00:30 GMT" }), now)).toBe(30_000);
  });

  it("caps a long wait", () => {
    expect(providerRetryDelay(429, headers({ "retry-after": "90" }), now)).toBe(RETRY_AFTER_MAX_MS);
  });

  it("names a 429 that no try can get past", () => {
    expect(providerRetryDelay(429, headers({ "retry-after": "120" }), now)).toBe(RETRY_AFTER_MAX_MS);
    expect(providerRetryDelay(429, headers({ "retry-after": "121" }), now)).toBe(NO_TRY_IN_TIME);
    expect(providerRetryDelay(429, headers({ "retry-after-ms": "120000" }), now)).toBe(RETRY_AFTER_MAX_MS);
    expect(providerRetryDelay(429, headers({ "retry-after-ms": "121000" }), now)).toBe(NO_TRY_IN_TIME);
    expect(providerRetryDelay(429, headers({ "retry-after-ms": "1500", "retry-after": "121" }), now)).toBe(1_500);
    expect(providerRetryDelay(429, headers({ "x-ratelimit-limit-req-minute": "0" }), now)).toBe(NO_TRY_IN_TIME);
    expect(providerRetryDelay(429, headers({ "x-ratelimit-limit-req-minute": "60" }), now)).toBeUndefined();
  });

  it("still tries after a long wait that is only an estimate or depends on this computer's clock", () => {
    expect(providerRetryDelay(503, headers({ "retry-after": "3600" }), now)).toBe(RETRY_AFTER_MAX_MS);
    expect(providerRetryDelay(429, headers({ "retry-after": "Tue, 15 Dec 2026 18:00:00 GMT" }), now)).toBe(RETRY_AFTER_MAX_MS);
  });

  it("leaves the schedule alone without a usable header or for another status", () => {
    expect(providerRetryDelay(429, headers({}), now)).toBeUndefined();
    expect(providerRetryDelay(429, headers({ "retry-after": "soon" }), now)).toBeUndefined();
    expect(providerRetryDelay(429, headers({ "retry-after": "-5" }), now)).toBeUndefined();
    expect(providerRetryDelay(429, headers({ "retry-after": "-2030" }), now)).toBeUndefined();
    expect(providerRetryDelay(429, headers({ "retry-after": "2030-01-01" }), now)).toBeUndefined();
    expect(providerRetryDelay(429, headers({ "retry-after": "Tue, 15 Dec 2026 11:00:00 GMT" }), now)).toBeUndefined();
    expect(providerRetryDelay(500, headers({ "retry-after": "20" }), now)).toBeUndefined();
  });
});
