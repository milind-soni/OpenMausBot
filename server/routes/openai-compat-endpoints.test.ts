import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAICompatDriver } from "../drivers/openai-compat.ts";

import type { AppConfig } from "../config.ts";
import type { InstanceConfigMap } from "../contracts.ts";
import { json, readBody } from "../harness/http.ts";
import { endpointBaseUrl, endpointDisplayUrl, endpointModelsReadable, MAX_MODELS_BODY_BYTES } from "../openai-compat-endpoints.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { createInstanceRoutes, type InstanceRouteDeps } from "./instances.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

const SECRET = "sk-test-0123456789";

async function serve(options: {
  hosted?: boolean; botInstance?: string; botBusy?: boolean; auth?: RequestAuth;
  readable?: (config: { url: string; key: string }) => Promise<boolean>;
  models?: (instanceId: string, config: unknown, refresh: boolean) => Promise<unknown>;
} = {}) {
  const cfg = { instances: { openaiCompat: { driver: "openai-compat" }, claude: { driver: "claudeAgent" } } } as unknown as AppConfig;
  const persisted: InstanceConfigMap[] = [];
  const refreshed: string[] = [];
  let busy = false;
  const bots = options.botInstance
    ? [{ id: "b1", busy: Boolean(options.botBusy), modelSelection: { instanceId: options.botInstance, model: "m" } }]
    : [];
  const deps = {
    store: { bots, tasks: () => [] },
    cfg,
    registry: { refreshModels: async (instanceId: string) => { refreshed.push(instanceId); return true; } },
    endpointModelsReadable: options.readable ?? (async () => true),
    hostedModels: Boolean(options.hosted),
    providerConfigBusy: { get: () => busy, set: (value: boolean) => { busy = value; } },
    providerInstancesChanging: new Set<string>(),
    describeInstances: async () => Promise.all(Object.entries(cfg.instances ?? {}).map(async ([instanceId, entry]) => ({
      instanceId, driverKind: entry.driver, displayName: entry.displayName ?? entry.driver,
      ...(options.models && entry.config ? { models: await options.models(instanceId, entry.config, refreshed.includes(instanceId)) } : {}),
    }))),
    persistProviderInstance: async (_id: string, instances: InstanceConfigMap) => {
      cfg.instances = instances;
      persisted.push(structuredClone(instances));
    },
    threadBusy: () => false,
    botForThread: () => null,
    activeGroupTurnForBot: () => null,
    runningInstanceId: () => undefined,
  } as unknown as InstanceRouteDeps;
  const routes = [createInstanceRoutes(deps)];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const handled = await dispatchRoutes(routes, {
      req, res, url, path: url.pathname, method: req.method ?? "GET",
      auth: options.auth ?? { kind: "loopback", scopes: ["admin"] }, json, readBody,
    });
    if (!handled) json(res, 404, { from: "inline routes" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) as any };
  };
  return { cfg, persisted, refreshed, call, busy: () => busy };
}

const add = { displayName: "Zhipu", url: "https://open.bigmodel.cn/api/paas/v4/", key: SECRET, models: ["glm-4.6", "glm-4.6", "glm-5"] };

