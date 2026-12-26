import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type {
  ChannelAdapter,
  ChannelIdentity,
  ChannelInboundMessage,
  ChannelListenInput,
  ChannelListener,
  ChannelSendInput,
} from "./adapter.ts";
import { isConversationAllowed, passesMentionGate } from "./policy.ts";
import { createChannelRuntime, type ChannelDelivery, type ChannelThreadCreateInput } from "./runtime.ts";
import { ChannelStore } from "./store.ts";
import { channelSendId, dedupKeys, splitMessage } from "./util.ts";

const DISCORD_TOKEN = "discord-fixture-token";
const dirs: string[] = [];

function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-runtime-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class TestAdapter implements ChannelAdapter {
  readonly platform = "discord" as const;
  readonly maxMessageLength: number;
  readonly sends: ChannelSendInput[] = [];
  readonly listeners: Array<ChannelListenInput & { stopped: boolean }> = [];
  identifyImpl: (token: string) => ChannelIdentity | null = (token) => token === DISCORD_TOKEN
    ? { platform: "discord", id: "900000000000000001", username: "ScoutBot" }
    : null;

  constructor(maxMessageLength = 20) {
    this.maxMessageLength = maxMessageLength;
  }

  async identify(token: string) {
    const identity = this.identifyImpl(token);
    return identity
      ? { ok: true as const, value: identity }
      : { ok: false as const, error: { message: "invalid token", retryable: false } };
  }

  async send(input: ChannelSendInput) {
    this.sends.push(input);
    return { ok: true as const, value: { messageId: `sent_${this.sends.length}` } };
  }

  listen(input: ChannelListenInput): ChannelListener {
    const record = { ...input, stopped: false };
    this.listeners.push(record);
    let resolve!: () => void;
    const done = new Promise<void>((ok) => { resolve = ok; });
    return {
      done,
      stop: () => {
        if (record.stopped) return;
        record.stopped = true;
        resolve();
      },
    };
  }

  async emit(message: ChannelInboundMessage, cursor?: unknown): Promise<void> {
    const listener = this.listeners.at(-1);
    if (!listener) throw new Error("adapter is not listening");
    await listener.onMessage(message);
    if (cursor !== undefined) listener.onCursor(cursor);
  }
}

const message = (id: string, text: string, extra: Partial<ChannelInboundMessage> = {}): ChannelInboundMessage => ({
  platform: "discord",
  eventId: `u_${id}`,
  messageId: id,
  conversation: { platform: "discord", id: "chan-1", kind: "channel", guildId: "guild-1", title: "Review" },
  sender: { id: "55", name: "Ada", username: "ada" },
  text,
  mentionsBot: true,
  ...extra,
});

