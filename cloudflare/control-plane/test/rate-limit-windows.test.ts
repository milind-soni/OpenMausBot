import { env } from "cloudflare:workers";
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { createAuth } from "../src/auth";
import { readConfig } from "../src/config";
import { createWorker } from "../src/index";
import { INSTALLATION_PUSH_STORE, MACHINE_PUSH_STORE, PUSH_REGISTER_LIMIT, PUSH_SEND_LIMIT, type PushStore } from "../src/push";
import { CLOUD_HOME_FLEET_REGISTER_LIMIT, CLOUD_HOME_FLEET_SEND_LIMIT, CLOUD_HOME_SEND_LIMIT, FLEET_ID } from "../src/push-cloud-homes";
import { RELAY_TOKEN_LIMIT } from "../src/relay";

const HOUR_MS = 60 * 60 * 1_000;
const SECRET = "admin-push-relay-secret-0123456789abcdef";
const MACHINE = "cm_home_one";
const registration = { v: 1, token: "a1".repeat(32), environment: "production" };
const alert = { v: 1, token: registration.token, notification: { kind: "approval", title: "Approve", botId: "bot_1", botName: "Scout", threadId: "th_1" } };

const cloudflareDown = (async () => new Response('{"success":false,"errors":[]}', { status: 500 })) as typeof fetch;
const apnsAccepts = (async () => new Response(null, { status: 200 })) as typeof fetch;
const worker = createWorker(cloudflareDown, apnsAccepts);

function base64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

async function limitsEnv(): Promise<Env> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const key = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey) as ArrayBuffer);
  return {
    ...env,
    APNS_KEY_ID: "KEY1234567",
    APNS_TEAM_ID: "TEAM123456",
    APNS_BUNDLE_ID: "com.example.mausbot",
    APNS_PRIVATE_KEY: `-----BEGIN PRIVATE KEY-----\n${base64(key).match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----`,
    APNS_ENVIRONMENTS: "production",
    CLOUD_HOME_PUSH_SECRET: SECRET,
    RELAY_ROLLOUT_PERCENT: "100",
    RELAY_TOKEN_SIGNING_KEY: base64(crypto.getRandomValues(new Uint8Array(32))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
  } as unknown as Env;
}

