import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { StoreChange } from "../store.ts";
import { createChatChannelsHost } from "./chat-channels-host.ts";

const temps: string[] = [];

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-chat-channels-host-"));
  temps.push(dir);
  return dir;
}

describe("createChatChannelsHost", () => {
  it("wires channel accounts, clears channel state when a bot is deleted, and stops cleanly", async () => {
    const listeners = new Set<(change: StoreChange) => void>();
    const send = vi.fn(async () => ({}));
    const host = createChatChannelsHost({
      dataDir: tempDir(),
      store: {
        taskByThread: () => undefined,
        createTask: () => ({ threadId: "thread-1" } as never),
        botByThread: () => null,
        onChange: (listener) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      },
      send,
    });

    try {
      expect(host.runtime.accounts("bot-1")).toMatchObject([
        { platform: "discord", connected: false, requireMention: true, allowlist: { chats: [] } },
      ]);

      const configured = host.runtime.configure("bot-1", "discord", {
        allowlist: { chats: ["chan-1"] },
        requireMention: false,
      });
      expect(configured).toMatchObject({ allowlist: { chats: ["chan-1"] }, requireMention: false });

      for (const listener of listeners) listener({ type: "bot.deleted", botId: "bot-1" } as StoreChange);
      await vi.waitFor(() => {
        expect(host.runtime.accounts("bot-1")[0]).toMatchObject({
          allowlist: { chats: [] },
          requireMention: true,
        });
      });
    } finally {
      await host.stop();
    }
  });
});
