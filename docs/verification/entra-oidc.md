# Microsoft Entra OIDC and owner recovery

This slice provides single-tenant Microsoft Entra sign-in using only the
validated ID token. It has no local user roster, Microsoft Graph dependency,
refresh-token lookup, client secret, JIT directory migration, SAML,
back-channel logout or public recovery endpoint.

## Required Entra application roles

A Sysadmin must configure two application roles in the Entra app manifest for
later production use. Their `value` fields must be exactly:

- `OpenMausBot.Admin`
- `OpenMausBot.Member`

Use enabled user/group app roles (`allowedMemberTypes: ["User"]` and
`isEnabled: true`) and assign each person exactly one role. The role `id` values
are Sysadmin-generated UUIDs; the application does not prescribe them. The
application requires exactly one recognized value in the ID token's `roles`
array. `OpenMausBot.Admin` maps to local `admin` and `client` scopes;
`OpenMausBot.Member` maps to `client` only. Missing roles, no recognized role,
both recognized roles, duplicate recognized roles, a non-array or non-string
entries deny sign-in. Unrelated string roles are ignored. Group claims, email,
UPN and display name never authorize or elevate a person.

These are configuration requirements only; the application change does not
make tenant changes.

## Application configuration

Set `OMB_ENTRA_OIDC_ENABLED=true` only with all of these values:

- `OMB_ENTRA_OIDC_ISSUER=https://login.microsoftonline.com/<tenant-id>/v2.0`
- `OMB_ENTRA_OIDC_TENANT_ID=<tenant-id>`
- `OMB_ENTRA_OIDC_CLIENT_ID=<application-client-id>`
- `OMB_PUBLIC_URL=https://app.example.com` (the exact HTTPS origin)
- `OMB_ENTRA_OIDC_CLIENT_PRIVATE_KEY_FILE=/secure/client-key.pem`
- `OMB_ENTRA_OIDC_CLIENT_CERTIFICATE_FILE=/secure/client-cert.pem`
- `OMB_EMAIL_OTP_ENABLED=false`

The callback is always `<OMB_PUBLIC_URL>/api/auth/entra/callback`; register
exactly that URL. There is no redirect, scope, thumbprint, inline-key,
client-secret or OIDC session-lifetime variable. The private key and matching
X.509 certificate are read only from files. Startup rejects malformed or
expired credentials, a key/certificate mismatch and invalid configuration
before the listener opens. Discovery and Microsoft availability are login-time
dependencies and do not prevent local sessions or recovery from starting.

Authentication uses the exact validated issuer, `tid` and `oid`. Token email or
UPN is retained only as an optional profile attribute. Entra and recovery
sessions derive their stable local person key from a hash of issuer, tenant and
object id, so an email/UPN change does not rekey private names, reads, threads
or other person data. Non-Entra sessions retain their legacy email/session key
behavior. Every `personKey(session)` consumer therefore receives the stable
key without a separate identity ledger.

Microsoft-only mode hides the ordinary email/code landing, but an explicit
`/pair#code=...` link still shows its code and requires Connect. Existing admin
pairing links, desktop pairing, phone QR and shared bots are unchanged. OTP
start and verify return 404 while `OMB_EMAIL_OTP_ENABLED=false`, regardless of
stale email allow-lists.

Entra and recovery sessions are opaque, cookie-only, nonrenewing and expire
exactly eight hours after issuance. Generic session TTL settings do not change
this. A role change, Entra disablement, group change or app-role removal affects
the next sign-in immediately; it does not revalidate or widen an existing local
cookie. Existing sessions end only through explicit local revocation, logout
or their original eight-hour expiry. An Entra outage blocks new SSO but does
not extend or immediately revoke a valid local session. Logout ends one device.
An admin can revoke every local device for an identity with
`POST /api/auth/entra/revoke` and a JSON body containing `issuer`, `tenantId`
and `objectId`; this route requires admin scope and closes associated tickets
and streams.

