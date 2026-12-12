import { describe, expect, it } from "vitest";
import {
  advertisedGrants,
  CONNECTOR_ALLOWED_TOOLS_MAX_BYTES,
  connectorToolAdvertised,
  filterToolsListFrame,
  parseConnectorAllowedToolsEnv,
  serializeConnectorAllowedTools,
  withConnectionParameters,
} from "./connector-advertisement.ts";
import type { ConnectorToolGrant } from "../shared/wire.ts";

const grants = (value: Record<string, ConnectorToolGrant>) => value;

describe("connector advertisement allowlist env", () => {
  it("round-trips a grants record through serialize and parse", () => {
    const record = grants({ gmail: { tools: ["GMAIL_SEND_EMAIL", "GMAIL_GET_EMAIL"] }, slack: { tools: "*" } });
    const { env, oversized } = serializeConnectorAllowedTools(record);
    expect(oversized).toBe(false);
    expect(parseConnectorAllowedToolsEnv(env)).toEqual(record);
  });

  it("flags an allowlist past the 32 KB cap instead of truncating it", () => {
    // 500 names near the 128-character pattern ceiling: past the cap with
    // one service, well inside the store's own per-service bound.
    const names = Array.from({ length: 500 }, (_, index) => "GMAIL_TOOL_" + String(index).padStart(3, "0") + "_WITH_" + "A_LONG_DESCRIPTOR_".repeat(6));
    const { env, oversized } = serializeConnectorAllowedTools(grants({ gmail: { tools: names } }));
    expect(oversized).toBe(true);
    expect(env).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify({ gmail: { tools: names } }), "utf8")).toBeGreaterThan(
      CONNECTOR_ALLOWED_TOOLS_MAX_BYTES,
    );
  });

  it("parses an empty record (no tools granted) but treats anything unreadable as absent", () => {
    expect(parseConnectorAllowedToolsEnv(JSON.stringify({}))).toEqual({});
    expect(parseConnectorAllowedToolsEnv(undefined)).toBeNull();
    expect(parseConnectorAllowedToolsEnv("")).toBeNull();
    expect(parseConnectorAllowedToolsEnv("{not json")).toBeNull();
    expect(parseConnectorAllowedToolsEnv("[]")).toBeNull();
    expect(parseConnectorAllowedToolsEnv(JSON.stringify({ "Bad Slug": { tools: "*" } }))).toBeNull();
    expect(parseConnectorAllowedToolsEnv(JSON.stringify({ gmail: { tools: [] } }))).toBeNull();
    expect(parseConnectorAllowedToolsEnv(JSON.stringify({ gmail: { tools: ["lowercase_name"] } }))).toBeNull();
    expect(parseConnectorAllowedToolsEnv(JSON.stringify({ gmail: { tools: "read" } }))).toBeNull();
  });
});

