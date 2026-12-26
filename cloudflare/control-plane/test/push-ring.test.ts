import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { createAuth } from "../src/auth";
import { readConfig } from "../src/config";
import { createWorker } from "../src/index";
import { forgetFcmAccessToken } from "../src/push-fcm";

const BASE_URL = "https://auth.openmausbot.test";
const CALL_TOKEN = "ca".repeat(32);
const ALERT_TOKEN = "a1".repeat(32);
const FCM_TOKEN = `cXyZ_1234567890-abc:APA91b${"F".repeat(140)}`;

type TestWorker = ReturnType<typeof createWorker>;
interface Call { url: string; headers: Record<string, string>; text: string }

function fakeProviders() {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const headers: Record<string, string> = {};
    request.headers.forEach((value, name) => {
      headers[name] = value;
    });
    calls.push({ url: request.url, headers, text: new TextDecoder().decode(await request.arrayBuffer()) });
    const host = new URL(request.url).host;
    if (host === "oauth2.googleapis.com") return Response.json({ access_token: "ya29.test", expires_in: 3599 });
    return new Response(host === "fcm.googleapis.com" ? "{}" : null, { status: 200 });
  }) as typeof fetch;
  const apns = () => calls.filter((call) => call.url.includes("push.apple.com"));
  const fcm = () => calls.filter((call) => call.url.includes("fcm.googleapis.com"));
  return { calls, fetch: fetchImpl, apns, fcm };
}

function pem(bytes: ArrayBuffer): string {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return `-----BEGIN PRIVATE KEY-----\n${btoa(binary).match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----`;
}

async function pushEnv(): Promise<Env> {
  const ec = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const rsa = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  return {
    ...env,
    APNS_KEY_ID: "KEY1234567",
    APNS_TEAM_ID: "TEAM123456",
    APNS_BUNDLE_ID: "com.example.mausbot",
    APNS_PRIVATE_KEY: pem(await crypto.subtle.exportKey("pkcs8", ec.privateKey) as ArrayBuffer),
    FCM_SERVICE_ACCOUNT: JSON.stringify({ project_id: "mausbot-test-1", client_email: "push@mausbot-test-1.iam.gserviceaccount.com", private_key: pem(await crypto.subtle.exportKey("pkcs8", rsa.privateKey) as ArrayBuffer) }),
  } as unknown as Env;
}

async function call(worker: TestWorker, environment: Env, path: string, options: { body?: unknown; token?: string } = {}) {
  const headers = new Headers();
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  if (options.body !== undefined) headers.set("content-type", "application/json");
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`${BASE_URL}${path}`, { method: "POST", headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) }), environment, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

async function installation(worker: TestWorker, environment: Env, email: string) {
  const ctx = createExecutionContext();
  const auth = createAuth(env, ctx, readConfig(env), crypto.randomUUID());
  const otp = await auth.api.createVerificationOTP({ body: { email, type: "sign-in" } });
  await waitOnExecutionContext(ctx);
  const signedIn = await call(worker, environment, "/api/auth/sign-in/email-otp", { body: { email, name: "Push owner", otp } });
  const created = await call(worker, environment, "/v1/installations", {
    token: signedIn.headers.get("set-auth-token")!,
    body: { clientInstanceId: crypto.randomUUID(), name: "Test computer", platform: "linux" },
  });
  return (await created.json<{ credential: string }>()).credential;
}

const ringOf = (overrides: Record<string, unknown> = {}) => ({
  id: "ring_1", botId: "bot_1", botName: "Scout", threadId: "th_1", pairing: "pair_abc123", expiresAt: Date.now() + 30_000, ...overrides,
});

const register = (worker: TestWorker, environment: Env, credential: string, body: Record<string, unknown>) =>
  call(worker, environment, "/v1/installations/self/push/register", { token: credential, body: { v: 1, environment: "production", ...body } });
const ring = (worker: TestWorker, environment: Env, credential: string, body: Record<string, unknown>) =>
  call(worker, environment, "/v1/installations/self/push/ring", { token: credential, body: { v: 1, ring: ringOf(), ...body } });

