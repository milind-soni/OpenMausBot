import { describe, expect, it } from "vitest";
import { createUsageAttribution } from "./usage-attribution.ts";
import type { UsageTrigger } from "./usage-ledger.ts";

const ADA = "ada@acme.test";

function world(running: Record<string, UsageTrigger> = {}) {
  const sections: Record<string, string> = { payroll: "Finance", helpdesk: " " };
  return createUsageAttribution({ section: (botId) => sections[botId], routineWriter: (id) => (id === "digest" ? ADA : undefined), threadTrigger: (threadId) => running[threadId] }).booked;
}
const row = (botId: string, trigger: UsageTrigger, turnId?: string, parent?: string, parentThread = "t") =>
  ({ botId, trigger, ...(turnId ? { turnId } : {}), ...(parent ? { parent: { threadId: parentThread, turnId: parent } } : {}) });

describe("which SDK tenant a usage row was spent for", () => {
  const north = () => {
    const installed: Record<string, string> = { helpdesk: "north" };
    const { began, booked: attribute } = createUsageAttribution({ section: () => undefined, routineWriter: () => undefined,
      tenant: (botId) => installed[botId], threadBot: (threadId) => (threadId === "t-helpdesk" ? "helpdesk" : undefined) });
    return { attribute, began, installed };
  };

  it("takes the tenant from the server's installation, whatever started the turn, and none for a bot of no tenant", () => {
    const { attribute } = north();
    for (const trigger of [{ kind: "owner" }, { kind: "routine", routineId: "digest" }, { kind: "helper", botId: "helpdesk", job: "memory" }] as UsageTrigger[]) {
      expect(attribute(row("helpdesk", trigger))).toMatchObject({ tenant: "north" });
    }
    expect(attribute(row("payroll", { kind: "owner" }))).not.toHaveProperty("tenant");
  });

  it("counts work a tenant's bot hands on as the tenant's, through teammates of teammates and while its own turn still runs", () => {
    const { attribute } = north();
    attribute(row("helpdesk", { kind: "owner" }, "turn-asked"));
    expect(attribute(row("payroll", { kind: "bot", botId: "helpdesk" }, "turn-helper", "turn-asked"))).toMatchObject({ tenant: "north" });
    expect(attribute(row("research", { kind: "bot", botId: "payroll" }, "turn-deeper", "turn-helper"))).toMatchObject({ tenant: "north" });
    expect(attribute(row("payroll", { kind: "bot", botId: "helpdesk" }, "turn-early", "turn-running", "t-helpdesk"))).toMatchObject({ tenant: "north" });
    expect(attribute(row("payroll", { kind: "bot" }, "turn-orphan", "turn-unknown"))).not.toHaveProperty("tenant");
  });

  it("stops naming a tenant once the bot is no longer installed for it", () => {
    const { attribute, installed } = north();
    delete installed.helpdesk;
    expect(attribute(row("helpdesk", { kind: "owner" }))).not.toHaveProperty("tenant");
  });

  it("keeps the tenant a turn started with when the customer is removed before the turn ends", () => {
    const { attribute, began, installed } = north();
    began({ botId: "helpdesk", turnId: "turn-running" });
    delete installed.helpdesk;
    expect(attribute(row("helpdesk", { kind: "owner" }, "turn-running"))).toMatchObject({ tenant: "north" });
    expect(attribute(row("helpdesk", { kind: "owner" }, "turn-after"))).not.toHaveProperty("tenant");
  });

  it("counts a teammate's teammate that finishes before both turns above it", () => {
    const { attribute, began } = north();
    began({ botId: "helpdesk", turnId: "turn-asked" });
    began({ botId: "payroll", turnId: "turn-helper", parent: { threadId: "t-helpdesk", turnId: "turn-asked" } });
    began({ botId: "research", turnId: "turn-deeper", parent: { threadId: "t-payroll", turnId: "turn-helper" } });
    expect(attribute(row("research", { kind: "bot", botId: "payroll" }, "turn-deeper", "turn-helper", "t-payroll"))).toMatchObject({ tenant: "north" });
  });

  it("goes by the bot that handed the work on when a restart lost the turn it came from", () => {
    const { attribute } = north();
    expect(attribute(row("payroll", { kind: "bot", botId: "helpdesk" }, "turn-resumed"))).toMatchObject({ tenant: "north" });
    expect(attribute(row("payroll", { kind: "bot", botId: "research" }, "turn-of-no-tenant"))).not.toHaveProperty("tenant");
  });
});

describe("who and which department a usage row was spent for", () => {
  it("stamps the bot's department as it is when booked, and none for a blank one", () => {
    const attribute = world();
    expect(attribute(row("payroll", { kind: "owner" }))).toMatchObject({ section: "Finance" });
    expect(attribute(row("helpdesk", { kind: "owner" }))).not.toHaveProperty("section");
  });

  it("names a routine's writer, and leaves a routine nobody on the team wrote as it was", () => {
    const attribute = world();
    expect(attribute(row("payroll", { kind: "routine", routineId: "digest" })).trigger).toEqual({ kind: "routine", routineId: "digest", email: ADA });
    expect(attribute(row("payroll", { kind: "routine", routineId: "other" })).trigger).toEqual({ kind: "routine", routineId: "other" });
  });

  it("follows delegated work back to the person whose turn started it, through teammates of teammates", () => {
    const attribute = world();
    attribute(row("payroll", { kind: "user", email: ADA }, "turn-ada"));
    expect(attribute(row("helpdesk", { kind: "bot", botId: "payroll" }, "turn-helper", "turn-ada")).trigger).toEqual({ kind: "bot", botId: "payroll", email: ADA });
    expect(attribute(row("payroll", { kind: "bot", botId: "helpdesk" }, "turn-deeper", "turn-helper")).trigger).toMatchObject({ email: ADA });
    expect(attribute(row("payroll", { kind: "bot" }, "turn-orphan", "turn-unknown")).trigger).toEqual({ kind: "bot" });
    expect(attribute(row("payroll", { kind: "owner" }, "turn-owner")).trigger).toEqual({ kind: "owner" });
  });

  it("names the person while the delegating turn is still running, and books a room member's turn it handed work to as theirs", () => {
    const attribute = world({ "t-ada": { kind: "user", email: ADA } });
    expect(attribute(row("helpdesk", { kind: "bot", botId: "payroll" }, "turn-child", "turn-ada-running", "t-ada")).trigger).toEqual({ kind: "bot", botId: "payroll", email: ADA });
    expect(attribute(row("helpdesk", { kind: "owner" }, "turn-room", "turn-ada-running", "t-ada")).trigger).toEqual({ kind: "owner", email: ADA });
    expect(attribute(row("helpdesk", { kind: "owner" }, "turn-plain")).trigger).toEqual({ kind: "owner" });
  });
});
