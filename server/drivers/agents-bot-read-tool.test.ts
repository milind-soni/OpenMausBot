import { describe, expect, it, vi } from "vitest";

import { isReadOnlyAgentTool } from "../agent-tool-policy.ts";
import { callTool, type ToolCallContext } from "./agents-call.ts";
import { availableTools } from "./agents-catalog.ts";
import { catalogProfileFromEnv } from "./agents-catalog-profile.ts";
import { BOT_READ_TOOL_DEFINITIONS, callBotReadTool, ALL_BOT_AUTOMATIONS_TOOL, INSPECT_BOT_PROFILE_TOOL } from "./agents-bot-read-tool.ts";

const context = (answer: { ok: boolean; body: Record<string, unknown> }) => ({ client: { apiResponse: vi.fn(async () => answer) } }) as unknown as ToolCallContext;

describe("the read-only looks at other bots", () => {
  it("are read-only and listed to every bot, Chief or not, in a chat or a room", () => {
    for (const name of [INSPECT_BOT_PROFILE_TOOL, ALL_BOT_AUTOMATIONS_TOOL]) {
      expect(isReadOnlyAgentTool(name)).toBe(true);
      for (const env of [{}, { OMB_CHIEF_OF_STAFF: "1" }, { OMB_ROOM_TURN: "1" }, { OMB_TEAM_PEOPLE: "1" }]) {
        expect(availableTools(catalogProfileFromEnv({ OMB_BOT_ID: "bot", ...env })).map((tool) => tool.name)).toContain(name);
      }
    }
  });

  it("reads one bot by its exact id, and every bot at once", async () => {
    const one = context({ ok: true, body: { bot: { id: "writer" } } });
    await expect(callTool(INSPECT_BOT_PROFILE_TOOL, { bot_id: "writer" }, one)).resolves.toEqual({ text: '{"bot":{"id":"writer"}}' });
    expect(one.client.apiResponse).toHaveBeenCalledWith("/api/internal/bot-read?bot_id=writer");

    const all = context({ ok: true, body: { bots: [] } });
    await expect(callTool(ALL_BOT_AUTOMATIONS_TOOL, {}, all)).resolves.toEqual({ text: '{"bots":[]}' });
    expect(all.client.apiResponse).toHaveBeenCalledWith("/api/internal/all-routines");
  });

  it("asks for the id rather than reading anything without one", async () => {
    const asked = context({ ok: true, body: {} });
    for (const args of [{}, { bot_id: "  " }, { bot_id: null }]) {
      expect(await callBotReadTool(INSPECT_BOT_PROFILE_TOOL, args, asked)).toMatchObject({ isError: true });
    }
    expect(asked.client.apiResponse).not.toHaveBeenCalled();
  });

  it("hands the bot the route's one-line reason as an answer, and its refusal as a failed call", async () => {
    const refused = context({ ok: true, body: { refused: "Bot payroll is archived, so nothing about it was read." } });
    await expect(callBotReadTool(INSPECT_BOT_PROFILE_TOOL, { bot_id: "payroll" }, refused))
      .resolves.toEqual({ text: "Bot payroll is archived, so nothing about it was read." });
    await expect(callBotReadTool(INSPECT_BOT_PROFILE_TOOL, { bot_id: "writer" }, context({ ok: false, body: { error: "not yours" } })))
      .resolves.toEqual({ text: "not yours", isError: true });
  });

  it("offers no way to change anything", () => {
    for (const tool of BOT_READ_TOOL_DEFINITIONS) {
      expect(Object.keys(tool.inputSchema.properties)).toEqual(tool.name === INSPECT_BOT_PROFILE_TOOL ? ["bot_id"] : []);
      expect(tool.description).toMatch(/Read-only/);
    }
    const asked = context({ ok: true, body: { bots: [] } });
    void callBotReadTool(ALL_BOT_AUTOMATIONS_TOOL, { bot_id: "writer" }, asked);
    expect(asked.client.apiResponse).toHaveBeenCalledWith("/api/internal/all-routines");
  });
});
