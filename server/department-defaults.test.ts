import { describe, expect, it } from "vitest";
import { normalizeDepartmentBotDefaults } from "../shared/departments.ts";
import { mergeBotCreationDefaults } from "./department-defaults.ts";
import { resolveBotCreationDefaults } from "./new-bot-defaults.ts";

describe("department bot defaults", () => {
  it("normalizes and strips empty fields from department defaults", () => {
    expect(normalizeDepartmentBotDefaults({ approvalMode: "ask", soul: "  Always cite CRM links.  ", mcpServers: ["hubspot", "hubspot", "  "] }))
      .toEqual({ approvalMode: "ask", soul: "Always cite CRM links.", mcpServers: ["hubspot"] });
    expect(normalizeDepartmentBotDefaults({})).toBeUndefined();
    expect(normalizeDepartmentBotDefaults({ soul: "   ", mcpServers: [] })).toBeUndefined();
  });

  it("applies department defaults over workspace defaults while honoring explicit bot creation overrides", () => {
    const orgDefaults = {
      profile: {
        approvalMode: "ask" as const,
        soul: "Workspace default",
        mcpServers: ["linear"],
        modelSelection: { instanceId: "inst-org", model: "org-model" },
      },
      memory: {},
      skills: [],
      routines: [],
    };
    const deptDefaults = {
      approvalMode: "auto" as const,
      soul: "Sales tone: concise and revenue-focused",
      mcpServers: ["hubspot", "gong"],
      modelSelection: { instanceId: "inst-sales", model: "sales-model" },
    };

    const merged = mergeBotCreationDefaults(orgDefaults, deptDefaults);
    const created = resolveBotCreationDefaults(merged, { name: "Outbound", section: "Sales" });
    expect(created.profile.approvalMode).toBe("auto");
    expect(created.profile.soul).toBe("Sales tone: concise and revenue-focused");
    expect(created.profile.mcpServers).toEqual(["hubspot", "gong"]);
    expect(created.profile.modelSelection).toEqual({ instanceId: "inst-sales", model: "sales-model" });

    // Explicit fields in the creation request override department defaults.
    const overridden = resolveBotCreationDefaults(merged, {
      name: "Careful Bot",
      section: "Sales",
      settings: {
        approvalMode: "ask",
        soul: "Custom instructions",
      },
    });
    expect(overridden.profile.approvalMode).toBe("ask");
    expect(overridden.profile.soul).toBe("Custom instructions");
    expect(overridden.profile.mcpServers).toEqual(["hubspot", "gong"]);
  });
});
