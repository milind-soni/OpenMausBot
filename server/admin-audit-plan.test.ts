import { describe, expect, it } from "vitest";

import { adminAuditPlan, auditsWebhookCreation } from "./admin-audit-plan.ts";

it("records a deleted group chat, and not one whose title or people changed", () => {
  expect(adminAuditPlan("DELETE", "/api/groups/launch", false)).toMatchObject({ deletesRoom: "launch" });
  expect(adminAuditPlan("PATCH", "/api/groups/launch", false)?.deletesRoom).toBeUndefined();
  expect(adminAuditPlan("DELETE", "/api/groups/launch/members", false)?.deletesRoom).toBeUndefined();
});

it("records a bot's model, which its settings save through a conversation", () => {
  expect(adminAuditPlan("PATCH", "/api/bots/payroll/tasks/t-1", false)?.botId).toBe("payroll");
  expect(adminAuditPlan("DELETE", "/api/bots/payroll/tasks/t-1", false)?.botId).toBeUndefined();
});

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
