import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { appContextBlock } from "./chat-apps.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { priorDirectSend } from "./direct-send.ts";
import { json, readBody } from "./harness/http.ts";
import { importThread, prepared } from "./message-db.ts";
import { READ_MESSAGE_BY_SEND_ID_SQL, READ_THREAD_APP_MESSAGES_SQL } from "./message-db-send-precheck.ts";
import type { RequestAuth } from "./request-auth.ts";
import { createBotMessageRoutes, type BotMessageRouteDeps } from "./routes/bot-messages.ts";
import { dispatchRoutes } from "./routes/table.ts";
import { Store, type Message } from "./store.ts";
import type { ThreadCache } from "./thread-cache.ts";

const selection: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const servers: Server[] = [];
const cache = (store: Store) => (store as unknown as { threads: ThreadCache }).threads;

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))));
});

function populateColdThread(threadId: string, existingSendId: string, appDelivered = false) {
  const rows: Message[] = [
    { id: "m-sent", role: "user" as const, kind: "text" as const, text: "Earlier sent prompt", sendId: existingSendId },
    {
      id: "m-app",
      role: "bot" as const,
      kind: "app" as const,
      text: "App card",
      app: {
        v: 1 as const, source: "html" as const, title: "Dashboard", doc: "doc-1", rev: 0, bytes: 12,
        border: true, network: { connect: [], resources: [] },
        context: { text: "Filter: open", at: 1_700_000_000_001, delivered: appDelivered },
      },
    },
    ...Array.from({ length: 1_500 }, (_, index) => ({
      id: `${threadId}-history-${index}`,
      role: "bot" as const,
      kind: "text" as const,
      text: `Earlier result ${index}: ${"ordinary conversation text ".repeat(30)}`,
    })),
  ].map((message, index, all) => ({
    ...message,
    at: 1_700_000_000_000 + index,
    parentId: index ? all[index - 1]!.id : null,
  }));
  importThread(threadId, rows, rows.at(-1)!.id);
}

