import type { SessionEvent } from "@microsoft/copilot-sdk";
import { describe, expect, it } from "vitest";
import { chatNotice, turnFailure } from "./failures.ts";

const event = (type: string, data: object, more: object = {}) => ({ type, data, ...more }) as unknown as SessionEvent;
const failure = (type: string, data: object, { message = "m1", unread = false, ...more }: { message?: string; unread?: boolean; ephemeral?: boolean } = {}) =>
  turnFailure(event(type, data, more), message, unread);
const notice = (type: string, data: object, more: object = {}) => chatNotice(event(type, data, more), (id) => id.toUpperCase());

describe("what Copilot reports as going wrong", () => {
  it.each([
    ["the plan's allowance is used up", { errorType: "quota" }, "usage_limit"],
    ["the person's own limit is reached", { errorType: "rate_limit", errorCode: "user_weekly_rate_limited" }, "usage_limit"],
    ["GitHub slows requests down", { errorType: "rate_limit" }, "rate_limit"],
    ["GitHub refuses the account", { errorType: "authorization" }, "account_refused"],
    ["a company's rule refuses the account", { errorType: "policy", statusCode: 403, remediation: "switch_account" }, "account_refused"],
    ["GitHub no longer takes the sign-in", { errorType: "authentication" }, "login_refused"],
    ["GitHub refuses the token", { errorType: "authorization", statusCode: 401 }, "login_refused"],
    ["only a new sign-in helps", { errorType: "authorization", remediation: "sign_in" }, "login_refused"],
    ["there is no account", { errorType: "query", errorCode: "no_account" }, "signed_out"],
    ["anything else fails", { errorType: "query" }, "other"],
  ])("ends the turn when %s", (_what, data, copilot) => {
    expect(failure("session.error", { message: "It failed.", retryAfterSeconds: 60, ...data })).toMatchObject({ message: expect.stringMatching(/^It failed\./), data: { copilot, retryAfterSeconds: 60 } });
  });

  it("says the step to take, and links what the message does not", () => {
    const url = "https://github.com/settings/copilot";
    expect(failure("session.error", { errorType: "query", message: "Expired. ", remediation: "sign_in", url })!.message).toBe(`Expired. Sign in to GitHub Copilot again in engine setup. ${url}`);
    expect(failure("session.error", { errorType: "query", message: `See ${url}`, url })!.message).toBe(`See ${url}`);
  });

  it.each([
    ["a hook", { errorType: "hook", message: "The hook failed." }, {}],
    ["a copy of the conversation that could not be saved", { errorType: "persistence", message: "The disk is full." }, { ephemeral: true }],
  ])("is only a line in the chat for %s", (_what, data, more) => {
    expect(failure("session.error", data, more)).toBeNull();
    expect(notice("session.error", data, more)).toBe(data.message);
  });

  it("is not the new turn's when it is about the one before", () => {
    const late = { errorType: "query", message: "It failed.", originatingMessageId: "m0" };
    expect(failure("session.error", late, { unread: true })).toBeNull();
    expect(failure("session.error", { ...late, originatingMessageId: "m1" }, { unread: true })).not.toBeNull();
  });

  it("ends the turn when a company's rule refuses its prompt, not when it refuses a message sent into it", () => {
    const refused = { warningType: "policy_blocked", message: "Blocked by your company." };
    expect(failure("session.warning", { ...refused, originatingMessageId: "m1" })).toMatchObject({ data: { copilot: "policy" } });
    expect(failure("session.warning", { ...refused, originatingMessageId: "m2" })).toBeNull();
    expect(failure("session.warning", refused, { unread: true })).not.toBeNull();
    expect(failure("session.warning", refused)).toBeNull();
  });

  it("ends the turn when nothing fits beside Copilot's own instructions, which it reports as a warning", () => {
    expect(failure("session.warning", { warningType: "compaction_static_context_blocked", message: "Too many tools." })).toMatchObject({ message: "Too many tools." });
  });
});

describe("what the chat says beside a reply", () => {
  it.each([
    ["requests are slowed down", "assistant.turn_retry", { reason: "rate_limit" }, /limiting how fast/],
    ["the reply was cut off", "assistant.usage", { finishReason: "length" }, /output limit/],
    ["a filter stopped the reply", "assistant.usage", { finishReason: "stop", contentFilterTriggered: true }, /content filter/],
    ["a hook failed", "hook.end", { success: false, hookType: "preToolUse", error: { source: "guard.json" } }, /preToolUse hook from guard\.json failed/],
    ["another model took over", "session.model_change", { cause: "refusal_fallback", previousModel: "a", newModel: "b" }, /from A to B because the chosen model declined/],
  ])("tells when %s", (_what, type, data, words) => {
    expect(notice(type, data)).toMatch(words);
  });

  it.each([
    ["a retry for another reason", "assistant.turn_retry", { reason: "server_error" }],
    ["a reply that ended by itself", "assistant.usage", { finishReason: "stop" }],
    ["a hook that worked", "hook.end", { success: true, hookType: "preToolUse" }],
    ["a model the person chose", "session.model_change", { newModel: "b" }],
  ])("keeps quiet about %s", (_what, type, data) => {
    expect(notice(type, data)).toBeNull();
  });
});