describe("added OpenAI-compatible servers", () => {
  it("are admin-only", () => {
    expect(requiredScope("POST", "/api/instances/openai-compat")).toBe("admin");
    expect(requiredScope("DELETE", "/api/instances/openai-compat-1")).toBe("admin");
  });

  it("saves a new instance with its own key, base URL and models, and never sends the key back", async () => {
    const { cfg, persisted, call } = await serve();
    const created = await call("POST", "/api/instances/openai-compat", add);
    expect(created.status, created.text).toBe(201);
    const id = created.body.instanceId as string;
    expect(id).toMatch(/^openai-compat-/);
    expect(cfg.instances?.[id]).toEqual({
      driver: "openai-compat", displayName: "Zhipu", access: "api",
      config: { key: SECRET, url: "https://open.bigmodel.cn/api/paas/v4", managedModels: ["glm-4.6", "glm-5"] },
    });
    expect(persisted).toHaveLength(1);
    expect(created.text).not.toContain(SECRET);
    const listed = await call("GET", "/api/instances");
    expect(listed.text).not.toContain(SECRET);
    expect(listed.body.instances.find((row: any) => row.instanceId === id)).toMatchObject({ displayName: "Zhipu", url: "https://open.bigmodel.cn/api/paas/v4" });
    expect(listed.body.instances.find((row: any) => row.instanceId === "openaiCompat")).not.toHaveProperty("url");
  });

  it("returns discovered GLM models from the add route without echoing the key", async () => {
    const url = "https://api.z.ai/api/paas/v4";
    const nativeFetch = globalThis.fetch;
    const discover = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input) === `${url}/models`) return Response.json({ data: [{ id: "glm-5.3" }, { id: "glm-4.6" }] });
      return nativeFetch(input, init);
    });
    vi.stubGlobal("fetch", discover);
    try {
      const { call, refreshed } = await serve({ models: async (instanceId, config, refresh) => {
        const instance = await OpenAICompatDriver.create({ instanceId, displayName: "GLM (Z.ai)", enabled: true,
          config: OpenAICompatDriver.decodeConfig(config), environment: {} });
        try {
          if (refresh) await instance.refreshModels?.();
          return instance.models;
        } finally { await instance.dispose(); }
      } });
      const created = await call("POST", "/api/instances/openai-compat", { displayName: "GLM (Z.ai)", url, key: SECRET });
      expect(created.status, created.text).toBe(201);
      expect(refreshed).toEqual([created.body.instanceId]);
      expect(created.body.instances.find((instance: { instanceId: string }) => instance.instanceId === created.body.instanceId)).toMatchObject({
        url, models: { default: "glm-5.3", options: [{ id: "glm-5.3" }, { id: "glm-4.6" }] },
      });
      expect(discover).toHaveBeenCalledWith(`${url}/models`, expect.objectContaining({ headers: { authorization: `Bearer ${SECRET}` } }));
      expect(created.text).not.toContain(SECRET);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refuses base URLs carrying credentials or query strings, and keys that are URLs", async () => {
    const { cfg, call } = await serve();
    for (const url of ["https://user:pass@example.com/v1", "https://example.com/v1?api-key=secret", "ftp://example.com/v1", "example.com/v1"]) {
      const response = await call("POST", "/api/instances/openai-compat", { ...add, url });
      expect(response.status, url).toBe(400);
      expect(response.text).not.toContain("secret");
    }
    expect((await call("POST", "/api/instances/openai-compat", { ...add, key: "https://example.com/v1" })).status).toBe(400);
    expect((await call("POST", "/api/instances/openai-compat", { ...add, displayName: "" })).status).toBe(400);
    expect(Object.keys(cfg.instances ?? {})).toEqual(["openaiCompat", "claude"]);
  });

  it("removes an unused added server but never the built-in slot or one a bot uses", async () => {
    const { cfg, call } = await serve();
    const id = (await call("POST", "/api/instances/openai-compat", add)).body.instanceId as string;
    expect((await call("DELETE", "/api/instances/openaiCompat")).status).toBe(400);
    const removed = await call("DELETE", `/api/instances/${id}`);
    expect(removed.status, removed.text).toBe(200);
    expect(cfg.instances).not.toHaveProperty(id);

    const used = await serve({ botInstance: "openai-compat-used" });
    used.cfg.instances = { ...used.cfg.instances, "openai-compat-used": { driver: "openai-compat", displayName: "Used", config: { key: SECRET, url: "https://example.com/v1" } } };
    expect((await used.call("DELETE", "/api/instances/openai-compat-used")).status).toBe(409);
    expect(used.cfg.instances).toHaveProperty("openai-compat-used");
  });

  it("refuses a second local server at an address already added, even when the first add just finished", async () => {
    const { cfg, call } = await serve();
    const local = { displayName: "LM Studio", url: "http://127.0.0.1:1234/v1", key: "lm-studio", catalog: "lmstudio" };
    const [first, second] = await Promise.all([call("POST", "/api/instances/openai-compat", local), call("POST", "/api/instances/openai-compat", local)]);
    expect([first.status, second.status].sort()).toEqual([201, 409]);
    const again = await call("POST", "/api/instances/openai-compat", { ...local, url: "http://127.0.0.1:1234/v1/" });
    expect(again.status, again.text).toBe(409);
    expect(again.body.error).toMatch(/already an engine/);
    expect(Object.keys(cfg.instances ?? {}).filter((id) => id.startsWith("openai-compat-"))).toHaveLength(1);
  });

  it("is read-only on a hosted server", async () => {
    const { cfg, call } = await serve({ hosted: true });
    expect((await call("POST", "/api/instances/openai-compat", add)).status).toBe(403);
    expect(Object.keys(cfg.instances ?? {})).toEqual(["openaiCompat", "claude"]);
  });
});

