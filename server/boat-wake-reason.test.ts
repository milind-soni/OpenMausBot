import { describe, expect, it } from "vitest";

import type { WakeMiss } from "./boat-wake.ts";
import { relayVerdict, verdictOfAnswer, verdictOfMiss } from "./boat-wake-reason.ts";

const miss = (over: Partial<WakeMiss> = {}): WakeMiss => ({ boxId: "bx_23456789", began: 0, at: 1, state: "archived", stateMs: 150_000, resumes: 0, ...over });

describe("why a cloud computer did not wake", () => {
  it("takes the relay's own typed reason when it sent one, whatever the status says", () => {
    const wake = { reason: "cannot_wake", retry: "never", newComputerHelps: true, retryAt: "2026-12-16T14:05:00.000Z" };
    expect(verdictOfAnswer({ status: 409, code: "resume_failed", wake })).toEqual(wake);
    // Held at the relay: no new computer helps now, and the hold is kept, also on what a wait saw.
    expect(verdictOfAnswer({ status: 409, code: "resume_failed", wake: { ...wake, replace: "hold" } })).toEqual({ ...wake, newComputerHelps: false, replace: "hold" });
    expect(verdictOfMiss(miss({ state: "archiving", resumes: 1, takeBack: true, resume: { status: 409, code: "resume_in_progress", wake: { reason: "waking", retry: "soon", newComputerHelps: false, replace: "hold" } } })))
      .toMatchObject({ reason: "still_stopping", replace: "hold" });
    // A reason this app does not know is read from the status and code instead.
    expect(relayVerdict({ reason: "something_new", retry: "never" })).toBeNull();
    expect(verdictOfAnswer({ status: 429, code: "rate_limited", wake: { reason: "something_new" } })).toMatchObject({ reason: "service_busy" });
  });

  // The relay as deployed before typed reasons, and the provider with a person's own key: the same table the relay keeps.
  it.each([
    [{ status: 409, code: "resume_in_progress" }, "waking", "soon", false],
    [{ status: 409, code: "resume_failed" }, "not_ready_yet", "soon", false],
    [{ status: 409, code: "resume_failed", cannotWake: true as const }, "cannot_wake", "never", true],
    [{ status: 409, code: "upstream_conflict", cannotWake: true as const }, "cannot_wake", "never", false],
    [{ status: 409, code: "snapshot_data_expired" }, "snapshot_expired", "never", true],
    [{ status: 429, code: "limit_reached", reason: "hours_used", resetsAt: "2027-01-01T00:00:00.000Z" }, "plan_hours", "later", false],
    [{ status: 429, code: "limit_reached", reason: "at_once" }, "plan_computers", "later", false],
    [{ status: 429, code: "limit_reached", reason: "too_many_starts" }, "too_many_starts", "later", false],
    [{ status: 429, code: "rate_limited" }, "service_busy", "later", false],
    [{ status: 503, code: "usage_unavailable", reason: "usage_unavailable" }, "usage_unknown", "later", false],
    [{ status: 502, code: "upstream_unavailable" }, "provider_unavailable", "later", false],
    [{}, "provider_unavailable", "later", false],
    [{ status: 402, code: "subscription_inactive" }, "subscription_inactive", "never", false],
    [{ status: 401 }, "unauthorized", "never", false],
    [{ status: 408 }, "provider_unavailable", "later", false],
    [{ status: 403 }, "not_allowed", "never", false],
    [{ status: 404, code: "not_found" }, "gone", "never", true],
    [{ status: 400, code: "type_not_allowed" }, "invalid_request", "never", false],
  ] as const)("reads %j as %s without the relay's field", (answer, reason, retry, newComputerHelps) => {
    expect(verdictOfAnswer(answer)).toMatchObject({ reason, retry, newComputerHelps });
  });

  it("says what a wait saw when nothing refused it", () => {
    expect(verdictOfMiss(miss({ state: "archiving", takeBack: true, resumes: 1, resume: { status: 409, code: "resume_in_progress" } }))).toMatchObject({ reason: "still_stopping", retry: "later", newComputerHelps: false });
    expect(verdictOfMiss(miss({ resumes: 60, resume: { status: 202 } }))).toMatchObject({ reason: "still_asleep", retry: "later" });
    expect(verdictOfMiss(miss({ state: null }))).toMatchObject({ reason: "state_unread" });
    expect(verdictOfMiss(miss({ state: "error" }))).toMatchObject({ reason: "broken", retry: "never", newComputerHelps: true });
    expect(verdictOfMiss(null)).toMatchObject({ reason: "gone", newComputerHelps: true });
    // The last resume's refusal settles it when it is more than "not yet"; the wait's own error comes first.
    expect(verdictOfMiss(miss({ resumes: 4, resume: { status: 409, code: "resume_failed", cannotWake: true } }))).toMatchObject({ reason: "cannot_wake", newComputerHelps: true });
    expect(verdictOfMiss(miss({ error: { status: 429, code: "limit_reached", reason: "hours_used", message: "used up" } }))).toMatchObject({ reason: "plan_hours" });
  });
});
