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
    const { began, booked: attribute, tenantOf } = createUsageAttribution({ section: () => undefined, routineWriter: () => undefined, tenant: (botId) => installed[botId] });
    return { attribute, began, tenantOf, installed };
  };

  it("takes the tenant from the server's installation, whatever started the turn, and none for a bot of no tenant", () => {
    const { attribute } = north();
    for (const trigger of [{ kind: "owner" }, { kind: "routine", routineId: "digest" }, { kind: "helper", botId: "helpdesk", job: "memory" }] as UsageTrigger[]) {
      expect(attribute(row("helpdesk", trigger))).toMatchObject({ tenant: "north" });
    }
    expect(attribute(row("payroll", { kind: "owner" }))).not.toHaveProperty("tenant");
  });

  it("counts work a tenant's bot hands on as the tenant's, through teammates of teammates and while its own turn still runs", () => {
    const { attribute, began } = north();
    attribute(row("helpdesk", { kind: "owner" }, "turn-asked"));
    expect(attribute(row("payroll", { kind: "bot", botId: "helpdesk" }, "turn-helper", "turn-asked"))).toMatchObject({ tenant: "north" });
    expect(attribute(row("research", { kind: "bot", botId: "payroll" }, "turn-deeper", "turn-helper"))).toMatchObject({ tenant: "north" });
    began({ botId: "helpdesk", turnId: "turn-running" });
    expect(attribute(row("payroll", { kind: "bot", botId: "helpdesk" }, "turn-early", "turn-running"))).toMatchObject({ tenant: "north" });
  });

  it("keeps the dispatch tenant when the installation disappears before the first engine event", () => {
    const { attribute, began, installed } = north();
    const tenant = installed.helpdesk;
    delete installed.helpdesk;
    began({ botId: "helpdesk", turnId: "in-flight", tenant });
    expect(attribute(row("helpdesk", { kind: "user" }, "in-flight"))).toMatchObject({ tenant: "north" });
    expect(attribute(row("helpdesk", { kind: "user" }, "later"))).not.toHaveProperty("tenant");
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

  it("keeps a turn that started for no tenant so, with the work it hands on, when its bot is given to a customer meanwhile", () => {
    const { attribute, began, installed } = north();
    began({ botId: "payroll", turnId: "turn-own" });
    installed.payroll = "north";
    began({ botId: "research", turnId: "turn-handed", parent: { threadId: "t", turnId: "turn-own" } });
    expect(attribute(row("research", { kind: "bot", botId: "payroll" }, "turn-handed", "turn-own"))).not.toHaveProperty("tenant");
    expect(attribute(row("payroll", { kind: "owner" }, "turn-own"))).not.toHaveProperty("tenant");
    expect(attribute(row("payroll", { kind: "owner" }, "turn-next"))).toMatchObject({ tenant: "north" });
  });

  it("goes by the tenant of whoever sent the work, never by the bot that opened the conversation it lands in", () => {
    const { attribute, began, installed } = north();
    installed.stock = "south";
    const openedByNorth: UsageTrigger = { kind: "bot", botId: "helpdesk" };
    began({ botId: "payroll", turnId: "turn-own" });
    began({ botId: "stock", turnId: "turn-south" });
    expect(attribute(row("research", openedByNorth, "turn-from-own", "turn-own"))).not.toHaveProperty("tenant");
    expect(attribute(row("research", openedByNorth, "turn-from-south", "turn-south"))).toMatchObject({ tenant: "south" });
  });

  it("goes on with the tenant a wait kept, also for the work that turn hands on, unless its bot has a tenant of its own", () => {
    const { attribute, began, tenantOf } = north();
    began({ botId: "helpdesk", turnId: "turn-asked" });
    began({ botId: "payroll", turnId: "turn-waits", parent: { threadId: "t", turnId: "turn-asked" } });
    began({ botId: "payroll", turnId: "turn-own" });
    expect([tenantOf("turn-waits"), tenantOf("turn-own"), tenantOf("turn-unknown"), tenantOf(undefined)]).toEqual(["north", undefined, undefined, undefined]);

    began({ botId: "payroll", turnId: "turn-after-the-wait", tenant: "south" });
    began({ botId: "research", turnId: "turn-handed", parent: { threadId: "t", turnId: "turn-after-the-wait" } });
    began({ botId: "helpdesk", turnId: "turn-installed", tenant: "south" });
    expect(attribute(row("payroll", { kind: "bot" }, "turn-after-the-wait"))).toMatchObject({ tenant: "south" });
    expect(attribute(row("research", { kind: "bot" }, "turn-handed", "turn-after-the-wait"))).toMatchObject({ tenant: "south" });
    expect(attribute(row("helpdesk", { kind: "bot" }, "turn-installed"))).toMatchObject({ tenant: "north" });
  });

  it("names no tenant when a restart lost the turn the work came from", () => {
    const { attribute } = north();
    expect(attribute(row("research", { kind: "bot", botId: "helpdesk" }, "turn-rerun"))).not.toHaveProperty("tenant");
    expect(attribute(row("research", { kind: "bot", botId: "helpdesk" }, "turn-orphan", "turn-unknown"))).not.toHaveProperty("tenant");
  });

  it("settles a turn whose bot isn't known at its start when it is booked", () => {
    const { attribute, began } = north();
    began({ botId: undefined, turnId: "turn-room" });
    expect(attribute(row("helpdesk", { kind: "owner" }, "turn-room"))).toMatchObject({ tenant: "north" });
  });

  it("counts a teammate's teammate that finishes before both turns above it", () => {
    const { attribute, began } = north();
    began({ botId: "helpdesk", turnId: "turn-asked" });
    began({ botId: "payroll", turnId: "turn-helper", parent: { threadId: "t-helpdesk", turnId: "turn-asked" } });
    began({ botId: "research", turnId: "turn-deeper", parent: { threadId: "t-payroll", turnId: "turn-helper" } });
    expect(attribute(row("research", { kind: "bot", botId: "payroll" }, "turn-deeper", "turn-helper", "t-payroll"))).toMatchObject({ tenant: "north" });
  });
});