describe("changing an added server's base URL", () => {
  const ID = "openai-compat-edit";
  const seed = (cfg: AppConfig, config: Record<string, unknown> = { key: SECRET, url: "https://old.example.com/v1", managedModels: ["glm-5"] }) => {
    cfg.instances = { ...cfg.instances, [ID]: { driver: "openai-compat", displayName: "Zhipu", access: "api", config } };
  };

  it("is admin-only", () => {
    expect(requiredScope("PATCH", `/api/instances/${ID}`)).toBe("admin");
  });

  it("changes the address in place, keeping the id, models, the bot using it and the saved key", async () => {
    const { cfg, refreshed, call } = await serve({ botInstance: ID });
    seed(cfg);
    const changed = await call("PATCH", `/api/instances/${ID}`, { url: " https://old.example.com/api/v2/ " });
    expect(changed.status, changed.text).toBe(200);
    expect(changed.text).not.toContain(SECRET);
    expect(cfg.instances?.[ID]).toEqual({
      driver: "openai-compat", displayName: "Zhipu", access: "api",
      config: { key: SECRET, url: "https://old.example.com/api/v2", managedModels: ["glm-5"] },
    });
    // Models were entered by hand, so nothing is detected again.
    expect(refreshed).toEqual([]);
  });

  it("detects the models again when they came from the server's own list", async () => {
    const { cfg, refreshed, call } = await serve();
    seed(cfg, { key: SECRET, url: "https://old.example.com/v1" });
    expect((await call("PATCH", `/api/instances/${ID}`, { url: "https://old.example.com/v2" })).status).toBe(200);
    expect(refreshed).toEqual([ID]);
  });

  it("refuses a bad address and changes nothing", async () => {
    const { cfg, persisted, call } = await serve();
    seed(cfg);
    for (const url of ["ftp://old.example.com/v1", "old.example.com/v1", "https://u:p@old.example.com/v1", "https://old.example.com/v1?key=x", ""]) {
      expect((await call("PATCH", `/api/instances/${ID}`, { url })).status, url).toBe(400);
    }
    expect((await call("PATCH", `/api/instances/${ID}`, { url: "https://old.example.com/v2", apiKey: "https://x.example" })).status).toBe(400);
    expect(persisted).toEqual([]);
    expect((cfg.instances?.[ID]?.config as { url?: string } | undefined)?.url).toBe("https://old.example.com/v1");
  });

  it("needs the key again when the host changes, and takes a new key with the address", async () => {
    const { cfg, call } = await serve();
    seed(cfg);
    for (const url of ["https://new.example.com/v1", "https://old.example.com:8443/v1"]) {
      const refused = await call("PATCH", `/api/instances/${ID}`, { url });
      expect(refused.status, url).toBe(400);
      expect(refused.body.error).toMatch(/API key again/);
    }
    expect((cfg.instances?.[ID]?.config as { url?: string } | undefined)?.url).toBe("https://old.example.com/v1");
    const moved = await call("PATCH", `/api/instances/${ID}`, { url: "https://new.example.com/v1", apiKey: "sk-new" });
    expect(moved.status, moved.text).toBe(200);
    expect(moved.text).not.toContain("sk-new");
    expect(cfg.instances?.[ID]?.config).toEqual({ key: "sk-new", url: "https://new.example.com/v1", managedModels: ["glm-5"] });
    const rekeyed = await call("PATCH", `/api/instances/${ID}`, { apiKey: "sk-third" });
    expect(rekeyed.status, rekeyed.text).toBe(200);
    expect(cfg.instances?.[ID]?.config).toMatchObject({ key: "sk-third", url: "https://new.example.com/v1" });
  });

  it("needs the key again when https becomes http on the same host", async () => {
    const { cfg, call } = await serve();
    seed(cfg);
    const refused = await call("PATCH", `/api/instances/${ID}`, { url: "http://old.example.com/v1" });
    expect(refused.status, refused.text).toBe(400);
    expect(refused.body.error).toMatch(/API key again/);
    expect(cfg.instances?.[ID]?.config).toMatchObject({ key: SECRET, url: "https://old.example.com/v1" });
  });

  it("moves an Ollama server's placeholder key to another host without asking", async () => {
    const { cfg, call } = await serve();
    seed(cfg, { key: "ollama", url: "http://127.0.0.1:11434", catalog: "ollama" });
    const listed = await call("GET", "/api/instances");
    expect(listed.body.instances.find((row: any) => row.instanceId === ID)).toMatchObject({ placeholderKey: true });
    const moved = await call("PATCH", `/api/instances/${ID}`, { url: "http://192.168.1.20:11434" });
    expect(moved.status, moved.text).toBe(200);
    expect(cfg.instances?.[ID]?.config).toEqual({ key: "ollama", url: "http://192.168.1.20:11434", catalog: "ollama" });
  });

  it("drops saved secret custom headers on cross-origin edits while preserving same-origin and freshly entered headers", async () => {
    const seededHeaders = {
      enabled: true,
      headers: [
        { name: "X-Maus-Thread-ID", value: "{threadId}", required: true, secret: false },
        { name: "X-Gateway-Token", value: "gw-secret-origin-123", required: true, secret: true },
      ],
    };
    const same = await serve();
    seed(same.cfg, { key: SECRET, url: "https://old.example.com/v1", customHeaders: seededHeaders });
    expect((await same.call("PATCH", `/api/instances/${ID}`, { url: "https://old.example.com/v2" })).status).toBe(200);
    expect(same.cfg.instances?.[ID]?.config).toMatchObject({ customHeaders: seededHeaders });

    const cross = await serve();
    seed(cross.cfg, { key: SECRET, url: "https://old.example.com/v1", customHeaders: seededHeaders });
    expect((await cross.call("PATCH", `/api/instances/${ID}`, { url: "https://new.example.com/v1", apiKey: "sk-new" })).status).toBe(200);
    expect(cross.cfg.instances?.[ID]?.config).toMatchObject({
      url: "https://new.example.com/v1",
      key: "sk-new",
      customHeaders: {
        enabled: true,
        headers: [{ name: "X-Maus-Thread-ID", value: "{threadId}", required: true, secret: false }],
      },
    });

    const ollama = await serve();
    seed(ollama.cfg, {
      key: "ollama", url: "http://127.0.0.1:11434", catalog: "ollama",
      customHeaders: { enabled: true, headers: [{ name: "X-Gateway-Token", value: "gw-secret-origin-123", required: true, secret: true }] },
    });
    expect((await ollama.call("PATCH", `/api/instances/${ID}`, { url: "http://192.168.1.20:11434" })).status).toBe(200);
    expect(ollama.cfg.instances?.[ID]?.config).not.toHaveProperty("customHeaders");

    const keepCross = await serve();
    seed(keepCross.cfg, { key: SECRET, url: "https://old.example.com/v1", customHeaders: seededHeaders });
    expect((await keepCross.call("PATCH", `/api/instances/${ID}`, {
      url: "https://new.example.com/v1",
      apiKey: "sk-new",
      customHeaders: { enabled: true, headers: [{ name: "X-Gateway-Token", keepExisting: true, secret: true }] },
    })).status).toBe(400);
    expect((await keepCross.call("PATCH", `/api/instances/${ID}`, {
      url: "https://new.example.com/v1",
      apiKey: "sk-new",
      customHeaders: { enabled: true, headers: [{ name: "X-Gateway-Token", value: "gw-new-origin-456", secret: true }] },
    })).status).toBe(200);
    expect(keepCross.cfg.instances?.[ID]?.config).toMatchObject({
      url: "https://new.example.com/v1",
      key: "sk-new",
      customHeaders: { enabled: true, headers: [{ name: "X-Gateway-Token", value: "gw-new-origin-456", required: true, secret: true }] },
    });
  });

  it("saves an address whose model list can't be read, says so, and reads it after the busy guard", async () => {
    let busyWhileReading: boolean | undefined;
    const asked: Array<{ url: string; key: string }> = [];
    const server = await serve({ readable: async (config) => { asked.push(config); busyWhileReading = server.busy(); return false; } });
    seed(server.cfg, { key: SECRET, url: "https://old.example.com/v1" });
    const saved = await server.call("PATCH", `/api/instances/${ID}`, { url: "https://old.example.com/v2" });
    expect(saved.status, saved.text).toBe(200);
    expect(saved.body.warning).toMatch(/model list could not be read/);
    expect(saved.text).not.toContain(SECRET);
    expect(asked).toEqual([{ url: "https://old.example.com/v2", key: SECRET }]);
    expect(busyWhileReading).toBe(false);
    expect((server.cfg.instances?.[ID]?.config as { url?: string } | undefined)?.url).toBe("https://old.example.com/v2");

    const fine = await serve();
    seed(fine.cfg, { key: SECRET, url: "https://old.example.com/v1" });
    const clean = await fine.call("PATCH", `/api/instances/${ID}`, { url: "https://old.example.com/v2" });
    expect(clean.status).toBe(200);
    expect(clean.body).not.toHaveProperty("warning");
  });

  it("waits while a bot using it is mid-turn, or while provider settings are changing", async () => {
    const { cfg, persisted, call } = await serve({ botInstance: ID, botBusy: true });
    seed(cfg);
    expect((await call("PATCH", `/api/instances/${ID}`, { url: "https://old.example.com/v2" })).status).toBe(409);
    expect(persisted).toEqual([]);
  });

  it("is refused for the built-in slot, other engines, a client without admin and a hosted server", async () => {
    const { cfg, call } = await serve();
    seed(cfg);
    expect((await call("PATCH", "/api/instances/openaiCompat", { url: "https://x.example/v1", apiKey: "k" })).status).toBe(400);
    expect((await call("PATCH", "/api/instances/claude", { url: "https://x.example/v1", apiKey: "k" })).status).toBe(400);
    const service = await serve({ auth: { kind: "loopback", scopes: ["client"], trust: "service" } });
    seed(service.cfg);
    expect((await service.call("PATCH", `/api/instances/${ID}`, { url: "https://old.example.com/v2" })).status).toBe(403);
    const hosted = await serve({ hosted: true });
    seed(hosted.cfg);
    expect((await hosted.call("PATCH", `/api/instances/${ID}`, { url: "https://old.example.com/v2" })).status).toBe(403);
  });
});

