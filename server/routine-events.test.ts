import { describe, expect, it } from "vitest";
import { codeDeliveryRefused } from "./routine-events.ts";

describe("codeDeliveryRefused", () => {
  const app = { kind: "app", operation: { trigger: { automationId: "r1" } } };
  const hook = { kind: "webhook", operation: { webhook: { automationId: "r1" } } };

  it("allows code delivery set up by the owning bot in its own conversation", () => {
    expect(codeDeliveryRefused(app, false)).toBe(false);
    expect(codeDeliveryRefused(hook, false)).toBe(false);
  });

  it("refuses it for another bot, or from outside, a guest or a team Cloud", () => {
    expect(codeDeliveryRefused({ ...app, forBotId: "other" }, false)).toBe(true);
    expect(codeDeliveryRefused(hook, true)).toBe(true);
  });

  it("leaves routes without an automation, and schedules, alone", () => {
    expect(codeDeliveryRefused({ kind: "app", operation: { trigger: { threadId: "t" } } }, true)).toBe(false);
    expect(codeDeliveryRefused({ kind: "schedule", operation: { webhook: { automationId: "r1" } } }, true)).toBe(false);
  });
});
