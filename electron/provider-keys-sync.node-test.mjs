import assert from "node:assert/strict";
import test from "node:test";

import { createProviderKeysSync, customSyncKey, indexCustomInstances, planProviderKeySync } from "./provider-keys-sync.mjs";

const H1 = "1".repeat(64);
const H2 = "2".repeat(64);
const H3 = "3".repeat(64);
const ZAI = customSyncKey("openai-compat", "https://api.z.ai/v1", "ZAI");
const CLAUDE_EP = customSyncKey("claude-endpoint", "https://api.deepseek.com/anthropic", "DeepSeek");
const CODEX_EP = customSyncKey("codex-endpoint", "https://responses.example.com/v1", "Responses");

test("planProviderKeySync: pushes missing local keys/customs and pulls missing cloud keys/customs", () => {
  const plan = planProviderKeySync({
    localDigests: { "key:openai": H1, [ZAI]: H1 },
    cloudDigests: { "key:deepseek": H2, [CLAUDE_EP]: H2 },
    baseline: {},
  });
  assert.deepEqual(plan.pushKeys, ["key:openai"]);
  assert.deepEqual(plan.pushCustoms, [ZAI]);
  assert.deepEqual(plan.pullKeys, ["key:deepseek"]);
  assert.deepEqual(plan.pullCustoms, [CLAUDE_EP]);
  assert.deepEqual(plan.confirmed, {});
});

test("planProviderKeySync: propagates one-sided rotations and leaves initial two-sided conflicts alone", () => {
  const plan = planProviderKeySync({
    localDigests: { "key:openai": H2, "key:openrouter": H1, "key:mistral": H1, "key:groq": H2 },
    cloudDigests: { "key:openai": H1, "key:openrouter": H2, "key:mistral": H2, "key:groq": H3 },
    baseline: { "key:openai": H1, "key:openrouter": H1, "key:groq": H1 },
  });
  assert.deepEqual(plan.pushKeys, ["key:openai"]);
  assert.deepEqual(plan.pullKeys, ["key:openrouter"]);
  assert.deepEqual(plan.pushCustoms, []);
  assert.deepEqual(plan.pullCustoms, []);
  assert.deepEqual(plan.confirmed, {});
});

test("planProviderKeySync: does not resurrect a key removed on one side of the same pair, and pushes again to a fresh cloud", () => {
  const samePair = planProviderKeySync({
    localDigests: { "key:openai": H1 },
    cloudDigests: { "key:deepseek": H2 },
    baseline: { "key:openai": H1, "key:deepseek": H2 },
  });
  assert.deepEqual(samePair.pushKeys, []);
  assert.deepEqual(samePair.pullKeys, []);

  // Re-editing locally pushes again.
  const rotated = planProviderKeySync({
    localDigests: { "key:openai": H3 },
    cloudDigests: {},
    baseline: { "key:openai": H1 },
  });
  assert.deepEqual(rotated.pushKeys, ["key:openai"]);
});

test("planProviderKeySync: older Cloud without providerDigests keeps its existing keys on first sync and accepts later local edits", () => {
  const first = planProviderKeySync({
    localDigests: { "key:openai": H1, "key:openrouter": H1, [ZAI]: H1, [CLAUDE_EP]: H1 },
    cloudDigests: null,
    cloudHeldKeys: ["key:openrouter"],
    cloudCustomKeys: [CLAUDE_EP],
    baseline: {},
  });
  assert.deepEqual(first.pushKeys, ["key:openai"]);
  assert.deepEqual(first.pushCustoms, [ZAI]);
  assert.deepEqual(first.pullKeys, []);
  assert.deepEqual(first.pullCustoms, []);
  assert.deepEqual(first.confirmed, { "key:openrouter": H1, [CLAUDE_EP]: H1 });

  // Later local update to openrouter propagates even without cloudDigests.
  const next = planProviderKeySync({
    localDigests: { "key:openrouter": H2 },
    cloudDigests: null,
    cloudHeldKeys: ["key:openrouter"],
    baseline: { "key:openrouter": H1 },
  });
  assert.deepEqual(next.pushKeys, ["key:openrouter"]);
});

test("indexCustomInstances matches all three custom provider types by deterministic key", () => {
  const index = indexCustomInstances({
    instances: [
      { instanceId: "openai-compat-1", driver: "openai-compat", displayName: "ZAI", url: "https://api.z.ai/v1/" },
      { instanceId: "claude-1", driver: "claudeAgent", displayName: "DeepSeek", claudeEndpoint: { baseUrl: "https://api.deepseek.com/anthropic" } },
      { instanceId: "codex-endpoint-1", driver: "codex", displayName: "Responses", codexEndpoint: { baseUrl: "https://responses.example.com/v1" } },
      { instanceId: "claude", driver: "claudeAgent", displayName: "Claude" },
    ],
  });
  assert.equal(index.get(ZAI), "openai-compat-1");
  assert.equal(index.get(CLAUDE_EP), "claude-1");
  assert.equal(index.get(CODEX_EP), "codex-endpoint-1");
  assert.equal(index.size, 3);
});

