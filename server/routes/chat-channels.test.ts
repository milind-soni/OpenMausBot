import { describe, expect, it, vi } from "vitest";

import { requiredScope } from "../request-auth.ts";
import type { BotRecord } from "../store.ts";
import { createChatChannelRoutes } from "./chat-channels.ts";

const bot = { id: "bot-1", name: "Scout", threadId: "thread-1" } as BotRecord;
const view = (connected = false) => ({
  platform: "discord" as const, connected, allowlist: { chats: [] }, requireMention: true, conversations: 0, connection: "stopped" as const,
});

function fixture() {
  const connect = vi.fn(async (_botId: string, _platform: "discord", token: string) => token === "good"
    ? { ok: true as const, view: { ...view(true), identity: { platform: "discord" as const, id: "bot-1", username: "ScoutBot" } } }
    : { ok: false as const, view: view(), error: { message: "invalid token", retryable: false } });
  const configure = vi.fn((_botId: string, _platform: "discord", patch: unknown) => ({ ...view(true), patch }));
  const disconnect = vi.fn(async (_botId: string, _platform: "discord") => view());
  const routes = createChatChannelRoutes({
    store: { bot: (id) => id === bot.id ? bot : null },
    runtime: {
      accounts: (botId) => botId === bot.id ? [view()] : [],
      connect,
      configure,
      disconnect,
    },
  });
  const call = async (method: string, path: string, body?: unknown, scopes = ["admin", "client"]) => {
    const context = {
      req: {} as never, res: { setHeader: vi.fn() } as never, path, method,
      auth: { kind: "session", scopes } as never,
      json: (_res: unknown, status: number, value: unknown) => ({ status, value }),
      readBody: async () => body,
    };
    return await routes(context as never) as unknown as { status: number; value: Record<string, unknown> };
  };
  return { call, connect, configure, disconnect };
}

describe("Discord channel routes", () => {
  it("lists Discord and never includes a stored token", async () => {
    const f = fixture();
    const answer = await f.call("GET", "/api/bots/bot-1/channels");
    expect(answer).toMatchObject({ status: 200 });
    expect((answer.value.channels as Array<Record<string, unknown>>).map((one) => one.platform)).toEqual(["discord"]);
    expect(JSON.stringify(answer.value)).not.toContain("token");
  });

  it("connects with a token, reports a bad one as 400, and disconnects", async () => {
    const f = fixture();
    expect(await f.call("PUT", "/api/bots/bot-1/channels/discord", { token: "   " })).toMatchObject({ status: 400 });
    expect(await f.call("PUT", "/api/bots/bot-1/channels/discord", { token: "bad" }))
      .toMatchObject({ status: 400, value: { error: "invalid token", retryable: false } });
    const connected = await f.call("PUT", "/api/bots/bot-1/channels/discord", { token: "good" });
    expect(connected).toMatchObject({ status: 200, value: { channel: { connected: true } } });
    expect(JSON.stringify(connected)).not.toContain("good");
    expect(f.connect).toHaveBeenLastCalledWith("bot-1", "discord", "good");
    expect(await f.call("DELETE", "/api/bots/bot-1/channels/discord")).toMatchObject({ status: 200 });
    expect(f.disconnect).toHaveBeenCalledWith("bot-1", "discord");
  });

  it("validates and saves allowlists and mention policy", async () => {
    const f = fixture();
    expect(await f.call("PATCH", "/api/bots/bot-1/channels/discord", { allowlist: { chats: "chan-1" } }))
      .toMatchObject({ status: 400 });
    expect(await f.call("PATCH", "/api/bots/bot-1/channels/discord", { requireMention: "yes" }))
      .toMatchObject({ status: 400 });
    expect(await f.call("PATCH", "/api/bots/bot-1/channels/discord", { allowlist: { chats: ["chan-1"], guilds: ["guild-1"] }, requireMention: false }))
      .toMatchObject({ status: 200 });
    expect(f.configure).toHaveBeenCalledWith("bot-1", "discord", {
      allowlist: { chats: ["chan-1"], guilds: ["guild-1"] },
      requireMention: false,
    });
  });

  it("is admin-only and answers an unknown bot as missing", async () => {
    const f = fixture();
    for (const method of ["GET", "PUT", "PATCH", "DELETE"]) {
      expect(requiredScope(method, "/api/bots/bot-1/channels/discord"), method).toBe("admin");
    }
    expect(await f.call("GET", "/api/bots/bot-1/channels", undefined, ["client"])).toMatchObject({ status: 403 });
    expect(await f.call("GET", "/api/bots/missing/channels")).toMatchObject({ status: 404 });
  });
});
