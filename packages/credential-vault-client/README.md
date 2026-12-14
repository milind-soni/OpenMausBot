# Isolated credential vault client

SDK-ready TypeScript client for WonderWork's implemented, client-neutral
`POST /internal/v1/credentials/resolve` v1 API. It has no MausBot handler
imports, global state, consumers, credential cache, or dependency on the legacy
personal LiteLLM route. The public operation is `resolve(credentialType)` and
currently supports only the canonical `litellm` mapping with server-selected
default keys.

The wire contract and vendored fixture come from WonderWork PR #18 at head
`cc0143cfe22de734c5a8972cb69f0fd75e3d9484`:
`credential_vault/tests/fixtures/credential_resolution_v1.json`. The JSON is
vendored unchanged; its top-level numeric `version` is fixture metadata, not a
wire field. No WonderWork files are changed by this package.

## Contract and trust boundaries

- Requests contain a unique bounded UUID `requestId`, `credentialType`,
  `tenantId`, and `objectId`. Identity fields are bounded to the server's 200
  character limit. There is no `contractVersion` field. Optional `keyId` is not
  exposed by this narrow SDK, so the server selects the default key.
- Service authentication is `Authorization: Bearer <serviceToken>`. Callers
  must supply the WonderWork-issued WWMB token with the required issuer,
  subject, audience, and `litellm:read` scope.
- Authenticated MausBot supplies a delegated assertion of the trusted Entra
  `tenantId`/`objectId` pair. WonderWork maps that pair to an active principal
  and scopes resolution to that principal's granted rows; it does not verify an
  end-user token on this route. No end-user proof or header is sent.
- Successful responses are exactly the flat fields `credentialType`, `secret`,
  `baseUrl`, `keyId`, and integer `updatedAt`. There is no nested credential,
  expiry metadata, or wire version.
- Canonical error mappings are 400 `invalid_request` and
  `unsupported_credential_type`, 403 `credential_type_denied` and
  `principal_inactive`, 404 `identity_not_found` and `key_not_found`, 409
  `identity_collision`, and 500 `internal_error`. HTTP 401 maps to the client's
  `service_authentication_invalid`; HTTP 503 maps to `service_unavailable`.
  Other responses use `request_failed`. Upstream messages and response material
  are never propagated into errors.
- Requests use `cache: "no-store"`; no client-side credential cache exists.
  WonderWork emits `Cache-Control: no-store` on normal route outcomes.
- The default total client-side transport timeout is 5 seconds and is
  configurable. Timeout and network errors have fixed safe messages. No server
  request deadline is defined by this contract.
- The endpoint is exactly `/internal/v1/credentials/resolve` on the approved
  in-cluster internal-HTTP Service. The client rejects HTTPS, another path, URL
  credentials, query strings, fragments, and redirects. It does not add
  internal TLS or external routing.

## Use

```ts
import { createCredentialVaultClient } from "@openmausbot/credential-vault-client";

const client = createCredentialVaultClient({
  endpoint: "http://SERVICE.NAMESPACE.svc:PORT/internal/v1/credentials/resolve",
  authentication: {
    serviceToken: () => serviceTokens.current(),
    tenantId: () => authenticatedUserContext.tenantId,
    objectId: () => authenticatedUserContext.objectId,
  },
});

const credential = await client.resolve("litellm");
```

Inject authentication and optionally `fetch` for dependency inversion. Resolved
secret material is returned only to the caller. The client never logs it,
includes it in errors, or retains upstream errors as causes. Callers remain
responsible for protecting the returned value and for pinning the approved
Service host; the client validates the protocol and path but accepts an
injected HTTP host.

## Checks

```sh
node --experimental-strip-types --test packages/credential-vault-client/test/*.test.ts
pnpm --filter @openmausbot/credential-vault-client typecheck
pnpm --filter @openmausbot/credential-vault-client build
```
