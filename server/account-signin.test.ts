import { describe, expect, it, vi } from "vitest";

import { allowedScopes, createEmailSignIn, parseAllowList, signInEnabled } from "./account-signin.ts";
import { startControlPlaneStub } from "./testing/control-plane-stub.ts";

describe("the sign-in allow-list", () => {
  it("splits on commas, spaces and newlines and ignores case", () => {
    expect(parseAllowList(" Her@Example.test, @Agentada.test\nstaff@example.test ")).toEqual(["her@example.test", "@agentada.test", "staff@example.test"]);
    expect(parseAllowList(undefined)).toEqual([]);
  });

  it("maps addresses and @domains to scopes, and never matches a look-alike domain", () => {
    const list = { admins: ["her@example.test", "@agentada.test"], members: ["staff@example.test", "@partner.test"] };
    expect(allowedScopes("HER@example.test", list)).toEqual(["admin", "client"]);
    expect(allowedScopes("anyone@agentada.test", list)).toEqual(["admin", "client"]);
    expect(allowedScopes("staff@example.test", list)).toEqual(["client"]);
    expect(allowedScopes("x@partner.test", list)).toEqual(["client"]);
    expect(allowedScopes("x@evilagentada.test", list)).toBeNull();
    expect(allowedScopes("x@agentada.test.evil", list)).toBeNull();
    expect(allowedScopes("@agentada.test", list)).toBeNull();
    expect(allowedScopes("stranger@example.test", list)).toBeNull();
    expect(signInEnabled(list)).toBe(true);
    expect(signInEnabled({ admins: [], members: [] })).toBe(false);
  });
});

