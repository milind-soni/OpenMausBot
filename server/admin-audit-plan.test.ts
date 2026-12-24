import { describe, expect, it } from "vitest";

import { adminAuditPlan, auditsWebhookCreation } from "./admin-audit-plan.ts";

describe("a webhook an admin created", () => {
  it("is in the plan for both ways one is made", () => {
    expect(adminAuditPlan("POST", "/api/webhooks", false)?.createsWebhook).toBe(true);
    expect(adminAuditPlan("POST", "/api/trigger-recipes", false)?.createsWebhook).toBe(true);
    expect(adminAuditPlan("PATCH", "/api/webhooks/hook-1", false)?.createsWebhook).toBe(false);
  });

  it("is recorded for a team bot", () => {
    expect(auditsWebhookCreation({ botId: "owl" }, { defaultBot: undefined })).toBe(true);
    expect(auditsWebhookCreation({ botId: "owl" }, null)).toBe(true);
  });

  it("is never recorded for a person's own MausBot, whose prompt is not an admin's to read", () => {
    expect(auditsWebhookCreation({ botId: "maus" }, { defaultBot: { person: "ada@example.test" } })).toBe(false);
  });

  it("is not recorded when the request created none", () => {
    expect(auditsWebhookCreation(undefined, null)).toBe(false);
  });
});
