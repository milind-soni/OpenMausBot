import { describe, expect, it } from "vitest";

import { availableTools, fullInputSchema } from "./agents-catalog.ts";
import { catalogProfileFromEnv } from "./agents-catalog-profile.ts";
import { toolCues } from "./agents-tool-cues.ts";

const tools = () => availableTools({ ...catalogProfileFromEnv({}), botId: "kiwi", skillAuthoring: true });
const appSettings = () => tools().find((tool) => tool.name === "app_settings")!;
const actions = (tool: { inputSchema: unknown }) => (tool.inputSchema as { properties: { action: { enum: string[] } } }).properties.action.enum;

describe("app_settings about and doctor", () => {
  it("are advertised to every bot, and the description opens with when to use them", () => {
    expect(actions(appSettings())).toEqual(expect.arrayContaining(["about", "doctor"]));
    expect(appSettings().description).toMatch(/^Use for how OpenMausBot works, what it can do or where something is: call about with the topic, answer from its page. doctor checks the setup. /);
  });

  it("reach the turn's tool cues as one line", () => {
    expect(toolCues(tools())).toContain("\napp_settings: how OpenMausBot works, what it can do or where something is: call about with the topic, answer from its page.");
  });

  it("are accepted by the full schema a call is held to", () => {
    expect(JSON.stringify(fullInputSchema("app_settings"))).toContain("\"doctor\"");
  });
});
