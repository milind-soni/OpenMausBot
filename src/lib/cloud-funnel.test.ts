import { beforeEach, expect, it, vi } from "vitest";
import type { CloudAccountState } from "../../electron/cloud-account.mjs";
import { track } from "./analytics";
import { createCloudFunnel } from "./cloud-funnel";
import { CLOUD_SOURCES } from "./cloud-plan";

vi.mock("./analytics", () => ({ track: vi.fn() }));
beforeEach(() => { vi.clearAllMocks(); });
const events = () => vi.mocked(track).mock.calls.map(([, props]) => props!);
const checkout = { plan: "pro", startedAt: 123, signIn: true as const };
const ready: CloudAccountState = { status: "connected", checkout, machine: { status: "ready" },
  entitlement: { plan: "pro", tier: "pro", status: "active", expiresAt: null, version: 1 } };

it.each(CLOUD_SOURCES)("keeps %s across a browser approval and a different dialog", source => {
  const flow = createCloudFunnel();
  flow.enter({ source });
  flow.enter({ source });
  flow.select("pro", false);
  flow.checkout("pro", false)?.("signing-in", { status: "connecting", checkout });
  expect(events().map(p => p.step)).toEqual(["entered", "plan_selected", "checkout_requested"]);
  flow.enter(null);
  flow.enter({ source: "app_settings", signIn: true });
  flow.observe({ status: "connected", checkout: { ...checkout, link: true }, entitlement: { plan: "free", status: "inactive", expiresAt: null, version: 1 } });
  flow.observe(ready);
  flow.observe(ready);
  expect(events().slice(4).map(p => p.step)).toEqual(["signed_in", "checkout_opened", "activated", "ready"]);
  expect(events().slice(4).every(p => p.source === source && p.trial === false)).toBe(true);
});

it("does not convert a returning subscriber, a restored checkout, or a failed request", () => {
  const flow = createCloudFunnel();
  flow.enter({ source: "app_card", signIn: true });
  flow.observe(ready);
  flow.checkout("pro", true)?.("failed");
  flow.observe(ready);
  flow.checkout("pro", true)?.("signing-in", { status: "connecting", checkout });
  flow.observe(ready);
  expect(events().map(p => p.step)).toEqual(["entered", "checkout_requested", "blocked", "checkout_requested"]);
});

it("records a change in verification state once without identifiers or unknown tier names", () => {
  const flow = createCloudFunnel();
  flow.enter({ source: "app_card" });
  flow.select("private-tier", true);
  const phase = { step: "code", email: "private@example.test", intent: true, resendAt: 1, triesLeft: 3, problem: null } as const;
  flow.screen({ kind: "sign-in", phase });
  flow.screen({ kind: "sign-in", phase });
  flow.screen({ kind: "sign-in", phase: { ...phase, problem: "wrong-code" } });
  expect(events().map(p => p.step)).toEqual(["entered", "plan_selected", "screen", "screen"]);
  expect(events().at(-1)).toMatchObject({ plan: "other", stage: "code", reason: "wrong-code" });
  expect(JSON.stringify(events())).not.toContain("private");
});