test("createProviderKeysSync: fast-paths identical digests without touching secrets, never wakes a sleeping Cloud, and syncs both directions without storing plaintext keys", async () => {
  const localCalls = [];
  const cloudCalls = [];
  const handoffCalls = [];
  let ledger = null;
  let asleep = false;
  let nappedCount = 0;

  let localDigests = { "key:openai": H1, [ZAI]: H1 };
  let cloudDigests = { "key:deepseek": H2, [CODEX_EP]: H2 };
  const localSecrets = {
    providers: { "key:openai": { openai: { key: "sk-local-openai" } } },
    customs: { [ZAI]: { kind: "openai-compat", displayName: "ZAI", url: "https://api.z.ai/v1", key: "sk-local-zai", models: ["glm-5"] } },
    digests: localDigests,
  };
  const cloudSecrets = {
    providers: { "key:deepseek": { deepseek: { key: "sk-cloud-deepseek" } } },
    customs: { [CODEX_EP]: { kind: "codex-endpoint", displayName: "Responses", baseUrl: "https://responses.example.com/v1", token: "sk-cloud-codex", model: "gpt-5" } },
    digests: cloudDigests,
  };

  const jsonRes = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const sync = createProviderKeysSync({
    cloud: () => ({ origin: "https://cloud.example.com", account: "acct-1", asleep }),
    powerChecked: async () => !asleep,
    napped: () => { nappedCount += 1; },
    localRequest: async (route, init = {}) => {
      localCalls.push({ method: init.method ?? "GET", route, body: init.body ? JSON.parse(init.body) : undefined });
      if (route === "/api/cloud-connections") return jsonRes({ computer: { environmentId: "env-local", label: "PC" }, providerDigests: localDigests });
      if (route === "/api/instances") return jsonRes({ instances: [] });
      return jsonRes({ ok: true });
    },
    handoff: async (what) => {
      handoffCalls.push(what);
      return { ok: true, providerKeys: localSecrets };
    },
    fetch: async (url, init = {}) => {
      const route = new URL(url).pathname;
      cloudCalls.push({ method: init.method ?? "GET", route, origin: init.headers?.origin, bg: init.headers?.["x-omb-background"], body: init.body ? JSON.parse(init.body) : undefined });
      if (asleep) return jsonRes({ error: "asleep" }, 503, { "x-omb-cloud-power": "asleep" });
      if (route === "/api/cloud-connections") return jsonRes({ computer: { environmentId: "env-cloud", label: "My Cloud" }, providerDigests: cloudDigests, heldKeys: Object.keys(cloudDigests) });
      if (route === "/api/cloud-connections/provider-keys") return jsonRes(cloudSecrets);
      if (route === "/api/instances") return jsonRes({ instances: [] });
      return jsonRes({ ok: true });
    },
    store: { read: () => ledger, write: (v) => { ledger = structuredClone(v); } },
    quietMs: 0,
    minGapMs: 0,
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {},
  });

  // 1. Sleeping cloud: zero network calls.
  asleep = true;
  const skipped = await sync.syncNow(true);
  assert.equal(skipped.synced, false);
  assert.equal(cloudCalls.length, 0);
  assert.equal(handoffCalls.length, 0);

  // 2. Awake: pushes local openai + ZAI to Cloud, pulls Cloud deepseek + Responses to local.
  asleep = false;
  const first = await sync.syncNow(true);
  assert.equal(first.synced, true);
  assert.deepEqual(first.pushed.sort(), [ZAI, "key:openai"].sort());
  assert.deepEqual(first.pulled.sort(), [CODEX_EP, "key:deepseek"].sort());
  assert.ok(cloudCalls.some((c) => c.method === "PATCH" && c.route === "/api/config" && c.body?.openai?.key === "sk-local-openai" && c.origin === "https://cloud.example.com" && c.bg === "1"));
  assert.ok(cloudCalls.some((c) => c.method === "POST" && c.route === "/api/instances/openai-compat" && c.body?.key === "sk-local-zai"));
  assert.ok(localCalls.some((c) => c.method === "PATCH" && c.route === "/api/config" && c.body?.deepseek?.key === "sk-cloud-deepseek"));
  assert.ok(localCalls.some((c) => c.method === "POST" && c.route === "/api/instances/codex-endpoint" && c.body?.token === "sk-cloud-codex"));
  // Ledger stores only digests, never plaintext keys.
  const serializedLedger = JSON.stringify(ledger);
  for (const secret of ["sk-local-openai", "sk-local-zai", "sk-cloud-deepseek", "sk-cloud-codex"]) {
    assert.equal(serializedLedger.includes(secret), false);
  }

  // 3. Now both sides match: fast-path touches zero secrets!
  localDigests = { "key:openai": H1, [ZAI]: H1, "key:deepseek": H2, [CODEX_EP]: H2 };
  cloudDigests = { ...localDigests };
  handoffCalls.length = 0;
  cloudCalls.length = 0;
  const second = await sync.syncNow(true);
  assert.equal(second.synced, true);
  assert.deepEqual(second.pushed, []);
  assert.deepEqual(second.pulled, []);
  assert.equal(handoffCalls.length, 0);
  assert.equal(cloudCalls.some((c) => c.route === "/api/cloud-connections/provider-keys"), false);
  assert.equal(nappedCount, 0);

  sync.close();
});