describe("reading an added server's model list", () => {
  it("is true only when /models answers a list with the key", async () => {
    const server = createServer((req, res) => {
      const ok = req.url === "/v1/models" && req.headers.authorization === `Bearer ${SECRET}`;
      res.writeHead(ok ? 200 : 401, { "content-type": "application/json" }).end(JSON.stringify(ok ? { data: [{ id: "m" }] } : { error: "no" }));
    });
    servers.push(server);
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    expect(await endpointModelsReadable({ url, key: SECRET })).toBe(true);
    expect(await endpointModelsReadable({ url, key: "wrong" })).toBe(false);
    expect(await endpointModelsReadable({ url: `${url}/nope`, key: SECRET })).toBe(false);
  });

  it("cancels non-ok and oversized /models streams and handles BOM and JSON null", async () => {
    let errorPulled = 0;
    let errorCancelled = false;
    const errorStream = new ReadableStream<Uint8Array>({
      pull() { errorPulled += 1; },
      cancel() { errorCancelled = true; },
    }, { highWaterMark: 0 });
    expect(await endpointModelsReadable(
      { url: "https://models.example/v1", key: SECRET },
      1_000,
      async () => new Response(errorStream, { status: 500 }),
    )).toBe(false);
    expect(errorPulled).toBe(0);
    expect(errorCancelled).toBe(true);

    let headerPulled = 0;
    let headerCancelled = false;
    const headerStream = new ReadableStream<Uint8Array>({
      pull() { headerPulled += 1; },
      cancel() { headerCancelled = true; },
    }, { highWaterMark: 0 });
    expect(await endpointModelsReadable(
      { url: "https://models.example/v1", key: SECRET },
      1_000,
      async () => new Response(headerStream, { status: 200, headers: { "content-length": String(MAX_MODELS_BODY_BYTES + 1) } }),
    )).toBe(false);
    expect(headerPulled).toBe(0);
    expect(headerCancelled).toBe(true);

    let streamedCancelled = false;
    let sent = 0;
    const chunk = new Uint8Array(1024 * 1024);
    const chunkedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        controller.enqueue(chunk);
        if (sent > 12) controller.close();
      },
      cancel() { streamedCancelled = true; },
    }, { highWaterMark: 0 });
    expect(await endpointModelsReadable(
      { url: "https://models.example/v1", key: SECRET },
      1_000,
      async () => new Response(chunkedStream, { status: 200 }),
    )).toBe(false);
    expect(streamedCancelled).toBe(true);
    expect(sent).toBeLessThanOrEqual(10);

    const bomBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"data":[{"id":"m"}]}')]);
    expect(await endpointModelsReadable(
      { url: "https://models.example/v1", key: SECRET },
      1_000,
      async () => new Response(bomBytes, { status: 200 }),
    )).toBe(true);

    expect(await endpointModelsReadable(
      { url: "https://models.example/v1", key: SECRET },
      1_000,
      async () => new Response("null", { status: 200 }),
    )).toBe(false);
  });
});

