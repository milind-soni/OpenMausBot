import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ATTACHMENTS_DIR } from "../attachments.ts";
import { cancelChannelMessage, queueChannelMessage, _queuedChannelCount } from "../channel-queue.ts";
import { saveChatFollowup, settleChatFollowups } from "../message-db.ts";
import { DATA_DIR } from "../config.ts";
import type { ModelSelection, SteerOutcome } from "../contracts.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { cancelSteeredMessage, queueSteeredMessage, _queuedCount } from "../steer-queue.ts";
import { Store } from "../store.ts";
import { createBotMessageRoutes, type BotMessageRouteDeps } from "./bot-messages.ts";
import { createChannelRoutes, type ChannelRouteDeps } from "./channels.ts";
import { dispatchRoutes } from "./table.ts";

const selection: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const IMAGE_NAME = "123e4567-e89b-42d3-a456-426614174010.png";
const VIDEO_NAME = "123e4567-e89b-42d3-a456-426614174011.mp4";
const servers: Server[] = [];

beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

function mixedBatch(): { picture: string; clip: string } {
  mkdirSync(ATTACHMENTS_DIR, { recursive: true });
  const imagePath = `${ATTACHMENTS_DIR}/${IMAGE_NAME}`;
  const videoPath = `${ATTACHMENTS_DIR}/${VIDEO_NAME}`;
  writeFileSync(imagePath, "png");
  writeFileSync(videoPath, "mp4-bytes");
  return {
    picture: `look\n\n<attached-image path="${imagePath}" name="shot.png" />`,
    clip: `and the clip\n\n<attached-file path="${videoPath}" name="clip.mp4" />`,
  };
}

