import { expect, it, vi } from "vitest";
import { createBotSettingsRoutes, type BotSettingsRouteDeps } from "./bot-settings.ts";
import type { RouteContext } from "./table.ts";

it("remembers a live app approval after an older card for the same tool", async () => {
  const bot = { id: "b", threadId: "t" };
  const allowKey = "app-tool:GOOGLEDRIVE_DOWNLOAD_FILE";
  const patchBot = vi.fn();
  const cardAnswerRefusal = vi.fn(() => null);
  const pending = new Set<string>();
  const handler = createBotSettingsRoutes({
    store: {
      bot: () => bot, patchBot, patchTask: vi.fn(),
      messagesFor: () => ["old", "live"].map(requestId => ({ card: { requestId, allowKey, outboundRequest: {} } })),
    },
    requestedTaskBot: () => bot, directTurnBots: new Map(), pendingOutbound: () => [...pending],
    canManageCommandAllowlist: () => true, cardAnswerRefusal, broadcast: vi.fn(), wireBot: () => bot,
  } as unknown as BotSettingsRouteDeps);
  const save = () => handler({
    path: "/api/bots/b/always-allow", method: "POST", req: { headers: {} }, res: {},
    auth: { kind: "loopback" }, readBody: async () => ({ threadId: "t", allowKey }),
    json: (_res: unknown, status: number) => status,
  } as unknown as RouteContext);
  expect(await save()).toBe(409);
  expect(patchBot).not.toHaveBeenCalled();
  pending.add("live");
  expect(await save()).toBe(200);
  expect(cardAnswerRefusal).toHaveBeenCalledWith(expect.anything(), "t", "live", "allow");
  expect(patchBot).toHaveBeenCalledWith("b", { alwaysAllow: [allowKey] });
});
