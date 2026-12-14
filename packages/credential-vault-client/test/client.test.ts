import assert from "node:assert/strict";
import test from "node:test";
import {
  CredentialVaultError,
  createCredentialVaultClient,
  type CredentialVaultClientOptions,
} from "../src/index.ts";
import { contractCases, successResponse, SYNTHETIC_TYPE } from "./fixtures/contract.mocks.ts";

const ENDPOINT = "http://credential-vault.test.svc:8080/internal/v1/credentials/resolve";
const authentication = {
  serviceToken: () => "synthetic-service-token",
  endUserProof: () => "synthetic-user-proof",
  tenantId: () => "synthetic-tenant",
  objectId: () => "synthetic-object",
};

function clientWith(fetchImpl: typeof fetch, overrides: Partial<CredentialVaultClientOptions> = {}) {
  return createCredentialVaultClient({ endpoint: ENDPOINT, authentication, fetch: fetchImpl, ...overrides });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("resolves the synthetic success contract with explicit service and user boundaries", async () => {
  let request: { url: string; init?: RequestInit } | undefined;
  const client = clientWith(async (url, init) => {
    request = { url: String(url), init };
    return jsonResponse(successResponse);
  });

  const resolved = await client.resolve(SYNTHETIC_TYPE);
  assert.deepEqual(resolved, {
    credentialType: SYNTHETIC_TYPE,
    material: "SYNTHETIC_NOT_A_SECRET",
    expiresAt: "2099-01-01T00:00:00.000Z",
  });
  assert.equal(request?.url, ENDPOINT);
  assert.equal(request?.init?.method, "POST");
  assert.equal(request?.init?.cache, "no-store");
  assert.equal(request?.init?.redirect, "error");
  assert.deepEqual(JSON.parse(String(request?.init?.body)), {
    contractVersion: "v1",
    credentialType: SYNTHETIC_TYPE,
    tenantId: "synthetic-tenant",
    objectId: "synthetic-object",
  });
  const headers = new Headers(request?.init?.headers);
  assert.equal(headers.get("authorization"), "Bearer synthetic-service-token");
  assert.equal(headers.get("x-end-user-authorization"), "Bearer synthetic-user-proof");
});

for (const fixture of contractCases) {
  test(`maps ${fixture.name} without exposing the response body`, async () => {
    const client = clientWith(async () => jsonResponse(fixture.body, fixture.status));
    await assert.rejects(client.resolve(SYNTHETIC_TYPE), (error: unknown) => {
      assert.ok(error instanceof CredentialVaultError);
      assert.equal(error.code, fixture.code);
      assert.equal(error.status, fixture.status);
      assert.equal(error.message.includes(JSON.stringify(fixture.body)), false);
      return true;
    });
  });
}

test("rejects a malformed success response", async () => {
  const client = clientWith(async () => jsonResponse({ contractVersion: "v1", credential: { credentialType: SYNTHETIC_TYPE } }));
  await assert.rejects(client.resolve(SYNTHETIC_TYPE), { code: "malformed_response" });
});

test("rejects malformed JSON without echoing upstream content", async () => {
  const sensitiveBody = ["upstream", "private", "material"].join("-");
  const client = clientWith(async () => new Response(sensitiveBody));
  await assert.rejects(client.resolve(SYNTHETIC_TYPE), (error: unknown) => {
    assert.ok(error instanceof CredentialVaultError);
    assert.equal(error.code, "malformed_response");
    assert.equal(String(error).includes(sensitiveBody), false);
    return true;
  });
});

test("normalizes a transport timeout", async () => {
  const client = clientWith(async (_url, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  }), { timeoutMs: 5 });
  await assert.rejects(client.resolve(SYNTHETIC_TYPE), { code: "timeout" });
});

test("normalizes a network failure without retaining its cause", async () => {
  const sensitiveCause = ["network", "private", "material"].join("-");
  const client = clientWith(async () => { throw new Error(sensitiveCause); });
  await assert.rejects(client.resolve(SYNTHETIC_TYPE), (error: unknown) => {
    assert.ok(error instanceof CredentialVaultError);
    assert.equal(error.code, "service_unavailable");
    assert.equal(error.cause, undefined);
    assert.equal(String(error).includes(sensitiveCause), false);
    return true;
  });
});

test("does not put authentication or resolved material in thrown errors", async () => {
  const serviceToken = ["service", "private", "material"].join("-");
  const userProof = ["user", "private", "material"].join("-");
  const client = createCredentialVaultClient({
    endpoint: ENDPOINT,
    authentication: { ...authentication, serviceToken: () => serviceToken, endUserProof: () => userProof },
    fetch: async () => { throw new Error("transport failed"); },
  });
  await assert.rejects(client.resolve(SYNTHETIC_TYPE), (error: unknown) => {
    const exposed = String(error) + JSON.stringify(error);
    assert.equal(exposed.includes(serviceToken), false);
    assert.equal(exposed.includes(userProof), false);
    return true;
  });
});

test("rejects a response whose credential type differs from the request", async () => {
  const client = clientWith(async () => jsonResponse({
    ...successResponse,
    credential: { ...successResponse.credential, credentialType: "synthetic.unexpected" },
  }));
  await assert.rejects(client.resolve(SYNTHETIC_TYPE), { code: "malformed_response" });
});

test("accepts only the exact internal HTTP resolver endpoint", async () => {
  for (const endpoint of [
    "https://credential-vault.test.svc/internal/v1/credentials/resolve",
    "http://credential-vault.test.svc/internal/v2/credentials/resolve",
    "http://credential-vault.test.svc/internal/v1/credentials/resolve?tenant=synthetic",
    "http://user:password@credential-vault.test.svc/internal/v1/credentials/resolve",
  ]) {
    assert.throws(() => clientWith(async () => jsonResponse(successResponse), { endpoint }), { code: "invalid_request" });
  }
});

test("rejects an empty credential type before authentication or transport", async () => {
  let authenticated = false;
  const client = createCredentialVaultClient({
    endpoint: ENDPOINT,
    authentication: { ...authentication, serviceToken: () => { authenticated = true; return "unused"; } },
    fetch: async () => jsonResponse(successResponse),
  });
  await assert.rejects(client.resolve(" "), { code: "invalid_request" });
  assert.equal(authenticated, false);
});