async function listen(routes: Parameters<typeof dispatchRoutes>[0]): Promise<string> {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const auth = { kind: "loopback", scopes: ["admin"] } as RequestAuth;
    try {
      const handled = await dispatchRoutes(routes, {
        req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody,
      });
      if (!handled) json(res, 404, { error: "no such route" });
    } catch (error) {
      json(res, (error as { status?: number }).status ?? 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("explicit steer of a picture queued with a video", () => {
  it("holds the bot queue and does not send the picture", async () => {
    const store = new Store(() => selection);
    const bot = store.createBot({ name: "Scout" });
    store.setTaskActivity(bot.id, bot.threadId, "working");
    const { picture, clip } = mixedBatch();
    const image = queueSteeredMessage(bot.id, bot.threadId, picture);
    const video = queueSteeredMessage(bot.id, bot.threadId, clip);
    const sent: unknown[] = [];
    const steer = async (...args: unknown[]): Promise<SteerOutcome> => {
      sent.push(args);
      return "steered";
    };
    const base = await listen([createBotMessageRoutes({
      store,
      routines: () => null,
      requestedTaskBot: (botId: string, threadId: unknown) => store.projectBotForTask(botId, String(threadId))!,
      runningTurnInstance: () => ({ adapter: { capabilities: { queueing: true, steerImages: true, nativeImageInput: true }, steer } }),
      engineSteersImages: () => true,
    } as unknown as BotMessageRouteDeps)]);

    const response = await fetch(`${base}/api/bots/${bot.id}/queue/${image.id}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: bot.threadId }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, queued: true, threadId: bot.threadId, blockedBy: "images" });
    expect(sent).toEqual([]);
    expect(_queuedCount(bot.threadId)).toBe(2);
    expect(store.messagesFor(bot.threadId).some((message) => message.steered)).toBe(false);
    cancelSteeredMessage(bot.id, image.id, bot.threadId);
    cancelSteeredMessage(bot.id, video.id, bot.threadId);
  });

  it("holds the room queue and does not send the picture", async () => {
    const store = new Store(() => selection);
    const bot = store.createBot({ name: "Scout" });
    const room = store.createGroup("Clips", [bot.id], false, undefined, {
      bulletin: "",
      defaultResponder: { kind: "member", botId: bot.id },
    });
    store.patchGroup(room.id, { busyBotId: bot.id });
    const { picture, clip } = mixedBatch();
    const image = queueChannelMessage(room.id, room.threadId, picture);
    const video = queueChannelMessage(room.id, room.threadId, clip);
    const sent: unknown[] = [];
    const steer = async (...args: unknown[]): Promise<SteerOutcome> => {
      sent.push(args);
      return "steered";
    };
    const base = await listen([createChannelRoutes({
      store,
      routines: () => null,
      groupSpeakers: new Map(),
      runningTurnInstance: () => ({ adapter: { capabilities: { queueing: true, steerImages: true, nativeImageInput: true }, steer } }),
      engineSteersImages: () => true,
      speakerOnHandedWork: () => false,
    } as unknown as ChannelRouteDeps)]);

    const response = await fetch(`${base}/api/groups/${room.id}/queue/${image.id}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: room.threadId }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, queued: true, threadId: room.threadId, blockedBy: "images" });
    expect(sent).toEqual([]);
    expect(_queuedChannelCount(room.threadId)).toBe(2);
    expect(store.messagesFor(room.threadId).some((message) => message.steered)).toBe(false);
    cancelChannelMessage(room.id, image.id);
    cancelChannelMessage(room.id, video.id);
  });
});

describe("room steer acknowledgement", () => {
  function roomFixture() {
    const store = new Store(() => selection);
    const bot = store.createBot({ name: "Scout" });
    const room = store.createGroup("Studio", [bot.id], false, undefined, {
      bulletin: "",
      defaultResponder: { kind: "member", botId: bot.id },
    });
    store.patchGroup(room.id, { busyBotId: bot.id });
    return { store, bot, room };
  }

  it("answers a concurrent steer of an in-flight hold as pending instead of missing", async () => {
    const { store, room } = roomFixture();
    const queued = queueChannelMessage(room.id, room.threadId, "fold into the turn");
    let release!: (outcome: SteerOutcome) => void;
    let started!: () => void;
    const steerStarted = new Promise<void>((resolve) => { started = resolve; });
    const steer = (...args: unknown[]): Promise<SteerOutcome> => {
      void args;
      started();
      return new Promise((resolve) => { release = resolve; });
    };
    const base = await listen([createChannelRoutes({
      store,
      routines: () => null,
      groupSpeakers: new Map(),
      runningTurnInstance: () => ({ adapter: { capabilities: { queueing: true }, steer } }),
      engineSteersImages: () => false,
      speakerOnHandedWork: () => false,
      userName: () => "Alex",
    } as unknown as ChannelRouteDeps)]);

    const first = fetch(`${base}/api/groups/${room.id}/queue/${queued.id}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: room.threadId }),
    });
    await steerStarted;
    const second = await fetch(`${base}/api/groups/${room.id}/queue/${queued.id}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: room.threadId }),
    });
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ ok: true, queued: true, threadId: room.threadId, blockedBy: "pending" });

    release("steered");
    expect(await (await first).json()).toMatchObject({ ok: true, steered: true, threadId: room.threadId });
  });

  it("reports a preserved interrupted line as interrupted, not as a completed handoff", async () => {
    const { store, room } = roomFixture();
    const base = await listen([createChannelRoutes({
      store,
      routines: () => null,
      groupSpeakers: new Map(),
      runningTurnInstance: () => undefined,
      engineSteersImages: () => false,
      speakerOnHandedWork: () => false,
      userName: () => "Alex",
    } as unknown as ChannelRouteDeps)]);

    const recovered = "q-recovered";
    store.appendMessage(room.threadId, { role: "user", kind: "text", text: "recovered line", queueId: recovered });
    store.appendMessage(room.threadId, { role: "bot", kind: "activity", queueId: recovered, tool: { name: "followup interrupted", ok: false } });
    const fromRecovery = await fetch(`${base}/api/groups/${room.id}/queue/${recovered}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: room.threadId }),
    });
    expect(fromRecovery.status).toBe(200);
    expect(await fromRecovery.json()).toEqual({ ok: true, queued: true, threadId: room.threadId, blockedBy: "interrupted" });

    const failed = "q-failed-drain";
    saveChatFollowup({ id: failed, kind: "channel", ownerId: room.id, threadId: room.threadId, payload: { text: "failed line", mode: "chat" } });
    settleChatFollowups([failed], "interrupted");
    store.appendMessage(room.threadId, { role: "user", kind: "text", text: "failed line", queueId: failed });
    const fromFailedDrain = await fetch(`${base}/api/groups/${room.id}/queue/${failed}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: room.threadId }),
    });
    expect(fromFailedDrain.status).toBe(200);
    expect(await fromFailedDrain.json()).toEqual({ ok: true, queued: true, threadId: room.threadId, blockedBy: "interrupted" });

    const delivered = "q-delivered";
    store.appendMessage(room.threadId, { role: "user", kind: "text", text: "delivered line", queueId: delivered });
    const fromTranscript = await fetch(`${base}/api/groups/${room.id}/queue/${delivered}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: room.threadId }),
    });
    expect(fromTranscript.status).toBe(200);
    expect(await fromTranscript.json()).toEqual({ ok: true, threadId: room.threadId });

    settleChatFollowups([failed], null);
  });
});
