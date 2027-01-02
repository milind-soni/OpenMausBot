import { describe, expect, it } from "vitest";

import { asksAPerson } from "./auto-approve.ts";
import { providerRequestTool } from "./provider-tool-allow.ts";
import { turnMountedMcp } from "./turn-mounted-mcp.ts";

const servers = (names: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(names.map((name) => [name, null]));

describe("a turn's mounted MCP inventory", () => {
  it("resolves a late report against the servers the turn mounted, not the ones configured now", () => {
    const threadId = "mounted-mcp-test";
    // The turn mounted `srv` and `srv_team`; `srv_team` was removed from the bot's config while the turn kept
    // running. Its reports resolve against what the turn mounted, not what is configured now.
    turnMountedMcp.record(threadId, ["srv", "srv_team"]);
    try {
      const mounted = turnMountedMcp.resolve(threadId, ["srv"]);
      // The removed server is still mounted for this turn, so it is still a candidate its report can name.
      expect(mounted).toEqual(["srv", "srv_team"]);
      const ask = "mcp_srv_team_ask_user";
      // Both mounted names fit the flat report, so nothing resolves: the flat-name suffix still asks a person.
      expect(providerRequestTool(ask, undefined, servers(mounted))).toBeNull();
      expect(asksAPerson(ask, undefined, providerRequestTool(ask, undefined, servers(mounted))?.tool)).toBe(true);
      // The live list has only `srv`, which claims the report: its resolved tail `team_ask_user` is not a
      // literal ask tool, and that miss is what the mount-time inventory prevents under Full access.
      const live = providerRequestTool(ask, undefined, servers(["srv"]));
      expect(live).toEqual({ server: "srv", tool: "team_ask_user" });
      expect(asksAPerson(ask, undefined, live?.tool)).toBe(false);
    } finally {
      turnMountedMcp.release(threadId);
    }
    // A turn this process never mounted falls back to the live mountable list.
    expect(turnMountedMcp.resolve(threadId, ["srv"])).toEqual(["srv"]);
  });
});

it("cannot grant a named tool against a replacement server or an unmounted configuration", () => {
  const thread = "replaced";
  const config = { command: "first" };
  turnMountedMcp.record(thread, ["custom"], { custom: config, other: config });
  try {
    expect(turnMountedMcp.unchanged(thread, "custom", { ...config })).toBe(true);
    expect(turnMountedMcp.unchanged(thread, "custom", { command: "second" })).toBe(false);
    expect(turnMountedMcp.unchanged(thread, "other", config)).toBe(false);
  } finally {
    turnMountedMcp.release(thread);
  }
  expect(turnMountedMcp.unchanged(thread, "custom", config)).toBe(false);
});
