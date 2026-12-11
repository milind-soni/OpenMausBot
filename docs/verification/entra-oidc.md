# Microsoft Entra OIDC and owner recovery

This slice provides single-tenant Microsoft Entra sign-in with a local,
pre-provisioned authorization roster. It does not use a client secret, Graph,
JIT account creation, refresh tokens, SAML, back-channel logout or a public
recovery endpoint.

## Application configuration

Set `OMB_ENTRA_OIDC_ENABLED=true` only with all of these values:

- `OMB_ENTRA_OIDC_ISSUER=https://login.microsoftonline.com/<tenant-id>/v2.0`
- `OMB_ENTRA_OIDC_TENANT_ID=<tenant-id>`
- `OMB_ENTRA_OIDC_CLIENT_ID=<application-client-id>`
- `OMB_PUBLIC_URL=https://app.example.com` (the exact HTTPS origin)
- `OMB_ENTRA_OIDC_CLIENT_PRIVATE_KEY_FILE=/secure/client-key.pem`
- `OMB_ENTRA_OIDC_CLIENT_CERTIFICATE_FILE=/secure/client-cert.pem`
- `OMB_ENTRA_OIDC_USERS_FILE=/etc/openmausbot/entra/users.json`
- `OMB_EMAIL_OTP_ENABLED=false`

The callback is always `<OMB_PUBLIC_URL>/api/auth/entra/callback`; register
exactly that URL. There is no redirect, scope, thumbprint, inline-key,
client-secret or OIDC session-lifetime variable. The private key and matching
X.509 certificate are read only from files. Startup rejects malformed or
expired credentials, a key/certificate mismatch, invalid configuration and an
invalid roster before the listener opens. Discovery and Microsoft availability
are login-time dependencies and do not prevent local sessions or recovery from
starting.

`users.json` is strict and contains no secrets:

```json
{
  "version": 1,
  "users": [
    {
      "issuer": "https://login.microsoftonline.com/<tenant-id>/v2.0",
      "tid": "<tenant-id>",
      "oid": "<entra-user-object-id>",
      "email": "owner@example.com",
      "role": "admin"
    }
  ]
}
```

Use lowercase normalized UUIDs and email addresses. Every identity and email
must be unique, every entry must belong to the configured issuer and tenant,
and at least one admin is required. Only the exact `(issuer,tid,oid)` tuple
selects the local email and role. Token email, UPN, name, groups and app roles
do not select or elevate a user. Admins receive `admin` and `client` scopes;
members receive only `client`.

Microsoft-only mode hides the ordinary email/code landing, but an explicit
`/pair#code=...` link still shows its code and requires Connect. Existing admin
pairing links, desktop pairing, phone QR and shared bots are unchanged. OTP
start and verify return 404 while `OMB_EMAIL_OTP_ENABLED=false`, regardless of
stale email allow-lists.

Entra and recovery sessions are opaque, cookie-only, nonrenewing and expire
exactly eight hours after issuance. Generic session TTL settings do not change
this. Every authentication and liveness check rereads the roster. Removal,
email changes and either role direction revoke all matching sessions and stream
tickets. An Entra outage blocks new SSO but does not extend or immediately
revoke a valid local session. Logout ends one device. An admin can revoke every
local device for an identity with `POST /api/auth/entra/revoke` and a JSON body
containing `issuer`, `tenantId` and `objectId`; this route requires admin scope.

## Offline owner recovery

Stop the server so its single-writer data-directory lease is released. Run:

```sh
openmausbot recovery owner --data-dir /data/.openmausbot --object-id <entra-user-object-id>
```

Set `OMB_ENTRA_OIDC_USERS_FILE` and `OMB_PUBLIC_URL` in the recovery process.
The command refuses a live lease, a missing/invalid roster, members, unknown
object IDs and ambiguous matches. It prints a ten-minute, one-use recovery URL
only to the invoking terminal. The data directory stores only the code hash in
owner-only `owner-recovery.json`. Consumed, expired and replaced grants leave a
bounded owner-only hash history in `owner-recovery-history.json`, so replay
audit survives restarts and newer grants without retaining any recovery code.

Open the URL in a browser and choose Connect. Redemption uses the existing
`POST /api/auth/pair` route only with `browser:true` and `cookie:true`, consumes
the grant before issuing the fixed eight-hour recovery session, and applies the
pairing source lockout. Replays, expired grants, bearer exchanges and non-browser
requests fail. Recovery never changes the roster, OTP setting or persistent
role configuration. Revoke the recovery session after repairing normal sign-in.

## Fake-Entra verification

Run the focused suites from the repository root:

```sh
pnpm exec vitest run \
  server/entra-oidc-config.test.ts server/entra-oidc.test.ts \
  server/entra-sessions.test.ts server/entra-otp.test.ts \
  server/routes/entra-sign-in.test.ts server/entra-sign-in.e2e.test.ts \
  server/owner-recovery.test.ts server/owner-recovery.e2e.test.ts \
  src/pair/PairPage.test.ts
pnpm typecheck
```

Tests generate throwaway RSA keys, X.509 certificates and JWKS documents. The
e2e fixture launches the real `server/index.ts` request path with temporary
data and loopback fake-Entra HTTP servers; no live tenant, application, user
data or browser download is involved. Stop fixture servers
and remove temporary directories after each test.

Fake-Entra success is not production qualification. A separately authorized
real PoC must still prove the registered callback, certificate assertion,
assigned admin/member mappings, desktop and phone VPN paths, local revocation,
Microsoft outage behavior, second devices, offline recovery, certificate
rotation and rollback. Production promotion also requires the reviewed Helm
wiring, a digest-pinned image, one writer/`Recreate`/RWO, empty stored OTP
lists, owner acceptance of the eight-hour Entra-offboarding window and a tested
rollback that does not enable OTP.