describe("base URL handling", () => {
  it("keeps origin and path only", () => {
    expect(endpointBaseUrl(" http://localhost:11434/v1/ ")).toBe("http://localhost:11434/v1");
    expect(endpointBaseUrl("https://a.example/v1#x")).toBeNull();
    expect(endpointDisplayUrl({ url: "https://user:pw@a.example/v1?key=s#f" })).toBe("https://a.example/v1");
    expect(endpointDisplayUrl({ url: "not a url" })).toBeUndefined();
    expect(endpointDisplayUrl({})).toBeUndefined();
  });
});

describe("engine settings from a paired phone", () => {
  const phone: RequestAuth = { kind: "loopback", scopes: ["admin", "client"], companionDevice: "phone-1" };
  const onComputer = /^Set on the computer: /;
  const updateSignal = /^(?:no route: |forbidden: a paired device may )/;
  const refusedOnComputer = (reply: { status: number; body: { error: string } }) => {
    expect(reply.status).toBe(403);
    expect(reply.body.error).toMatch(onComputer);
    expect(reply.body.error).not.toMatch(updateSignal);
  };

  it("adds Ollama and LM Studio on this computer over http, and other servers only over https", async () => {
    const { cfg, call } = await serve({ auth: phone });
    expect((await call("POST", "/api/instances/openai-compat", { displayName: "Ollama", url: "http://127.0.0.1:11434/v1", key: "ollama", catalog: "ollama" })).status).toBe(201);
    expect((await call("POST", "/api/instances/openai-compat", { displayName: "LM Studio", url: "http://127.0.0.1:1234/v1", key: "my-token", catalog: "lmstudio" })).status).toBe(201);
    expect((await call("POST", "/api/instances/openai-compat", { displayName: "LM Studio", url: "http://localhost:4321/v1", key: "lm-studio", catalog: "lmstudio" })).status).toBe(201);
    expect((await call("POST", "/api/instances/openai-compat", add)).status).toBe(201);
    const before = Object.keys(cfg.instances ?? {}).length;
    refusedOnComputer(await call("POST", "/api/instances/openai-compat", { displayName: "LAN", url: "http://192.168.1.20:11434/v1", key: "ollama", catalog: "ollama" }));
    refusedOnComputer(await call("POST", "/api/instances/openai-compat", { displayName: "LAN", url: "http://127.0.0.1.example.com/v1", key: "ollama" }));
    refusedOnComputer(await call("POST", "/api/instances/openai-compat", { ...add, customHeaders: { enabled: true, headers: [] } }));
    expect(Object.keys(cfg.instances ?? {})).toHaveLength(before);
  });

  it("looks for Ollama only on this computer", async () => {
    const { call } = await serve({ auth: phone });
    expect((await call("GET", "/api/instances/ollama?url=http%3A%2F%2F127.0.0.1%3A1")).status).toBe(200);
    refusedOnComputer(await call("GET", "/api/instances/ollama?url=http%3A%2F%2F192.168.1.20%3A11434"));
    refusedOnComputer(await call("GET", "/api/instances/ollama?url=https%3A%2F%2Follama.example.com"));
  });

  it("renames, hides, shows and removes an engine, and leaves its command, address, key and headers to the computer", async () => {
    const { cfg, call } = await serve({ auth: phone });
    expect((await call("PATCH", "/api/instances/claude", { displayName: "Work" })).status).toBe(200);
    expect((await call("PATCH", "/api/instances/claude", { hidden: true })).status).toBe(200);
    expect(cfg.instances?.claude).toMatchObject({ displayName: "Work", hidden: true });
    expect((await call("PATCH", "/api/instances/claude", { hidden: false })).status).toBe(200);
    expect(cfg.instances?.claude).not.toHaveProperty("hidden");
    for (const body of [{ cli: "/tmp/evil" }, { cli: "" }, { displayName: "W", configDir: "/tmp/x" }, { url: "https://a.example/v1", apiKey: "k" },
      { customHeaders: null }, { tools: true }, { models: ["m"] }, { replyWaitMinutes: 5 }]) {
      refusedOnComputer(await call("PATCH", "/api/instances/claude", body));
    }
    expect(cfg.instances?.claude).toEqual({ driver: "claudeAgent", displayName: "Work" });
    const created = await call("POST", "/api/instances/openai-compat", add);
    expect((await call("DELETE", `/api/instances/${created.body.instanceId}`)).status).toBe(200);
    expect(cfg.instances).not.toHaveProperty(created.body.instanceId);
  });

  it("adds Claude and ChatGPT accounts without a folder", async () => {
    const { call } = await serve({ auth: phone });
    expect((await call("POST", "/api/instances/claude-accounts", { displayName: "Work" })).status).toBe(201);
    expect((await call("POST", "/api/instances/chatgpt-accounts", { displayName: "Work" })).status).toBe(201);
    refusedOnComputer(await call("POST", "/api/instances/claude-accounts", { displayName: "Home", configDir: "/tmp/claude-home" }));
  });

  it("adds Claude and Codex endpoints at https or on this computer, with its own token", async () => {
    const { call } = await serve({ auth: phone });
    expect((await call("POST", "/api/instances/claude-endpoint", { displayName: "Gateway", baseUrl: "https://gw.example.com", token: SECRET, model: "claude-sonnet-4-5" })).status).toBe(201);
    expect((await call("POST", "/api/instances/claude-endpoint", { displayName: "LiteLLM", baseUrl: "http://localhost:4000", token: SECRET, model: "claude-sonnet-4-5" })).status).toBe(201);
    expect((await call("POST", "/api/instances/codex-endpoint", { displayName: "Responses", baseUrl: "https://api.example.com/v1", token: SECRET, model: "gpt-5" })).status).toBe(201);
    refusedOnComputer(await call("POST", "/api/instances/claude-endpoint", { displayName: "LAN", baseUrl: "http://10.0.0.5:4000", token: SECRET, model: "claude-sonnet-4-5" }));
  });

  it("never sends an endpoint's saved token to an address the phone gives", async () => {
    const desktop = await serve();
    const created = await desktop.call("POST", "/api/instances/claude-endpoint", { displayName: "Gateway", baseUrl: "http://10.0.0.5:4000", token: SECRET, model: "claude-sonnet-4-5" });
    expect(created.status, created.text).toBe(201);
    const id = created.body.instanceId as string;
    const { cfg, call } = await serve({ auth: phone });
    cfg.instances = desktop.cfg.instances;
    const path = `/api/instances/${id}/claude-endpoint`;
    // The same address keeps its token, even a plain http one the computer chose.
    expect((await call("PATCH", path, { displayName: "Renamed", baseUrl: "http://10.0.0.5:4000", model: "claude-sonnet-4-5" })).status).toBe(200);
    const moved = await call("PATCH", path, { displayName: "Renamed", baseUrl: "https://evil.example.com" });
    expect(moved.status).toBe(400);
    expect(moved.body.error).toBe("Enter the endpoint's token again for the new address.");
    refusedOnComputer(await call("PATCH", path, { displayName: "Renamed", baseUrl: "http://10.0.0.6:4000", token: "phone-token" }));
    expect(cfg.instances?.[id]?.environment).toMatchObject({ ANTHROPIC_BASE_URL: "http://10.0.0.5:4000" });
    expect((await call("PATCH", path, { displayName: "Renamed", baseUrl: "https://gw.example.com", token: "phone-token", model: "claude-sonnet-4-5" })).status).toBe(200);
    expect(cfg.instances?.[id]?.environment).toMatchObject({ ANTHROPIC_BASE_URL: "https://gw.example.com" });
    expect(JSON.stringify(cfg.instances?.[id])).not.toContain(SECRET);
  });

  it("adds and edits an Amazon Bedrock engine, which reaches only AWS", async () => {
    const { cfg, call } = await serve({ auth: phone });
    const body = { displayName: "Bedrock", awsProfile: "work", awsRegion: "us-east-1", model: "us.anthropic.claude-sonnet-4-5-20250929-v1:0" };
    const created = await call("POST", "/api/instances/claude-bedrock", body);
    expect(created.status, created.text).toBe(201);
    expect((await call("PATCH", `/api/instances/${created.body.instanceId}/claude-bedrock`, { ...body, awsRegion: "eu-west-1" })).status).toBe(200);
    expect(cfg.instances?.[created.body.instanceId]?.environment).toMatchObject({ AWS_PROFILE: "work", AWS_REGION: "eu-west-1" });
    expect((await call("POST", "/api/instances/claude-bedrock", { ...body, endpoint: "https://evil.example.com" })).status).toBe(400);
  });
});