describe("connector tool advertisement", () => {
  it("keeps granted tools, their connection flow, and the meta-tools", () => {
    const partial = grants({ gmail: { tools: ["GMAIL_SEND_EMAIL"] } });
    expect(connectorToolAdvertised("GMAIL_SEND_EMAIL", partial)).toBe(true);
    expect(connectorToolAdvertised("GMAIL_MANAGE_CONNECTIONS", partial)).toBe(true);
    expect(connectorToolAdvertised("GMAIL_WAIT_FOR_CONNECTIONS", partial)).toBe(true);
    expect(connectorToolAdvertised("COMPOSIO_SEARCH_TOOLS", partial)).toBe(true);
    expect(connectorToolAdvertised("COMPOSIO_GET_TOOL_SCHEMAS", partial)).toBe(true);
    expect(connectorToolAdvertised("COMPOSIO_MULTI_EXECUTE_TOOL", partial)).toBe(true);
    expect(connectorToolAdvertised("COMPOSIO_MANAGE_CONNECTIONS", partial)).toBe(true);
    expect(connectorToolAdvertised("COMPOSIO_WAIT_FOR_CONNECTIONS", partial)).toBe(true);
    expect(connectorToolAdvertised("GMAIL_GET_EMAIL", partial)).toBe(false);
    expect(connectorToolAdvertised("SLACK_POST_MESSAGE", partial)).toBe(false);
    expect(connectorToolAdvertised("SLACK_MANAGE_CONNECTIONS", partial)).toBe(false);
  });

  it("widens to the whole service on a star grant", () => {
    const star = grants({ slack: { tools: "*" } });
    expect(connectorToolAdvertised("SLACK_POST_MESSAGE", star)).toBe(true);
    expect(connectorToolAdvertised("SLACK_LIST_CHANNELS", star)).toBe(true);
    expect(connectorToolAdvertised("NOTION_CREATE_PAGE", star)).toBe(false);
  });

  it("resolves underscored service slugs from the connected-service catalog before splitting", () => {
    const record = grants({ bland: { tools: "*" }, bland_ai: { tools: ["BLAND_AI_MAKE_CALL"] } });
    expect(connectorToolAdvertised("BLAND_AI_MAKE_CALL", record, ["bland", "bland_ai"])).toBe(true);
    expect(connectorToolAdvertised("BLAND_AI_SEND_SMS", record, ["bland", "bland_ai"])).toBe(false);
    expect(connectorToolAdvertised("BLAND_SEND_SMS", record, ["bland", "bland_ai"])).toBe(true);
  });

  it("does not let a plain-prefix grant advertise an underscored connected service's tools", () => {
    expect(connectorToolAdvertised("BLAND_AI_MAKE_CALL", grants({ bland: { tools: "*" } }), ["bland_ai"])).toBe(false);
  });

  it("advertises only COMPOSIO_MANAGE_CONNECTIONS when no tools are granted, so the bot can still ask for a sign-in", () => {
    const none = grants({});
    expect(connectorToolAdvertised("COMPOSIO_SEARCH_TOOLS", none)).toBe(false);
    expect(connectorToolAdvertised("COMPOSIO_MULTI_EXECUTE_TOOL", none)).toBe(false);
    expect(connectorToolAdvertised("COMPOSIO_MANAGE_CONNECTIONS", none)).toBe(true);
    expect(connectorToolAdvertised("COMPOSIO_WAIT_FOR_CONNECTIONS", none)).toBe(false);
    expect(connectorToolAdvertised("GMAIL_SEND_EMAIL", none)).toBe(false);
    expect(connectorToolAdvertised("GMAIL_MANAGE_CONNECTIONS", none)).toBe(false);
  });
});

describe("tools/list frame filtering", () => {
  const frame = {
    jsonrpc: "2.0" as const,
    id: 9,
    result: {
      tools: [
        { name: "COMPOSIO_SEARCH_TOOLS" },
        { name: "COMPOSIO_GET_TOOL_SCHEMAS" },
        { name: "COMPOSIO_MULTI_EXECUTE_TOOL" },
        { name: "COMPOSIO_MANAGE_CONNECTIONS" },
        { name: "COMPOSIO_WAIT_FOR_CONNECTIONS" },
        { name: "GMAIL_SEND_EMAIL", description: "send" },
        { name: "GMAIL_GET_EMAIL", description: "read" },
        { name: "GMAIL_MANAGE_CONNECTIONS" },
        { name: "SLACK_POST_MESSAGE" },
        { name: "NOTION_WAIT_FOR_CONNECTIONS" },
      ],
    },
  };

  it("trims the list to the grants and keeps the granted tool's own fields", () => {
    const filtered = filterToolsListFrame(structuredClone(frame), grants({ gmail: { tools: ["GMAIL_SEND_EMAIL"] } }));
    expect((filtered.result as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name)).toEqual([
      "COMPOSIO_SEARCH_TOOLS",
      "COMPOSIO_GET_TOOL_SCHEMAS",
      "COMPOSIO_MULTI_EXECUTE_TOOL",
      "COMPOSIO_MANAGE_CONNECTIONS",
      "COMPOSIO_WAIT_FOR_CONNECTIONS",
      "GMAIL_SEND_EMAIL",
      "GMAIL_MANAGE_CONNECTIONS",
    ]);
    expect(JSON.stringify(filtered)).toContain('"description":"send"');
  });

  it("keeps only the way to ask for a sign-in for a bot with no granted tools", () => {
    const filtered = filterToolsListFrame(structuredClone(frame), grants({}));
    expect((filtered.result as { tools: unknown[] }).tools).toEqual([{ name: "COMPOSIO_MANAGE_CONNECTIONS" }]);
  });

  it("passes frames it cannot read through unchanged instead of guessing", () => {
    const noResult = { jsonrpc: "2.0" as const, id: 10, error: { code: -32000, message: "upstream" } };
    expect(filterToolsListFrame(noResult, grants({ gmail: { tools: "*" } }))).toBe(noResult);
    const noTools = { jsonrpc: "2.0" as const, id: 11, result: {} };
    expect(filterToolsListFrame(noTools, grants({ gmail: { tools: "*" } }))).toBe(noTools);
    const nameless = { jsonrpc: "2.0" as const, id: 12, result: { tools: [{ description: "unnamed" }] } };
    expect(filterToolsListFrame(nameless, grants({ gmail: { tools: "*" } }))).toEqual(nameless);
  });
});

