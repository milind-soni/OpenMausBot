import { describe, expect, it } from "vitest";

import { mcpExitStatus } from "./chat-mcp-tools.ts";

describe("mcpExitStatus", () => {
  it("says how the MCP server ended", () => {
    expect(mcpExitStatus(null, "SIGKILL")).toBe(" (SIGKILL)");
    expect(mcpExitStatus(7, null)).toBe(" (code 7)");
    expect(mcpExitStatus(0, null)).toBe(" (code 0)");
    expect(mcpExitStatus(null, null)).toBe("");
  });
});