describe("shared channel policy", () => {
  it("allows direct messages by sender or channel and requires allowlisted guild channels", () => {
    const allowlist = { chats: ["dm-1", "chan-1"], users: ["user-1"], guilds: ["guild-1"] };
    expect(isConversationAllowed(allowlist, { conversation: { platform: "discord", id: "dm-other", kind: "direct" }, sender: { id: "user-1" } })).toBe(true);
    expect(isConversationAllowed(allowlist, { conversation: { platform: "discord", id: "dm-1", kind: "direct" }, sender: { id: "stranger" } })).toBe(true);
    expect(isConversationAllowed(allowlist, { conversation: { platform: "discord", id: "dm-other", kind: "direct" }, sender: { id: "stranger" } })).toBe(false);
    expect(isConversationAllowed(allowlist, { conversation: { platform: "discord", id: "chan-1", kind: "channel", guildId: "guild-1" }, sender: { id: "stranger" } })).toBe(true);
    expect(isConversationAllowed(allowlist, { conversation: { platform: "discord", id: "chan-1", kind: "channel", guildId: "guild-2" }, sender: { id: "stranger" } })).toBe(false);
  });

  it("gates channel mentions while direct messages and explicitly open channels pass", () => {
    const policy = { allowlist: { chats: ["chan-1"] }, requireMention: true };
    expect(passesMentionGate(policy, { conversation: { platform: "discord", id: "chan-1", kind: "channel" }, sender: { id: "55" }, mentionsBot: false })).toBe(false);
    expect(passesMentionGate(policy, { conversation: { platform: "discord", id: "chan-1", kind: "channel" }, sender: { id: "55" }, mentionsBot: true })).toBe(true);
    expect(passesMentionGate({ ...policy, requireMention: false }, { conversation: { platform: "discord", id: "chan-1", kind: "channel" }, sender: { id: "55" }, mentionsBot: false })).toBe(true);
    expect(passesMentionGate({ allowlist: { chats: ["dm"] }, requireMention: true }, { conversation: { platform: "discord", id: "dm", kind: "direct" }, sender: { id: "55" }, mentionsBot: false })).toBe(true);
    expect(passesMentionGate({ allowlist: { chats: [] }, requireMention: true }, { conversation: { platform: "discord", id: "dm", kind: "direct" }, sender: { id: "55" }, mentionsBot: false })).toBe(false);
  });

  it("builds stable valid send ids and dedup keys for event and message ids", () => {
    const id = channelSendId("discord", "bot-a", "chan-1", "77");
    expect(id).toBe(channelSendId("discord", "bot-a", "chan-1", "77"));
    expect(id).toMatch(/^[A-Za-z0-9_-]{16,80}$/u);
    expect(channelSendId("discord", "bot-b", "chan-1", "77")).not.toBe(id);
    expect(dedupKeys({ eventId: "u1", messageId: "m1", conversation: { id: "c1" } })).toEqual(["event:u1", "message:c1:m1"]);
    expect(dedupKeys({ eventId: "m1", messageId: "m1", conversation: { id: "c1" } })).toEqual(["message:c1:m1"]);
  });

  it("splits messages without exceeding the limit or cutting a surrogate pair", () => {
    expect(splitMessage("aaaa bbbb\n\ncccc dddd", 12)).toEqual(["aaaa bbbb", "cccc dddd"]);
    expect(splitMessage("   ", 10)).toEqual([]);
    const emoji = `${"a".repeat(9)}🧀🧀`;
    const parts = splitMessage(emoji, 10);
    expect(parts.every((part) => part.length <= 10)).toBe(true);
    expect(parts).toEqual(["aaaaaaaaa", "🧀🧀"]);
    expect(parts.join("")).toBe(emoji);
  });
});

