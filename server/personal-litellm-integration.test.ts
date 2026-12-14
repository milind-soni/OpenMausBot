import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenAICompatDriver } from "./drivers/openai-compat.ts";
import { personKey } from "./person-key.ts";
import { configurePersonalLiteLLM, LITELLM_BASE_URL, withPersonalRequest } from "./personal-litellm.ts";
import { SessionRegistry } from "./sessions.ts";
import { recordEvents } from "./testing/events.ts";
import { createActingPeople, HandedPeople, type ActingLine } from "./host/acting-person.ts";

const dirs: string[] = [];
const issuer = "https://login.microsoftonline.com/tenant/v2.0";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jBv0AAAAASUVORK5CYII=";
const users = [
  { tenantId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", objectId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab", key: "fake-key-A", model: "model-A" },
  { tenantId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", objectId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbc", key: "fake-key-B", model: "model-B" },
];

function sessionsFixture() {
  const dir = mkdtempSync(join(tmpdir(), "omb-litellm-integration-")); dirs.push(dir);
  const sessions = new SessionRegistry({ file: join(dir, "sessions.json") });
  const people = users.map((user, index) => personKey(sessions.issueEntra({ label: String(index), issuer, tenantId: user.tenantId, objectId: user.objectId, role: index ? "member" : "admin" }).session));
  configurePersonalLiteLLM(sessions);
  return { dir, sessions, people };
}

async function instance() {
  return OpenAICompatDriver.create({ instanceId: "litellm", displayName: "LiteLLM", enabled: true, environment: {},
    config: OpenAICompatDriver.decodeConfig({ url: LITELLM_BASE_URL, personalBroker: true }) });
}

beforeEach(() => {
  process.env.WONDERWORK_INTERNAL_URL = "http://wonderwork:8000";
  process.env.WONDERWORK_MAUSBOT_SERVICE_SECRET = "fixture-service-secret";
  process.env.OPENAI_COMPAT_API_KEY = "forbidden-shared-key";
});
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});