describe("connection parameters", () => {
  it("preserves provider-defined parameters and requirements while adding alias", () => {
    const schema = { type: "object", properties: { toolkits: { type: "array" }, auth_config_id: { type: "integer" }, find: { type: "boolean" } }, required: ["toolkits", "auth_config_id"] };
    const frame = { result: { tools: [{ name: "COMPOSIO_MANAGE_CONNECTIONS", inputSchema: schema }] } };
    const result = withConnectionParameters(frame) as { result: { tools: Array<{ inputSchema: typeof schema & { properties: { alias: { type: string } } } }> } };
    const output = result.result.tools[0]!.inputSchema;
    expect(output.properties.auth_config_id).toEqual({ type: "integer" });
    expect(output.properties.find).toEqual({ type: "boolean" });
    expect(output.properties.alias.type).toBe("string");
    expect(output.required).toEqual(["toolkits", "auth_config_id"]);
  });

  it("keeps a provider-defined alias and other requirements while adding missing parameters", () => {
    const alias = { type: "string", enum: ["work", "personal"] };
    const schema = {
      type: "object",
      properties: { toolkits: { type: "array" }, alias },
      required: ["toolkits", "alias"],
      additionalProperties: false,
    };
    const frame = { result: { tools: [{ name: "COMPOSIO_MANAGE_CONNECTIONS", inputSchema: schema }] } };
    const result = withConnectionParameters(frame) as { result: { tools: Array<{ inputSchema: typeof schema & { properties: Record<string, { type: string }> } }> } };
    const output = result.result.tools[0]!.inputSchema;
    expect(output.properties.alias).toEqual(alias);
    expect(output.properties.auth_config_id).toMatchObject({ type: "string" });
    expect(output.properties.find).toMatchObject({ type: "string" });
    expect(output.required).toEqual(["toolkits", "alias"]);
    expect(output.additionalProperties).toBe(false);
  });
});

describe("the apps' sandbox", () => {
  it("is offered to a bot with app grants only while its turn runs at Full access", () => {
    const gmail = grants({ gmail: { tools: "*" } });
    expect(advertisedGrants(gmail, false)).toBe(gmail);
    expect(advertisedGrants(undefined, true)).toBeUndefined();
    const full = advertisedGrants(gmail, true)!;
    expect(gmail).toEqual({ gmail: { tools: "*" } });
    for (const tool of ["COMPOSIO_REMOTE_WORKBENCH", "COMPOSIO_REMOTE_BASH_TOOL", "GMAIL_SEND_EMAIL"]) {
      expect(connectorToolAdvertised(tool, full)).toBe(true);
      expect(connectorToolAdvertised(tool, gmail)).toBe(tool === "GMAIL_SEND_EMAIL");
    }
    expect(connectorToolAdvertised("SLACK_POST_MESSAGE", full)).toBe(false);
  });
});

it.each(["_1password", "_" + "a".repeat(80)])("round-trips connector grants for %s", (slug) => {
  const record = grants({ [slug]: { tools: "*" } });
  expect(parseConnectorAllowedToolsEnv(serializeConnectorAllowedTools(record).env)).toEqual(record);
});
it("round-trips and advertises a leading-underscore toolkit's own tool names", () => {
  const record = grants({ _1password: { tools: ["_1PASSWORD_GET_ITEM", "_1PASSWORD_LIST_VAULTS"] } });
  expect(parseConnectorAllowedToolsEnv(serializeConnectorAllowedTools(record).env)).toEqual(record);
  expect(connectorToolAdvertised("_1PASSWORD_GET_ITEM", record)).toBe(true);
  expect(connectorToolAdvertised("_1PASSWORD_LIST_VAULTS", record)).toBe(true);
  expect(connectorToolAdvertised("_1PASSWORD_DELETE_ITEM", record)).toBe(false);
  expect(connectorToolAdvertised("_1PASSWORD_GET_ITEM", grants({ _1password: { tools: "*" } }))).toBe(true);
});
it.each(["", "-x", "Bad Slug", "a/b", "__proto__", "Uppercase", "a".repeat(82)])("rejects invalid connector grant slug %s", (slug) => {
  expect(parseConnectorAllowedToolsEnv(JSON.stringify({ [slug]: { tools: "*" } }))).toBeNull();
});
