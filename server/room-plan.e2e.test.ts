import { readFileSync, rmSync } from "node:fs";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { agentsMcp } from "./drivers/agents-mcp.ts";

type Dump = { systemPrompt?: string; mcpConfig?: { mcpServers?: { agents?: { env?: Record<string, string> } } } };
type RpcResult = { result?: { isError?: boolean; content?: Array<{ text?: string }>; tools?: Array<{ name: string }> } };

it("keeps a room's plan through the mounted tool and reads it on the next turn", async () => {
  const fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_MODE: "hang" });
  const env = { OPENMAUSBOT_URL: fixture.info.url };
  const dump = (): Dump | undefined => {
    try { return JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")) as Dump; } catch { return undefined; }
  };
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json() as Record<string, unknown>;
    expect(response.ok, JSON.stringify(result)).toBe(true);
    return result;
  };
  try {
    const { bot: lead } = await runControlOmb(["new-bot", "--name", "Plan Lead"], { env }) as { bot: { id: string } };
    const { bot: peer } = await runControlOmb(["new-bot", "--name", "Plan Peer"], { env }) as { bot: { id: string } };
    const { group } = await api("POST", "/api/groups", {
      name: "Plan room", memberIds: [lead.id, peer.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } },
    }) as { group: { id: string } };
    await api("POST", `/api/groups/${group.id}/messages`, { text: "Plan Lead, start the shared plan." });
    await expect.poll(() => dump()?.mcpConfig?.mcpServers?.agents?.env?.OMB_ROOM, { timeout: 30_000 }).toBe("1");
    const mounted = dump()!.mcpConfig!.mcpServers!.agents!.env!;
    const rpc = agentsMcp(mounted);
    let nextId = 0;
    const call = async (method: string, params: Record<string, unknown>) =>
      await rpc({ jsonrpc: "2.0", id: ++nextId, method, params }) as RpcResult;
    const listed = await call("tools/list", {});
    expect(listed.result?.tools?.some((tool) => tool.name === "room_plan")).toBe(true);
    const tool = async (args: Record<string, unknown>) => {
      const answer = await call("tools/call", { name: "room_plan", arguments: args });
      expect(answer.result?.isError, JSON.stringify(answer)).toBeFalsy();
      return JSON.parse(answer.result!.content![0]!.text!) as Record<string, unknown>;
    };
    const page = await tool({ action: "write", slug: "goal", title: "Goal", content: "Ship the isolated room-plan fixture." });
    expect(page).toMatchObject({ slug: "goal", revision: expect.any(String), updated_by: { bot_id: lead.id } });
    await tool({ action: "summary", summary: "The room is shipping a shared written plan.", base_revision: "" });
    expect((await tool({ action: "read", slug: "goal" })).content).toBe("Ship the isolated room-plan fixture.");

    await runControlOmb(["interrupt", "--channel", group.id], { env });
    rmSync(fixture.fixtureDumpPath, { force: true });
    await api("POST", `/api/groups/${group.id}/messages`, { text: "Plan Lead, pick up the shared plan." });
    await expect.poll(() => dump()?.systemPrompt?.includes("The room is shipping a shared written plan."), { timeout: 30_000 }).toBe(true);
    expect(dump()?.systemPrompt).toContain("Pages: Goal [goal]");
    expect(dump()?.systemPrompt).toContain("Use room_plan action=read");
  } finally {
    await fixture.close();
  }
}, 120_000);
