import { describe, expect, it } from "vitest";

import { allowsTool, canUseMcpServer, narrowsNativeTools, parseToolScope, toolScopeWidens } from "./tool-scope.ts";

describe("per-bot tool selection", () => {
  it("distinguishes native restrictions from an MCP-only clamp", () => {
    for (const scope of [undefined, {}, { deny: [] }, { allow: ["native:*", "mcp:notes:read"] }, { deny: ["mcp:notes:*"] }]) expect(narrowsNativeTools(scope)).toBe(false);
    for (const scope of [{ allow: [] }, { allow: ["mcp:notes:read"] }, { deny: ["native:read"] }, { allow: ["native:*"], deny: ["native:bash"] }, { allow: "all" }]) expect(narrowsNativeTools(scope)).toBe(true);
  });
  it("keeps legacy tools available when no selection exists", () => {
    expect(allowsTool(undefined, { kind: "native", name: "bash" })).toBe(true);
    expect(allowsTool(undefined, { kind: "mcp", server: "computer", name: "click" })).toBe(true);
    expect(allowsTool({}, { kind: "mcp", server: "agents", name: "coordinate_bots" })).toBe(true);
  });

  it("gives a drafter only its selected native tools", () => {
    const scope = { allow: ["native:read", "native:edit", "native:write"] };
    expect(allowsTool(scope, { kind: "native", name: "read" })).toBe(true);
    expect(allowsTool(scope, { kind: "native", name: "edit" })).toBe(true);
    expect(allowsTool(scope, { kind: "native", name: "write" })).toBe(true);
    expect(allowsTool(scope, { kind: "native", name: "bash" })).toBe(false);
    expect(allowsTool(scope, { kind: "mcp", server: "computer", name: "read" })).toBe(false);
    expect(allowsTool(scope, { kind: "mcp", server: "agents", name: "list_bots" })).toBe(false);
  });

  it("gives a mail bot the selected server while a deny still excludes sending", () => {
    const scope = { allow: ["mcp:fastmail:*"], deny: ["mcp:fastmail:send_mail"] };
    expect(allowsTool(scope, { kind: "mcp", server: "fastmail", name: "search_mail" })).toBe(true);
    expect(allowsTool(scope, { kind: "mcp", server: "fastmail", name: "send_mail" })).toBe(false);
    expect(allowsTool(scope, { kind: "mcp", server: "agents", name: "search_mail" })).toBe(false);
    expect(allowsTool(scope, { kind: "native", name: "bash" })).toBe(false);
  });

  it("treats an empty allowlist as no tools and deny-only scope as a restriction", () => {
    expect(allowsTool({ allow: [] }, { kind: "native", name: "read" })).toBe(false);
    expect(allowsTool({ allow: [] }, { kind: "mcp", server: "fastmail", name: "search_mail" })).toBe(false);
    expect(allowsTool({ deny: ["native:bash"] }, { kind: "native", name: "read" })).toBe(true);
    expect(allowsTool({ deny: ["native:bash"] }, { kind: "native", name: "bash" })).toBe(false);
    expect(allowsTool({ allow: ["native:*"], deny: ["native:write"] }, { kind: "native", name: "write" })).toBe(false);
  });

  it("matches original names without alias, case or namespace confusion", () => {
    const scope = { allow: ["mcp:notes:read-notes", "mcp:notes:namespace:read", "native:read"] };
    expect(allowsTool(scope, { kind: "mcp", server: "notes", name: "read-notes" })).toBe(true);
    expect(allowsTool(scope, { kind: "mcp", server: "notes", name: "read_notes" })).toBe(false);
    expect(allowsTool(scope, { kind: "mcp", server: "notes", name: "namespace:read" })).toBe(true);
    expect(allowsTool(scope, { kind: "mcp", server: "notes", name: "Read-notes" })).toBe(false);
    expect(allowsTool(scope, { kind: "mcp", server: "notes-other", name: "read-notes" })).toBe(false);
    expect(allowsTool(scope, { kind: "native", name: "notes_read_notes" })).toBe(false);
    expect(allowsTool(scope, { kind: "mcp", server: "notes", name: "read" })).toBe(false);
  });

  it.each([
    null, false, "all", [], { allow: "*" }, { allow: undefined }, { deny: null },
    { enabled: true }, { allow: ["native:read", 42] }, { allow: ["read"] },
    { allow: ["native:"] }, { allow: ["mcp:notes:"] }, { allow: ["mcp:*:read"] },
    { allow: ["mcp:Notes:read"] }, { allow: ["mcp:notes:read*"] },
    { allow: ["native:read*"] }, { allow: ["native:read\n"] },
    { allow: ["native:read\u0000"] }, { allow: ["mcp:notes:read\u007f"] },
    { allow: Array.from({ length: 257 }, (_, i) => `native:tool_${i}`) },
    { allow: [`native:${"x".repeat(1024)}`] },
    JSON.parse('{"__proto__":{"allow":["native:read"]}}'),
    Object.create({ allow: ["native:read"] }), { allow: Array(1) },
    Object.defineProperty({}, "allow", { get: () => ["native:read"] }),
  ])("rejects malformed selection %j without granting a valid tool", (scope) => {
    expect(parseToolScope(scope).ok).toBe(false);
    expect(allowsTool(scope, { kind: "native", name: "read" })).toBe(false);
    expect(allowsTool(scope, { kind: "mcp", server: "notes", name: "read" })).toBe(false);
    expect(canUseMcpServer(scope, "notes")).toBe(false);
  });

  it("normalizes duplicate entries without turning an explicit empty allow into inheritance", () => {
    expect(parseToolScope(undefined)).toEqual({ ok: true, scope: undefined });
    expect(parseToolScope({ allow: [], deny: ["native:bash", "native:bash"] })).toEqual({
      ok: true, scope: { allow: [], deny: ["native:bash"] },
    });
    expect(parseToolScope({ allow: ["native:read", "native:read", "mcp:notes:read"] })).toEqual({
      ok: true, scope: { allow: ["native:read", "mcp:notes:read"] },
    });
  });

  it("never mounts a server with no permitted tools", () => {
    expect(canUseMcpServer(undefined, "agents")).toBe(true);
    expect(canUseMcpServer({ allow: [] }, "agents")).toBe(false);
    expect(canUseMcpServer({ allow: ["native:read"] }, "agents")).toBe(false);
    expect(canUseMcpServer({ allow: ["mcp:fastmail:search_mail"] }, "agents")).toBe(false);
    expect(canUseMcpServer({ allow: ["mcp:agents:coordinate_bots"], deny: ["mcp:agents:coordinate_bots"] }, "agents")).toBe(false);
    expect(canUseMcpServer({ allow: ["mcp:agents:*"], deny: ["mcp:agents:coordinate_bots"] }, "agents")).toBe(true);
    expect(canUseMcpServer({ deny: ["mcp:agents:*"] }, "agents")).toBe(false);
    expect(canUseMcpServer({ allow: ["mcp:agents:unknown"] }, "agents", ["coordinate_bots", "list_bots"])).toBe(false);
    expect(canUseMcpServer({ allow: ["mcp:agents:coordinate_bots"] }, "agents", ["coordinate_bots", "list_bots"])).toBe(true);
    expect(canUseMcpServer(undefined, "agents", [])).toBe(false);
  });

  it.each([
    { scope: { deny: ["mcp:phone:type_text"] }, allowed: false },
    { scope: { deny: ["mcp:phone:batch"] }, allowed: false },
    { scope: { allow: ["mcp:phone:batch", "mcp:phone:read_screen"] }, allowed: false },
    { scope: { allow: ["mcp:phone:*"] }, allowed: true },
    { scope: { allow: ["batch", "open_app", "tap_text", "tap", "swipe", "type_text", "press", "read_screen"].map((name) => `mcp:phone:${name}`) }, allowed: true },
    { scope: undefined, allowed: true },
  ])("lets a phone batch run only where all its step tools may: $scope", ({ scope, allowed }) => {
    expect(allowsTool(scope, { kind: "mcp", server: "phone", name: "batch" })).toBe(allowed);
  });

  it("keeps another server's batch tool to its own selector", () => {
    expect(allowsTool({ allow: ["mcp:notes:batch"] }, { kind: "mcp", server: "notes", name: "batch" })).toBe(true);
  });

  describe("a computer's file tools", () => {
    const allowed = (scope: unknown, name: string) => allowsTool(scope, { kind: "mcp", server: "computer", name });

    it("refuses a newer tool that does what a refused older one does", () => {
      expect(allowed({ deny: ["mcp:computer:write_file"] }, "edit_file")).toBe(false);
      expect(allowed({ deny: ["mcp:computer:read_file"] }, "search_text")).toBe(false);
      expect(allowed({ allow: ["mcp:computer:*"], deny: ["mcp:computer:write_file"] }, "edit_file")).toBe(false);
      expect(allowed({ allow: ["mcp:computer:edit_file"], deny: ["mcp:computer:write_file"] }, "edit_file")).toBe(false);
      expect(canUseMcpServer({ allow: ["mcp:computer:edit_file"], deny: ["mcp:computer:write_file"] }, "computer")).toBe(false);
    });

    it("takes nothing else away", () => {
      expect(allowed({ deny: ["mcp:computer:edit_file"] }, "write_file")).toBe(true);
      expect(allowed({ deny: ["mcp:computer:search_text"] }, "read_file")).toBe(true);
      const neither = { deny: ["mcp:computer:read_file", "mcp:computer:write_file"] };
      for (const name of ["list_files", "make_folder", "click"]) expect(allowed(neither, name), name).toBe(true);
      expect(allowed({ deny: ["mcp:computer:read_file"] }, "edit_file")).toBe(true);
      expect(allowsTool({ deny: ["mcp:notes:write_file"] }, { kind: "mcp", server: "notes", name: "edit_file" })).toBe(true);
    });

    it("gives no newer tool to a selection that lists only the older ones", () => {
      const older = { allow: ["mcp:computer:read_file", "mcp:computer:write_file"] };
      expect(allowed(older, "edit_file")).toBe(false);
      expect(allowed(older, "search_text")).toBe(false);
    });

    it("counts a lifted refusal of the older tool as widening for the newer", () => {
      expect(toolScopeWidens({ allow: ["mcp:computer:edit_file"], deny: ["mcp:computer:write_file"] }, { allow: ["mcp:computer:edit_file"] })).toBe(true);
    });
  });

  it("detects added authority without mistaking narrower or equivalent selections for widening", () => {
    expect(toolScopeWidens({ allow: ["native:read"] }, { allow: ["native:edit", "native:read"] })).toBe(true);
    expect(toolScopeWidens({ allow: ["native:*"] }, { allow: ["native:read"] })).toBe(false);
    expect(toolScopeWidens({ allow: ["native:read", "native:edit"] }, { allow: ["native:edit", "native:read"] })).toBe(false);
    expect(toolScopeWidens({ allow: ["mcp:notes:read"] }, { allow: ["mcp:notes:*"] })).toBe(true);
    expect(toolScopeWidens({ allow: ["mcp:notes:*"] }, { allow: ["mcp:notes:read"] })).toBe(false);
    expect(toolScopeWidens({ deny: ["mcp:notes:*"] }, { deny: ["mcp:notes:write"] })).toBe(true);
    expect(toolScopeWidens(undefined, { deny: ["native:bash"] })).toBe(false);
    expect(toolScopeWidens({ allow: ["native:read"] }, undefined)).toBe(true);
    expect(toolScopeWidens({ allow: null }, { allow: [] })).toBe(false);
    expect(toolScopeWidens({ allow: null }, { allow: ["native:read"] })).toBe(true);
  });
});
