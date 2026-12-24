import { describe, expect, it } from "vitest";

import { callTool, type ToolCallContext } from "./agents-call.ts";
import { availableTools } from "./agents-catalog.ts";

function context(body: Record<string, unknown>, ok = true): { value: ToolCallContext; calls: Array<{ path: string; body: unknown }> } {
  const calls: Array<{ path: string; body: unknown }> = [];
  return {
    calls,
    value: {
      botId: "bot-1", threadId: "room-thread", externalRuntime: false, sharedComputers: false,
      client: {
        api: async () => ({}),
        apiResponse: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return { ok, status: ok ? 200 : 409, body };
        },
      },
    },
  };
}

describe("room_plan", () => {
  it("is mounted only in rooms", () => {
    const profile = { skillAuthoring: false, sharedComputers: false, voiceNotes: false, cloudHome: false, chief: false, botId: "bot-1" };
    expect(availableTools(profile).some((tool) => tool.name === "room_plan")).toBe(false);
    expect(availableTools({ ...profile, room: true }).some((tool) => tool.name === "room_plan")).toBe(true);
  });

  it("uses the turn capability and returns the route's versioned page", async () => {
    const fixture = context({ slug: "goal", revision: "r2", content: "Ship the plan." });
    expect(await callTool("room_plan", { action: "read", slug: "goal" }, fixture.value)).toEqual({
      text: JSON.stringify({ slug: "goal", revision: "r2", content: "Ship the plan." }),
    });
    expect(fixture.calls).toEqual([{ path: "/api/internal/room-plan", body: { action: "read", slug: "goal" } }]);
  });

  it("keeps the current text and revision actionable on a conflict", async () => {
    const conflict = { conflict: true, current_revision: "r3", content: "Teammate's newer text" };
    const fixture = context(conflict, false);
    expect(await callTool("room_plan", { action: "write", slug: "goal", title: "Goal", content: "Stale", base_revision: "r2" }, fixture.value))
      .toEqual({ text: JSON.stringify(conflict), isError: true });
  });

  it("refuses an unknown action before making a request", async () => {
    const fixture = context({});
    expect(await callTool("room_plan", { action: "delete", slug: "goal" }, fixture.value)).toMatchObject({ isError: true });
    expect(fixture.calls).toEqual([]);
  });

  it("rejects a non-string summary but preserves explicit clearing", async () => {
    const invalid = context({});
    expect(await callTool("room_plan", { action: "summary", summary: 123, base_revision: "r1" }, invalid.value)).toMatchObject({ isError: true });
    expect(invalid.calls).toEqual([]);
    const clearing = context({ summary: "", summary_revision: "r2" });
    expect(await callTool("room_plan", { action: "summary", summary: "", base_revision: "r1" }, clearing.value)).not.toMatchObject({ isError: true });
    expect(clearing.calls[0]?.body).toMatchObject({ action: "summary", summary: "" });
  });
});
