import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-omb.ts";

it("remembers Always allow for a custom MCP tool on the Codex engine", async () => {
  const message = 'Allow the linear MCP server to run tool "list_issues"?';
  const approval = { method: "mcpServer/elicitation/request", params: {
    serverName: "linear", mode: "form", message, _meta: { codex_approval_kind: "mcp_tool_call", tool_params: {} }, requestedSchema: { type: "object", properties: {} },
  } };
  const fixture = await launchVerificationServer(
    { ...process.env, FAKE_CODEX_MODE: "approval", FAKE_CODEX_APPROVAL_REQUEST: JSON.stringify(approval) },
    undefined, undefined, undefined, undefined, undefined, ["codex"],
  );
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    expect(response.ok, `${method} ${path}`).toBe(true);
    return await response.json() as any;
  };
  try {
    await api("POST", "/api/mcp/servers", { name: "linear", command: process.execPath, args: ["-e", "process.stdin.resume()"] });
    await api("PATCH", "/api/mcp/servers/linear", { enabled: true });
    const { bot } = await api("POST", "/api/bots", { name: "Backlog fixture" });
    await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "codex", model: "fake-model" }, approvalMode: "ask" });
    const state = async () => (await api("GET", "/api/bots?messages=40")).bots.find((item: any) => item.id === bot.id);
    const cards = async () => (await state()).messages.filter((entry: any) => entry.card?.subtitle === message).map((entry: any) => entry.card);

    await api("POST", `/api/bots/${bot.id}/messages`, { text: "list my issues" });
    await expect.poll(async () => (await cards()).length, { timeout: 20_000 }).toBe(1);
    const [card] = await cards();
    expect(card.allowKey).toMatch(/^provider-tool:codex:linear:list_issues:/);
    await api("POST", `/api/bots/${bot.id}/always-allow`, { threadId: bot.threadId, allowKey: card.allowKey });
    await api("POST", `/api/bots/${bot.id}/respond`, { requestId: card.requestId, behavior: "allow" });
    await expect.poll(async () => (await state()).busy, { timeout: 20_000 }).toBeFalsy();

    await api("POST", `/api/bots/${bot.id}/messages`, { text: "list them again" });
    await expect.poll(async () => (await state()).messages.some((entry: any) => /list_issues.*always allowed/.test(entry.tool?.name ?? "")), { timeout: 20_000 }).toBe(true);
    expect(await cards()).toHaveLength(1);
  } finally {
    await fixture.close();
  }
}, 90_000);
