import { describe, expect, it } from "vitest";

import { availableTools, catalogProfileFromEnv } from "./agents-catalog.ts";
import { callGoalTool, GOAL_TOOL_DEFINITION } from "./agents-goal-tool.ts";

describe("goal tool", () => {
  it("is listed for a one-on-one chat so a bot can create, update or complete the conversation goal", () => {
    const names = availableTools(catalogProfileFromEnv({})).map((tool) => tool.name);
    expect(names).toContain("goal");
  });

  it("is left out of a room, where the person starts Finish together", () => {
    const names = availableTools(catalogProfileFromEnv({ OMB_ROOM: "1" })).map((tool) => tool.name);
    expect(names).not.toContain("goal");
  });

  it("advertises one flat object, with no schema composition", () => {
    expect(JSON.stringify(GOAL_TOOL_DEFINITION.inputSchema)).not.toMatch(/"(oneOf|anyOf|allOf|const|format)":/);
    expect(GOAL_TOOL_DEFINITION.inputSchema.properties.action.enum).toEqual(["create", "update", "complete"]);
  });

  it("refuses a missing action or goal before calling the app, and sends this conversation with a valid create", async () => {
    const calls: Array<[string, unknown]> = [];
    const context = { botId: "bot-1", threadId: "t-1", client: { api: async (path: string, init?: { body?: string }) => { calls.push([path, init?.body ? JSON.parse(init.body) : undefined]); return { goal: "Ship it" }; } } } as never;
    expect((await callGoalTool({}, context)).isError).toBe(true);
    expect((await callGoalTool({ action: "create" }, context)).isError).toBe(true);
    expect(calls).toEqual([]);
    expect((await callGoalTool({ action: "create", goal: "Ship it" }, context)).text).toContain("Ship it");
    expect(calls).toEqual([["/api/internal/goal", { fromBotId: "bot-1", fromThreadId: "t-1", action: "create", goal: "Ship it" }]]);
  });
});