async function post(testEnv: Env, path: string, body: unknown, token?: string): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json" });
  if (token) headers.set("authorization", `Bearer ${token}`);
  const ctx = createExecutionContext();
  const request = new Request(`https://auth.openmausbot.test${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  const response = await worker.fetch(request, testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

async function installation(testEnv: Env) {
  const email = "windows@example.test";
  const ctx = createExecutionContext();
  const auth = createAuth(env, ctx, readConfig(env), crypto.randomUUID());
  const otp = await auth.api.createVerificationOTP({ body: { email, type: "sign-in" } });
  await waitOnExecutionContext(ctx);
  const signedIn = await post(testEnv, "/api/auth/sign-in/email-otp", { email, name: "Owner", otp });
  const created = await post(testEnv, "/v1/installations", { clientInstanceId: crypto.randomUUID(), name: "Test computer", platform: "linux" }, signedIn.headers.get("set-auth-token")!);
  expect(created.status).toBe(201);
  const { credential, installation: { id } } = await created.json<{ credential: string; installation: { id: string } }>();
  return { credential, id };
}

async function runScheduled(testEnv: Env) {
  const ctx = createExecutionContext();
  worker.scheduled(createScheduledController(), testEnv, ctx);
  await waitOnExecutionContext(ctx);
}

interface CountedRequest {
  name: string;
  store: PushStore;
  path: string;
  body: unknown;
  action: string;
  limit: number;
  /** The window that fills up, when not the caller's own. */
  owner?: string;
  register?: string;
}

const installationPath = "/v1/installations/self";
const homePath = `/v1/cloud-homes/${MACHINE}/push`;
const requests: CountedRequest[] = [
  { name: "relay tokens", store: INSTALLATION_PUSH_STORE, path: `${installationPath}/relay-token`, body: { appVersion: "0.1.150", devices: { e2e: 1, legacy: 0 } }, action: "relay_token", limit: RELAY_TOKEN_LIMIT },
  { name: "endpoint reconciles", store: INSTALLATION_PUSH_STORE, path: `${installationPath}/endpoint`, body: {}, action: "reconcile_endpoint", limit: 20 },
  { name: "an installation's push registrations", store: INSTALLATION_PUSH_STORE, path: `${installationPath}/push/register`, body: registration, action: "push_register", limit: PUSH_REGISTER_LIMIT },
  { name: "an installation's push sends", store: INSTALLATION_PUSH_STORE, path: `${installationPath}/push/send`, body: { ...alert, pairing: "pair-tag-1" }, action: "push_send", limit: PUSH_SEND_LIMIT, register: `${installationPath}/push/register` },
  { name: "a Cloud home's push sends", store: MACHINE_PUSH_STORE, path: `${homePath}/send`, body: alert, action: "push_send", limit: CLOUD_HOME_SEND_LIMIT, register: `${homePath}/register` },
  { name: "the fleet's push registrations", store: MACHINE_PUSH_STORE, path: `${homePath}/register`, body: registration, action: "push_register", limit: CLOUD_HOME_FLEET_REGISTER_LIMIT, owner: FLEET_ID },
  { name: "the fleet's push sends", store: MACHINE_PUSH_STORE, path: `${homePath}/send`, body: alert, action: "push_send", limit: CLOUD_HOME_FLEET_SEND_LIMIT, owner: FLEET_ID, register: `${homePath}/register` },
];

describe("hourly rate-limit windows", () => {
  it.each(requests)("count, refuse and reset $name, whatever the age of the row", async ({ store, path, body, action, limit, owner, register }) => {
    const testEnv = await limitsEnv();
    const caller = store === MACHINE_PUSH_STORE ? { credential: SECRET, id: MACHINE } : await installation(testEnv);
    const rowOwner = owner ?? caller.id;
    const take = async () => (await post(testEnv, path, body, caller.credential)).status;
    const read = () => env.DB.prepare(`SELECT window_started_at, attempts, updated_at FROM ${store.limits} WHERE ${store.owner} = ? AND action = ?`)
      .bind(rowOwner, action).first<{ window_started_at: number; attempts: number; updated_at: number }>();
    const age = (windowStartedAt: number, attempts: number, updatedAt: number) =>
      env.DB.prepare(`UPDATE ${store.limits} SET window_started_at = ?, attempts = ?, updated_at = ? WHERE ${store.owner} = ? AND action = ?`)
        .bind(windowStartedAt, attempts, updatedAt, rowOwner, action).run();
    if (register) expect((await post(testEnv, register, registration, caller.credential)).status).toBe(200);

    expect(await take()).not.toBe(429);
    expect(await read()).toMatchObject({ attempts: 1 });

    const createdAt = Date.now() - 48 * HOUR_MS;
    const live = Date.now() - HOUR_MS + 5 * 60_000;
    await age(live, limit - 1, createdAt);
    expect(await take()).not.toBe(429);
    const full = { window_started_at: live, attempts: limit, updated_at: createdAt };
    expect(await read()).toEqual(full);

    await runScheduled(testEnv);
    expect(await take()).toBe(429);
    expect(await read()).toEqual(full);

    await age(Date.now() - HOUR_MS, limit, createdAt);
    const resetFrom = Date.now();
    expect(await take()).not.toBe(429);
    const reset = await read();
    expect(reset).toMatchObject({ attempts: 1, updated_at: createdAt });
    expect(reset!.window_started_at).toBeGreaterThanOrEqual(resetFrom);

    await runScheduled(testEnv);
    expect(await take()).not.toBe(429);
    expect(await read()).toEqual({ ...reset, attempts: 2 });
  });
});
