import { mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CHANNELS_FILE, CHANNELS_KEY_FILE, ChannelStore } from "./store.ts";

const DISCORD_TOKEN = "discord-fixture-token";
const IDENTITY = { platform: "discord" as const, id: "222222222222222222", username: "scout_discord" };
const dirs: string[] = [];

function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-channels-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("ChannelStore", () => {
  it("seals each bot's token under a private key and keeps bots separate", () => {
    const dir = freshDir();
    const store = new ChannelStore(dir, { now: () => 1000 });
    const first = store.setCredentials("bot-a", "discord", { token: DISCORD_TOKEN, identity: IDENTITY });
    store.setCredentials("bot-b", "discord", { token: `${DISCORD_TOKEN}-other`, identity: { ...IDENTITY, id: "333333333333333333" } });
    expect(first).toMatchObject({ platform: "discord", connected: true, requireMention: true, allowlist: { chats: [] } });
    expect(JSON.stringify(first)).not.toContain(DISCORD_TOKEN);

    const raw = readFileSync(join(dir, CHANNELS_FILE), "utf8");
    expect(raw).not.toContain(DISCORD_TOKEN);
    expect(raw).not.toContain(`${DISCORD_TOKEN}-other`);
    expect(readFileSync(join(dir, CHANNELS_KEY_FILE), "utf8").trim()).toMatch(/^[0-9a-f]{64}$/u);
    if (process.platform !== "win32") {
      expect(statSync(join(dir, CHANNELS_FILE)).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, CHANNELS_KEY_FILE)).mode & 0o777).toBe(0o600);
    }

    const reopened = new ChannelStore(dir);
    expect(reopened.token("bot-a", "discord")).toBe(DISCORD_TOKEN);
    expect(reopened.token("bot-b", "discord")).toBe(`${DISCORD_TOKEN}-other`);
    expect(reopened.token("bot-c", "discord")).toBe("");
    expect(reopened.listConnected()).toEqual([
      { botId: "bot-a", platform: "discord" },
      { botId: "bot-b", platform: "discord" },
    ]);

    expect(reopened.remove("bot-a", "discord")).toBeUndefined();
    expect(reopened.token("bot-a", "discord")).toBe("");
    expect(reopened.token("bot-b", "discord")).toBe(`${DISCORD_TOKEN}-other`);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    unlinkSync(join(dir, CHANNELS_KEY_FILE));
    expect(new ChannelStore(dir).token("bot-b", "discord")).toBe("");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("preserves cursors and thread mappings across token rotation, and clears them for another identity", () => {
    const store = new ChannelStore(freshDir(), { now: () => 2000 });
    store.configure("bot-a", "discord", { allowlist: { chats: ["chan-1", "chan-2"], users: ["55"], guilds: ["guild-1"] }, requireMention: false });
    store.setCredentials("bot-a", "discord", { token: DISCORD_TOKEN, identity: IDENTITY });
    store.setCursor("bot-a", "discord", { sequence: 42 });
    store.remember("bot-a", "discord", ["event:41", "message:chan-1:7"], {
      key: "chan-1",
      patch: { conversationId: "chan-1", threadId: "thread-1", lastInboundAt: 1500 },
    });
    expect(store.hasSeen("bot-a", "discord", ["message:chan-1:7"])).toBe(true);
    expect(store.conversationForThread("bot-a", "thread-1")).toEqual({
      platform: "discord",
      key: "chan-1",
      conversation: { conversationId: "chan-1", threadId: "thread-1", lastInboundAt: 1500, updatedAt: 2000 },
    });

    store.setCredentials("bot-a", "discord", { token: `${DISCORD_TOKEN}_rotated`, identity: IDENTITY });
    expect(store.get("bot-a", "discord")).toMatchObject({ cursor: { sequence: 42 }, seen: ["event:41", "message:chan-1:7"] });
    expect(store.conversationForThread("bot-a", "thread-1")?.conversation.threadId).toBe("thread-1");
    expect(store.view("bot-a", "discord")).toMatchObject({ allowlist: { chats: ["chan-1", "chan-2"], users: ["55"], guilds: ["guild-1"] }, requireMention: false });

    store.setCredentials("bot-a", "discord", { token: DISCORD_TOKEN, identity: { ...IDENTITY, id: "444444444444444444", username: "other_discord" } });
    expect(store.get("bot-a", "discord")).toMatchObject({ seen: [], conversations: {} });
    expect(store.get("bot-a", "discord")?.cursor).toBeUndefined();
    expect(store.view("bot-a", "discord")).toMatchObject({ allowlist: { chats: ["chan-1", "chan-2"], users: ["55"], guilds: ["guild-1"] }, requireMention: false });
  });

  it("normalizes allowlists, redacts credentials from errors, and forgets a deleted bot", () => {
    const store = new ChannelStore(freshDir(), { now: () => 3000 });
    store.setCredentials("bot-a", "discord", { token: DISCORD_TOKEN, identity: IDENTITY });
    expect(store.configure("bot-a", "discord", {
      allowlist: { chats: [" 123 ", "123", "456"], users: [" 9 "], guilds: [" 77 "] },
    })).toMatchObject({
      allowlist: { chats: ["123", "456"], users: ["9"], guilds: ["77"] },
      requireMention: true,
    });
    expect(store.configure("bot-a", "discord", { allowlist: { users: ["10"] } })).toMatchObject({
      allowlist: { chats: ["123", "456"], users: ["10"], guilds: ["77"] },
    });
    expect(store.configure("bot-a", "discord", { requireMention: false })).toMatchObject({
      allowlist: { chats: ["123", "456"], users: ["10"], guilds: ["77"] },
      requireMention: false,
    });

    store.recordError("bot-a", "discord", `Authorization: Bot ${DISCORD_TOKEN} failed`, 2500);
    const view = store.view("bot-a", "discord");
    expect(view.lastError?.message).not.toContain(DISCORD_TOKEN);
    expect(store.scrub(`token=${DISCORD_TOKEN}`)).not.toContain(DISCORD_TOKEN);
    expect(store.secretValues()).toEqual([DISCORD_TOKEN]);

    store.forgetBot("bot-a");
    expect(store.listConnected()).toEqual([]);
    expect(store.view("bot-a", "discord")).toMatchObject({ connected: false, allowlist: { chats: [] } });
  });

  it("refuses to write over an unreadable store", () => {
    const dir = freshDir();
    writeFileSync(join(dir, CHANNELS_KEY_FILE), `${"a".repeat(64)}\n`);
    writeFileSync(join(dir, CHANNELS_FILE), "not a sealed document");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = new ChannelStore(dir);
    expect(store.get("bot-a", "discord")).toBeNull();
    expect(() => store.setCredentials("bot-a", "discord", { token: DISCORD_TOKEN, identity: IDENTITY })).toThrow(/nothing was written over it/u);
    expect(readFileSync(join(dir, CHANNELS_FILE), "utf8")).toBe("not a sealed document");
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
