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

  it("round-trips through encrypted storage", async () => {
    const store = memoryStore();
    await saveWebhookCredential(store, "hook-2", credential);
    const raw = store.getItem("omb-webhook-credentials");
    // Stored ciphertext must not contain the plaintext secret or url.
    expect(raw).not.toContain("whsec_demo");
    expect(raw).not.toContain("hooks/wh_demo");
    expect(await loadWebhookCredentials(store)).toEqual({ "hook-2": credential });
  });
});