describe("the exchange with the control plane", () => {
  it("does not request an account code for paired voice without a local mail server", async () => {
    const stub = await startControlPlaneStub();
    try {
      const signIn = createEmailSignIn({
        allow: { admins: ["her@example.test"], members: [] },
        env: { OMB_CONTROL_PLANE_URL: stub.url },
      });
      const email = "her@example.test";
      expect(await signIn.start(email, "desktop:0123456789abcdef0123456789abcdef")).toMatchObject({ ok: false, status: 404 });
      expect(stub.calls).toEqual([]);
      expect(await signIn.start(email, "desktop:5199")).toEqual({ ok: true });
    } finally {
      await stub.close();
    }
  });

  it("sends a code only to welcome addresses, turns the right code into scopes, and explains the wrong one", async () => {
    const stub = await startControlPlaneStub();
    try {
      const signIn = createEmailSignIn({
        allow: { admins: ["her@example.test"], members: ["@team.test"] },
        env: { ...process.env, OMB_CONTROL_PLANE_URL: stub.url },
      });
      expect(signIn.enabled()).toBe(true);
      expect(await signIn.start("nobody@example.test")).toMatchObject({ ok: false, status: 403 });
      expect(await signIn.start("not an email")).toMatchObject({ ok: false, status: 400 });
      expect(stub.calls).not.toContain("POST /api/auth/email-otp/send-verification-otp");
      expect(await signIn.start("Her@Example.test")).toEqual({ ok: true });
      expect(stub.calls).toContain("POST /api/auth/email-otp/send-verification-otp");

      const wrong = await signIn.verify("her@example.test", "00000000");
      expect(wrong).toMatchObject({ ok: false, status: 401 });
      expect(wrong.ok ? "" : wrong.error).toMatch(/wrong or has expired/);
      expect(await signIn.verify("her@example.test", "12")).toMatchObject({ ok: false, status: 400 });
      expect(await signIn.verify("nobody@example.test", stub.otp)).toMatchObject({ ok: false, status: 403 });

      const admin = await signIn.verify("her@example.test", stub.otp);
      expect(admin).toEqual({ ok: true, email: "her@example.test", userId: "user_stub", scopes: ["admin", "client"] });
      const member = await signIn.verify("someone@team.test", stub.otp);
      expect(member).toMatchObject({ ok: true, scopes: ["client"] });
      await new Promise((r) => setTimeout(r, 50));
      expect(stub.calls.filter((call) => call === "POST /api/auth/sign-out").length).toBe(2);
    } finally {
      await stub.close();
    }
  });

  it("says when no code was sent, and until when to wait", async () => {
    const stub = await startControlPlaneStub();
    try {
      const signIn = createEmailSignIn({ allow: { admins: ["her@example.test"], members: [] }, env: { ...process.env, OMB_CONTROL_PLANE_URL: stub.url } });
      stub.codeRefusals.push(
        { status: 429, error: "rate_limited", retryAfter: 600 },
        { status: 429, error: "rate_limited" },
        { status: 503, error: "email_not_sent" },
      );
      const before = Date.now();
      const limited = await signIn.start("her@example.test");
      expect(limited).toMatchObject({ ok: false, status: 429, errorKey: "serverError.email.sendLimited", errorParams: { until: expect.any(Number) } });
      const until = limited.ok ? 0 : Number(limited.errorParams?.until);
      expect(until).toBeGreaterThanOrEqual(before + 600_000);
      expect(until).toBeLessThanOrEqual(Date.now() + 600_000);
      expect(await signIn.start("her@example.test")).toMatchObject({ ok: false, status: 429, errorKey: "serverError.email.tooMany" });
      expect(await signIn.start("her@example.test")).toMatchObject({ ok: false, status: 502, errorKey: "serverError.email.notSent" });
      expect(await signIn.start("her@example.test")).toEqual({ ok: true });
    } finally {
      await stub.close();
    }
  });

  const SENT = null, REFUSED = { status: 503, error: "email_not_sent" }, BROKEN = { status: 500, error: "internal_error" };
  const NO_CODE = { status: 409, errorKey: "serverError.email.notSentLimited", errorParams: { until: expect.any(Number) } };
  const MAYBE_A_CODE = { status: 429, errorKey: "serverError.email.sendLimited" };
  it.each([
    ["no code works after refused emails", [REFUSED, REFUSED, REFUSED], NO_CODE],
    ["a refused email cancelled the code sent before it", [SENT, SENT, REFUSED], NO_CODE],
    ["the newest code was sent", [REFUSED, SENT], MAYBE_A_CODE],
    ["a send with an unknown end may have gone out", [REFUSED, BROKEN], MAYBE_A_CODE],
    ["another device may have asked for a code", [], MAYBE_A_CODE],
  ])("over the limit, only a 429 leaves room for a code: %s", async (_case, sends, answer) => {
    const stub = await startControlPlaneStub();
    try {
      const signIn = createEmailSignIn({ allow: { admins: ["@example.test"], members: [] }, env: { ...process.env, OMB_CONTROL_PLANE_URL: stub.url } });
      for (const refusal of sends) {
        if (refusal) stub.codeRefusals.push(refusal);
        await signIn.start("her@example.test");
      }
      const limit = { status: 429, error: "rate_limited", retryAfter: 600 };
      stub.codeRefusals.push(limit, limit, limit);
      expect(await signIn.start("Her@example.test")).toMatchObject(answer);
      expect(await signIn.start("her@example.test")).toMatchObject(answer);
      expect(await signIn.start("him@example.test")).toMatchObject(MAYBE_A_CODE);
    } finally {
      await stub.close();
    }
  });

  it("over the limit with no stated wait, a refused email still leaves no room for a code", async () => {
    const stub = await startControlPlaneStub();
    try {
      const signIn = createEmailSignIn({ allow: { admins: ["her@example.test"], members: [] }, env: { ...process.env, OMB_CONTROL_PLANE_URL: stub.url } });
      stub.codeRefusals.push(REFUSED, { status: 429, error: "rate_limited" });
      await signIn.start("her@example.test");
      expect(await signIn.start("her@example.test")).toMatchObject({ status: 409, errorKey: "serverError.email.notSent" });
    } finally {
      await stub.close();
    }
  });

  it("forgets a refused email when the limit it counted for is over", async () => {
    const stub = await startControlPlaneStub();
    const clock = vi.spyOn(Date, "now");
    try {
      const signIn = createEmailSignIn({ allow: { admins: ["her@example.test"], members: [] }, env: { ...process.env, OMB_CONTROL_PLANE_URL: stub.url } });
      stub.codeRefusals.push(REFUSED, { status: 429, error: "rate_limited", retryAfter: 600 });
      const refusedAt = Date.now();
      await signIn.start("her@example.test");
      clock.mockReturnValue(refusedAt + 16 * 60_000);
      expect(await signIn.start("her@example.test")).toMatchObject(MAYBE_A_CODE);
    } finally {
      clock.mockRestore();
      await stub.close();
    }
  });

  it("remembers the newest hundred refused addresses", async () => {
    const stub = await startControlPlaneStub();
    try {
      const signIn = createEmailSignIn({ allow: { admins: ["@example.test"], members: [] }, env: { ...process.env, OMB_CONTROL_PLANE_URL: stub.url } });
      for (let i = 0; i <= 100; i++) {
        stub.codeRefusals.push(REFUSED);
        await signIn.start(`p${i}@example.test`);
      }
      const limit = { status: 429, error: "rate_limited", retryAfter: 600 };
      stub.codeRefusals.push(limit, limit, limit);
      expect(await signIn.start("p0@example.test")).toMatchObject(MAYBE_A_CODE);
      expect(await signIn.start("p1@example.test")).toMatchObject(NO_CODE);
      expect(await signIn.start("p100@example.test")).toMatchObject(NO_CODE);
    } finally {
      await stub.close();
    }
  });

  it("is off with an empty allow-list and says so when the sign-in service is down", async () => {
    const off = createEmailSignIn({ allow: () => ({ admins: [], members: [] }) });
    expect(off.enabled()).toBe(false);
    const down = createEmailSignIn({ allow: { admins: ["a@b.test"], members: [] }, env: { ...process.env, OMB_CONTROL_PLANE_URL: "http://127.0.0.1:9" } });
    expect(await down.start("a@b.test")).toMatchObject({ ok: false, status: 502 });
  });
});