describe("ChannelRuntime", () => {
  it("does not store credentials when bot identity verification fails", async () => {
    const store = new ChannelStore(freshDir());
    const adapter = new TestAdapter();
    const runtime = createChannelRuntime({
      store,
      adapters: { discord: adapter },
      hooks: { createThread: () => "thread-1", deliver: async () => {} },
    });
    const result = await runtime.connect("bot-a", "discord", "wrong-token");
    expect(result).toMatchObject({ ok: false, error: { retryable: false }, view: { connected: false } });
    expect(store.token("bot-a", "discord")).toBe("");
    expect(adapter.listeners).toHaveLength(0);
  });

  it("routes allowlisted mentioned messages to one thread, deduplicates ids and exposes deterministic sends", async () => {
    const store = new ChannelStore(freshDir(), { now: () => 1000 });
    const adapter = new TestAdapter(20);
    const created: ChannelThreadCreateInput[] = [];
    const deliveries: ChannelDelivery[] = [];
    let nextThread = 0;
    let firstThreadAlive = true;
    const runtime = createChannelRuntime({
      store,
      adapters: { discord: adapter },
      hooks: {
        threadExists: (_botId, threadId) => threadId !== "thread-1" || firstThreadAlive,
        createThread: (input) => {
          created.push(input);
          nextThread += 1;
          return `thread-${nextThread}`;
        },
        deliver: async (delivery) => { deliveries.push(delivery); },
      },
    });

    expect(await runtime.connect("bot-a", "discord", DISCORD_TOKEN)).toMatchObject({ ok: true, view: { connected: true, connection: "connecting" } });
    runtime.configure("bot-a", "discord", { allowlist: { chats: ["chan-1"], guilds: ["guild-1"] }, requireMention: true });

    await adapter.emit(message("1", "no mention", { mentionsBot: false }));
    expect(deliveries).toEqual([]);
    expect(store.hasSeen("bot-a", "discord", ["event:u_1", "message:chan-1:1"])).toBe(true);

    await adapter.emit(message("2", "  hello  "), { sequence: 3 });
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({ threadId: "thread-1", text: "hello", sendId: expect.stringMatching(/^channel_[0-9a-f]{48}$/u) });
    expect(deliveries[0]!.sendId).toMatch(/^[A-Za-z0-9_-]{16,80}$/u);
    expect(created[0]?.suggestedTitle).toBe("Discord · Review");
    expect(store.get("bot-a", "discord")?.cursor).toEqual({ sequence: 3 });

    await adapter.emit(message("2", "  hello  "));
    await adapter.emit(message("3", "new message same update", { eventId: "u_2" }));
    expect(deliveries).toHaveLength(1);

    await adapter.emit(message("4", "second"));
    expect(deliveries).toHaveLength(2);
    expect(deliveries[1]?.threadId).toBe("thread-1");
    expect(created).toHaveLength(1);

    firstThreadAlive = false;
    await adapter.emit(message("5", "replacement"));
    expect(deliveries[2]?.threadId).toBe("thread-2");
    expect(created).toHaveLength(2);

    const sent = await runtime.reply("bot-a", "thread-2", `reply ${"x".repeat(30)}`, { replyToMessageId: "77" });
    expect(sent).toMatchObject({ ok: true, parts: 2 });
    expect(adapter.sends).toHaveLength(2);
    expect(adapter.sends[0]).toMatchObject({ conversationId: "chan-1", replyToMessageId: "77" });
    expect(adapter.sends.every((input) => input.text.length <= 20)).toBe(true);
    expect(adapter.sends[1]?.replyToMessageId).toBeUndefined();
    expect(store.get("bot-a", "discord")?.conversations["chan-1"]?.lastSentMessageId).toBe("sent_2");
    expect(await runtime.send("bot-b", "discord", "chan-1", "hello")).toMatchObject({ ok: false, parts: 0 });

    await runtime.disconnect("bot-a", "discord");
    expect(store.token("bot-a", "discord")).toBe("");
  });

  it("pauses, resumes from the stored cursor, and stops delivering after disconnect", async () => {
    const store = new ChannelStore(freshDir());
    const adapter = new TestAdapter();
    const deliveries: ChannelDelivery[] = [];
    const runtime = createChannelRuntime({
      store,
      adapters: { discord: adapter },
      hooks: { createThread: () => "thread-1", deliver: async (delivery) => { deliveries.push(delivery); } },
    });
    await runtime.connect("bot-a", "discord", DISCORD_TOKEN);
    runtime.configure("bot-a", "discord", { allowlist: { chats: ["chan-1"] }, requireMention: false });
    adapter.listeners[0]!.onCursor({ sequence: 9 });
    await runtime.pause();
    expect(runtime.view("bot-a", "discord").connection).toBe("stopped");
    expect(adapter.listeners[0]!.stopped).toBe(true);
    runtime.resume();
    expect(adapter.listeners).toHaveLength(2);
    expect(adapter.listeners[1]?.cursor).toEqual({ sequence: 9 });
    await adapter.emit(message("10", "while resumed"));
    expect(deliveries).toHaveLength(1);
    await runtime.disconnect("bot-a", "discord");
    expect(adapter.listeners[1]!.stopped).toBe(true);
    await runtime.stop();
  });

  it("waits for a connection that is already stopping when a backup pauses the runtime", async () => {
    const store = new ChannelStore(freshDir());
    let release!: () => void;
    const done = new Promise<void>((ok) => { release = ok; });
    const adapter: ChannelAdapter = {
      platform: "discord",
      maxMessageLength: 20,
      identify: async () => ({ ok: true as const, value: { platform: "discord" as const, id: "900000000000000001", username: "ScoutBot" } }),
      send: async () => ({ ok: true as const, value: { messageId: "sent_1" } }),
      listen: () => ({ done, stop: () => {} }),
    };
    const runtime = createChannelRuntime({
      store,
      adapters: { discord: adapter },
      hooks: { createThread: () => "thread-1", deliver: async () => {} },
    });
    await runtime.connect("bot-a", "discord", DISCORD_TOKEN);
    const disconnecting = runtime.disconnect("bot-a", "discord");
    let paused = false;
    const pausing = runtime.pause().then(() => { paused = true; });
    await new Promise((ok) => setTimeout(ok, 0));
    expect(paused).toBe(false);
    release();
    await Promise.all([disconnecting, pausing]);
    expect(paused).toBe(true);
  });

  it("forgets a deleted bot's connections and stored credentials", async () => {
    const store = new ChannelStore(freshDir());
    const adapter = new TestAdapter();
    const runtime = createChannelRuntime({
      store,
      adapters: { discord: adapter },
      hooks: { createThread: () => "thread-1", deliver: async () => {} },
    });
    await runtime.connect("bot-a", "discord", DISCORD_TOKEN);
    expect(adapter.listeners).toHaveLength(1);
    await runtime.forgetBot("bot-a");
    expect(adapter.listeners[0]?.stopped).toBe(true);
    expect(store.get("bot-a", "discord")).toBeNull();
    expect(runtime.view("bot-a", "discord")).toMatchObject({ connected: false, connection: "stopped" });
  });

  it("keeps the newest account when two connects overlap", async () => {
    const store = new ChannelStore(freshDir());
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((ok) => { releaseFirst = ok; });
    const listening: string[] = [];
    const adapter: ChannelAdapter = {
      platform: "discord",
      maxMessageLength: 20,
      identify: async (token) => {
        if (token === "token-a") await firstGate;
        return { ok: true as const, value: { platform: "discord" as const, id: `id-${token}`, username: "ScoutBot" } };
      },
      send: async () => ({ ok: true as const, value: { messageId: "sent_1" } }),
      listen: (input) => {
        listening.push(input.token);
        return { done: new Promise<void>(() => {}), stop: () => {} };
      },
    };
    const runtime = createChannelRuntime({
      store,
      adapters: { discord: adapter },
      hooks: { createThread: () => "thread-1", deliver: async () => {} },
    });
    const first = runtime.connect("bot-a", "discord", "token-a");
    await new Promise((ok) => setTimeout(ok, 0));
    expect(await runtime.connect("bot-a", "discord", "token-b")).toMatchObject({ ok: true });
    releaseFirst();
    expect(await first).toMatchObject({ ok: false, error: { retryable: false, message: "Another connection attempt replaced this one." } });
    expect(store.token("bot-a", "discord")).toBe("token-b");
    expect(listening).toEqual(["token-b"]);
  });

  it("keeps a replacement account when a disconnect drains an old listener", async () => {
    const store = new ChannelStore(freshDir());
    let release!: () => void;
    const drained = new Promise<void>((ok) => { release = ok; });
    const adapter: ChannelAdapter = {
      platform: "discord",
      maxMessageLength: 20,
      identify: async (token) => ({ ok: true as const, value: { platform: "discord" as const, id: `id-${token}`, username: "ScoutBot" } }),
      send: async () => ({ ok: true as const, value: { messageId: "sent_1" } }),
      listen: (input) => ({ done: input.token === "token-a" ? drained : new Promise<void>(() => {}), stop: () => {} }),
    };
    const runtime = createChannelRuntime({
      store,
      adapters: { discord: adapter },
      hooks: { createThread: () => "thread-1", deliver: async () => {} },
    });
    await runtime.connect("bot-a", "discord", "token-a");
    const disconnecting = runtime.disconnect("bot-a", "discord");
    await new Promise((ok) => setTimeout(ok, 0));
    expect(await runtime.connect("bot-a", "discord", "token-b")).toMatchObject({ ok: true });
    release();
    await disconnecting;
    expect(store.token("bot-a", "discord")).toBe("token-b");
  });

  it("stops the rest of a reply when the account is disconnected mid-batch", async () => {
    const store = new ChannelStore(freshDir());
    const sends: ChannelSendInput[] = [];
    let runtime!: ReturnType<typeof createChannelRuntime>;
    const adapter: ChannelAdapter = {
      platform: "discord",
      maxMessageLength: 10,
      identify: async () => ({ ok: true as const, value: { platform: "discord" as const, id: "900000000000000001", username: "ScoutBot" } }),
      send: async (input) => {
        sends.push(input);
        if (sends.length === 1) await runtime.disconnect("bot-a", "discord");
        return { ok: true as const, value: { messageId: `sent_${sends.length}` } };
      },
      listen: () => {
        let settle!: () => void;
        const done = new Promise<void>((ok) => { settle = ok; });
        return { done, stop: () => settle() };
      },
    };
    runtime = createChannelRuntime({
      store,
      adapters: { discord: adapter },
      hooks: { createThread: () => "thread-1", deliver: async () => {} },
    });
    await runtime.connect("bot-a", "discord", DISCORD_TOKEN);
    const result = await runtime.send("bot-a", "discord", "chan-1", "aaaaa bbbbb ccccc");
    expect(result).toMatchObject({ ok: false, accepted: 1, messageIds: ["sent_1"], parts: 2 });
    expect(sends).toHaveLength(1);
  });
});
