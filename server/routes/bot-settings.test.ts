import { Store } from "../store.ts";
import { expect, it, vi } from "vitest";
import { createBotSettingsRoutes, type BotSettingsRouteDeps } from "./bot-settings.ts";
import type { RouteContext } from "./table.ts";

it("remembers a live app approval after an older card for the same tool", async () => {
  const bot = { id: "b", threadId: "t" };
  const allowKey = "app-tool:GOOGLEDRIVE_DOWNLOAD_FILE";
  const patchTask = vi.fn(() => ({}));
  const cardAnswerRefusal = vi.fn(() => null);
  const pending = new Set<string>(), botChanged = vi.fn();
  const handler = createBotSettingsRoutes({
    store: {
      bot: () => bot, patchTask,
      messagesFor: () => ["old", "live"].map(requestId => ({ card: { requestId, allowKey, outboundRequest: {} } })),
    },
    requestedTaskBot: () => bot, directTurnBots: new Map(), pendingOutbound: () => [...pending],
    canManageCommandAllowlist: () => true, cardAnswerRefusal, broadcast: vi.fn(), botChanged, wireBot: () => bot,
  } as unknown as BotSettingsRouteDeps);
  const save = () => handler({
    path: "/api/bots/b/always-allow", method: "POST", req: { headers: {} }, res: {},
    auth: { kind: "loopback" }, readBody: async () => ({ threadId: "t", allowKey }),
    json: (_res: unknown, status: number) => status,
  } as unknown as RouteContext);
  expect(await save()).toBe(409);
  expect(patchTask).not.toHaveBeenCalled();
  pending.add("live");
  expect(await save()).toBe(200);
  expect(cardAnswerRefusal).toHaveBeenCalledWith(expect.anything(), "t", "live", "allow");
  expect(patchTask).toHaveBeenCalledWith("b", "t", { alwaysAllow: [allowKey] }, { botAlwaysAllow: [allowKey] });
  expect(botChanged.mock.calls).toEqual([[bot, ["t"]]]);
});

it("commits an app permission to the bot and thread together, or neither when saving fails", async () => {
  const selection = () => ({ instanceId: "claude", model: "claude-sonnet-5" });
  const store = new Store(selection);
  const bot = store.createBot({ name: "Sample" });
  const { id, threadId } = bot;
  const live = { ...bot };
  const tool = "GOOGLEDRIVE_DOWNLOAD_FILE";
  const allowKey = "app-tool:" + tool;
  const requestId = "pending-file";
  store.appendMessage(threadId, { role: "bot", kind: "options", card: {
    title: "Get a file?", subtitle: "Download", options: ["Allow", "Deny"], tool, allowKey, requestId,
    outboundRequest: { tool, app: "Google Drive", calls: [{ app: "Google Drive", label: "Download" }] },
  } });
  const handler = createBotSettingsRoutes({
    store, requestedTaskBot: () => store.projectBotForTask(id, threadId), directTurnBots: new Map([[threadId, live]]),
    pendingOutbound: () => [requestId], canManageCommandAllowlist: () => true,
    cardAnswerRefusal: () => null, broadcast: vi.fn(), botChanged: vi.fn(), wireBot: () => bot,
  } as unknown as BotSettingsRouteDeps);
  const save = () => handler({
    path: "/api/bots/" + id + "/always-allow", method: "POST", req: { headers: {} }, res: {},
    auth: { kind: "loopback" }, readBody: async () => ({ threadId, allowKey }),
    json: (_res: unknown, status: number) => status,
  } as unknown as RouteContext);
  const write = vi.spyOn(store as unknown as { saveBots(): void }, "saveBots")
    .mockImplementationOnce(() => { throw new Error("disk full"); });
  await expect(save()).rejects.toThrow();
  for (const source of [store, new Store(selection)]) {
    expect(source.bot(id)?.alwaysAllow ?? []).not.toContain(allowKey);
    expect(source.taskByThread(id, threadId)?.alwaysAllow ?? []).not.toContain(allowKey);
  }
  expect(live.alwaysAllow ?? []).not.toContain(allowKey);
  write.mockClear();
  expect(await save()).toBe(200);
  expect(write).toHaveBeenCalledTimes(1);
  const reloaded = new Store(selection);
  expect(reloaded.bot(id)?.alwaysAllow).toContain(allowKey);
  expect(reloaded.taskByThread(id, threadId)?.alwaysAllow).toContain(allowKey);
  expect(live.alwaysAllow).toContain(allowKey);
});

it("announces a profile change as the bot alone, with none of its conversations", async () => {
  const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  const bot = store.createBot({ name: "Sample" });
  const botChanged = vi.fn(), broadcast = vi.fn();
  const handler = createBotSettingsRoutes({ store, cloudHome: false, storedAvatarExists: () => true, broadcast, botChanged, wireBot: () => bot } as unknown as BotSettingsRouteDeps);
  expect(await handler({
    path: "/api/bots/" + bot.id + "/profile", method: "PATCH", req: { headers: {} }, res: {},
    auth: { kind: "loopback" }, readBody: async () => ({ title: "Planner" }),
    json: (_res: unknown, status: number) => status,
  } as unknown as RouteContext)).toBe(200);
  expect(store.bot(bot.id)?.title).toBe("Planner");
  expect(botChanged.mock.calls).toEqual([[store.bot(bot.id), []]]);
  expect(broadcast).not.toHaveBeenCalled();
});
