// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { ChatChannelsSection, type ChatChannelView } from "./ChatChannelsSection";

const fixture = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/api", () => ({
  api: fixture.api,
  ApiError: class ApiError extends Error {
    readonly status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  },
}));

let discord: ChatChannelView;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  setLocale("en");
  discord = { platform: "discord", connected: false, allowlist: { chats: [] }, requireMention: true, conversations: 0, connection: "stopped" };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

describe("ChatChannelsSection", () => {
  it("loads Discord, connects with a write-only token, saves policy and disconnects", async () => {
    fixture.api.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
      if (!init) return { channels: [discord] };
      if (path.endsWith("/discord") && init.method === "PUT") {
        discord = { ...discord, connected: true, connection: "connected", identity: { platform: "discord", id: "900000000000000001", username: "ScoutBot" } };
        return { channel: discord };
      }
      if (path.endsWith("/discord") && init.method === "PATCH") {
        discord = { ...discord, ...JSON.parse(init.body ?? "{}") };
        return { channel: discord };
      }
      if (path.endsWith("/discord") && init.method === "DELETE") {
        discord = { ...discord, connected: false, connection: "stopped", identity: undefined };
        return { channel: discord };
      }
      throw new Error(`unexpected ${init.method} ${path}`);
    });
    flushSync(() => root.render(createElement(ChatChannelsSection, { bot: { id: "bot-1" } })));
    await vi.waitFor(() => expect(host.querySelector('[data-channel="discord"]')).not.toBeNull());
    expect(host.querySelectorAll("[data-channel]")).toHaveLength(1);

    const token = host.querySelector<HTMLInputElement>('[data-channel="discord"] input[type="password"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(token, "discord-fixture-token");
    flushSync(() => token.dispatchEvent(new Event("input", { bubbles: true })));
    const connect = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-channel="discord"] button')).find((button) => button.textContent === "Connect")!;
    flushSync(() => connect.click());
    await vi.waitFor(() => expect(host.querySelector('[data-channel="discord"] [data-channel-state="connected"]')).not.toBeNull());
    expect(fixture.api).toHaveBeenCalledWith("/api/bots/bot-1/channels/discord", {
      method: "PUT",
      body: JSON.stringify({ token: "discord-fixture-token" }),
    });
    expect(host.querySelector<HTMLInputElement>('[data-channel="discord"] input[type="password"]')!.value).toBe("");

    const chats = host.querySelector<HTMLInputElement>('[data-channel="discord"] input[placeholder="123456789012345678, 987654321098765432"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(chats, "chan-1, chan-2");
    flushSync(() => chats.dispatchEvent(new Event("input", { bubbles: true })));
    const save = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-channel="discord"] button')).find((button) => button.textContent === "Save")!;
    flushSync(() => save.click());
    await vi.waitFor(() => expect(fixture.api).toHaveBeenCalledWith("/api/bots/bot-1/channels/discord", expect.objectContaining({ method: "PATCH" })));
    const patch = fixture.api.mock.calls.find(([, init]) => init?.method === "PATCH")![1] as { body: string };
    expect(JSON.parse(patch.body)).toMatchObject({ allowlist: { chats: ["chan-1", "chan-2"] }, requireMention: true });
    await vi.waitFor(() => expect(host.textContent).toContain("Saved."));

    const disconnect = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-channel="discord"] button')).find((button) => button.textContent === "Disconnect")!;
    flushSync(() => disconnect.click());
    await vi.waitFor(() => expect(host.textContent).toContain("Disconnect this bot from Discord?"));
    const confirm = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-channel="discord"] button')).find((button) => button.textContent === "Disconnect")!;
    flushSync(() => confirm.click());
    await vi.waitFor(() => expect(fixture.api).toHaveBeenCalledWith("/api/bots/bot-1/channels/discord", { method: "DELETE" }));
    await vi.waitFor(() => expect(host.querySelector('[data-channel="discord"] input[type="password"]')).not.toBeNull());
  });

  it("keeps a saved policy when a status read that started earlier answers last", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      discord = { ...discord, connected: true, connection: "connected", identity: { platform: "discord", id: "900000000000000001", username: "ScoutBot" } };
      let reads = 0;
      let answerPoll!: (value: unknown) => void;
      fixture.api.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
        if (!init) {
          reads += 1;
          if (reads === 1) return { channels: [discord] };
          return new Promise((resolve) => { answerPoll = resolve; });
        }
        if (path.endsWith("/discord") && init.method === "PATCH") {
          discord = { ...discord, ...JSON.parse(init.body ?? "{}") };
          return { channel: discord };
        }
        throw new Error(`unexpected ${init.method} ${path}`);
      });
      flushSync(() => root.render(createElement(ChatChannelsSection, { bot: { id: "bot-1" } })));
      await vi.waitFor(() => expect(host.querySelector('[data-channel="discord"]')).not.toBeNull());
      await new Promise((resolve) => setTimeout(resolve, 0));
      vi.advanceTimersByTime(5_000);
      await vi.waitFor(() => expect(reads).toBe(2));

      const chats = host.querySelector<HTMLInputElement>('[data-channel="discord"] input[placeholder="123456789012345678, 987654321098765432"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(chats, "chan-1, chan-2");
      flushSync(() => chats.dispatchEvent(new Event("input", { bubbles: true })));
      const save = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-channel="discord"] button')).find((button) => button.textContent === "Save")!;
      flushSync(() => save.click());
      await vi.waitFor(() => expect(host.textContent).toContain("Saved."));

      answerPoll({ channels: [{ ...discord, allowlist: { chats: [] } }] });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(host.querySelector<HTMLInputElement>('[data-channel="discord"] input[placeholder="123456789012345678, 987654321098765432"]')!.value).toBe("chan-1, chan-2");
    } finally {
      vi.useRealTimers();
    }
  });
});
