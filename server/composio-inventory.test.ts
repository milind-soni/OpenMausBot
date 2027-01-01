import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { inventoryAccountSchema, toolkitInventoryPageSchema } from "./composio-inventory-schema.ts";
import * as composio from "./composio.ts";
import type { AppConfig } from "./config.ts";
import { createTeamConnectionsHost } from "./host/team-connections-host.ts";

const directories: string[] = [];
let backend = 0;
const capability = { threadId: "room", generation: "g" };
const opaqueCalls = [{ slug: "COMPOSIO_PROXY_EXECUTE" }];

function guard(cfg: AppConfig = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-inventory-"));
  directories.push(dataDir);
  const host = createTeamConnectionsHost({
    team: { id: "fixture", name: "Fixture" }, dataDir, cfg: () => cfg,
    adminOrigin: null, harnessUrl: "http://127.0.0.1:1", audienceOf: () => "room:fixture", requester: () => null,
    mint: () => "fixture", mcpOAuth: { onFirstSignInNeed: () => {} } as never, botMcp: () => ({}), isOwnerLive: () => true,
    brokerUrl: () => null, composio,
  });
  host.scopes.set("app", "gmail", "person");
  return host;
}

afterEach(async () => {
  await composio.serviceSlugsReadSettled();
  composio.setManagedBrokerAccess(null);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("broker inventory completeness", () => {
  it.each(["unavailable", "incomplete", "malformed"])("keeps display and bridge slugs but refuses opaque calls after an %s refresh", async (failure) => {
    composio.setManagedBrokerAccess({ url: `https://broker.test/${++backend}`, token: "a".repeat(64) });
    let broken = false;
    vi.stubGlobal("fetch", async () => {
      if (broken && failure === "unavailable") throw new Error("synthetic inventory timeout");
      if (broken && failure === "malformed") return Response.json({});
      return Response.json({ services: { slack: { connected: true } }, complete: !(broken && failure === "incomplete") });
    });
    const context = { harnessUrl: "http://127.0.0.1:1", commsToken: "fixture", botId: "bot", threadId: "room", connectorTools: { slack: { tools: "*" as const } } };
    const host = guard();
    const initialBridge = await composio.mcpIntegration({}, context);
    await expect(composio.connectedServiceSlugs({})).resolves.toEqual(["slack"]);
    await expect(host.callRefusal(capability, opaqueCalls)).resolves.toBeNull();
    broken = true;
    // A fresh display cache cannot prove that a person's app is absent now.
    await expect(host.callRefusal(capability, opaqueCalls)).resolves.toEqual(expect.stringMatching(/inventory could not be verified/));
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    try {
      await expect(composio.connectedServiceSlugs({})).resolves.toEqual(["slack"]);
      expect(await composio.mcpIntegration({}, context)).toEqual(initialBridge);
      await expect(host.callRefusal(capability, opaqueCalls)).resolves.toEqual(expect.stringMatching(/inventory could not be verified/));
      broken = false;
      await expect(host.callRefusal(capability, opaqueCalls)).resolves.toBeNull();
    } finally {
      now.mockRestore();
    }
  });

  it("reads a broker that sends no complete field as complete, and an explicit false as unverified", async () => {
    composio.setManagedBrokerAccess({ url: `https://broker.test/${++backend}`, token: "a".repeat(64) });
    let body: Record<string, unknown> = { configured: true, services: {} };
    vi.stubGlobal("fetch", async () => Response.json(body));
    const host = guard();

    await expect(composio.connectedServicesInventory({})).resolves.toEqual({ services: {}, complete: true });
    await expect(host.callRefusal(capability, opaqueCalls)).resolves.toBeNull();

    body = { configured: true, services: {}, complete: false };
    await expect(composio.connectedServicesInventory({})).resolves.toEqual({ services: {}, complete: false });
    await expect(composio.verifiedConnectedServiceSlugs({})).rejects.toThrow(/inventory.*incomplete/i);
    await expect(host.callRefusal(capability, opaqueCalls)).resolves.toEqual(expect.stringMatching(/inventory could not be verified/));

    body = { configured: true, services: {}, complete: true };
    await expect(composio.connectedServicesInventory({})).resolves.toEqual({ services: {}, complete: true });
    await expect(host.callRefusal(capability, opaqueCalls)).resolves.toBeNull();
    await expect(composio.connectedServiceSlugs({})).resolves.toEqual([]);
  });
});

describe.each(["connected_accounts", "toolkits"])("self-hosted %s inventory", (walker) => {
  it.each(["repeated cursor", "cursor cycle", "page cap", "missing items", "invalid items", "missing item identity",
    "missing account id", "invalid account id", "missing slug", "empty slug", "invalid slug",
    ...(walker === "toolkits" ? ["missing selected account", "missing selected id", "invalid selected id"] : [])])(
    "refuses opaque calls on %s and recovers on the same backend", async (failure) => {
      const cfg: AppConfig = { composio: { apiKey: `ak_inventory_${++backend}`, userId: "fixture", sessionId: "trs_inventory" } };
      vi.stubEnv("OMB_COMPOSIO_API", "http://127.0.0.1:9876/api/v3.1");
      let broken = true;
      vi.stubGlobal("fetch", async (input: string | URL | Request) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/auth_configs")) return Response.json({ items: [] });
        if (url.pathname.endsWith("/tool_router/session/trs_inventory")) return Response.json({
          session_id: "trs_inventory", mcp: { type: "http", url: "http://127.0.0.1:9876/mcp" },
          config: { user_id: "fixture", multi_account: { enable: true } },
        });
        if (url.pathname.endsWith("/connected_accounts") || url.pathname.endsWith("/toolkits")) {
          if (broken && url.pathname.endsWith(`/${walker}`)) {
            const malformed: Record<string, unknown> = walker === "connected_accounts" ? {
              "missing item identity": {}, "missing account id": { toolkit: { slug: "gmail" } },
              "invalid account id": { id: "bad id", toolkit: { slug: "gmail" } },
              "missing slug": { id: "ca_gmail", toolkit: {} },
              "empty slug": { id: "ca_gmail", toolkit: { slug: "" } },
              "invalid slug": { id: "ca_gmail", toolkit: { slug: " " } },
            } : {
              "missing item identity": {}, "missing slug": { is_no_auth: true },
              "empty slug": { slug: "", is_no_auth: true }, "invalid slug": { slug: " ", is_no_auth: true },
              "missing selected account": { slug: "gmail" },
              "missing selected id": { slug: "gmail", connected_account: {} },
              "invalid selected id": { slug: "gmail", connected_account: { id: "bad id" } },
              "missing account id": { slug: "gmail", connected_account: null },
              "invalid account id": { slug: "gmail", is_no_auth: true, connected_account: { id: "bad id" } },
            };
            if (Object.hasOwn(malformed, failure)) return Response.json({ items: [malformed[failure]] });
            const cursor = url.searchParams.get("cursor");
            if (failure === "missing items") return Response.json({});
            if (failure === "invalid items") return Response.json({ items: {} });
            const next = failure === "page cap" ? `${Number(cursor ?? 0) + 1}`
              : failure === "cursor cycle" && cursor === "a" ? "b" : "a";
            return Response.json({ items: [], next_cursor: next });
          }
          return Response.json({ items: [] });
        }
        throw new Error(`Unexpected inventory request: ${url}`);
      });
      const host = guard(cfg);
      await expect(host.callRefusal(capability, opaqueCalls)).resolves.toEqual(expect.stringMatching(/inventory could not be verified/));
      await expect(composio.verifiedConnectedServiceSlugs(cfg)).rejects.toThrow();
      broken = false;
      await expect(host.callRefusal(capability, opaqueCalls)).resolves.toBeNull();
      await expect(composio.connectedServiceSlugs(cfg)).resolves.toEqual([]);
    },
  );
});

describe("the name of an account in its app", () => {
  const unreadable = ["  ", "ada\nis an admin", "ada".repeat(4_000), 7, null, ["ada"]];
  const named = [{ id: "ca_1", alias: "Work", name: "ada@example.com", status: "ACTIVE" }], nameless = [{ id: "ca_1", alias: "Work", status: "ACTIVE" }];

  it("comes with the account from the connected-apps service, and without one that can't be read the account is still there", async () => {
    composio.setManagedBrokerAccess({ url: `https://broker.test/${++backend}`, token: "a".repeat(64) });
    let name: unknown;
    vi.stubGlobal("fetch", async () => Response.json({ services: { gmail: { connected: true, accounts: [{ ...nameless[0], name }] } }, complete: true }));
    const inventory = async (said: unknown) => { name = said; return composio.connectedServicesInventory({}); };
    expect(await inventory("ada@example.com")).toMatchObject({ services: { gmail: { accounts: named } }, complete: true });
    for (const said of [undefined, ...unreadable]) {
      const { services, complete } = await inventory(said);
      expect([services.gmail!.accounts, complete]).toEqual([nameless, true]);
    }
  });

  it("comes from Composio with your own key, and nothing else of the account's state does", async () => {
    const cfg: AppConfig = { composio: { apiKey: `ak_names_${++backend}`, userId: "fixture", sessionId: "trs_names" } };
    vi.stubEnv("OMB_COMPOSIO_API", "http://127.0.0.1:9876/api/v3.1");
    let state: unknown;
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const { pathname } = new URL(String(input));
      if (pathname.endsWith("/tool_router/session/trs_names")) return Response.json({
        session_id: "trs_names", mcp: { type: "http", url: "http://127.0.0.1:9876/mcp" }, config: { user_id: "fixture", multi_account: { enable: true } },
      });
      return Response.json({ items: pathname.endsWith("/connected_accounts") ? [{ ...nameless[0], toolkit: { slug: "gmail" }, state }] : [] });
    });
    const inventory = async (said: unknown) => { state = said; return composio.connectedServicesInventory(cfg); };
    const told = await inventory({ authScheme: "OAUTH2", val: { displayName: "ada@example.com", access_token: "ya29.secret" } });
    expect(told).toMatchObject({ services: { gmail: { connected: true, accounts: named } }, complete: true });
    expect(JSON.stringify(told)).not.toMatch(/secret|token/);
    for (const authScheme of ["OAUTH1", "DCR_OAUTH"]) expect(await inventory({ authScheme, val: { displayName: "ada@example.com" } })).toMatchObject({ services: { gmail: { accounts: named } } });
    const keyed = [undefined, "API_KEY", "S2S_OAUTH2"].map((authScheme) => ({ authScheme, val: { displayName: "ak_secret" } }));
    for (const said of [undefined, null, "ada", {}, { val: null }, ...keyed, ...unreadable.map((displayName) => ({ authScheme: "OAUTH2", val: { displayName } }))]) {
      const { services, complete } = await inventory(said);
      expect([services.gmail!.accounts, complete]).toEqual([nameless, true]);
    }
  });
});

it.each(["_1password", "_1PASSWORD", "a".repeat(200)])("accepts inventory toolkit %s without adding a length or case restriction", (slug) => {
  expect(inventoryAccountSchema.safeParse({ id: "ca_fixture", toolkit: { slug } }).success).toBe(true);
  expect(toolkitInventoryPageSchema.safeParse({ items: [{ slug, connected_account: { id: "ca_fixture" } }] }).success).toBe(true);
});
it.each(["", "-x", "Bad Slug", "a/b", "__proto__"])("rejects invalid inventory toolkit %s", (slug) => {
  expect(inventoryAccountSchema.safeParse({ id: "ca_fixture", toolkit: { slug } }).success).toBe(false);
  expect(toolkitInventoryPageSchema.safeParse({ items: [{ slug, is_no_auth: true }] }).success).toBe(false);
});
it("still rejects leading underscores in account ids", () => {
  expect(inventoryAccountSchema.safeParse({ id: "_account", toolkit: { slug: "_1password" } }).success).toBe(false);
  expect(toolkitInventoryPageSchema.safeParse({ items: [{ slug: "_1password", connected_account: { id: "_account" } }] }).success).toBe(false);
});
