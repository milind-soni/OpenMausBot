import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { customSyncKey as electronCustomSyncKey } from "../electron/provider-keys-sync.mjs";
import { createCloudConnectionsHost } from "./cloud-connections-host.ts";
import type { AppConfig } from "./config.ts";
import { json, readBody } from "./harness/http.ts";
import { LOGIN_HANDOFF_REQUEST, receiveLoginHandoff, type LoginHandoffResult } from "./login-handoff.ts";
import { collectPortableProviderKeys, customSyncKey } from "./provider-keys-sync.ts";
import { dispatchRoutes } from "./routes/table.ts";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

describe("portable provider keys and custom providers", () => {
  it("collects portable built-in API keys and custom providers, and leaves out local servers, OAuth accounts, Bedrock, and included services", () => {
    const cfg = {
      openai: { key: "sk-openai-fake" },
      openrouter: { key: "sk-or-fake" },
      anthropic: { key: "sk-ant-fake", everyClaudeBot: true },
      deepseek: { key: "sk-ds-fake" },
      minimax: { key: "sk-mm-fake" },
      xai: { key: "sk-xai-local", url: "http://192.168.1.50:8080/v1" },
      groq: { key: "sk-groq-fake", url: "https://api.groq.com/openai/v1" },
      openaiCompat: {
        key: "sk-compat-fake",
        url: "https://gateway.example.com/v1",
        model: "glm-5",
        customHeaders: { enabled: true, headers: [{ name: "X-Team", value: "alpha", required: true, secret: false }] },
      },
      opencodeGo: { apiKey: "oc-fake", providerKeys: { TOGETHER_API_KEY: "tog-fake" } },
      // Included Cloud services stay per place.
      box: { token: "box-fake" },
      tts: { provider: "elevenlabs", elevenlabsApiKey: "el-fake" },
      instances: {
        "openai-compat-remote": {
          driver: "openai-compat",
          displayName: "ZAI Gateway",
          access: "api",
          config: { url: "https://api.z.ai/v1/", key: "sk-zai-fake", managedModels: ["glm-5"] },
        },
        "openai-compat-local": {
          driver: "openai-compat",
          displayName: "Local Ollama",
          access: "api",
          config: { url: "http://127.0.0.1:11434/v1", key: "ollama", catalog: "ollama", local: true },
        },
        "openai-compat-lan": {
          driver: "openai-compat",
          displayName: "LAN vLLM",
          access: "api",
          config: { url: "http://10.0.0.8:8000/v1", key: "sk-lan-fake" },
        },
        "openai-compat-hidden": {
          driver: "openai-compat",
          displayName: "Hidden Remote",
          hidden: true,
          access: "api",
          config: { url: "https://hidden.example.com/v1", key: "sk-hidden" },
        },
        "claude-remote": {
          driver: "claudeAgent",
          displayName: "DeepSeek Claude",
          access: "custom",
          config: { endpointModels: ["deepseek-chat"], cacheKeepWarm: true },
          environment: {
            ANTHROPIC_BASE_URL: "https://api.deepseek.com/anthropic",
            ANTHROPIC_AUTH_TOKEN: "sk-ds-claude",
            ANTHROPIC_API_KEY: "sk-ds-claude",
            ANTHROPIC_MODEL: "deepseek-chat",
            ANTHROPIC_DEFAULT_OPUS_MODEL: "deepseek-reasoner",
          },
        },
        "claude-local": {
          driver: "claudeAgent",
          displayName: "Local Proxy",
          access: "custom",
          config: { endpointModels: ["local-m"] },
          environment: { ANTHROPIC_BASE_URL: "http://localhost:4000", ANTHROPIC_AUTH_TOKEN: "sk-local" },
        },
        "claude-sub": {
          driver: "claudeAgent",
          displayName: "Claude Pro",
          access: "subscription",
          config: { configDir: "/tmp/claude-acct" },
        },
        "claude-bedrock": {
          driver: "claudeAgent",
          displayName: "AWS Bedrock",
          access: "custom",
          config: { bedrock: true, endpointModels: ["claude-sonnet"] },
          environment: { AWS_PROFILE: "work", AWS_REGION: "us-east-1" },
        },
        "codex-endpoint-1": {
          driver: "codex",
          displayName: "Custom Responses",
          access: "custom",
          config: { endpoint: { url: "https://responses.example.com/v1", models: ["gpt-5"], model: "gpt-5" } },
          environment: { OPENMAUSBOT_CODEX_API_KEY: "sk-codex-fake" },
        },
      },
    } as unknown as AppConfig;

    const snap = collectPortableProviderKeys(cfg);
    expect(Object.keys(snap.providers).sort()).toEqual([
      "key:anthropic", "key:deepseek", "key:groq", "key:minimax", "key:openai", "key:openaiCompat", "key:opencodeGo", "key:openrouter",
    ]);
    expect(snap.providers["key:anthropic"]).toEqual({ anthropic: { key: "sk-ant-fake", everyClaudeBot: false } });
    expect(snap.providers["key:deepseek"]).toEqual({ deepseek: { key: "sk-ds-fake" } });
    expect(snap.providers["key:minimax"]).toEqual({ minimax: { key: "sk-mm-fake" } });
    expect(snap.providers["key:openaiCompat"]).toMatchObject({
      openaiCompat: { key: "sk-compat-fake", url: "https://gateway.example.com/v1", model: "glm-5", customHeaders: { enabled: true } },
    });

    const zaiKey = customSyncKey("openai-compat", "https://api.z.ai/v1/", "ZAI Gateway");
    const claudeKey = customSyncKey("claude-endpoint", "https://api.deepseek.com/anthropic", "DeepSeek Claude");
    const codexKey = customSyncKey("codex-endpoint", "https://responses.example.com/v1", "Custom Responses");
    expect(Object.keys(snap.customs).sort()).toEqual([claudeKey, codexKey, zaiKey].sort());
    expect(snap.customs[zaiKey]).toEqual({ kind: "openai-compat", displayName: "ZAI Gateway", url: "https://api.z.ai/v1", key: "sk-zai-fake", models: ["glm-5"] });
    expect(snap.customs[claudeKey]).toEqual({
      kind: "claude-endpoint",
      displayName: "DeepSeek Claude",
      baseUrl: "https://api.deepseek.com/anthropic",
      token: "sk-ds-claude",
      model: "deepseek-chat",
      opusModel: "deepseek-reasoner",
      cacheKeepWarm: true,
    });
    expect(snap.customs[codexKey]).toEqual({
      kind: "codex-endpoint",
      displayName: "Custom Responses",
      baseUrl: "https://responses.example.com/v1",
      token: "sk-codex-fake",
      model: "gpt-5",
    });
    expect(Object.keys(snap.digests).sort()).toEqual([...Object.keys(snap.providers), ...Object.keys(snap.customs)].sort());
    expect(JSON.stringify(snap.digests)).not.toContain("sk-");
  });

  it("matches the deterministic customSyncKey computed in electron/provider-keys-sync.mjs", () => {
    for (const [kind, url, name] of [
      ["openai-compat", "https://api.z.ai/v1/", "ZAI Gateway"],
      ["claude-endpoint", "https://api.deepseek.com/anthropic", "DeepSeek Claude"],
      ["codex-endpoint", "https://responses.example.com/v1/", "Custom Responses"],
    ] as const) {
      expect(electronCustomSyncKey(kind, url, name)).toBe(customSyncKey(kind, url, name));
    }
  });

  it("exposes non-secret digests on GET, exports keys only on personal Cloud POST, and answers private-port handoff on desktop", async () => {
    const cfg = { openai: { key: "sk-secret-value" }, deepseek: { key: "sk-ds-value" } } as unknown as AppConfig;
    const makeHost = (cloudHome: { publicOrigin: string; team?: { kind: "team"; name: string } | null } | null) =>
      createCloudConnectionsHost({
        cloudHome: cloudHome as never,
        config: () => cfg,
        environmentId: "env-test",
        mcpOAuth: { authState: () => "none", signInRecord: () => undefined, adopt: () => "adopted", forget: () => {} },
        engines: async () => ["openai"],
      });

    const serve = async (host: ReturnType<typeof makeHost>) => {
      const server = createServer(async (req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const handled = await dispatchRoutes([host.routes], {
          req, res, url, path: url.pathname, method: req.method ?? "GET",
          auth: { kind: "loopback", scopes: ["admin", "client"] }, json, readBody,
        });
        if (!handled) json(res, 404, { error: "not found" });
      });
      servers.push(server);
      await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };

    // Desktop server: exposes digests on GET, refuses HTTP export (404), answers private port handoff.
    const desktop = makeHost(null);
    const desktopBase = await serve(desktop);
    const desktopListed = await (await fetch(`${desktopBase}/api/cloud-connections`)).json() as { providerDigests: Record<string, string> };
    expect(Object.keys(desktopListed.providerDigests).sort()).toEqual(["key:deepseek", "key:openai"]);
    expect(JSON.stringify(desktopListed)).not.toContain("sk-secret-value");
    expect((await fetch(`${desktopBase}/api/cloud-connections/provider-keys`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(404);

    const posted: LoginHandoffResult[] = [];
    const store = { changes: () => [], get: () => null, secret: () => null, listSecrets: () => [], onePasswordToken: () => null, onePasswordGrants: () => ({}), onePasswordItemGrants: () => ({}) };
    expect(receiveLoginHandoff({ type: LOGIN_HANDOFF_REQUEST, requestId: "req-12345678", what: { kind: "provider-keys" } }, store, (m) => { posted.push(m); return true; }, undefined, (w) => desktop.handoff(w))).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ ok: true, providerKeys: { providers: { "key:openai": { openai: { key: "sk-secret-value" } } } } });

    // Personal Cloud: exports on POST application/json, refuses GET (405) and non-JSON (415).
    const personal = makeHost({ publicOrigin: "https://mine.example.com" });
    const personalBase = await serve(personal);
    expect((await fetch(`${personalBase}/api/cloud-connections/provider-keys`)).status).toBe(405);
    expect((await fetch(`${personalBase}/api/cloud-connections/provider-keys`, { method: "POST", body: "{}" })).status).toBe(415);
    const exported = await fetch(`${personalBase}/api/cloud-connections/provider-keys`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(exported.status).toBe(200);
    expect(exported.headers.get("cache-control")).toBe("no-store");
    expect(await exported.json()).toMatchObject({ providers: { "key:openai": { openai: { key: "sk-secret-value" } }, "key:deepseek": { deepseek: { key: "sk-ds-value" } } } });

    // Team Cloud: refuses personal provider-key export (403).
    const team = makeHost({ publicOrigin: "https://team.example.com", team: { kind: "team", name: "Acme" } });
    const teamBase = await serve(team);
    expect((await fetch(`${teamBase}/api/cloud-connections/provider-keys`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(403);
  });
});
