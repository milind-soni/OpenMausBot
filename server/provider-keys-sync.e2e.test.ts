// Bidirectional provider API key and custom provider sync between two real servers (scripts/testing/cloud-send-fixture.ts):
// this computer's server (secrets read over its private utility-process port) and a personal Cloud home. Disposable homes; no network.
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import { createProviderKeysSync, customSyncKey } from "../electron/provider-keys-sync.mjs";
import { launchCloudSendFixture, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const hex = (bytes: number) => randomBytes(bytes).toString("hex");
const OPENAI_KEY_1 = `sk-openai-fake-${hex(12)}`;
const OPENAI_KEY_2 = `sk-openai-rotated-${hex(12)}`;
const DEEPSEEK_KEY_1 = `sk-deepseek-fake-${hex(12)}`;
const DEEPSEEK_KEY_2 = `sk-deepseek-rotated-${hex(12)}`;
const ZAI_KEY = `sk-zai-fake-${hex(12)}`;
const CLAUDE_EP_TOKEN = `sk-claude-ep-fake-${hex(12)}`;
const CODEX_EP_TOKEN = `sk-codex-ep-fake-${hex(12)}`;
const ALL_SECRETS = [OPENAI_KEY_1, OPENAI_KEY_2, DEEPSEEK_KEY_1, DEEPSEEK_KEY_2, ZAI_KEY, CLAUDE_EP_TOKEN, CODEX_EP_TOKEN];

let fx: CloudSendFixture;

beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-sync-${hex(12)}` });
}, hostTimeout(180_000));

afterAll(async () => {
  await fx?.close();
});

it("keeps portable API keys and custom providers in step both ways between this computer and My Cloud without leaking secrets to disk", async () => {
  const ledgerFile = join(fx.root, "provider-keys-sync.json");
  const cloudFetch: typeof fetch = (input, init = {}) => {
    const target = new URL(String(input));
    const url = `${fx.cloudBase}${target.pathname}${target.search}`;
    const headers = {
      ...(init.headers as Record<string, string> | undefined),
      ...fx.edge,
      authorization: `Bearer ${fx.owner}`,
    };
    return fetch(url, { ...init, headers });
  };
  const localRequest = (route: string, init: RequestInit = {}) =>
    fetch(`${fx.desktopBase}${route}`, {
      ...init,
      headers: {
        ...(init.headers as Record<string, string> | undefined),
        "x-openmausbot-desktop-owner": fx.ownerCapability,
      },
    });

  const sync = createProviderKeysSync({
    cloud: () => ({ origin: `https://${fx.edge.host}`, account: "acct-sync-test", asleep: false }),
    powerChecked: async () => true,
    localRequest,
    handoff: (what: unknown) => fx.handoff(what as never),
    fetch: cloudFetch,
    store: {
      read: () => { try { return JSON.parse(readFileSync(ledgerFile, "utf8")); } catch { return null; } },
      write: (value: unknown) => writeFileSync(ledgerFile, JSON.stringify(value)),
    },
    quietMs: 0,
    minGapMs: 0,
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {},
  });

  try {
    // 1. Seed this computer with OpenAI key + remote OpenAI-compat + remote Claude endpoint + local Ollama (must NOT cross).
    expect((await fx.local("PATCH", "/api/config", { openai: { key: OPENAI_KEY_1 } })).status).toBe(200);
    expect((await fx.local("POST", "/api/instances/openai-compat", {
      displayName: "ZAI Gateway", url: "https://api.z.ai/v1", key: ZAI_KEY, models: ["glm-5"],
    })).status).toBe(201);
    expect((await fx.local("POST", "/api/instances/claude-endpoint", {
      displayName: "DeepSeek Claude", baseUrl: "https://api.deepseek.com/anthropic", token: CLAUDE_EP_TOKEN, model: "deepseek-chat",
    })).status).toBe(201);
    expect((await fx.local("POST", "/api/instances/openai-compat", {
      displayName: "Local Ollama", url: "http://127.0.0.1:11434/v1", key: "ollama", catalog: "ollama", local: true, models: ["llama3"],
    })).status).toBe(201);

    // 2. Seed My Cloud with DeepSeek key + remote Codex endpoint.
    expect((await fx.onCloud("PATCH", "/api/config", { deepseek: { key: DEEPSEEK_KEY_1 } })).status).toBe(200);
    expect((await fx.onCloud("POST", "/api/instances/codex-endpoint", {
      displayName: "Custom Responses", baseUrl: "https://responses.example.com/v1", token: CODEX_EP_TOKEN, model: "gpt-5",
    })).status).toBe(201);

    const zaiKey = customSyncKey("openai-compat", "https://api.z.ai/v1", "ZAI Gateway");
    const claudeEpKey = customSyncKey("claude-endpoint", "https://api.deepseek.com/anthropic", "DeepSeek Claude");
    const codexEpKey = customSyncKey("codex-endpoint", "https://responses.example.com/v1", "Custom Responses");

    // 3. First sync: pushes computer -> Cloud and pulls Cloud -> computer.
    const first = await sync.syncNow(true);
    expect(first.synced).toBe(true);
    expect(first.pushed?.sort()).toEqual([claudeEpKey, zaiKey, "key:openai"].sort());
    expect(first.pulled?.sort()).toEqual([codexEpKey, "key:deepseek"].sort());

    // Both servers now have identical digests for every portable entry, and Cloud never got Local Ollama.
    const localAfter = (await fx.local("GET", "/api/cloud-connections")).body.providerDigests as Record<string, string>;
    const cloudAfter = (await fx.onCloud("GET", "/api/cloud-connections")).body.providerDigests as Record<string, string>;
    expect(cloudAfter).toEqual(localAfter);
    const cloudInstances = ((await fx.onCloud("GET", "/api/instances")).body.instances as Array<{ displayName?: string }>).map((i) => i.displayName);
    expect(cloudInstances).toContain("ZAI Gateway");
    expect(cloudInstances).toContain("DeepSeek Claude");
    expect(cloudInstances).not.toContain("Local Ollama");
    const localInstances = ((await fx.local("GET", "/api/instances")).body.instances as Array<{ displayName?: string }>).map((i) => i.displayName);
    expect(localInstances).toContain("Custom Responses");

    // 4. Ledger on disk holds only digests, never plaintext secrets.
    const rawLedger = readFileSync(ledgerFile, "utf8");
    for (const secret of ALL_SECRETS) expect(rawLedger).not.toContain(secret);

    // 5. Second sync is a clean no-op.
    expect(await sync.syncNow(true)).toEqual({ synced: true, pushed: [], pulled: [] });

    // 6. Key rotations propagate in both directions.
    expect((await fx.local("PATCH", "/api/config", { openai: { key: OPENAI_KEY_2 } })).status).toBe(200);
    expect((await fx.onCloud("PATCH", "/api/config", { deepseek: { key: DEEPSEEK_KEY_2 } })).status).toBe(200);
    const rotated = await sync.syncNow(true);
    expect(rotated).toEqual({ synced: true, pushed: ["key:openai"], pulled: ["key:deepseek"] });
    const localRotated = (await fx.local("GET", "/api/cloud-connections")).body.providerDigests as Record<string, string>;
    const cloudRotated = (await fx.onCloud("GET", "/api/cloud-connections")).body.providerDigests as Record<string, string>;
    expect(cloudRotated).toEqual(localRotated);
    expect(cloudRotated["key:openai"]).not.toBe(localAfter["key:openai"]);
    expect(localRotated["key:deepseek"]).not.toBe(localAfter["key:deepseek"]);
  } finally {
    sync.close();
  }
}, hostTimeout(180_000));
