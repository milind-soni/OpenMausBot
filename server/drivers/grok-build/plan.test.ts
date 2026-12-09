import { describe, expect, it, vi } from "vitest";
import { paidPlanMessage, PlanVerdicts } from "./plan.ts";

const answer = (status: number, body: unknown) => ({ ok: status < 300, status, text: async () => JSON.stringify(body) });

describe("a Grok Build account's plan", () => {
  it("asks the account's identity once a while, and again for another key or when asked fresh", async () => {
    let at = 0;
    const fetch = vi.fn(async () => answer(200, { userEmail: "paid@example.com" }));
    const plans = new PlanVerdicts({ fetch, now: () => at });
    expect(await plans.check("one", "key_a")).toEqual({ verdict: "paid", email: "paid@example.com" });
    expect(fetch).toHaveBeenCalledWith("https://api.cursor.com/v1/me", expect.objectContaining({ redirect: "error" }));
    await plans.check("one", "key_a");
    expect(fetch).toHaveBeenCalledTimes(1);
    await plans.check("one", "key_b");
    await plans.check("one", "key_b", true);
    at += 5 * 60_000;
    await plans.check("one", "key_b");
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("holds a plan refusal and a refused key, and never holds an answer it could not read", async () => {
    const refusal = new PlanVerdicts({ fetch: async () => answer(403, { error: { code: "plan_required", message: "[plan_required] Cloud Agent is not available for free users. Please upgrade to Pro." } }) });
    expect(await refusal.check("one", "key")).toEqual({ verdict: "required" });
    expect((await new PlanVerdicts({ fetch: async () => answer(401, {}) }).check("one", "key")).verdict).toBe("rejected");
    const flaky = vi.fn(async () => answer(503, {}));
    const plans = new PlanVerdicts({ fetch: flaky });
    expect((await plans.check("one", "key")).verdict).toBe("unknown");
    await plans.check("one", "key");
    expect(flaky).toHaveBeenCalledTimes(2);
  });

  it("takes what a model list or a turn learned, and forgets it at sign-out", async () => {
    const fetch = vi.fn(async () => answer(200, {}));
    const plans = new PlanVerdicts({ fetch });
    plans.note("one", "key", "required");
    expect((await plans.check("one", "key")).verdict).toBe("required");
    plans.forget("one");
    expect((await plans.check("one", "key")).verdict).toBe("paid");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("words the refusal for a sign-in and for a key set on the server", () => {
    expect(paidPlanMessage("login")).toBe("Grok Build needs a paid plan. Upgrade this account or sign in with a different one.");
    expect(paidPlanMessage("api-key")).toContain("CURSOR_API_KEY");
  });
});
