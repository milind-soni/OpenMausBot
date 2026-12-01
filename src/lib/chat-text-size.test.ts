import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CHAT_TEXT_SIZE_IDS, applyChatTextSize, readChatTextSize } from "./chat-text-size";

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
  vi.stubGlobal("document", { documentElement: { dataset: {} } });
});

afterEach(() => vi.unstubAllGlobals());

it("restores each stored size and clears the override at Medium", () => {
  expect(readChatTextSize()).toBe("medium");
  for (const size of CHAT_TEXT_SIZE_IDS) {
    applyChatTextSize(size);
    document.documentElement.dataset.chatTextSize = "stale";
    applyChatTextSize(readChatTextSize());
    expect(document.documentElement.dataset.chatTextSize).toBe(size === "medium" ? undefined : size);
  }
  applyChatTextSize("large");
  applyChatTextSize("medium");
  expect(document.documentElement.dataset.chatTextSize).toBeUndefined();
});

it("falls back on an unknown stored value", () => {
  localStorage.setItem("omb-chat-text-size", "unknown");
  expect(readChatTextSize()).toBe("medium");
});

it("applies the size for the session when storage is blocked", () => {
  vi.stubGlobal("localStorage", {
    getItem: () => { throw new Error("blocked"); },
    setItem: () => { throw new Error("blocked"); },
  });
  expect(readChatTextSize()).toBe("medium");
  applyChatTextSize("large");
  expect(document.documentElement.dataset.chatTextSize).toBe("large");
  expect(readChatTextSize()).toBe("large");
  applyChatTextSize("medium");
  expect(readChatTextSize()).toBe("medium");
});

it("keeps the applied choice when an existing preference cannot be overwritten", () => {
  localStorage.setItem("omb-chat-text-size", "medium");
  vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("blocked"); });
  applyChatTextSize("small");
  expect(readChatTextSize()).toBe("small");
});
