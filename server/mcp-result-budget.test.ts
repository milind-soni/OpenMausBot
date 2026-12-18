import { describe, expect, it } from "vitest";

import { customMcpServers } from "./config.ts";
import { markOAuthServers } from "./mcp-oauth-mark.ts";
import { attachCustomMcp, customMcpResultBudgets } from "./mcp-result-budget.ts";
import { createTurnMcpBroker } from "./turn-mcp-broker.ts";

const cfg = (mcpServers: Record<string, unknown>) =>
  ({ mcpServers }) as Parameters<typeof customMcpServers>[0];

describe("customMcpResultBudgets", () => {
  it("keeps a per-server result budget out of the spec and reports it on its own", () => {
    const config = cfg({
      motion: { command: "effectcraft-mcp", resultBudget: 40_000 },
      raw: { url: "https://raw.example/mcp", resultBudget: 0 },
      plain: { command: "notes-mcp" },
    });
    // the spec an engine mounts never carries a field it might reject
    expect(customMcpServers(config).motion).toEqual({ command: "effectcraft-mcp", args: [], env: {} });
    expect(customMcpResultBudgets(config, ["motion", "raw", "plain", "gone"])).toEqual({ motion: 40_000, raw: 0 });
    expect(customMcpResultBudgets(config, ["plain"])).toEqual({});
  });
});

describe("attachCustomMcp", () => {
  it("adds the servers and only the limits they set, and nothing for no servers", () => {
    const config = cfg({ motion: { command: "effectcraft-mcp", resultBudget: 40_000 }, plain: { command: "notes-mcp" } });
    const servers = customMcpServers(config);
    const withLimit: Parameters<typeof attachCustomMcp>[0] = {};
    attachCustomMcp(withLimit, servers, config);
    expect(withLimit).toEqual({ custom: servers, customResultBudgets: { motion: 40_000 } });
    const withoutLimit: Parameters<typeof attachCustomMcp>[0] = {};
    attachCustomMcp(withoutLimit, { plain: servers.plain }, config);
    expect(withoutLimit).toEqual({ custom: { plain: servers.plain } });
    const none: Parameters<typeof attachCustomMcp>[0] = {};
    attachCustomMcp(none, {}, config);
    expect(none).toEqual({});
  });

  it("brokers only OAuth-backed URL servers outside the box, keeping the same address across a bearer refresh", () => {
    const config = cfg({});
    const broker = createTurnMcpBroker({ origin: "http://127.0.0.1:8799" });
    const custom = markOAuthServers({
      oauth: { type: "http" as const, url: "https://mcp.oauth.example/mcp", headers: { Authorization: "Bearer first" } },
      fixed: { type: "http" as const, url: "https://mcp.fixed.example/mcp", headers: { "X-Key": "fixed-key" } },
    }, new Set(["oauth"]));
    const first: Parameters<typeof attachCustomMcp>[0] = {};
    attachCustomMcp(first, custom, config, { botId: "b1", threadId: "t1" }, undefined, undefined, broker);
    const mounted = first.custom!.oauth as { url: string; headers: Record<string, string> };
    expect(mounted.url).toMatch(/^http:\/\/127\.0\.0\.1:8799\/api\/internal\/turn-mcp\/omb_tm_[a-f0-9]{48}\/mcp-oauth$/);
    expect(mounted.headers).toEqual({});
    expect(first.custom!.fixed).toEqual(custom.fixed);
    expect(JSON.stringify(first.custom)).not.toContain("Bearer first");

    const refreshed = markOAuthServers({
      ...custom,
      oauth: { ...custom.oauth, headers: { Authorization: "Bearer second" } },
    }, new Set(["oauth"]));
    const second: Parameters<typeof attachCustomMcp>[0] = {};
    attachCustomMcp(second, refreshed, config, { botId: "b1", threadId: "t1" }, undefined, undefined, broker);
    expect((second.custom!.oauth as { url: string }).url).toBe(mounted.url);
  });
});
