import { basename, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import { OWN_APPS_SERVER } from "../shared/own-apps.ts";
import { LIST_CACHE_ENV } from "./mcp-list-front.ts";
import { listCacheFile, listIdentity, withListCaches } from "./mcp-list-cache.ts";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";

const T1 = "11111111-aaaa-4aaa-8aaa-111111111111";
const T2 = "22222222-bbbb-4bbb-8bbb-222222222222";
const connectors = (threadId: string, token: string, slugs = "gmail") => ({ command: "/node", args: [SPAWNED_PROXIES.connectors], env: {
  OMB_CONNECTOR_UPSTREAM_URL: "http://127.0.0.1:8799/api/internal/connectors/mcp", OMB_CONNECTOR_UPSTREAM_HEADERS: JSON.stringify({ authorization: `Bearer ${token}` }),
  OMB_CONNECTOR_TOKEN: token, OMB_BOT_ID: "bot", OMB_THREAD_ID: threadId, OMB_CONNECTOR_SERVICE_SLUGS: slugs,
} });
const gated = (threadId: string, upstreamEnv: Record<string, string>, scope?: unknown) => ({ command: "/node", args: [SPAWNED_PROXIES.mcpGate], env: {
  OMB_GATE_NAME: "mine", OMB_GATE_UPSTREAM: JSON.stringify({ command: "npx", args: ["-y", "mine-mcp"], env: upstreamEnv }),
  OMB_GATE_SPILL_DIR: `/data/tool-results/${threadId}`, OMB_GATE_BUDGET: "32000", ...(scope ? { OMB_GATE_TOOL_SCOPE: JSON.stringify(scope) } : {}),
} });

describe("where a slow mount's answers are kept", () => {
  it("is the same file for every conversation of a bot, whatever its bearers, and holds no credential or name", () => {
    const one = listCacheFile("/data", "bot", "composio", connectors(T1, "a".repeat(48)), T1);
    expect(listCacheFile("/data", "bot", "composio", connectors(T2, "b".repeat(48)), T2)).toBe(one);
    expect(dirname(one)).toBe(join("/data", "mcp-lists", "bot"));
    expect(basename(one)).toMatch(/^[a-f0-9]{12}\.[a-f0-9]{16}\.json$/);
    expect(JSON.stringify(listIdentity(connectors(T1, "a".repeat(48)), T1))).not.toMatch(/a{20}|11111111/);
    const custom = listCacheFile("/data", "bot", "my-secret-project", gated(T1, { MINE_API_KEY: "live-0123456789" }), T1);
    expect(custom).not.toContain("my-secret-project");
    expect(JSON.stringify(listIdentity(gated(T1, { MINE_API_KEY: "live-0123456789" }), T1))).not.toContain("live-0123456789");
  });

  it("is the same file after a restart on another loopback port", () => {
    const moved = connectors(T1, "a".repeat(48));
    moved.env.OMB_CONNECTOR_UPSTREAM_URL = "http://127.0.0.1:51234/api/internal/connectors/mcp";
    expect(listCacheFile("/data", "bot", "composio", moved, T1)).toBe(listCacheFile("/data", "bot", "composio", connectors(T1, "a".repeat(48)), T1));
  });

  it("changes with the configuration: other connected apps, another command or setting, another tool selection, another bot", () => {
    const base = listCacheFile("/data", "bot", "composio", connectors(T1, "a".repeat(48)), T1);
    expect(listCacheFile("/data", "bot", "composio", connectors(T1, "a".repeat(48), "gmail,slack"), T1)).not.toBe(base);
    expect(listCacheFile("/data", "other", "composio", connectors(T1, "a".repeat(48)), T1)).not.toBe(base);
    const mine = listCacheFile("/data", "bot", "mine", gated(T1, { MODE: "read" }), T1);
    expect(listCacheFile("/data", "bot", "mine", gated(T1, { MODE: "write" }), T1)).not.toBe(mine);
    expect(listCacheFile("/data", "bot", "mine", gated(T1, { MODE: "read" }, { servers: ["mine"] }), T1)).not.toBe(mine);
    expect(listCacheFile("/data", "bot", "mine", gated(T2, { MODE: "read" }), T2)).toBe(mine);
  });
});

describe("which of a Claude turn's mounts answer from their last answers", () => {
  const turn = { botId: "bot", threadId: T1, integrations: {
    composio: connectors(T1, "a".repeat(48)), composioOwn: connectors(T1, "a".repeat(48)),
    localComputer: { command: "/node", args: ["--experimental-strip-types", SPAWNED_PROXIES.localComputer], env: {}, scope: "local-computer" as const },
  } };
  const mounts = () => ({
    composio: turn.integrations.composio, [OWN_APPS_SERVER]: turn.integrations.composioOwn, computer: turn.integrations.localComputer,
    mine: gated(T1, {}), raw: { command: "npx", args: ["-y", "raw-mcp"], env: {} }, remote: { type: "http", url: "https://example.test/mcp", headers: {} },
    agents: { command: "/node", args: [SPAWNED_PROXIES.agents], env: {} }, browser: { command: "/node", args: [SPAWNED_PROXIES.harnessMcp, "browser"], env: {} },
  });

  it("the slow ones behind OpenMausBot's proxies; never OpenMausBot's own servers, a member's own apps, a URL server or one mounted without a proxy", () => {
    const servers: Record<string, any> = mounts();
    withListCaches(servers, turn, ["mine", "raw", "remote"], "/data");
    const cached = Object.keys(servers).filter((name) => servers[name].env?.[LIST_CACHE_ENV]);
    // A team member's own apps are that member's: never kept in the bot's file.
    expect(cached.sort()).toEqual(["composio", "computer", "mine"]);
    expect(servers.composio.env[LIST_CACHE_ENV]).toBe(listCacheFile("/data", "bot", "composio", turn.integrations.composio, T1));
  });

  it("not another computer, whose bearer is the turn's own, and nothing without a bot", () => {
    const servers: Record<string, any> = mounts();
    withListCaches(servers, { ...turn, integrations: { localComputer: { ...turn.integrations.localComputer, scope: undefined } } }, [], "/data");
    expect(servers.computer.env[LIST_CACHE_ENV]).toBeUndefined();
    const roomless: Record<string, any> = mounts();
    withListCaches(roomless, { ...turn, botId: undefined }, ["mine"], "/data");
    expect(Object.values(roomless).some((server: any) => server.env?.[LIST_CACHE_ENV])).toBe(false);
  });
});
