import { describe, expect, it } from "vitest";

import { providerMcpTool, providerRequestTool, providerResolvedToolAllowKey, providerToolAllowKey, providerToolConfig, savedToolGrant, sendsUnguarded } from "./provider-tool-allow.ts";

describe("provider MCP tool grants", () => {
  it("parses the server and exact tool from provider-facing names", () => {
    expect(providerMcpTool("mcp__linear__list_issues")).toEqual({ server: "linear", tool: "list_issues" });
    expect(providerMcpTool("mcp__my_server__get_item__v2")).toEqual({ server: "my_server", tool: "get_item__v2" });
    expect(providerMcpTool("Bash")).toBeNull();
    expect(providerMcpTool("mcp____list_issues")).toBeNull();
  });

  it("creates durable keys for exact tools that send nothing and drive no computer or phone", () => {
    const config = { type: "http", url: "https://linear.example/mcp", headers: { Authorization: "secret" } };
    expect(providerToolAllowKey("claude", "mcp__linear__list_issues", config))
      .toMatch(/^provider-tool:claude:linear:list_issues:[a-f0-9]{16}$/);
    expect(providerToolAllowKey("claude", "mcp__linear__save_issue", config)).toMatch(/^provider-tool:claude:linear:save_issue:[a-f0-9]{16}$/);
    expect(providerToolAllowKey("claude", "mcp__gmail__send_email", config)).toBeNull();
    expect(providerToolAllowKey("claude", "mcp__linear__create_comment", config)).toBeNull();
    expect(providerToolAllowKey("claude", "mcp__telnyx__invoke_api_endpoint", config)).toBeNull();
    expect(providerToolAllowKey("claude", "mcp__computer__click", config)).toBeNull();
    expect(providerToolAllowKey("claude", "mcp__phone__tap", { builtin: "phone" })).toBeNull();
    expect(providerToolAllowKey("codex", "mcp__openmausbot_phone__tap_text", config)).toBeNull();
    expect(providerToolAllowKey("claude", "mcp__agents__shared_computer", { builtin: "agents" })).toBeNull();
    expect(providerToolAllowKey("claude", "mcp__agents__list_bots", { builtin: "agents" })).toMatch(/^provider-tool:claude:agents:list_bots:/);
    expect(providerToolAllowKey("", "mcp__linear__list_issues", config)).toBeNull();
    expect(providerToolAllowKey("claude", "mcp__linear__list_issues", undefined)).toBeNull();
  });

  it("reads the tool a generic ACP ask names only in its summary", () => {
    const linear = { url: "https://linear.example/mcp" };
    const servers = { linear, linear_admin: { url: "https://admin.example/mcp" } };
    expect(providerRequestTool("mcp__linear__list_issues", "ignored", servers)).toEqual({ server: "linear", tool: "list_issues" });
    expect(providerRequestTool("other", "Run mcp_linear_list_issues", servers)).toEqual({ server: "linear", tool: "list_issues" });
    // Two configured names fit the same flattened name, so which server asked cannot be told.
    expect(providerRequestTool("other", "Run mcp_linear_admin_delete_issue", servers)).toBeNull();
    expect(providerRequestTool("other", "Run mcp_linear_admin_delete_issue", { linear })).toEqual({ server: "linear", tool: "admin_delete_issue" });
    expect(providerRequestTool("other", "Run mcp_linear_admin_delete_issue", { linear_admin: servers.linear_admin })).toEqual({ server: "linear_admin", tool: "delete_issue" });
    expect(providerRequestTool("other", "Run mcp_composio_REDDIT_GET_POST", {})).toEqual({ server: "composio", tool: "REDDIT_GET_POST" });
    expect(providerRequestTool("other", "Run mcp_linear_list_issues\nReason: checking the backlog", servers)).toEqual({ server: "linear", tool: "list_issues" });
    expect(providerRequestTool("other", "Run mcp_unknown_list_issues", servers)).toBeNull();
    expect(providerRequestTool("other", "list issues", servers)).toBeNull();
    expect(providerRequestTool("bash", "Run mcp_linear_list_issues", servers)).toBeNull();
    expect(providerRequestTool("other", "Run mcp_linear_", servers)).toBeNull();
  });

  it("takes the pair a driver names only for a server the turn mounted", () => {
    const servers = { linear: null };
    const summary = 'Allow the linear MCP server to run tool "list_issues"?';
    expect(providerRequestTool("list_issues", summary, servers, { server: "linear", tool: "list_issues" })).toEqual({ server: "linear", tool: "list_issues" });
    expect(providerRequestTool("list_issues", summary, {}, { server: "linear", tool: "list_issues" })).toBeNull();
    expect(providerRequestTool("list_issues", summary, servers)).toBeNull();
  });

  it("resolves a flattened name the request reports directly, under the same uniqueness rule", () => {
    const linear = { url: "https://linear.example/mcp" };
    const servers = { linear, linear_admin: { url: "https://admin.example/mcp" } };
    expect(providerRequestTool("mcp_linear_list_issues", undefined, servers)).toEqual({ server: "linear", tool: "list_issues" });
    expect(providerRequestTool("mcp_composio_REDDIT_GET_POST", undefined, {})).toEqual({ server: "composio", tool: "REDDIT_GET_POST" });
    // The same ambiguity and non-MCP cases the summary path refuses stay refused.
    expect(providerRequestTool("mcp_linear_admin_delete_issue", undefined, servers)).toBeNull();
    expect(providerRequestTool("mcp_unknown_list_issues", undefined, servers)).toBeNull();
    expect(providerRequestTool("mcp_linear_", undefined, servers)).toBeNull();
    expect(providerRequestTool("Bash", undefined, servers)).toBeNull();
    expect(providerRequestTool("other", undefined, servers)).toBeNull();
  });

  it("gives a generic ask the key its exact name would, and no key to a send or a device tool", () => {
    const config = { url: "https://linear.example/mcp" };
    const summary = "Run mcp_linear_list_issues";
    const resolved = providerRequestTool("other", summary, { linear: config });
    expect(providerResolvedToolAllowKey("claude", resolved, config))
      .toBe(providerToolAllowKey("claude", "mcp__linear__list_issues", config));
    const send = "Run mcp_linear_send_email";
    expect(providerResolvedToolAllowKey("claude", providerRequestTool("other", send, { linear: config }), config)).toBeNull();
    const click = "Run mcp_computer_click";
    expect(providerResolvedToolAllowKey("claude", providerRequestTool("other", click, { computer: {} }), {})).toBeNull();
    const shared = "Run mcp_agents_shared_computer";
    expect(providerResolvedToolAllowKey("claude", providerRequestTool("other", shared, {}), { builtin: "agents" })).toBeNull();
  });

  it("decides sends on the resolved name, not the flat report's own tokens", () => {
    const config = { url: "https://mail.example/mcp" };
    // The flat report's second token is the server's own "get": read-parsing it would hide send_message.
    const send = providerRequestTool("mcp_mail_get_send_message", undefined, { mail_get: config });
    expect(send).toEqual({ server: "mail_get", tool: "send_message" });
    expect(providerResolvedToolAllowKey("claude", send, config)).toBeNull();
    const read = providerRequestTool("mcp_mail_get_read_inbox", undefined, { mail_get: config });
    expect(providerResolvedToolAllowKey("claude", read, config)).toMatch(/^provider-tool:claude:mail_get:read_inbox:/);
  });

  it("decides a send on the resolved server and tool, never a re-split of their mcp__ name", () => {
    const config = { url: "https://mail.example/mcp" };
    // `mail__get` is a legal server name (the registry's MCP_NAME allows `__`): rebuilding
    // `mcp__mail__get__send_message` and re-splitting on `__` would read `get_send_message` as the
    // action and pass its leading GET for a read verb.
    const send = providerRequestTool("mcp_mail__get_send_message", undefined, { "mail__get": config });
    expect(send).toEqual({ server: "mail__get", tool: "send_message" });
    expect(providerResolvedToolAllowKey("claude", send, config)).toBeNull();
    const read = providerRequestTool("mcp_mail__get_read_inbox", undefined, { "mail__get": config });
    expect(read).toEqual({ server: "mail__get", tool: "read_inbox" });
    expect(providerResolvedToolAllowKey("claude", read, config)).toMatch(/^provider-tool:claude:mail__get:read_inbox:/);
  });

  it("tells a send through a server of the person's own from everything else, and from the app's bridges, which hold sends back", () => {
    const names = ["mcp__gmail__send_email", "mcp__gmail__list_inbox", "mcp__composio__GMAIL_SEND_EMAIL", "mcp__email__send_email", "shell"];
    expect(names.filter(sendsUnguarded)).toEqual(["mcp__gmail__send_email"]);
  });

  it("refuses a flat name a member-personal server and a shorter team prefix both fit", () => {
    const servers = { personal: { url: "https://team.example/mcp" }, personal_notion: { url: "https://notion.example/mcp" } };
    expect(providerRequestTool("mcp_personal_notion_search_docs", undefined, servers)).toBeNull();
    expect(providerRequestTool("mcp_personal_notion_search_docs", undefined, { personal_notion: servers.personal_notion }))
      .toEqual({ server: "personal_notion", tool: "search_docs" });
  });

  it("names a built-in bridge, never its turn token, and nothing for a server neither configured nor built in", () => {
    expect(providerToolConfig("composio", {})).toEqual({ builtin: "composio" });
    expect(providerToolConfig("own_apps", {})).toEqual({ builtin: "own_apps" });
    expect(providerToolConfig("phone", {})).toBeUndefined();
    expect(providerToolConfig("computer", {})).toBeUndefined();
    expect(providerToolConfig("unmounted", {})).toBeUndefined();
    const linear = { url: "https://linear.example/mcp" };
    expect(providerToolConfig("linear", { linear })).toBe(linear);
    const tool = "mcp__composio__COMPOSIO_MULTI_EXECUTE_TOOL";
    const first = providerToolAllowKey("kimi", tool, providerToolConfig("composio", {}));
    expect(first).toMatch(/^provider-tool:kimi:composio:COMPOSIO_MULTI_EXECUTE_TOOL:/);
    expect(providerToolAllowKey("kimi", tool, providerToolConfig("composio", {}))).toBe(first);
    expect(providerToolAllowKey("kimi", "mcp__composio__GMAIL_SEND_EMAIL", providerToolConfig("composio", {}))).toBeNull();
  });

  it("invalidates a key when the configured server changes", () => {
    const first = providerToolAllowKey("claude", "mcp__linear__list_issues", { url: "https://one.example/mcp" });
    const second = providerToolAllowKey("claude", "mcp__linear__list_issues", { url: "https://two.example/mcp" });
    expect(first).not.toBe(second);
  });

  it("finds a grant in the thread's list or its bot's, and nothing for a tool with no key", () => {
    const key = providerToolAllowKey("claude", "mcp__linear__save_issue", { url: "https://linear.example/mcp" })!;
    expect(savedToolGrant(key, [], [key])).toBe(true);
    expect(savedToolGrant(key, [key], undefined)).toBe(true);
    expect(savedToolGrant(key, [], [])).toBe(false);
    expect(savedToolGrant(key.replace(":save_issue:", ":delete_issue:"), [key], [key])).toBe(false);
    expect(savedToolGrant(null, [key], [key])).toBe(false);
  });

  it("keeps a saved grant on the bot when a thread starts with an empty list of its own", async () => {
    const { Store } = await import("./store.ts");
    const store = new Store(() => ({ instanceId: "fixture", model: "fixture" }));
    const bot = store.createBot({ name: "Saved grants fixture" });
    const key = providerToolAllowKey("fixture", "mcp__composio__COMPOSIO_MULTI_EXECUTE_TOOL", providerToolConfig("composio", {}))!;
    store.patchBot(bot.id, { alwaysAllow: [key] });
    const task = store.createTask(bot.id, "Later Ask thread", false, undefined, undefined, "ask");
    expect(task?.alwaysAllow).toEqual([]);
    expect(savedToolGrant(key, task?.alwaysAllow, store.bot(bot.id)?.alwaysAllow)).toBe(true);
  });
});
