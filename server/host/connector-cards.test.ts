import { describe, expect, it } from "vitest";

import type { Message } from "../store.ts";
import { createConnectorCards, type ConnectorCardsDeps } from "./connector-cards.ts";

type Account = { id: string; alias?: string; status: string };

async function askedForGmail(accounts: Account[]) {
  const messages: Message[] = [];
  const { request } = createConnectorCards({
    cfg: () => ({}),
    store: { messagesFor: () => messages, appendMessage: (_thread: string, message: object) => { messages.push({ id: `m${messages.length}`, at: 1, ...message } as Message); return messages.at(-1)!; } },
    composio: {
      configured: () => true, prepareConnectionAuthConfigs: async () => undefined, toolkitCard: async (_cfg: unknown, slug: string) => ({ slug, label: "Gmail", blurb: "", domain: null, logo: null }),
      connectionStatus: async () => ({ gmail: { connected: accounts.some((one) => one.status === "ACTIVE"), pending: false, status: "ACTIVE", accounts } }),
    },
    connectorThread: () => ({ bot: { id: "scout", name: "Scout", color: "red" } }), refusal: () => null, decide: () => {}, language: () => undefined, maybeResume: () => {}, worked: (id: string) => id !== "ca_abandoned",
  } as unknown as ConnectorCardsDeps);
  const answer = await request({ threadId: "t1", generation: "g1" }, { botId: "scout", threadId: "t1", resumeKey: "request-1", items: [{ slug: "gmail" }] }, () => {});
  return { note: (answer.body as { connectedNote?: string }).connectedNote, card: messages[0]?.connector };
}

describe("a bot that asks to connect an app that is connected", () => {
  it("is told which of its accounts is signed out, and how to ask for that one", async () => {
    const { note, card } = await askedForGmail([{ id: "ca_1", alias: "Private", status: "ACTIVE" }, { id: "ca_2", alias: "Work", status: "EXPIRED" }]);
    expect(card).toMatchObject({ status: "connected" });
    expect(note).toContain('Its account "Work" is signed out. If you need that one, call COMPOSIO_MANAGE_CONNECTIONS again with toolkits: [{"name": "gmail", "alias": "Work"}].');
  });

  it("is told where the person reconnects an account without a name", async () => {
    for (const alias of [undefined, "omb-retry-7c1f0d52-0b1e-4c56-9a53-0e8f6a1f1c11"]) {
      const { note } = await askedForGmail([{ id: "ca_1", alias: "Private", status: "ACTIVE" }, { id: "ca_2", status: "REVOKED", ...(alias ? { alias } : {}) }]);
      expect(note).toContain("Another of its accounts is signed out. If you need that one, ask the person to open Apps and choose Reconnect on it.");
    }
  });

  it("hears nothing of it when every account works, or one is a sign-in that nobody finished", async () => {
    const { note } = await askedForGmail([{ id: "ca_1", alias: "Private", status: "ACTIVE" }, { id: "ca_2", alias: "Work", status: "INITIATED" }, { id: "ca_abandoned", alias: "Shop", status: "EXPIRED" }]);
    expect(note).toContain("is already connected");
    expect(note).not.toContain("signed out");
  });
});
