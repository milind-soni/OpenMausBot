# Isolated credential vault client

SDK-ready TypeScript adapter for a **proposed**, client-neutral WonderWork
`POST /internal/v1/credentials/resolve` API. It has no MausBot handler imports,
global state, consumers, credential cache, or dependency on the personal
LiteLLM route. The public operation is `resolve(credentialType)`.

This package does not establish that the resolver exists or that any credential
type is supported. Delorean Engineering reported that through merged WonderWork
PR15 (`c2192e8d`) the resolver did not exist. The older
`/internal/mausbot/litellm-key` contract is deliberately neither called nor
reused. Current WonderWork source was not inspected.

## Contract assumptions requiring reconciliation

Every fixture is synthetic and tests only this adapter's proposed mapping.

- The endpoint is exactly `/internal/v1/credentials/resolve` on the approved
  in-cluster internal-HTTP Service. The adapter rejects HTTPS, another path,
  URL credentials, query strings, fragments, and redirects. It does not add
  internal TLS or external routing.
- Requests contain `{contractVersion: "v1", credentialType, tenantId, objectId}`.
  No real `credentialType` values are known or enumerated. The sole success
  fixture uses `synthetic.contract-test-only`, not a claimed supported type.
- Service authentication is `Authorization: Bearer <serviceToken>`. End-user
  proof is `X-End-User-Authorization: Bearer <endUserProof>`. Token issuer,
  audience, scope, proof format, and server-side `tid`/`oid` validation remain
  unspecified.
- Successful responses contain
  `{contractVersion: "v1", credential: {credentialType, material, expiresAt?}}`.
  `expiresAt`, when present, is an ISO-compatible timestamp. The returned type
  must exactly match the request.
- Error bodies optionally contain `{error: {code}}`; upstream messages are never
  propagated. Assumed mappings are 401 invalid service authentication, 403
  `client_unauthorized` or `user_unauthorized`, 404 `credential_missing`, 410
  `credential_revoked` or `credential_expired`, 426 `version_unsupported`, and
  503 service unavailable. Other failures use `request_failed`.
- Requests use `cache: "no-store"`; no client-side credential caching exists.
  Server cache/no-store behavior is unknown.
- The default total transport timeout is 5 seconds and is configurable. Timeout
  and network errors have fixed safe messages. Server timeout behavior is
  unknown.

## Use

```ts
import { createCredentialVaultClient } from "@openmausbot/credential-vault-client";

const client = createCredentialVaultClient({
  endpoint: "http://SERVICE.NAMESPACE.svc:PORT/internal/v1/credentials/resolve",
  authentication: {
    serviceToken: () => serviceTokens.current(),
    endUserProof: () => userContext.proof(),
    tenantId: () => userContext.tenantId,
    objectId: () => userContext.objectId,
  },
});

const credential = await client.resolve(serverApprovedCredentialType);
```

Inject authentication and optionally `fetch` for dependency inversion. Resolved
material is returned only to the caller. The adapter never logs it, includes it
in errors, or retains upstream errors as causes. Callers remain responsible for
protecting the returned value.

## Checks

```sh
node --experimental-strip-types --test packages/credential-vault-client/test/*.test.ts
pnpm --filter @openmausbot/credential-vault-client typecheck
pnpm --filter @openmausbot/credential-vault-client build
```