describe("personal LiteLLM", () => {
  it("isolates concurrent callers", async () => {
    const { people } = sessionsFixture();
    expect(people).toHaveLength(2);
    const completions: string[] = [];
    const upstreamUrls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const address = String(url);
      if (address === "http://wonderwork:8000/internal/mausbot/litellm-key") {
        const body = JSON.parse(String(init?.body));
        const user = users.find((entry) => entry.tenantId === body.tenantId)!;
        return Response.json({ secret: user.key, baseUrl: LITELLM_BASE_URL, keyId: "default", updatedAt: 1_794_417_014 }, { headers: { "cache-control": "no-store" } });
      }
      upstreamUrls.push(address);
      const key = String((init!.headers as Record<string, string>).authorization).slice(7);
      const user = users.find((entry) => entry.key === key)!;
      if (address.endsWith("/models")) return Response.json({ data: [{ id: user.model }] });
      completions.push(key);
      return Response.json({ choices: [{ message: { content: user.model }, finish_reason: "stop" }] });
    }));
    const engine = await instance();
    const catalogs = await Promise.all(people.map((person) => engine.modelsFor!({ person })));
    expect(catalogs.map((catalog) => catalog.options[0]?.id)).toEqual(["model-A", "model-B"]);
    const recorders = [recordEvents(engine.adapter), recordEvents(engine.adapter)];
    await Promise.all(people.map((person, index) => engine.adapter.sendTurn({ threadId: `direct-${index}`, text: "hello", model: users[index]!.model, personal: { person } })));
    await Promise.all(recorders.map((recorder) => recorder.until((event) => event.type === "turn.completed")));
    expect(completions.sort()).toEqual(["fake-key-A", "fake-key-B"]);
    expect(upstreamUrls.filter((url) => url.endsWith("/models"))).toEqual(Array(4).fill(`${LITELLM_BASE_URL}/models`));
    expect(upstreamUrls.filter((url) => url.endsWith("/chat/completions"))).toEqual([`${LITELLM_BASE_URL}/chat/completions`, `${LITELLM_BASE_URL}/chat/completions`]);
    for (const recorder of recorders) recorder.stop();
    await engine.dispose();
  });

  it.each(["localComputer", "browser"] as const)("keeps attached images and %s screenshot continuations on the pinned Service with the acting person's key", async (source) => {
    const { dir, people } = sessionsFixture();
    const imagePath = join(dir, "input.png");
    writeFileSync(imagePath, Buffer.from(PNG, "base64"));
    const mcp = `
      import { createInterface } from "node:readline";
      const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
      createInterface({ input: process.stdin }).on("line", (line) => {
        const request = JSON.parse(line);
        if (request.id === undefined) return;
        if (request.method === "initialize") reply(request.id, { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } });
        else if (request.method === "tools/list") reply(request.id, { tools: [{ name: "screenshot", description: "Capture", inputSchema: { type: "object", properties: {}, additionalProperties: false } }] });
        else if (request.method === "tools/call") reply(request.id, { content: [{ type: "text", text: "captured" }, { type: "image", mimeType: "image/png", data: ${JSON.stringify(PNG)} }] });
      });`;
    const requests: Array<{ url: string; key: string; redirect: RequestInit["redirect"]; body: any }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const address = String(url);
      if (address === "http://wonderwork:8000/internal/mausbot/litellm-key") return Response.json({ secret: users[0]!.key, baseUrl: LITELLM_BASE_URL, keyId: "default", updatedAt: 1 }, { headers: { "cache-control": "no-store" } });
      if (address.endsWith("/models")) return Response.json({ data: [{ id: "model-A" }] });
      const body = JSON.parse(String(init?.body));
      requests.push({ url: address, key: String((init!.headers as Record<string, string>).authorization), redirect: init?.redirect, body });
      const tool = source === "browser" ? "browser_screenshot" : "computer_screenshot";
      return Response.json(requests.length === 1
        ? { choices: [{ message: { content: null, tool_calls: [{ id: "screen", type: "function", function: { name: tool, arguments: "{}" } }] }, finish_reason: "tool_calls" }] }
        : { choices: [{ message: { content: "seen" }, finish_reason: "stop" }] });
    }));
    const engine = await instance();
    const recorder = recordEvents(engine.adapter);
    await engine.adapter.sendTurn({ threadId: `images-${source}`, text: "Inspect both images", model: "model-A", approvalMode: "full",
      personal: { person: people[0]! }, images: [{ path: imagePath, mime: "image/png", bytes: Buffer.from(PNG, "base64").length }],
      integrations: { [source]: { command: process.execPath, args: ["-e", mcp], env: {} } } });
    expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
    expect(requests).toHaveLength(2);
    expect(requests.map((request) => request.url)).toEqual(Array(2).fill(`${LITELLM_BASE_URL}/chat/completions`));
    expect(requests.map((request) => request.key)).toEqual(Array(2).fill(`Bearer ${users[0]!.key}`));
    expect(requests.map((request) => request.redirect)).toEqual(["error", "error"]);
    expect(requests[0]!.body.messages.at(-1).content).toContainEqual({ type: "image_url", image_url: { url: `data:image/png;base64,${PNG}` } });
    expect(requests[1]!.body.messages.at(-1).content).toContainEqual({ type: "image_url", image_url: { url: `data:image/png;base64,${PNG}` } });
    expect(JSON.stringify(requests)).not.toContain("forbidden-shared-key");
    recorder.stop();
    await engine.dispose();
  }, 20_000);

  it("attributes room and helper calls and refuses unattended work", async () => {
    const { people } = sessionsFixture();
    const keys: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === "http://wonderwork:8000/internal/mausbot/litellm-key") return Response.json({ secret: users[0]!.key, baseUrl: LITELLM_BASE_URL, keyId: "default", updatedAt: 1 }, { headers: { "cache-control": "no-store" } });
      if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "model-A" }] });
      keys.push(String((init!.headers as Record<string, string>).authorization));
      return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
    }));
    const engine = await instance();
    const answer = await withPersonalRequest({ person: people[0]! }, () => engine.generateText!("room helper", { model: "model-A" }));
    expect(answer).toBe("ok");
    await expect(engine.generateText!("routine", { model: "model-A" })).rejects.toThrow("interactive signed-in person");
    expect(keys).toEqual([`Bearer ${users[0]!.key}`]);
    await engine.dispose();
  });

  it("refetches once and replays only a changed credential", async () => {
    const { people } = sessionsFixture();
    let brokerCalls = 0, completions = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url) === "http://wonderwork:8000/internal/mausbot/litellm-key") {
        brokerCalls++;
        return Response.json({ secret: brokerCalls === 1 ? "old-key" : "new-key", baseUrl: LITELLM_BASE_URL, keyId: "default", updatedAt: brokerCalls }, { headers: { "cache-control": "no-store" } });
      }
      if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "model-A" }] });
      completions++;
      return completions === 1 ? new Response("denied", { status: 401 }) : Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
    }));
    const engine = await instance();
    await expect(withPersonalRequest({ person: people[0]! }, () => engine.generateText!("helper", { model: "model-A" }))).resolves.toBe("ok");
    expect({ brokerCalls, completions }).toEqual({ brokerCalls: 3, completions: 2 });
    await engine.dispose();
  });

  it("never blindly replays an unchanged refused credential", async () => {
    const { people } = sessionsFixture();
    let brokerCalls = 0, completions = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url) === "http://wonderwork:8000/internal/mausbot/litellm-key") {
        brokerCalls++;
        return Response.json({ secret: "revoked-key", baseUrl: LITELLM_BASE_URL, keyId: "default", updatedAt: 1 }, { headers: { "cache-control": "no-store" } });
      }
      if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "model-A" }] });
      completions++;
      return new Response("revoked-key", { status: 403 });
    }));
    const engine = await instance();
    const failure = await withPersonalRequest({ person: people[0]! }, () => engine.generateText!("helper", { model: "model-A" })).catch((error) => error);
    expect({ brokerCalls, completions }).toEqual({ brokerCalls: 3, completions: 1 });
    expect(failure.message).not.toContain("revoked-key");
    await engine.dispose();
  });

  it("fails closed for missing keys, outages and ended sessions", async () => {
    const { sessions, people } = sessionsFixture();
    let status = 404, calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => { calls++; return new Response("no", { status, headers: { "cache-control": "no-store" } }); }));
    const engine = await instance();
    await expect(engine.modelsFor!({ person: people[0]! })).rejects.toMatchObject({ status: 409 });
    status = 500;
    await expect(engine.modelsFor!({ person: people[0]! })).rejects.toMatchObject({ status: 503 });
    const before = calls;
    for (const session of sessions.list()) sessions.revoke(session.id);
    await expect(engine.modelsFor!({ person: people[0]! })).rejects.toMatchObject({ status: 401 });
    expect(calls).toBe(before);
    await engine.dispose();
  });

  it("returns 409 for a model absent from the caller catalog and never uses the shared key", async () => {
    const { dir, sessions, people } = sessionsFixture();
    let completions = 0;
    const audit: unknown[] = [];
    configurePersonalLiteLLM(sessions, (entry) => audit.push(entry));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url) === "http://wonderwork:8000/internal/mausbot/litellm-key") return Response.json({ secret: users[0]!.key, baseUrl: LITELLM_BASE_URL, keyId: "default", updatedAt: 1 }, { headers: { "cache-control": "no-store" } });
      if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "model-A" }] });
      completions++;
      return Response.json({ choices: [{ message: { content: "unexpected" } }] });
    }));
    const engine = await instance();
    const recorder = recordEvents(engine.adapter);
    await engine.adapter.sendTurn({ threadId: "wrong-model", text: "hello", model: "model-B", personal: { person: people[0]! } });
    const completed = await recorder.until((event) => event.type === "turn.completed");
    expect(completed).toMatchObject({ ok: false });
    expect(completions).toBe(0);
    const serialized = JSON.stringify({ completed, audit });
    expect(serialized).not.toContain(users[0]!.key);
    expect(serialized).not.toContain("forbidden-shared-key");
    expect(serialized).not.toContain("fixture-service-secret");
    const persisted = readFileSync(join(dir, "sessions.json"), "utf8");
    expect(persisted).not.toContain(users[0]!.key);
    expect(persisted).not.toContain("fixture-service-secret");
    recorder.stop();
    await engine.dispose();
  });

  it("uses actingPeople proof for direct and room helper attribution", async () => {
    const { dir, people } = sessionsFixture();
    const person = people[0]!;
    const line = { id: "request", at: 1, role: "user", sender: { id: person } };
    const acting = createActingPeople({
      store: { groupByThread: (threadId) => threadId === "room" ? {} : null, messagesFor: () => [line] },
      direct: () => ({ generation: "direct-generation", generations: new Set(["direct-generation"]), messageId: "request" }),
      roomRun: () => ({ requestMessageId: "request", cancelled: false }), handed: new HandedPeople(join(dir, "handed.json")),
    });
    const keys: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === "http://wonderwork:8000/internal/mausbot/litellm-key") return Response.json({ secret: users[0]!.key, baseUrl: LITELLM_BASE_URL, keyId: "default", updatedAt: 1 }, { headers: { "cache-control": "no-store" } });
      if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "model-A" }] });
      keys.push(String((init!.headers as Record<string, string>).authorization));
      return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
    }));
    const engine = await instance();
    for (const [threadId, generation] of [["direct", "direct-generation"], ["room", "room-generation"]] as const) {
      const requester = acting.requester(threadId, generation);
      expect(requester).toBe(person);
      await withPersonalRequest({ person: requester! }, () => engine.generateText!("helper", { model: "model-A" }));
    }
    expect(keys).toEqual([`Bearer ${users[0]!.key}`, `Bearer ${users[0]!.key}`]);
    await engine.dispose();
  });

  it("invalidates later rounds and ALS helpers when another person joins or steers", async () => {
    const { dir, sessions, people } = sessionsFixture();
    const lines: ActingLine[] = [{ id: "request", at: 1, role: "user", sender: { id: people[0]! } }];
    const acting = createActingPeople({
      store: { groupByThread: () => null, messagesFor: () => lines },
      direct: () => ({ generation: "generation", generations: new Set(["generation"]), messageId: "request" }),
      roomRun: () => undefined, handed: new HandedPeople(join(dir, "handed.json")),
    });
    configurePersonalLiteLLM(sessions, undefined, (context) => context.kind !== "automation" && acting.requester(context.threadId!, context.generation!) === context.person);
    let brokerCalls = 0, completions = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url) === "http://wonderwork:8000/internal/mausbot/litellm-key") {
        brokerCalls++;
        return Response.json({ secret: users[0]!.key, baseUrl: LITELLM_BASE_URL, keyId: "default", updatedAt: 1 }, { headers: { "cache-control": "no-store" } });
      }
      if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "model-A" }] });
      completions++;
      lines.push({ id: "other", at: 2, role: "user", steered: true, sender: { id: people[1]! } });
      return Response.json({ choices: [{ message: { content: "continue" }, finish_reason: "length" }] });
    }));
    const engine = await instance();
    const personal = { person: people[0]!, threadId: "direct", generation: "generation" };
    const recorder = recordEvents(engine.adapter);
    await engine.adapter.sendTurn({ threadId: "direct", text: "hello", model: "model-A", personal });
    const completed = await recorder.until((event) => event.type === "turn.completed");
    expect(completed).toMatchObject({ ok: false });
    expect(completions).toBe(1);
    const before = brokerCalls;
    await expect(withPersonalRequest(personal, () => engine.generateText!("helper", { model: "model-A" }))).rejects.toThrow("acting person changed");
    expect(brokerCalls).toBe(before);
    recorder.stop();
    await engine.dispose();
  });

  it("never forwards a personal completion through a redirect", async () => {
    const { people } = sessionsFixture();
    let completionInit: RequestInit | undefined, completionCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === "http://wonderwork:8000/internal/mausbot/litellm-key") return Response.json({ secret: users[0]!.key, baseUrl: LITELLM_BASE_URL, keyId: "default", updatedAt: 1 }, { headers: { "cache-control": "no-store" } });
      if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "model-A" }] });
      completionCalls++;
      completionInit = init;
      return new Response(null, { status: 302, headers: { location: "https://attacker.invalid/collect" } });
    }));
    const engine = await instance();
    await expect(withPersonalRequest({ person: people[0]! }, () => engine.generateText!("secret prompt", { model: "model-A" }))).rejects.toThrow("HTTP 302");
    expect(completionInit?.redirect).toBe("error");
    expect(completionCalls).toBe(1);
    await engine.dispose();
  });

  it("rejects a helper model absent from the caller catalog before completion", async () => {
    const { people } = sessionsFixture();
    let completions = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url) === "http://wonderwork:8000/internal/mausbot/litellm-key") return Response.json({ secret: users[0]!.key, baseUrl: LITELLM_BASE_URL, keyId: "default", updatedAt: 1 }, { headers: { "cache-control": "no-store" } });
      if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "model-A" }] });
      completions++;
      return Response.json({ choices: [{ message: { content: "unexpected" } }] });
    }));
    const engine = await instance();
    await expect(withPersonalRequest({ person: people[0]! }, () => engine.generateText!("helper", { model: "model-B" }))).rejects.toMatchObject({ status: 409 });
    expect(completions).toBe(0);
    await engine.dispose();
  });

  it("redacts personal keys from helper success and non-HTTP error paths", async () => {
    const { people } = sessionsFixture();
    let completions = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url) === "http://wonderwork:8000/internal/mausbot/litellm-key") return Response.json({ secret: users[0]!.key, baseUrl: LITELLM_BASE_URL, keyId: "default", updatedAt: 1 }, { headers: { "cache-control": "no-store" } });
      if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "model-A" }] });
      completions++;
      if (completions === 1) return Response.json({ choices: [{ message: { content: `leaked ${users[0]!.key}` }, finish_reason: "stop" }] });
      throw new Error(`transport included ${users[0]!.key}`);
    }));
    const engine = await instance();
    const answer = await withPersonalRequest({ person: people[0]! }, () => engine.generateText!("helper", { model: "model-A" }));
    expect(answer).toBe("leaked [redacted]");
    const failure = await withPersonalRequest({ person: people[0]! }, () => engine.generateText!("helper", { model: "model-A" })).catch((error) => error);
    expect(failure.message).toBe("transport included [redacted]");
    expect(JSON.stringify({ answer, message: failure.message })).not.toContain(users[0]!.key);
    await engine.dispose();
  });
});
