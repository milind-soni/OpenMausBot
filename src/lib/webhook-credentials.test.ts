import { describe, expect, it } from "vitest";

import {
  loadWebhookCredentials,
  removeWebhookCredential,
  saveWebhookCredential,
} from "./webhook-credentials.js";

function memoryStore() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

const credential = {
  endpointUrl: "http://127.0.0.1:8800/hooks/wh_demo",
  secret: "whsec_demo",
  url: "http://127.0.0.1:8800/hooks/wh_demo/whsec_demo",
};

describe("webhook credential storage", () => {
  it("keeps a one-time private URL available after the panel remounts", async () => {
    const store = memoryStore();
    await saveWebhookCredential(store, "hook-1", credential);
    expect(await loadWebhookCredentials(store)).toEqual({ "hook-1": credential });
  });

  it("ignores malformed entries and removes deleted webhooks", async () => {
    const store = memoryStore();
    store.setItem("omb-webhook-credentials", JSON.stringify({ broken: { url: 3 }, "hook-1": credential }));
    expect(await loadWebhookCredentials(store)).toEqual({ "hook-1": credential });
    await removeWebhookCredential(store, "hook-1");
    expect(await loadWebhookCredentials(store)).toEqual({});
  });

  it("migrates old records, keeps the key outside localStorage and binds entries to their id", async () => {
    const store = memoryStore();
    const key = "omb-webhook-credentials";
    store.setItem(key, JSON.stringify({ old: credential }));
    expect((await loadWebhookCredentials(store)).old).toEqual(credential);
    expect(store.getItem(key)).not.toContain(credential.secret);
    expect(store.getItem("omb-webhook-key")).toBeNull();
    const encrypted = JSON.parse(store.getItem(key)!).old;
    store.setItem(key, JSON.stringify({ old: encrypted, swapped: encrypted, bad: "broken" }));
    expect(await loadWebhookCredentials(store)).toEqual({ old: credential });
    const copied = memoryStore();
    copied.setItem(key, store.getItem(key)!);
    expect(await loadWebhookCredentials(copied)).toEqual({});
  });

  it("round-trips through encrypted storage", async () => {
    const store = memoryStore();
    await saveWebhookCredential(store, "hook-2", credential);
    const raw = store.getItem("omb-webhook-credentials");
    expect(raw).not.toContain("whsec_demo");
    expect(raw).not.toContain("hooks/wh_demo");
    expect(await loadWebhookCredentials(store)).toEqual({ "hook-2": credential });
  });
});
