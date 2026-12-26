import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { startFakeDiscord, type FakeDiscord } from "../testing/fake-discord.ts";
import type { ChannelIdentity } from "./adapter.ts";
import {
  createDiscordAdapter,
  DISCORD_API_BASE,
  DISCORD_DEFAULT_INTENTS,
  DISCORD_MAX_MESSAGE_LENGTH,
  discordApiBase,
  parseDiscordMessage,
} from "./discord.ts";
import { createChannelRuntime, type ChannelDelivery, type ChannelRuntime, type ChannelThreadCreateInput } from "./runtime.ts";
import { ChannelStore } from "./store.ts";

const TOKEN_A = "discord-fixture-token-a";
const TOKEN_B = "discord-fixture-token-b";
const BOT_A = { id: "222222222222222222", username: "scout_discord", globalName: "Scout" };
const BOT_B = { id: "333333333333333333", username: "mira_discord" };
const IDENTITY_A: ChannelIdentity = { platform: "discord", id: BOT_A.id, username: BOT_A.username, displayName: BOT_A.globalName };

let fake: FakeDiscord;
let dir: string;
let runtime: ChannelRuntime | undefined;

beforeEach(async () => {
  fake = await startFakeDiscord({
    [TOKEN_A]: BOT_A,
    [TOKEN_B]: BOT_B,
  }, { heartbeatIntervalMs: 250 });
  dir = mkdtempSync(join(tmpdir(), "omb-discord-"));
});

afterEach(async () => {
  await runtime?.stop();
  runtime = undefined;
  await fake.close();
  rmSync(dir, { recursive: true, force: true });
});

const adapter = (restBase = fake.restBase, timing = { requestTimeoutMs: 1_000, reconnectMinMs: 30, reconnectMaxMs: 100 }) =>
  createDiscordAdapter({ apiBase: restBase, timing });

describe("Discord REST adapter and parser", () => {
  it("identifies a bot token and refuses malformed or unknown tokens without echoing them", async () => {
    expect(await adapter().identify(TOKEN_A)).toEqual({
      ok: true,
      value: { platform: "discord", id: BOT_A.id, username: BOT_A.username, displayName: "Scout" },
    });
    const malformed = "short";
    const badShape = await adapter().identify(malformed);
    expect(badShape).toMatchObject({ ok: false, error: { retryable: false } });
    expect(badShape.ok ? "" : badShape.error.message).toContain("doesn't look like a Discord bot token");

    const unknown = "discord-fixture-token-unknown";
    const refused = await adapter().identify(unknown);
    expect(refused).toMatchObject({ ok: false, error: { retryable: false, code: 401 } });
    expect(refused.ok ? "" : refused.error.message).toContain("didn't accept this bot token");
    expect(JSON.stringify(refused)).not.toContain(unknown);
  });

  it("only accepts a loopback API override", () => {
    expect(discordApiBase({ OMB_DISCORD_API_BASE: "http://127.0.0.1:4321" })).toBe("http://127.0.0.1:4321/api/v10");
    expect(discordApiBase({ OMB_DISCORD_API_BASE: "http://127.0.0.1:4321/api/v10" })).toBe("http://127.0.0.1:4321/api/v10");
    expect(discordApiBase({ OMB_DISCORD_API_BASE: "https://evil.example" })).toBe(DISCORD_API_BASE);
    expect(discordApiBase({})).toBe(DISCORD_API_BASE);
  });

  it("parses mentions, replies, DMs and excludes bot, webhook and system messages", () => {
    const base = {
      id: "9001",
      channel_id: "chan-1",
      guild_id: "guild-1",
      author: { id: "user-1", username: "ada", global_name: "Ada" },
      content: "hello",
      timestamp: "2026-12-18T00:00:00.000Z",
    };
    expect(parseDiscordMessage(base, IDENTITY_A)).toMatchObject({
      platform: "discord",
      eventId: "9001",
      messageId: "9001",
      text: "hello",
      mentionsBot: false,
      conversation: { platform: "discord", id: "chan-1", kind: "channel", guildId: "guild-1" },
      sender: { id: "user-1", name: "Ada", username: "ada" },
      timestamp: Date.parse("2026-12-18T00:00:00.000Z"),
    });
    expect(parseDiscordMessage({ ...base, content: `<@${BOT_A.id}> hello there` }, IDENTITY_A)).toMatchObject({
      text: "hello there",
      mentionsBot: true,
    });
    expect(parseDiscordMessage({ ...base, content: `<@!${BOT_A.id}>  followed` }, IDENTITY_A)).toMatchObject({
      text: "followed",
      mentionsBot: true,
    });
    expect(parseDiscordMessage({ ...base, content: "ping", mentions: [{ id: BOT_A.id }] }, IDENTITY_A)).toMatchObject({
      text: "ping",
      mentionsBot: true,
    });
    expect(parseDiscordMessage({
      ...base,
      content: "reply",
      message_reference: { message_id: "77" },
      referenced_message: { author: { id: BOT_A.id, bot: true } },
    }, IDENTITY_A)).toMatchObject({ text: "reply", mentionsBot: true, replyToMessageId: "77" });
    expect(parseDiscordMessage({
      ...base,
      guild_id: undefined,
      content: "direct",
    }, IDENTITY_A)).toMatchObject({
      text: "direct",
      conversation: { id: "chan-1", kind: "direct" },
    });
    expect(parseDiscordMessage({ ...base, content: `<@${BOT_A.id}>  ` }, IDENTITY_A)).toBeNull();
    expect(parseDiscordMessage({ ...base, author: { id: "other", bot: true } }, IDENTITY_A)).toBeNull();
    expect(parseDiscordMessage({ ...base, author: { id: BOT_A.id, bot: false } }, IDENTITY_A)).toBeNull();
    expect(parseDiscordMessage({ ...base, webhook_id: "wh-1" }, IDENTITY_A)).toBeNull();
    expect(parseDiscordMessage({ ...base, type: 7 }, IDENTITY_A)).toBeNull();
    expect(parseDiscordMessage({ ...base, content: "  " }, IDENTITY_A)).toBeNull();
  });
});

