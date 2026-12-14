import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { personKey } from "./person-key.ts";
import {
  LITELLM_BASE_URL, WONDERWORK_BROKER_BASE_URL, WonderWorkLiteLLMBroker, wonderWorkServiceToken,
} from "./personal-litellm.ts";
import { SessionRegistry } from "./sessions.ts";

const dirs: string[] = [];
const saved = { url: process.env.WONDERWORK_INTERNAL_URL, secret: process.env.WONDERWORK_MAUSBOT_SERVICE_SECRET, shared: process.env.OPENAI_COMPAT_API_KEY };
const ISSUER = "https://login.microsoftonline.com/tenant/v2.0";
const A = { tenantId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", objectId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab" };
const KEY_A = "fake-litellm-key-A-not-real";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "omb-personal-litellm-")); dirs.push(dir);
  const sessions = new SessionRegistry({ file: join(dir, "sessions.json") });
  const a = sessions.issueEntra({ label: "A", issuer: ISSUER, ...A, email: "a@example.test", role: "admin" });
  return { dir, sessions, a: personKey(a.session) };
}

function okJson(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

beforeEach(() => {
  process.env.WONDERWORK_INTERNAL_URL = WONDERWORK_BROKER_BASE_URL;
  process.env.WONDERWORK_MAUSBOT_SERVICE_SECRET = "fixture-service-secret";
  process.env.OPENAI_COMPAT_API_KEY = "forbidden-shared-key";
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of Object.entries({ WONDERWORK_INTERNAL_URL: saved.url, WONDERWORK_MAUSBOT_SERVICE_SECRET: saved.secret, OPENAI_COMPAT_API_KEY: saved.shared })) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("WWMB PR15 contract", () => {
  it("matches the fixed domain-separated 60-second vector", () => {
    expect(wonderWorkServiceToken("fixture-service-secret", 1_700_000_000)).toBe("eyJhbGciOiJIUzI1NiIsInR5cCI6IldXTUIifQ.eyJpc3MiOiJtYXVzYm90Iiwic3ViIjoibWF1c2JvdCIsImF1ZCI6IndvbmRlcndvcmstbWF1c2JvdC1saXRlbGxtLWJyb2tlciIsInNjb3BlIjoibGl0ZWxsbTpyZWFkIiwiaWF0IjoxNzAwMDAwMDAwLCJleHAiOjE3MDAwMDAwNjB9.dqSij_zzAyqpfQbEVT9nyhLNpwJVAMD0rlBFWXFk7xA");
    const [header, claims] = wonderWorkServiceToken("x", 10).split(".");
    expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({ alg: "HS256", typ: "WWMB" });
    expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toEqual({ iss: "mausbot", sub: "mausbot", aud: "wonderwork-mausbot-litellm-broker", scope: "litellm:read", iat: 10, exp: 70 });
  });

  it("accepts the exact live broker response and posts only verified ids", async () => {
    const { sessions, a } = fixture();
    let init: RequestInit | undefined;
    let address = "";
    const broker = new WonderWorkLiteLLMBroker(sessions, { now: () => 1_700_000_000_000, fetch: async (url, request) => {
      address = String(url);
      init = request;
      return okJson({ secret: KEY_A, baseUrl: LITELLM_BASE_URL, keyId: "default", updatedAt: 1_794_417_014 });
    } });
    await expect(broker.resolve({ person: a })).resolves.toEqual({ secret: KEY_A, baseUrl: LITELLM_BASE_URL, keyId: "default", updatedAt: 1_794_417_014 });
    expect(address).toBe("http://wonderwork:8000/internal/mausbot/litellm-key");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    expect(init?.headers).not.toHaveProperty("x-forwarded-for");
    const body = JSON.parse(String(init?.body));
    expect(body).toEqual({ tenantId: A.tenantId, objectId: A.objectId, requestId: expect.any(String) });
    expect(body.requestId.length).toBeLessThanOrEqual(200);
    expect(String(init?.headers && (init.headers as Record<string, string>).authorization)).toBe(`Bearer ${wonderWorkServiceToken("fixture-service-secret", 1_700_000_000)}`);
  });

  it("pins the canonical URL and accepts trailing slashes only", async () => {
    expect(LITELLM_BASE_URL).toBe("http://litellm.litellm.svc.cluster.local:4000/v1");
    const { sessions, a } = fixture();
    const broker = new WonderWorkLiteLLMBroker(sessions, { fetch: async () => okJson({ secret: KEY_A, baseUrl: `${LITELLM_BASE_URL}/`, keyId: "default", updatedAt: 0 }) });
    await expect(broker.resolve({ person: a })).resolves.toMatchObject({ baseUrl: `${LITELLM_BASE_URL}/`, updatedAt: 0 });
  });

  it.each(["1794417014", -1, 1.5, null, true, [], {}])("rejects invalid updatedAt value %j", async (updatedAt) => {
    const { sessions, a } = fixture();
    const broker = new WonderWorkLiteLLMBroker(sessions, { fetch: async () => okJson({ secret: KEY_A, baseUrl: LITELLM_BASE_URL, keyId: "default", updatedAt }) });
    await expect(broker.resolve({ person: a })).rejects.toMatchObject({ status: 502, message: "Personal credential service returned an invalid response." });
  });

  it.each([
    "https://litellm.musixmatch.com/v1",
    "http://evil.test/v1",
    "http://litellm.litellm.svc.cluster.local:4001/v1",
    "http://user@litellm.litellm.svc.cluster.local:4000/v1",
    "http://litellm.litellm.svc.cluster.local:4000/v1?key=secret",
    "http://litellm.litellm.svc.cluster.local:4000/v1#fragment",
  ])("rejects unexpected upstream URL %s", async (baseUrl) => {
    const { sessions, a } = fixture();
    const broker = new WonderWorkLiteLLMBroker(sessions, { fetch: async () => okJson({ secret: KEY_A, baseUrl, keyId: "default", updatedAt: 1 }) });
    await expect(broker.resolve({ person: a })).rejects.toMatchObject({ status: 502, message: "Personal credential service returned an unexpected LiteLLM address." });
  });

  it.each(["", "/", "///"])("normalizes the pinned broker trailing slash %j", async (suffix) => {
    const { sessions, a } = fixture();
    process.env.WONDERWORK_INTERNAL_URL = `${WONDERWORK_BROKER_BASE_URL}${suffix}`;
    let address = "";
    const broker = new WonderWorkLiteLLMBroker(sessions, { fetch: async (url) => {
      address = String(url);
      return okJson({ secret: KEY_A, baseUrl: LITELLM_BASE_URL, keyId: "default", updatedAt: 1 });
    } });
    await expect(broker.resolve({ person: a })).resolves.toMatchObject({ secret: KEY_A });
    expect(address).toBe("http://wonderwork:8000/internal/mausbot/litellm-key");
  });

  it.each([
    "http://evil.test:8000",
    "http://wonderwork.evil.test:8000",
    "http://wonderwork:8001",
    "http://wonderwork:8443",
    "http://wonderwork:8000/other",
    "http://user:pass@wonderwork:8000",
    "http://wonderwork:8000@evil.test",
    "http://wonderwork:8000?key=secret",
    "http://wonderwork:8000#fragment",
    "https://wonderwork:8000",
    "https://wonderwork:8443",
    "https://wonderwork.example.test",
  ])("rejects noncanonical broker address %s before any request", async (address) => {
    const { sessions, a } = fixture();
    process.env.WONDERWORK_INTERNAL_URL = address;
    let called = false;
    const broker = new WonderWorkLiteLLMBroker(sessions, { fetch: async () => { called = true; return okJson({}); } });
    await expect(broker.resolve({ person: a })).rejects.toMatchObject({ status: 503 });
    expect(called).toBe(false);
  });

  it("requires no-store on the exact HTTP broker response", async () => {
    const { sessions, a } = fixture();
    const noStore = new WonderWorkLiteLLMBroker(sessions, { fetch: async () => Response.json({ secret: KEY_A, baseUrl: LITELLM_BASE_URL, keyId: "default", updatedAt: 1 }) });
    await expect(noStore.resolve({ person: a })).rejects.toMatchObject({ status: 502, message: "Personal credential service returned an unsafe cache policy." });
  });

  it("uses only the dedicated MausBot service secret", async () => {
    const { sessions, a } = fixture();
    delete process.env.WONDERWORK_MAUSBOT_SERVICE_SECRET;
    process.env.WONDERWORK_INTERNAL_SECRET = "forbidden-legacy-secret";
    let called = false;
    const broker = new WonderWorkLiteLLMBroker(sessions, { fetch: async () => { called = true; return new Response(); } });
    await expect(broker.resolve({ person: a })).rejects.toMatchObject({ status: 503 });
    expect(called).toBe(false);
    delete process.env.WONDERWORK_INTERNAL_SECRET;
  });
});
