import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  CredentialVaultError,
  createCredentialVaultClient,
  type CredentialVaultClientOptions,
  type CredentialVaultErrorCode,
} from "../src/index.ts";

const contract = JSON.parse(readFileSync(new URL("./fixtures/credential_resolution_v1.json", import.meta.url), "utf8")) as {
  request: { requestId: string; credentialType: "litellm"; tenantId: string; objectId: string };
  success: { credentialType: "litellm"; secret: string; baseUrl: string; keyId: string; updatedAt: number };
  errors: Array<{ status: number; body: { error: { code: CredentialVaultErrorCode; message: string } } }>;
};

const ENDPOINT = "http://credential-vault.test.svc:8080/internal/v1/credentials/resolve";
const authentication = {
  serviceToken: () => "synthetic-service-token",
  tenantId: () => contract.request.tenantId,
  objectId: () => contract.request.objectId,
};

function clientWith(fetchImpl: typeof fetch, overrides: Partial<CredentialVaultClientOptions> = {}) {
  return createCredentialVaultClient({ endpoint: ENDPOINT, authentication, fetch: fetchImpl, ...overrides });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("uses the canonical LiteLLM request and exact success payload", async () => {
  const requests: RequestInit[] = [];
  const client = clientWith(async (_url, init) => {
    requests.push(init!);
    return jsonResponse(contract.success);
  });

  assert.deepEqual(await client.resolve("litellm"), contract.success);
  assert.deepEqual(await client.resolve("litellm"), contract.success);
  assert.equal(requests.length, 2);
  const bodies = requests.map(init => JSON.parse(String(init.body)));
  assert.notEqual(bodies[0].requestId, bodies[1].requestId);
  for (const [index, body] of bodies.entries()) {
    assert.match(body.requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.ok(body.requestId.length <= 200);
    assert.deepEqual(body, { ...contract.request, requestId: body.requestId });
    assert.equal(requests[index]?.method, "POST");
    assert.equal(requests[index]?.cache, "no-store");
    assert.equal(requests[index]?.redirect, "error");
    const headers = new Headers(requests[index]?.headers);
    assert.equal(headers.get("authorization"), "Bearer synthetic-service-token");
    assert.equal(headers.has("x-end-user-authorization"), false);
  }
});

const additionalErrorCases = [
  { status: 409, body: { error: { code: "identity_collision", message: "Entra identity has conflicting principal bindings" } } },
  { status: 403, body: { error: { code: "principal_inactive", message: "Mapped principal is inactive" } } },
  { status: 500, body: { error: { code: "internal_error", message: "Credential resolution failed" } } },
] as const;

for (const fixture of [...contract.errors, ...additionalErrorCases]) {
  test(`maps canonical ${fixture.body.error.code} without exposing its message`, async () => {
    const client = clientWith(async () => jsonResponse(fixture.body, fixture.status));
    await assert.rejects(client.resolve("litellm"), (error: unknown) => {
      assert.ok(error instanceof CredentialVaultError);
      assert.equal(error.code, fixture.body.error.code);
      assert.equal(error.status, fixture.status);
      assert.equal(error.message.includes(fixture.body.error.message), false);
      return true;
    });
  });
}

test("maps invalid service authentication without exposing the response", async () => {
  const sensitiveMessage = ["upstream", "private", "material"].join("-");
  const client = clientWith(async () => jsonResponse({ error: { code: "unauthorized", message: sensitiveMessage } }, 401));
  await assert.rejects(client.resolve("litellm"), (error: unknown) => {
    assert.ok(error instanceof CredentialVaultError);
    assert.equal(error.code, "service_authentication_invalid");
    assert.equal(error.message.includes(sensitiveMessage), false);
    return true;
  });
});

test("maps service unavailable", async () => {
  const client = clientWith(async () => jsonResponse({ error: { code: "unavailable", message: "hidden" } }, 503));
  await assert.rejects(client.resolve("litellm"), { code: "service_unavailable", status: 503 });
});

test("rejects a malformed success response", async () => {
  const client = clientWith(async () => jsonResponse({ credentialType: "litellm", credential: { secret: "hidden" } }));
  await assert.rejects(client.resolve("litellm"), { code: "malformed_response" });
});

test("rejects success fields outside the canonical schema", async () => {
  const client = clientWith(async () => jsonResponse({ ...contract.success, expiresAt: "2099-01-01T00:00:00.000Z" }));
  await assert.rejects(client.resolve("litellm"), { code: "malformed_response" });
});

test("rejects malformed JSON without echoing upstream content", async () => {
  const sensitiveBody = ["upstream", "private", "material"].join("-");
  const client = clientWith(async () => new Response(sensitiveBody));
  await assert.rejects(client.resolve("litellm"), (error: unknown) => {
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
  await assert.rejects(client.resolve("litellm"), { code: "timeout" });
});

test("normalizes a network failure without retaining its cause", async () => {
  const sensitiveCause = ["network", "private", "material"].join("-");
  const client = clientWith(async () => { throw new Error(sensitiveCause); });
  await assert.rejects(client.resolve("litellm"), (error: unknown) => {
    assert.ok(error instanceof CredentialVaultError);
    assert.equal(error.code, "service_unavailable");
    assert.equal(error.cause, undefined);
    assert.equal(String(error).includes(sensitiveCause), false);
    return true;
  });
});

test("does not put authentication or resolved secret material in thrown errors", async () => {
  const serviceToken = ["service", "private", "material"].join("-");
  const client = createCredentialVaultClient({
    endpoint: ENDPOINT,
    authentication: { ...authentication, serviceToken: () => serviceToken },
    fetch: async () => { throw new Error("transport failed"); },
  });
  await assert.rejects(client.resolve("litellm"), (error: unknown) => {
    assert.equal((String(error) + JSON.stringify(error)).includes(serviceToken), false);
    return true;
  });
});

test("rejects a response whose credential type differs from the request", async () => {
  const client = clientWith(async () => jsonResponse({ ...contract.success, credentialType: "unexpected" }));
  await assert.rejects(client.resolve("litellm"), { code: "malformed_response" });
});

test("accepts only the exact internal HTTP resolver endpoint", async () => {
  for (const endpoint of [
    "https://credential-vault.test.svc/internal/v1/credentials/resolve",
    "http://credential-vault.test.svc/internal/v2/credentials/resolve",
    "http://credential-vault.test.svc/internal/v1/credentials/resolve?tenant=synthetic",
    "http://user:password@credential-vault.test.svc/internal/v1/credentials/resolve",
  ]) {
    assert.throws(() => clientWith(async () => jsonResponse(contract.success), { endpoint }), { code: "invalid_request" });
  }
});

test("rejects invalid input before authentication or transport", async () => {
  let authenticated = false;
  const client = createCredentialVaultClient({
    endpoint: ENDPOINT,
    authentication: { ...authentication, serviceToken: () => { authenticated = true; return "unused"; } },
    fetch: async () => jsonResponse(contract.success),
  });
  await assert.rejects(client.resolve(" " as never), { code: "invalid_request" });
  await assert.rejects(clientWith(async () => jsonResponse(contract.success), {
    authentication: { ...authentication, tenantId: () => "x".repeat(201) },
  }).resolve("litellm"), { code: "invalid_request" });
  assert.equal(authenticated, false);
});