describe("Discord Gateway and channel runtime", () => {
  it("identifies, heartbeats, gates mentions, resumes, deduplicates and sends through REST", async () => {
    const store = new ChannelStore(dir, { now: () => 10_000 });
    const deliveries: ChannelDelivery[] = [];
    const created: ChannelThreadCreateInput[] = [];
    const logs: string[] = [];
    let nextThread = 0;
    runtime = createChannelRuntime({
      store,
      adapters: { discord: adapter() },
      log: (line) => logs.push(line),
      hooks: {
        createThread: (input) => {
          created.push(input);
          nextThread += 1;
          return `thread-${nextThread}`;
        },
        deliver: async (delivery) => { deliveries.push(delivery); },
      },
    });
    expect(await runtime.connect("bot-a", "discord", TOKEN_A)).toMatchObject({ ok: true, view: { connected: true } });
    await expect.poll(() => runtime?.view("bot-a", "discord").connection, { timeout: 3_000, interval: 10 }).toBe("connected");
    expect(fake.identifies).toHaveLength(1);
    expect(fake.identifies[0]).toMatchObject({ token: TOKEN_A, intents: DISCORD_DEFAULT_INTENTS });
    await expect.poll(() => {
      const cursor = store.get("bot-a", "discord")?.cursor as { sequence?: number; sessionId?: string } | undefined;
      return cursor?.sessionId;
    }, { timeout: 3_000, interval: 10 }).toBe("fake-session-1");
    await expect.poll(() => {
      const cursor = store.get("bot-a", "discord")?.cursor as { sequence?: number } | undefined;
      return cursor?.sequence;
    }, { timeout: 3_000, interval: 10 }).toBe(1);

    runtime.configure("bot-a", "discord", {
      allowlist: { chats: ["chan-1"], users: ["dm-user"], guilds: ["guild-1"] },
      requireMention: true,
    });
    const cursorSequence = () => {
      const cursor = store.get("bot-a", "discord")?.cursor as { sequence?: number } | undefined;
      return cursor?.sequence ?? 0;
    };
    const waitProcessed = async (sequence: number) => {
      await expect.poll(cursorSequence, { timeout: 3_000, interval: 10 }).toBeGreaterThanOrEqual(sequence);
    };

    const unlisted = fake.pushMessage(TOKEN_A, { channelId: "chan-2", guildId: "guild-1", author: { id: "u1" }, content: `<@${BOT_A.id}> nope` });
    await waitProcessed(unlisted.sequence);
    const wrongGuild = fake.pushMessage(TOKEN_A, { channelId: "chan-1", guildId: "guild-2", author: { id: "u1" }, content: `<@${BOT_A.id}> nope` });
    await waitProcessed(wrongGuild.sequence);
    const unmentioned = fake.pushMessage(TOKEN_A, { channelId: "chan-1", guildId: "guild-1", author: { id: "u1" }, content: "ordinary chatter" });
    await waitProcessed(unmentioned.sequence);
    expect(deliveries).toEqual([]);

    const mentioned = fake.pushMessage(TOKEN_A, {
      channelId: "chan-1",
      guildId: "guild-1",
      author: { id: "u1", username: "ada" },
      content: `<@${BOT_A.id}> hello discord`,
    });
    await expect.poll(() => deliveries.length, { timeout: 3_000, interval: 10 }).toBe(1);
    expect(deliveries[0]).toMatchObject({
      botId: "bot-a",
      platform: "discord",
      threadId: "thread-1",
      text: "hello discord",
      conversation: { id: "chan-1", guildId: "guild-1" },
      sendId: expect.stringMatching(/^channel_[0-9a-f]{48}$/u),
    });
    expect(created[0]?.suggestedTitle).toBe("Discord · chan-1");
    await waitProcessed(mentioned.sequence);

    const dm = fake.pushMessage(TOKEN_A, { channelId: "dm-1", author: { id: "dm-user" }, content: "direct hello" });
    await expect.poll(() => deliveries.length, { timeout: 3_000, interval: 10 }).toBe(2);
    expect(deliveries[1]).toMatchObject({
      threadId: "thread-2",
      text: "direct hello",
      conversation: { kind: "direct", id: "dm-1" },
    });
    await waitProcessed(dm.sequence);
    expect(deliveries[1]?.message.mentionsBot).toBe(false);

    const duplicate = fake.pushRawDispatch(TOKEN_A, "MESSAGE_CREATE", mentioned.payload);
    await waitProcessed(duplicate);
    expect(deliveries).toHaveLength(2);
    expect(created).toHaveLength(2);

    const botAuthor = fake.pushMessage(TOKEN_A, { channelId: "chan-1", guildId: "guild-1", author: { id: "other-bot", bot: true }, content: `<@${BOT_A.id}> loop` });
    await waitProcessed(botAuthor.sequence);
    expect(deliveries).toHaveLength(2);

    await expect.poll(() => fake.heartbeats.length, { timeout: 3_000, interval: 10 }).toBeGreaterThan(0);
    fake.requestHeartbeat(TOKEN_A);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(runtime.view("bot-a", "discord").connection).toBe("connected");

    const beforeResume = cursorSequence();
    fake.dropConnection(TOKEN_A);
    await expect.poll(() => fake.resumes.length, { timeout: 5_000, interval: 10 }).toBe(1);
    expect(fake.resumes[0]).toMatchObject({ token: TOKEN_A, session_id: "fake-session-1", seq: beforeResume });
    await expect.poll(() => runtime?.view("bot-a", "discord").connection, { timeout: 3_000, interval: 10 }).toBe("connected");

    const afterResume = fake.pushMessage(TOKEN_A, { channelId: "chan-1", guildId: "guild-1", author: { id: "u1" }, content: `<@${BOT_A.id}> after resume` });
    await expect.poll(() => deliveries.length, { timeout: 3_000, interval: 10 }).toBe(3);
    expect(deliveries[2]).toMatchObject({ threadId: "thread-1", text: "after resume" });
    await waitProcessed(afterResume.sequence);

    const outbound = await runtime.send("bot-a", "discord", "chan-1", "hello outbound", { replyToMessageId: "12345" });
    expect(outbound).toMatchObject({ ok: true, parts: 1 });
    expect(fake.sent.at(-1)).toMatchObject({
      token: TOKEN_A,
      channelId: "chan-1",
      body: {
        content: "hello outbound",
        allowed_mentions: { parse: [], replied_user: false },
        message_reference: { message_id: "12345", fail_if_not_exists: false },
      },
    });
    const threadReply = await runtime.reply("bot-a", "thread-1", "thread reply");
    expect(threadReply).toMatchObject({ ok: true });
    expect(fake.sent.at(-1)).toMatchObject({ channelId: "chan-1", body: { content: "thread reply" } });

    const long = await runtime.send("bot-a", "discord", "chan-1", "a".repeat(DISCORD_MAX_MESSAGE_LENGTH * 2 + 1));
    expect(long).toMatchObject({ ok: true, parts: 3 });
    expect(fake.sent.slice(-3).every((entry) => String(entry.body.content).length <= DISCORD_MAX_MESSAGE_LENGTH)).toBe(true);

    fake.failNextRest(429, { message: "You are being rate limited.", retry_after: 0.25 });
    const limited = await adapter().send({ token: TOKEN_A, conversationId: "chan-1", text: "rate limited" });
    expect(limited).toMatchObject({ ok: false, error: { retryable: true, code: 429, retryAfterMs: 250 } });
    expect(JSON.stringify(limited)).not.toContain(TOKEN_A);
    const beforeOversized = fake.sent.length;
    const oversized = await adapter().send({ token: TOKEN_A, conversationId: "chan-1", text: "x".repeat(DISCORD_MAX_MESSAGE_LENGTH + 1) });
    expect(oversized).toMatchObject({ ok: false, error: { retryable: false } });
    expect(fake.sent).toHaveLength(beforeOversized);

    expect(JSON.stringify({ logs, view: runtime.view("bot-a", "discord") })).not.toContain(TOKEN_A);
    await runtime.stop();
    runtime = undefined;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(fake.identifies).toHaveLength(1);
    expect(fake.closes.length).toBeGreaterThan(0);
  });

  it("reports disallowed intents as a fatal Gateway error without retrying", async () => {
    const strict = await startFakeDiscord({ [TOKEN_A]: BOT_A }, { rejectIntents: true });
    try {
      const store = new ChannelStore(dir);
      runtime = createChannelRuntime({
        store,
        adapters: { discord: adapter(strict.restBase, { requestTimeoutMs: 1_000, reconnectMinMs: 5, reconnectMaxMs: 20 }) },
        hooks: { createThread: () => "thread-1", deliver: async () => {} },
      });
      expect(await runtime.connect("bot-a", "discord", TOKEN_A)).toMatchObject({ ok: true });
      await expect.poll(() => runtime?.view("bot-a", "discord").connection, { timeout: 3_000, interval: 10 }).toBe("error");
      expect(store.view("bot-a", "discord").lastError?.message).toContain("Message Content Intent");
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(strict.identifies).toHaveLength(1);
    } finally {
      await runtime?.stop();
      runtime = undefined;
      await strict.close();
    }
  });
});