The first-slice bot model remains shared: manually shared default bots are
visible to signed-in members and restricted bots remain filtered. Existing
restricted-bot ownership and ACL records that contain email addresses are not
migrated by this slice. A later Entra email/UPN change therefore does not rewrite
those email-based bot ACLs; use shared bots or update those restrictions
explicitly. No parallel identity ledger is introduced.

## Offline owner recovery

Stop the server so its single-writer data-directory lease is released. As the
root/operator responsible for the data directory, run:

```sh
openmausbot recovery owner --data-dir /data/.openmausbot \
  --object-id <entra-user-object-id> --email <profile-email>
```

Set `OMB_ENTRA_OIDC_ISSUER`, `OMB_ENTRA_OIDC_TENANT_ID` and `OMB_PUBLIC_URL` in
the recovery process. The issuer must exactly match the fixed tenant. The
command uses operational trust in the explicit object id and profile email and
always creates an admin grant; it reads no user file and requires no Microsoft
connectivity or private-key mount. It refuses a live lease and prints a
ten-minute, one-use recovery URL only to the invoking terminal. The data
directory stores only the code hash in owner-only `owner-recovery.json`.
Consumed, expired and replaced grants leave a bounded owner-only hash history
in `owner-recovery-history.json`, so replay audit survives restarts and newer
grants without retaining any recovery code.

Open the URL in a browser and choose Connect. Redemption uses the existing
`POST /api/auth/pair` route only with `browser:true` and `cookie:true`, consumes
the grant before issuing the fixed eight-hour recovery session, and applies the
pairing source lockout. Replays, expired grants, bearer exchanges and
non-browser requests fail. Recovery uses the same stable issuer/tenant/object
person key as normal Entra sign-in and never changes OTP or persistent role
configuration. Revoke the recovery session after repairing normal sign-in.

## Redacted source diagnostics

Durable start and callback diagnostics carry a 12-character base64url HMAC-SHA-256 fingerprint of the validated request source, plus a trusted forwarding-hop count capped at 64. Source extraction also limits concurrent flows per source; callback source equality is not an authentication check. The HMAC key is 32 random, non-secret bytes generated in memory at process startup; it is never persisted, so fingerprints rotate on restart and provide no stable cross-process identifier. Direct clients cannot influence either value with forwarding headers. Raw addresses, forwarding headers and all other request credentials remain excluded from diagnostics.

## Fake-Entra verification

Run the focused suites from the repository root:

```sh
pnpm exec vitest run \
  server/entra-source-diagnostics.test.ts \
  server/entra-oidc-config.test.ts server/entra-oidc.test.ts \
  server/entra-sessions.test.ts server/entra-otp.test.ts \
  server/routes/entra-sign-in.test.ts server/entra-sign-in.e2e.test.ts \
  server/owner-recovery.test.ts server/owner-recovery.e2e.test.ts \
  server/person-key.test.ts src/pair/PairPage.test.ts
pnpm typecheck
```

Tests generate throwaway RSA keys, X.509 certificates and JWKS documents. Fake
Entra issues the fixed app-role claims and covers admin/member, malformed or
ambiguous roles, exact tenant/object validation, profile changes with stable
person data, local revocation, eight-hour semantics, OTP refusal and
roster-free recovery. The e2e fixture launches the real `server/index.ts`
request path with temporary data and loopback fake-Entra HTTP servers; no live
tenant, application, user data or browser download is involved. Stop fixture
servers and remove temporary directories after each test.

Fake-Entra success is not production qualification. A separately authorized
real PoC must still prove the registered callback, certificate assertion,
assigned admin/member app roles, denied ambiguous/unassigned users, desktop and
phone VPN paths, local revocation, Microsoft outage behavior, second devices,
offline recovery, certificate rotation and rollback. Production promotion also
requires the reviewed Helm wiring, a digest-pinned image, one
writer/`Recreate`/RWO, empty stored OTP lists, owner acceptance of the
eight-hour Entra-offboarding window and a tested rollback that does not enable
OTP.
