import { describe, expect, it, vi } from "vitest";

import { callTool, type ToolCallContext } from "./agents-call.ts";
import { availableTools, catalogProfileFromEnv } from "./agents-catalog.ts";
import { HINDSIGHT_TOOL_DEFINITIONS, HINDSIGHT_TOOL_NAMES } from "./agents-hindsight-tools.ts";

function fixture(response: { ok: boolean; body: Record<string, unknown> }) {
  const apiResponse = vi.fn(async () => ({ ...response, status: response.ok ? 200 : 400 }));
  return { apiResponse, context: { client: { apiResponse }, botId: "iris", threadId: "t1" } as unknown as ToolCallContext };
}

describe("hindsight_recall, hindsight_reflect and hindsight_retain", () => {
  it("are the three definitions, and none of them is an MCP tool of Hindsight's", () => {
    expect([...HINDSIGHT_TOOL_NAMES]).toEqual(HINDSIGHT_TOOL_DEFINITIONS.map((tool) => tool.name));
    expect([...HINDSIGHT_TOOL_NAMES]).toEqual(["hindsight_recall", "hindsight_reflect", "hindsight_retain"]);
  });

  it("are mounted only when the turn says Hindsight is on", () => {
    const names = (env: Record<string, string>) => availableTools(catalogProfileFromEnv(env as NodeJS.ProcessEnv)).map((tool) => tool.name);
    expect(names({ OMB_HINDSIGHT: "1" })).toEqual(expect.arrayContaining([...HINDSIGHT_TOOL_NAMES]));
    for (const env of [{}, { OMB_HINDSIGHT: "0" }] as Array<Record<string, string>>) for (const tool of HINDSIGHT_TOOL_NAMES) expect(names(env)).not.toContain(tool);
  });

  it.each([
    ["hindsight_recall", "/api/internal/hindsight/recall", { query: "venue" }],
    ["hindsight_reflect", "/api/internal/hindsight/reflect", { query: "what do I prefer?" }],
    ["hindsight_retain", "/api/internal/hindsight/retain", { content: "The venue is the Blue Room." }],
  ])("%s posts to the server with the bot and thread, and returns its text", async (name, path, args) => {
    const f = fixture({ ok: true, body: { text: "answer" } });
    expect(await callTool(name, args, f.context)).toEqual({ text: "answer" });
    expect(f.apiResponse).toHaveBeenCalledWith(path, { method: "POST", body: JSON.stringify({ fromBotId: "iris", fromThreadId: "t1", ...args }) });
  });

  it("returns the server's refusal as an error the bot can read", async () => {
    const f = fixture({ ok: false, body: { error: "Hindsight isn't available for this bot here" } });
    expect(await callTool("hindsight_recall", { query: "venue" }, f.context)).toEqual({ text: "Hindsight isn't available for this bot here", isError: true });
  });
});