describe("who and which department a usage row was spent for", () => {
  it("puts the department, the customer and the person on one row, each found its own way", () => {
    const sections: Record<string, string> = { helpdesk: "Support", payroll: "Finance" }, installed: Record<string, string> = { helpdesk: "north" };
    const { began, booked } = createUsageAttribution({ section: (botId) => sections[botId], tenant: (botId) => installed[botId], routineWriter: (id) => (id === "digest" ? ADA : undefined) });
    began({ botId: "helpdesk", turnId: "turn-asked" });
    began({ botId: "payroll", turnId: "turn-handed", parent: { threadId: "t", turnId: "turn-asked" } });
    expect(booked(row("helpdesk", { kind: "user", email: ADA }, "turn-asked"))).toMatchObject({ section: "Support", tenant: "north", trigger: { email: ADA } });
    expect(booked(row("payroll", { kind: "bot", botId: "helpdesk" }, "turn-handed", "turn-asked"))).toMatchObject({ section: "Finance", tenant: "north", trigger: { email: ADA } });
    began({ botId: "payroll", turnId: "turn-after-the-wait", tenant: "north" });
    expect(booked(row("payroll", { kind: "bot" }, "turn-after-the-wait"))).toMatchObject({ section: "Finance", tenant: "north" });
    // The department is the one the bot is in at the end, the customer the one the turn started for.
    began({ botId: "helpdesk", turnId: "turn-routine" });
    sections.helpdesk = "Sales";
    delete installed.helpdesk;
    expect(booked(row("helpdesk", { kind: "routine", routineId: "digest" }, "turn-routine"))).toMatchObject({ section: "Sales", tenant: "north", trigger: { kind: "routine", email: ADA } });
  });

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