describe("cold-thread send prechecks", () => {
  it("uses the partial SQLite indexes for sendId and app-message lookups", () => {
    const store = new Store(() => selection);
    const bot = store.createBot({ name: "Plan check" }, { seedMessages: false });
    populateColdThread(bot.threadId, "send_id_existing_0001");

    const sendPlan = prepared(`EXPLAIN QUERY PLAN ${READ_MESSAGE_BY_SEND_ID_SQL}`).all(bot.threadId, "send_id_existing_0001") as Array<{ detail: string }>;
    expect(sendPlan.map((row) => row.detail).join(" ")).toContain("messages_thread_send_id");

    const appPlan = prepared(`EXPLAIN QUERY PLAN ${READ_THREAD_APP_MESSAGES_SQL}`).all(bot.threadId) as Array<{ detail: string }>;
    expect(appPlan.map((row) => row.detail).join(" ")).toContain("messages_thread_app");
  });

  it("answers priorDirectSend, appContextBlock, and POST /api/bots/:id/messages prechecks without loading a cold thread into ThreadCache", async () => {
    const existingSendId = "send_id_existing_0002";
    const freshSendId = "send_id_fresh_000003";
    const setup = new Store(() => selection);
    const bot = setup.createBot({ name: "Cold send" }, { seedMessages: false });
    const botWithApp = setup.createBot({ name: "Cold send with app" }, { seedMessages: false });
    populateColdThread(bot.threadId, existingSendId, true);
    populateColdThread(botWithApp.threadId, existingSendId, false);

    const cold = new Store(() => selection);
    expect(cache(cold).get(bot.threadId)).toBeUndefined();
    expect(cache(cold).get(botWithApp.threadId)).toBeUndefined();
    expect(cache(cold).approxBytes).toBe(0);

    // 1. Direct store & helper lookups stay cold.
    expect(cold.messageBySendId(bot.threadId, existingSendId)?.id).toBe("m-sent");
    expect(cold.messageBySendId(bot.threadId, freshSendId)).toBeUndefined();
    const matched = priorDirectSend(cold, {
      botId: bot.id, threadId: bot.threadId, text: "Earlier sent prompt", sendId: existingSendId, trigger: { kind: "user" }, personPresent: true,
    }, () => undefined);
    expect(matched).toMatchObject({ ok: true, threadId: bot.threadId, message: { id: "m-sent" } });
    expect(() => priorDirectSend(cold, {
      botId: bot.id, threadId: bot.threadId, text: "Different text", sendId: existingSendId, trigger: { kind: "user" }, personPresent: true,
    }, () => undefined)).toThrow("sendId already belongs to another message");

    const ctx = appContextBlock(cold, botWithApp.threadId);
    expect(ctx?.block).toContain("Filter: open");
    expect(appContextBlock(cold, bot.threadId)).toBeNull();
    expect(cache(cold).get(bot.threadId)).toBeUndefined();
    expect(cache(cold).get(botWithApp.threadId)).toBeUndefined();
    expect(cache(cold).approxBytes).toBe(0);

    // 2. POST /api/bots/:id/messages precheck path stays cold on fresh sends, retries, and undelivered app context prechecks.
    const acceptedInputs: Array<{ threadId: string; text: string; context?: string; cacheLoadedBeforeAccept: boolean }> = [];
    const deps = {
      store: cold,
      registry: { get: () => undefined },
      routines: () => null,
      handoffs: { current: () => undefined, steered: () => {} },
      liveTurn: () => undefined,
      phoneSecretSubmissions: { hasThread: () => false },
      directTurnDispatchClaims: { get: () => undefined },
      groupSpeakers: new Map(),
      desktopManaged: true,
      cloudHome: false,
      DirectSendRefused: class extends Error { status = 409; body = {}; },
      directSendRefusal: () => null,
      usageTriggerFor: () => "user",
      messageSender: () => undefined,
      cloudGuestSendRefusal: () => null,
      cloudThreadRefusal: () => null,
      requestedTaskBot: (botId: string) => cold.bot(botId)!,
      botForThread: (botId: string) => cold.bot(botId)!,
      threadBusy: () => false,
      botAtThreadCapacity: () => false,
      parksBehindCoordination: () => false,
      activeGroupTurnForBot: () => null,
      runningTurnInstance: () => undefined,
      engineSteersImages: () => false,
      pendingComputerSelection: () => false,
      resolveReplyTarget: () => undefined,
      turnSelection: () => undefined,
      policyModelRefusal: () => undefined,
      clearUnattended: () => {},
      drainQueuedSends: () => {},
      pressRecords: () => null,
      serverPress: () => null,
      fromPhone: () => false,
      notePhoneSend: () => {},
      goals: { start: () => { throw new Error("unexpected"); } },
      acceptDirectSend: async (input: { threadId: string; text: string; sendId?: string; app?: { context?: string } }) => {
        acceptedInputs.push({
          threadId: input.threadId,
          text: input.text,
          context: input.app?.context,
          cacheLoadedBeforeAccept: cache(cold).get(input.threadId) !== undefined,
        });
        return {
          ok: true,
          threadId: input.threadId,
          message: { id: "m-new", role: "user", kind: "text", text: input.text, at: Date.now(), sendId: input.sendId },
        };
      },
    } as unknown as BotMessageRouteDeps;

    const routes = [createBotMessageRoutes(deps)];
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const auth = { kind: "loopback", scopes: ["admin"] } as RequestAuth;
      try {
        const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
        if (!handled) json(res, 404, { error: "no such route" });
      } catch (error) {
        json(res, 500, { error: error instanceof Error ? error.message : String(error) });
      }
    });
    servers.push(server);
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const freshRes = await fetch(`${base}/api/bots/${bot.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: bot.threadId, text: "Hello cold thread", sendId: freshSendId }),
    });
    expect(freshRes.status, await freshRes.clone().text()).toBe(202);
    expect(acceptedInputs[0]).toMatchObject({ threadId: bot.threadId, text: "Hello cold thread", context: undefined, cacheLoadedBeforeAccept: false });
    expect(cache(cold).get(bot.threadId)).toBeUndefined();
    expect(cache(cold).approxBytes).toBe(0);

    const retryRes = await fetch(`${base}/api/bots/${bot.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: bot.threadId, text: "Earlier sent prompt", sendId: existingSendId }),
    });
    expect(retryRes.status, await retryRes.clone().text()).toBe(202);
    expect(acceptedInputs[1]).toMatchObject({ threadId: bot.threadId, text: "Earlier sent prompt", context: undefined, cacheLoadedBeforeAccept: false });
    expect(cache(cold).get(bot.threadId)).toBeUndefined();
    expect(cache(cold).approxBytes).toBe(0);

    const appRes = await fetch(`${base}/api/bots/${botWithApp.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: botWithApp.threadId, text: "Check dashboard", sendId: freshSendId }),
    });
    expect(appRes.status, await appRes.clone().text()).toBe(202);
    expect(acceptedInputs[2]).toMatchObject({
      threadId: botWithApp.threadId,
      text: "Check dashboard",
      context: expect.stringContaining("Filter: open"),
      cacheLoadedBeforeAccept: false,
    });
  });

  it("falls back cleanly when a legacy JSON transcript file has not been imported yet", () => {
    const cold = new Store(() => selection);
    const botSend = cold.createBot({ name: "Legacy send fallback" }, { seedMessages: false });
    const botApp = cold.createBot({ name: "Legacy app fallback" }, { seedMessages: false });

    writeFileSync(join(DATA_DIR, `messages-${botSend.threadId}.json`), JSON.stringify([
      { id: "leg-1", role: "user", kind: "text", text: "Legacy send", sendId: "send_id_legacy_0001", at: 1 },
    ]));
    writeFileSync(join(DATA_DIR, `messages-${botApp.threadId}.json`), JSON.stringify([
      { id: "leg-2", role: "bot", kind: "app", text: "Legacy app", at: 2, app: { v: 1, source: "html", title: "Legacy", doc: "d", rev: 0, bytes: 1, border: true, network: { connect: [], resources: [] }, context: { text: "Legacy ctx", at: 2, delivered: false } } },
    ]));

    expect(cold.messageBySendId(botSend.threadId, "send_id_legacy_0001")?.id).toBe("leg-1");
    expect(cache(cold).get(botApp.threadId)).toBeUndefined();
    expect(appContextBlock(cold, botApp.threadId)?.block).toContain("Legacy ctx");
  });

  it("normalizes legacy omitted parentId on edit retries while keeping explicit-parent edit retries cold", async () => {
    const setup = new Store(() => selection);
    const legacyBot = setup.createBot({ name: "Legacy edit" }, { seedMessages: false });
    const modernBot = setup.createBot({ name: "Modern edit" }, { seedMessages: false });

    importThread(legacyBot.threadId, [
      { id: "m-prev", role: "bot", kind: "text", text: "Previous reply", at: 1 },
      { id: "m-src", role: "user", kind: "text", text: "Original prompt", at: 2 },
      { id: "m-edit", role: "user", kind: "text", text: "Edited prompt", sendId: "send_id_legacy_edit_01", parentId: "m-prev", at: 3 },
    ], "m-edit");

    importThread(modernBot.threadId, [
      { id: "m-prev", role: "bot", kind: "text", text: "Previous reply", parentId: null, at: 1 },
      { id: "m-src", role: "user", kind: "text", text: "Original prompt", parentId: "m-prev", at: 2 },
      { id: "m-edit", role: "user", kind: "text", text: "Edited prompt", sendId: "send_id_modern_edit_01", parentId: "m-prev", at: 3 },
    ], "m-edit");

    const cold = new Store(() => selection);
    const deps = {
      store: cold,
      registry: { get: () => undefined },
      routines: () => null,
      handoffs: { current: () => undefined, steered: () => {} },
      liveTurn: () => undefined,
      phoneSecretSubmissions: { hasThread: () => false },
      directTurnDispatchClaims: { get: () => undefined },
      groupSpeakers: new Map(),
      desktopManaged: true,
      cloudHome: false,
      DirectSendRefused: class extends Error { status = 409; body = {}; },
      directSendRefusal: () => null,
      usageTriggerFor: () => ({ kind: "user" as const }),
      messageSender: () => undefined,
      cloudGuestSendRefusal: () => null,
      cloudThreadRefusal: () => null,
      requestedTaskBot: (botId: string) => cold.bot(botId)!,
      botForThread: (botId: string) => cold.bot(botId)!,
      threadBusy: () => false,
      botAtThreadCapacity: () => false,
      parksBehindCoordination: () => false,
      activeGroupTurnForBot: () => null,
      runningTurnInstance: () => undefined,
      engineSteersImages: () => false,
      pendingComputerSelection: () => false,
      resolveReplyTarget: () => undefined,
      turnSelection: () => undefined,
      policyModelRefusal: () => undefined,
      clearUnattended: () => {},
      drainQueuedSends: () => {},
      pressRecords: () => null,
      serverPress: () => null,
      fromPhone: () => false,
      notePhoneSend: () => {},
      goals: { start: () => { throw new Error("unexpected"); } },
    } as unknown as BotMessageRouteDeps;

    const routes = [createBotMessageRoutes(deps)];
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const auth = { kind: "loopback", scopes: ["admin"] } as RequestAuth;
      try {
        const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
        if (!handled) json(res, 404, { error: "no such route" });
      } catch (error) {
        json(res, 500, { error: error instanceof Error ? error.message : String(error) });
      }
    });
    servers.push(server);
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    // Explicit parentId retry stays cold and returns the accepted edit.
    const modernRes = await fetch(`${base}/api/bots/${modernBot.id}/messages/m-src/edit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: modernBot.threadId, text: "Edited prompt", sendId: "send_id_modern_edit_01" }),
    });
    expect(modernRes.status, await modernRes.clone().text()).toBe(202);
    expect(await modernRes.json()).toMatchObject({ ok: true, message: { id: "m-edit" } });
    expect(cache(cold).get(modernBot.threadId)).toBeUndefined();

    // Legacy omitted parentId normalizes via messagesFor and returns 202 instead of false 409.
    const legacyRes = await fetch(`${base}/api/bots/${legacyBot.id}/messages/m-src/edit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: legacyBot.threadId, text: "Edited prompt", sendId: "send_id_legacy_edit_01" }),
    });
    expect(legacyRes.status, await legacyRes.clone().text()).toBe(202);
    expect(await legacyRes.json()).toMatchObject({ ok: true, message: { id: "m-edit" } });
  });
});
