import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ATTACHMENTS_DIR } from "../attachments.ts";
import { cancelChannelMessage, queueChannelMessage, _queuedChannelCount } from "../channel-queue.ts";
import { chatFollowups, saveChatFollowup, settleChatFollowups } from "../message-db.ts";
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
      pendingComputerSelection: () => false,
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
      groupThreadIsWorking: () => true,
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

  it("steers only the contiguous prefix intended for the speaker and leaves the rest queued", async () => {
    const store = new Store(() => selection);
    const scout = store.createBot({ name: "Scout" });
    const other = store.createBot({ name: "Other" });
    const room = store.createGroup("Studio", [scout.id, other.id], false, undefined, {
      bulletin: "",
      defaultResponder: { kind: "member", botId: scout.id },
    });
    store.patchGroup(room.id, { busyBotId: scout.id });
    const head = queueChannelMessage(room.id, room.threadId, "head for scout");
    const forOther = queueChannelMessage(room.id, room.threadId, "for @Other", { mentions: [other.id] });
    const prompts: string[] = [];
    const steer = async (_threadId: string, prompt: string): Promise<SteerOutcome> => {
      prompts.push(prompt);
      return "steered";
    };
    const base = await listen([createChannelRoutes({
      store,
      routines: () => null,
      groupSpeakers: new Map(),
      runningTurnInstance: () => ({ adapter: { capabilities: { queueing: true }, steer } }),
      engineSteersImages: () => false,
      speakerOnHandedWork: () => false,
      userName: () => "Alex",
      groupThreadIsWorking: () => true,
    } as unknown as ChannelRouteDeps)]);

    const response = await fetch(`${base}/api/groups/${room.id}/queue/${head.id}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: room.threadId }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true, steered: true, threadId: room.threadId, queueIds: [head.id],
      messages: [expect.objectContaining({ text: "head for scout", steered: true })],
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("head for scout");
    expect(prompts[0]).not.toContain("for @Other");
    expect(_queuedChannelCount(room.threadId)).toBe(1);
    cancelChannelMessage(room.id, forOther.id);
  });

  it("restores the unsubmitted tail when recording an accepted steer throws", async () => {
    const store = new Store(() => selection);
    const scout = store.createBot({ name: "Scout" });
    const other = store.createBot({ name: "Other" });
    const room = store.createGroup("Studio", [scout.id, other.id], false, undefined, {
      bulletin: "",
      defaultResponder: { kind: "member", botId: scout.id },
    });
    store.patchGroup(room.id, { busyBotId: scout.id });
    const head = queueChannelMessage(room.id, room.threadId, "head for scout");
    const second = queueChannelMessage(room.id, room.threadId, "second for scout");
    const tail = queueChannelMessage(room.id, room.threadId, "for @Other", { mentions: [other.id] });
    const steer = async (): Promise<SteerOutcome> => "steered";
    const base = await listen([createChannelRoutes({
      store,
      routines: () => null,
      groupSpeakers: new Map(),
      runningTurnInstance: () => ({ adapter: { capabilities: { queueing: true }, steer } }),
      engineSteersImages: () => false,
      speakerOnHandedWork: () => true,
      userName: () => "Alex",
      groupThreadIsWorking: () => true,
    } as unknown as ChannelRouteDeps)]);
    const originalAppend = store.appendMessage.bind(store);
    const append = vi.spyOn(store, "appendMessage")
      .mockImplementationOnce((...args) => originalAppend(...args))
      .mockImplementationOnce(() => { throw new Error("transcript write failed"); });
    try {
      const response = await fetch(`${base}/api/groups/${room.id}/queue/${head.id}/steer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ threadId: room.threadId, force: true }),
      });
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "transcript write failed" });
      expect(_queuedChannelCount(room.threadId)).toBe(1);
      expect(store.messagesFor(room.threadId)).toEqual([
        expect.objectContaining({ role: "user", kind: "text", text: "head for scout", queueId: head.id, steered: true }),
      ]);
    } finally {
      append.mockRestore();
      cancelChannelMessage(room.id, second.id);
      cancelChannelMessage(room.id, tail.id);
    }
  });

  it("keeps a recovery row for a submitted line the transcript did not record", async () => {
    const store = new Store(() => selection);
    const scout = store.createBot({ name: "Scout" });
    const room = store.createGroup("Studio", [scout.id], false, undefined, {
      bulletin: "",
      defaultResponder: { kind: "member", botId: scout.id },
    });
    store.patchGroup(room.id, { busyBotId: scout.id });
    const head = queueChannelMessage(room.id, room.threadId, "head for scout");
    const second = queueChannelMessage(room.id, room.threadId, "second for scout", { sendId: "7b2e9c4a-3d5f-4a71-8cbd-2e3f4a5b6c7d" });
    const prompts: string[] = [];
    const steer = async (_threadId: string, prompt: string): Promise<SteerOutcome> => { prompts.push(prompt); return "steered"; };
    const base = await listen([createChannelRoutes({
      store,
      routines: () => null,
      groupSpeakers: new Map(),
      runningTurnInstance: () => ({ adapter: { capabilities: { queueing: true }, steer } }),
      engineSteersImages: () => false,
      speakerOnHandedWork: () => false,
      userName: () => "Alex",
      groupThreadIsWorking: () => true,
      cfg: {},
      sendSequencer: { run: (_key: unknown, _fingerprint: unknown, work: () => unknown) => work() },
      usageTriggerFor: () => ({ kind: "user" }),
      messageSender: () => undefined,
      resolveReplyTarget: () => undefined,
    } as unknown as ChannelRouteDeps)]);
    const originalAppend = store.appendMessage.bind(store);
    const append = vi.spyOn(store, "appendMessage")
      .mockImplementationOnce((...args) => originalAppend(...args))
      .mockImplementationOnce(() => { throw new Error("transcript write failed"); });
    try {
      const response = await fetch(`${base}/api/groups/${room.id}/queue/${head.id}/steer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ threadId: room.threadId }),
      });
      expect(response.status).toBe(500);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("second for scout");
    } finally {
      append.mockRestore();
    }
    const rows = chatFollowups("channel");
    expect(rows.find((row) => row.id === head.id)).toBeUndefined();
    expect(rows.find((row) => row.id === second.id)?.status).toBe("dispatching");
    const repeat = await fetch(`${base}/api/groups/${room.id}/queue/${second.id}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: room.threadId }),
    });
    expect(repeat.status).toBe(200);
    expect(await repeat.json()).toEqual({ ok: true, queued: true, threadId: room.threadId, blockedBy: "interrupted" });
    const resent = await fetch(`${base}/api/groups/${room.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "second for scout", sendId: "7b2e9c4a-3d5f-4a71-8cbd-2e3f4a5b6c7d", threadId: room.threadId }),
    });
    expect(resent.status).toBe(409);
    expect(_queuedChannelCount(room.threadId)).toBe(0);
    expect(prompts).toHaveLength(1);
    settleChatFollowups([second.id], null);
  });

  it("drains the restored tail when recording fails after the room went idle", async () => {
    const store = new Store(() => selection);
    const scout = store.createBot({ name: "Scout" });
    const other = store.createBot({ name: "Other" });
    const room = store.createGroup("Studio", [scout.id, other.id], false, undefined, {
      bulletin: "",
      defaultResponder: { kind: "member", botId: scout.id },
    });
    store.patchGroup(room.id, { busyBotId: scout.id });
    const head = queueChannelMessage(room.id, room.threadId, "head for scout");
    const tail = queueChannelMessage(room.id, room.threadId, "for @Other", { mentions: [other.id] });
    const drained: (string | undefined)[] = [];
    const base = await listen([createChannelRoutes({
      store,
      routines: () => null,
      groupSpeakers: new Map(),
      runningTurnInstance: () => ({ adapter: { capabilities: { queueing: true }, steer: async (): Promise<SteerOutcome> => "steered" } }),
      engineSteersImages: () => false,
      speakerOnHandedWork: () => false,
      userName: () => "Alex",
      groupThreadIsWorking: () => false,
      drainQueuedChannelSends: (threadId?: string) => {
        drained.push(threadId);
        throw new Error("drain failed");
      },
    } as unknown as ChannelRouteDeps)]);
    const append = vi.spyOn(store, "appendMessage").mockImplementationOnce(() => { throw new Error("transcript write failed"); });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const response = await fetch(`${base}/api/groups/${room.id}/queue/${head.id}/steer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ threadId: room.threadId }),
      });
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "transcript write failed" });
      expect(drained).toEqual([room.threadId]);
      expect(_queuedChannelCount(room.threadId)).toBe(1);
    } finally {
      append.mockRestore();
      warn.mockRestore();
      cancelChannelMessage(room.id, tail.id);
      settleChatFollowups([head.id], null);
    }
  });

  it("answers a repeated send and queues a new one behind a steer that is still in flight", async () => {
    const store = new Store(() => selection);
    const scout = store.createBot({ name: "Scout" });
    const room = store.createGroup("Studio", [scout.id], false, undefined, {
      bulletin: "",
      defaultResponder: { kind: "member", botId: scout.id },
    });
    store.patchGroup(room.id, { busyBotId: scout.id });
    const head = queueChannelMessage(room.id, room.threadId, "head for scout", { sendId: "5f0c7a2e-1b3d-4e5f-8a9b-0c1d2e3f4a5b" });
    let finish!: (outcome: SteerOutcome) => void;
    const steer = () => new Promise<SteerOutcome>((resolve) => { finish = resolve; });
    let working = true;
    const started: string[] = [];
    const base = await listen([createChannelRoutes({
      store,
      cfg: {},
      sendSequencer: { run: (_key: unknown, _fingerprint: unknown, work: () => unknown) => work() },
      usageTriggerFor: () => ({ kind: "user" }),
      messageSender: () => undefined,
      applyRoomHoldsFromMessage: () => {},
      resolveReplyTarget: () => undefined,
      routines: () => null,
      groupSpeakers: new Map(),
      runningTurnInstance: () => ({ adapter: { capabilities: { queueing: true }, steer } }),
      engineSteersImages: () => false,
      speakerOnHandedWork: () => false,
      userName: () => "Alex",
      groupThreadIsWorking: () => working,
      startGroupTurn: (_groupId: string, text: string) => { started.push(text); return { id: "started", role: "user", text }; },
      drainQueuedChannelSends: () => undefined,
    } as unknown as ChannelRouteDeps)]);
    const steering = fetch(`${base}/api/groups/${room.id}/queue/${head.id}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: room.threadId }),
    });
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    working = false;
    const send = (text: string, sendId: string) => fetch(`${base}/api/groups/${room.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, sendId, threadId: room.threadId }),
    });
    try {
      const repeated = await send("head for scout", "5f0c7a2e-1b3d-4e5f-8a9b-0c1d2e3f4a5b");
      expect({ status: repeated.status, body: await repeated.json() }).toMatchObject({ status: 202, body: { ok: true, queued: true, queueId: head.id } });      const later = await send("a later line", "6a1d8b3f-2c4e-4f60-9bac-1d2e3f4a5b6c");
      expect(later.status).toBe(202);
      expect(await later.json()).toMatchObject({ ok: true, queued: true });
      expect(started).toEqual([]);
    } finally {
      finish("steered");
      await steering;
    }
    expect(_queuedChannelCount(room.threadId)).toBe(1);
  });

  it("keeps a head addressed to another bot queued even when a later line names the speaker", async () => {
    const store = new Store(() => selection);
    const scout = store.createBot({ name: "Scout" });
    const other = store.createBot({ name: "Other" });
    const room = store.createGroup("Studio", [scout.id, other.id], false, undefined, {
      bulletin: "",
      defaultResponder: { kind: "member", botId: scout.id },
    });
    store.patchGroup(room.id, { busyBotId: scout.id });
    const head = queueChannelMessage(room.id, room.threadId, "for @Other", { mentions: [other.id] });
    const later = queueChannelMessage(room.id, room.threadId, "for @Scout", { mentions: [scout.id] });
    const sent: string[] = [];
    const steer = async (_threadId: string, prompt: string): Promise<SteerOutcome> => {
      sent.push(prompt);
      return "steered";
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

    const response = await fetch(`${base}/api/groups/${room.id}/queue/${head.id}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: room.threadId }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, queued: true, threadId: room.threadId, blockedBy: "addressee" });
    expect(sent).toEqual([]);
    expect(_queuedChannelCount(room.threadId)).toBe(2);
    cancelChannelMessage(room.id, head.id);
    cancelChannelMessage(room.id, later.id);
  });

  it("explains that a page-pointed message stays queued for its own turn", async () => {
    const { store, room } = roomFixture();
    const queued = queueChannelMessage(room.id, room.threadId, "look at this page", {
      pointed: { refs: [], blocks: { atlas: "picked page" } },
    });
    const sent: string[] = [];
    const steer = async (_threadId: string, prompt: string): Promise<SteerOutcome> => {
      sent.push(prompt);
      return "steered";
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

    const response = await fetch(`${base}/api/groups/${room.id}/queue/${queued.id}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: room.threadId }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, queued: true, threadId: room.threadId, blockedBy: "pointed" });
    expect(sent).toEqual([]);
    expect(_queuedChannelCount(room.threadId)).toBe(1);
    cancelChannelMessage(room.id, queued.id);
  });

  it("returns an unconfirmed outcome for an indeterminate steer and keeps the line without replay", async () => {
    const { store, room } = roomFixture();
    const queued = queueChannelMessage(room.id, room.threadId, "maybe delivered");
    const steer = async (): Promise<SteerOutcome> => "indeterminate";
    const base = await listen([createChannelRoutes({
      store,
      routines: () => null,
      groupSpeakers: new Map(),
      runningTurnInstance: () => ({ adapter: { capabilities: { queueing: true }, steer } }),
      engineSteersImages: () => false,
      speakerOnHandedWork: () => false,
      userName: () => "Alex",
      groupThreadIsWorking: () => true,
    } as unknown as ChannelRouteDeps)]);

    const response = await fetch(`${base}/api/groups/${room.id}/queue/${queued.id}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: room.threadId }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true, steered: false, unconfirmed: true, threadId: room.threadId, queueIds: [queued.id],
      messages: [expect.objectContaining({ text: "maybe delivered", steered: true })],
    });
    expect(_queuedChannelCount(room.threadId)).toBe(0);
  });

  it("does not append under a task deleted while the steer awaited the adapter", async () => {
    const { store, room } = roomFixture();
    store.createGroupTask(room.id, "Other task", false);
    const queued = queueChannelMessage(room.id, room.threadId, "fold before deletion");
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

    const pending = fetch(`${base}/api/groups/${room.id}/queue/${queued.id}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: room.threadId }),
    });
    await steerStarted;
    expect(store.deleteGroupTask(room.id, room.threadId)).not.toBeNull();
    release("steered");
    const response = await pending;
    expect(response.status).toBe(409);
    expect(store.messagesFor(room.threadId).some((message) => message.queueId === queued.id)).toBe(false);
    expect(_queuedChannelCount(room.threadId)).toBe(0);
  });

  it("marks a refused steer that starts a fresh turn instead of joining", async () => {
    const { store, room } = roomFixture();
    const queued = queueChannelMessage(room.id, room.threadId, "drain starts a fresh turn");
    const steer = async (): Promise<SteerOutcome> => "refused";
    const base = await listen([createChannelRoutes({
      store,
      routines: () => null,
      groupSpeakers: new Map(),
      runningTurnInstance: () => ({ adapter: { capabilities: { queueing: true }, steer } }),
      engineSteersImages: () => false,
      speakerOnHandedWork: () => false,
      userName: () => "Alex",
      groupThreadIsWorking: () => false,
      drainQueuedChannelSends: () => "started",
    } as unknown as ChannelRouteDeps)]);

    const response = await fetch(`${base}/api/groups/${room.id}/queue/${queued.id}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: room.threadId }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, started: true, threadId: room.threadId });
    cancelChannelMessage(room.id, queued.id);
  });

  it("reports a refused steer's failed drain start as interrupted", async () => {
    const { store, room } = roomFixture();
    const queued = queueChannelMessage(room.id, room.threadId, "drain fails after refusal");
    let drainedThread: string | undefined;
    const steer = async (): Promise<SteerOutcome> => "refused";
    const base = await listen([createChannelRoutes({
      store,
      routines: () => null,
      groupSpeakers: new Map(),
      runningTurnInstance: () => ({ adapter: { capabilities: { queueing: true }, steer } }),
      engineSteersImages: () => false,
      speakerOnHandedWork: () => false,
      userName: () => "Alex",
      groupThreadIsWorking: () => false,
      drainQueuedChannelSends: (threadId?: string) => {
        drainedThread = threadId;
        return "failed";
      },
    } as unknown as ChannelRouteDeps)]);

    const response = await fetch(`${base}/api/groups/${room.id}/queue/${queued.id}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: room.threadId }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, queued: true, threadId: room.threadId, blockedBy: "interrupted" });
    expect(drainedThread).toBe(room.threadId);
    expect(_queuedChannelCount(room.threadId)).toBe(1);
    cancelChannelMessage(room.id, queued.id);
  });

  it("says the meeting is over when a refused steer's line was dropped with it", async () => {
    const { store, room } = roomFixture();
    const queued = queueChannelMessage(room.id, room.threadId, "one more thing", { meetingId: "meeting" });
    const base = await listen([createChannelRoutes({
      store,
      routines: () => null,
      groupSpeakers: new Map(),
      runningTurnInstance: () => ({ adapter: { capabilities: { queueing: true }, steer: async (): Promise<SteerOutcome> => "refused" } }),
      engineSteersImages: () => false,
      speakerOnHandedWork: () => false,
      userName: () => "Alex",
      groupThreadIsWorking: () => false,
      drainQueuedChannelSends: () => { cancelChannelMessage(room.id, queued.id); return "ended"; },
    } as unknown as ChannelRouteDeps)]);
    const response = await fetch(`${base}/api/groups/${room.id}/queue/${queued.id}/steer`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId: room.threadId }),
    });
    expect([response.status, await response.json()]).toEqual([409, { error: "This meeting has ended.", code: "meeting_over" }]);
  });

  it("answers a concurrent steer of any submitted line as pending, and a waiting line as ahead", async () => {
    const { store, room } = roomFixture();
    const firstLine = queueChannelMessage(room.id, room.threadId, "first eligible line");
    const secondLine = queueChannelMessage(room.id, room.threadId, "second eligible line");
    const tail = queueChannelMessage(room.id, room.threadId, "another person's line", { sender: { name: "Priya" } });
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
      groupThreadIsWorking: () => true,
    } as unknown as ChannelRouteDeps)]);

    const firstRequest = fetch(`${base}/api/groups/${room.id}/queue/${firstLine.id}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: room.threadId }),
    });
    await steerStarted;
    const second = await fetch(`${base}/api/groups/${room.id}/queue/${secondLine.id}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: room.threadId }),
    });
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ ok: true, queued: true, threadId: room.threadId, blockedBy: "pending" });
    const behind = await fetch(`${base}/api/groups/${room.id}/queue/${tail.id}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: room.threadId }),
    });
    expect(behind.status).toBe(200);
    expect(await behind.json()).toEqual({ ok: true, queued: true, threadId: room.threadId, blockedBy: "ahead" });

    release("steered");
    expect(await (await firstRequest).json()).toMatchObject({
      ok: true, steered: true, threadId: room.threadId, queueIds: [firstLine.id, secondLine.id],
    });
    cancelChannelMessage(room.id, tail.id);
  });

  it("drains the remaining queue after a delivered steer releases its hold", async () => {
    const { store, room } = roomFixture();
    const head = queueChannelMessage(room.id, room.threadId, "fold into the turn");
    const tail = queueChannelMessage(room.id, room.threadId, "waits behind", { sender: { name: "Priya" } });
    const drained: Array<string | undefined> = [];
    const steer = async (): Promise<SteerOutcome> => "steered";
    const base = await listen([createChannelRoutes({
      store,
      routines: () => null,
      groupSpeakers: new Map(),
      runningTurnInstance: () => ({ adapter: { capabilities: { queueing: true }, steer } }),
      engineSteersImages: () => false,
      speakerOnHandedWork: () => false,
      userName: () => "Alex",
      groupThreadIsWorking: () => false,
      drainQueuedChannelSends: (threadId?: string) => {
        drained.push(threadId);
        return "started";
      },
    } as unknown as ChannelRouteDeps)]);

    const response = await fetch(`${base}/api/groups/${room.id}/queue/${head.id}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: room.threadId }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true, steered: true, threadId: room.threadId, queueIds: [head.id],
    });
    expect(drained).toEqual([room.threadId]);
    expect(_queuedChannelCount(room.threadId)).toBe(1);
    cancelChannelMessage(room.id, tail.id);
  });

  it("keeps the successful steer receipt when the post-delivery drain fails and retries the drain", async () => {
    const { store, room } = roomFixture();
    const head = queueChannelMessage(room.id, room.threadId, "fold into the turn");
    const tail = queueChannelMessage(room.id, room.threadId, "waits behind", { sender: { name: "Priya" } });
    const drained: Array<string | undefined> = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const steer = async (): Promise<SteerOutcome> => "steered";
    let attempts = 0;
    const base = await listen([createChannelRoutes({
      store,
      routines: () => null,
      groupSpeakers: new Map(),
      runningTurnInstance: () => ({ adapter: { capabilities: { queueing: true }, steer } }),
      engineSteersImages: () => false,
      speakerOnHandedWork: () => false,
      userName: () => "Alex",
      groupThreadIsWorking: () => false,
      drainQueuedChannelSends: (threadId?: string) => {
        drained.push(threadId);
        attempts += 1;
        if (attempts === 1) throw new Error("journal busy");
        return "started";
      },
    } as unknown as ChannelRouteDeps)]);

    try {
      const response = await fetch(`${base}/api/groups/${room.id}/queue/${head.id}/steer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ threadId: room.threadId }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ok: true, steered: true, threadId: room.threadId, queueIds: [head.id],
        messages: [expect.objectContaining({ text: "fold into the turn", steered: true })],
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(attempts).toBe(2);
      expect(drained).toEqual([room.threadId, room.threadId]);
    } finally {
      warn.mockRestore();
      cancelChannelMessage(room.id, tail.id);
    }
  });

  it("reports a recorded drain start failure when the line is steered again", async () => {
    const { store, room } = roomFixture();
    const queueId = "q-start-failure";
    store.appendMessage(room.threadId, { role: "user", kind: "text", text: "failed to start", queueId });
    store.appendMessage(room.threadId, {
      role: "bot", kind: "activity",
      tool: { name: "queued channel message could not start", ok: false, failedQueueIds: [queueId] },
    });
    const base = await listen([createChannelRoutes({
      store,
      routines: () => null,
      groupSpeakers: new Map(),
      runningTurnInstance: () => undefined,
      engineSteersImages: () => false,
      speakerOnHandedWork: () => false,
      userName: () => "Alex",
    } as unknown as ChannelRouteDeps)]);

    const response = await fetch(`${base}/api/groups/${room.id}/queue/${queueId}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: room.threadId }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, queued: true, threadId: room.threadId, blockedBy: "interrupted" });
  });

  it("stores unconfirmed room delivery and reconstructs it on a repeated steer", async () => {
    const { store, room } = roomFixture();
    const queued = queueChannelMessage(room.id, room.threadId, "maybe delivered");
    let calls = 0;
    const steer = async (): Promise<SteerOutcome> => {
      calls += 1;
      return "indeterminate";
    };
    const base = await listen([createChannelRoutes({
      store,
      routines: () => null,
      groupSpeakers: new Map(),
      runningTurnInstance: () => ({ adapter: { capabilities: { queueing: true }, steer } }),
      engineSteersImages: () => false,
      speakerOnHandedWork: () => false,
      userName: () => "Alex",
      groupThreadIsWorking: () => true,
    } as unknown as ChannelRouteDeps)]);

    const first = await fetch(`${base}/api/groups/${room.id}/queue/${queued.id}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: room.threadId }),
    });
    expect(first.status).toBe(200);
    const firstBody = await first.json() as { messages: Array<{ id: string }> };
    expect(firstBody).toMatchObject({
      ok: true, steered: false, unconfirmed: true, threadId: room.threadId, queueIds: [queued.id],
      messages: [expect.objectContaining({ text: "maybe delivered", steered: true, steerUnconfirmed: true })],
    });

    const repeat = await fetch(`${base}/api/groups/${room.id}/queue/${queued.id}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: room.threadId }),
    });
    expect(repeat.status).toBe(200);
    expect(await repeat.json()).toMatchObject({
      ok: true, steered: false, unconfirmed: true, threadId: room.threadId, queueIds: [queued.id],
      messages: [expect.objectContaining({ id: firstBody.messages[0].id, steered: true, steerUnconfirmed: true })],
    });
    expect(calls).toBe(1);
  });
});
