import { describe, expect, it } from "vitest";
import { createEmailSignIn } from "./account-signin.ts";

describe("explicit dormant OTP guard", () => {
  it("disables capability, start and verify even with a stale allow-list", async () => {
    const signIn = createEmailSignIn({ allow: { admins: ["owner@example.com"], members: ["member@example.com"] }, env: { OMB_EMAIL_OTP_ENABLED: "false" } });
    expect(signIn.enabled()).toBe(false);
    expect(await signIn.start("owner@example.com")).toMatchObject({ ok: false, status: 404 });
    expect(await signIn.verify("owner@example.com", "12345678")).toMatchObject({ ok: false, status: 404 });
  });

  it("retains existing behavior when the compatibility switch is absent", () => {
    const signIn = createEmailSignIn({ allow: { admins: ["owner@example.com"], members: [] }, env: {}, client: { requestOTP: async () => {}, verifyOTP: async () => { throw new Error("not called"); }, signOut: async () => {} } as never });
    expect(signIn.enabled()).toBe(true);
  });
});