describe("rings by push", () => {
  beforeEach(() => forgetFcmAccessToken());

  it("rings an iPhone through APNs voip on the .voip topic, names and ids only, expiring with the ring", async () => {
    const environment = await pushEnv();
    const providers = fakeProviders();
    const worker = createWorker(fetch, providers.fetch);
    const credential = await installation(worker, environment, "ring-apns@example.test");
    expect((await register(worker, environment, credential, { purpose: "call", token: CALL_TOKEN })).status).toBe(200);
    const expiresAt = Date.now() + 30_000;
    expect((await ring(worker, environment, credential, { token: CALL_TOKEN, platform: "apns", ring: ringOf({ expiresAt }) })).status).toBe(202);

    const [sent] = providers.apns();
    expect(sent!.url).toBe(`https://api.push.apple.com/3/device/${CALL_TOKEN}`);
    expect(sent!.headers).toMatchObject({ "apns-push-type": "voip", "apns-topic": "com.example.mausbot.voip", "apns-priority": "10", "apns-expiration": String(Math.floor(expiresAt / 1_000)) });
    expect(JSON.parse(sent!.text)).toEqual({
      omb: { v: 1, kind: "call", id: "ring_1", botId: "bot_1", botName: "Scout", threadId: "th_1", pairing: "pair_abc123", expiresAt },
    });
  });

  it("rings an Android phone with a high-priority data message that dies with the ring", async () => {
    const environment = await pushEnv();
    const providers = fakeProviders();
    const worker = createWorker(fetch, providers.fetch);
    const credential = await installation(worker, environment, "ring-fcm@example.test");
    await register(worker, environment, credential, { platform: "fcm", token: FCM_TOKEN, environment: undefined });
    const expiresAt = Date.now() + 30_000;
    expect((await ring(worker, environment, credential, { token: FCM_TOKEN, platform: "fcm", ring: ringOf({ expiresAt }) })).status).toBe(202);

    const message = (JSON.parse(providers.fcm()[0]!.text) as { message: { token: string; data: Record<string, string>; android: { priority: string; ttl: string } } }).message;
    expect(message.token).toBe(FCM_TOKEN);
    expect(message.android.priority).toBe("HIGH");
    expect(Number(message.android.ttl.replace(/s$/, ""))).toBeLessThanOrEqual(30);
    expect(message.data.type).toBe("call");
    expect(JSON.parse(message.data.body!)).toEqual({ v: 1, kind: "call", id: "ring_1", botId: "bot_1", botName: "Scout", threadId: "th_1", pairing: "pair_abc123", expiresAt });
    expect(Object.keys(message.data).sort()).toEqual(["body", "type"]);
  });

  it("rings only a call token on iPhone, and never sends an alert to one", async () => {
    const environment = await pushEnv();
    const providers = fakeProviders();
    const worker = createWorker(fetch, providers.fetch);
    const credential = await installation(worker, environment, "ring-purpose@example.test");
    await register(worker, environment, credential, { purpose: "call", token: CALL_TOKEN });
    await register(worker, environment, credential, { token: ALERT_TOKEN });
    await register(worker, environment, credential, { platform: "fcm", token: FCM_TOKEN, environment: undefined });
    expect((await ring(worker, environment, credential, { token: ALERT_TOKEN, platform: "apns" })).status).toBe(404);
    // The platform named must be the one the token was registered for.
    expect((await ring(worker, environment, credential, { token: CALL_TOKEN, platform: "fcm" })).status).toBe(404);
    expect((await ring(worker, environment, credential, { token: FCM_TOKEN, platform: "apns" })).status).toBe(404);
    const alert = await call(worker, environment, "/v1/installations/self/push/send", {
      token: credential,
      body: { v: 1, token: CALL_TOKEN, notification: { kind: "done", title: "Scout finished", botId: "bot_1", botName: "Scout", threadId: "th_1" } },
    });
    expect(alert.status).toBe(404);
    expect(providers.calls).toEqual([]);
    expect((await register(worker, environment, credential, { platform: "fcm", purpose: "call", token: FCM_TOKEN, environment: undefined })).status).toBe(400);
  });

  it("refuses a reason, message text, an over or a far-off ring", async () => {
    const environment = await pushEnv();
    const providers = fakeProviders();
    const worker = createWorker(fetch, providers.fetch);
    const credential = await installation(worker, environment, "ring-strict@example.test");
    await register(worker, environment, credential, { purpose: "call", token: CALL_TOKEN });
    for (const body of [
      { ring: ringOf({ reason: "Your build finished" }) },
      { ring: ringOf({ botName: "Scout\nhere" }) },
      { ring: ringOf({ expiresAt: Date.now() - 1_000 }) },
      { ring: ringOf({ expiresAt: Date.now() + 10 * 60_000 }) },
      { message: "hello" },
      { platform: "webpush" },
    ]) {
      expect((await ring(worker, environment, credential, { token: CALL_TOKEN, platform: "apns", ...body })).status, JSON.stringify(body)).toBe(400);
    }
    expect(providers.calls).toEqual([]);
  });
});
