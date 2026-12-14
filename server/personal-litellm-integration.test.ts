import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenAICompatDriver } from "./drivers/openai-compat.ts";
import { personKey } from "./person-key.ts";
import { configurePersonalLiteLLM, withPersonalRequest } from "./personal-litellm.ts";
import { SessionRegistry } from "./sessions.ts";
import { recordEvents } from "./testing/events.ts";
import { createActingPeople, HandedPeople } from "./host/acting-person.ts";

const dirs: string[] = [];
const issuer = "https://login.microsoftonline.com/tenant/v2.0";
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
    config: OpenAICompatDriver.decodeConfig({ url: "https://litellm.musixmatch.com/v1", personalBroker: true }) });
}

beforeEach(() => {
  process.env.WONDERWORK_INTERNAL_URL = "https://wonderwork.test";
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
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const address = String(url);
      if (address.includes("wonderwork.test")) {
        const body = JSON.parse(String(init?.body));
        const user = users.find((entry) => entry.tenantId === body.tenantId)!;
        return Response.json({ secret: user.key, baseUrl: "https://litellm.musixmatch.com/v1", keyId: "active", updatedAt: "1" }, { headers: { "cache-control": "no-store" } });
      }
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
    for (const recorder of recorders) recorder.stop();
    await engine.dispose();
  });

  it("attributes room and helper calls and refuses unattended work", async () => {
    const { people } = sessionsFixture();
    const keys: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes("wonderwork.test")) return Response.json({ secret: users[0]!.key, baseUrl: "https://litellm.musixmatch.com/v1", keyId: "active", updatedAt: "1" }, { headers: { "cache-control": "no-store" } });
      keys.push(String((init!.headers as Record<string, string>).authorization));
      if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "model-A" }] });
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
      if (String(url).includes("wonderwork.test")) {
        brokerCalls++;
        return Response.json({ secret: brokerCalls === 1 ? "old-key" : "new-key", baseUrl: "https://litellm.musixmatch.com/v1", keyId: "active", updatedAt: String(brokerCalls) }, { headers: { "cache-control": "no-store" } });
      }
      completions++;
      return completions === 1 ? new Response("denied", { status: 401 }) : Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
    }));
    const engine = await instance();
    await expect(withPersonalRequest({ person: people[0]! }, () => engine.generateText!("helper", { model: "model-A" }))).resolves.toBe("ok");
    expect({ brokerCalls, completions }).toEqual({ brokerCalls: 2, completions: 2 });
    await engine.dispose();
  });

  it("never blindly replays an unchanged refused credential", async () => {
    const { people } = sessionsFixture();
    let brokerCalls = 0, completions = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url).includes("wonderwork.test")) {
        brokerCalls++;
        return Response.json({ secret: "revoked-key", baseUrl: "https://litellm.musixmatch.com/v1", keyId: "active", updatedAt: "1" }, { headers: { "cache-control": "no-store" } });
      }
      completions++;
      return new Response("revoked-key", { status: 403 });
    }));
    const engine = await instance();
    const failure = await withPersonalRequest({ person: people[0]! }, () => engine.generateText!("helper", { model: "model-A" })).catch((error) => error);
    expect({ brokerCalls, completions }).toEqual({ brokerCalls: 2, completions: 1 });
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
      if (String(url).includes("wonderwork.test")) return Response.json({ secret: users[0]!.key, baseUrl: "https://litellm.musixmatch.com/v1", keyId: "active", updatedAt: "1" }, { headers: { "cache-control": "no-store" } });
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
      if (String(url).includes("wonderwork.test")) return Response.json({ secret: users[0]!.key, baseUrl: "https://litellm.musixmatch.com/v1", keyId: "active", updatedAt: "1" }, { headers: { "cache-control": "no-store" } });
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
});
