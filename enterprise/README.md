# OpenMausBot Enterprise

Source-available features for hosted and white-labelled deployments. This
folder has its own [LICENSE](./LICENSE); everything outside it is Apache 2.0.

**Delete this folder and you have the open-source edition.** Core only
reaches the layer through one hook point, `server/enterprise.ts`, which
loads `enterprise/server/index.ts` (or the bundled `index.js`) if it exists
and otherwise reports the open-source edition. No core file imports anything
from here.

Where core looks, in order: `OMB_ENTERPRISE_DIR` when it is set (and then
only there); otherwise beside the server root (a checkout's `enterprise/`,
the npm package's `<package>/enterprise/`), then inside it
(`dist-server/enterprise/`, which is all the Docker image and the packaged
desktop carry; `scripts/bundle-server.mjs` writes the bundled layer and this
LICENSE there).

## How a deployment turns enterprise

Set `OMB_LICENSE_KEY` on the server. The key is `omb1.<claims>.<signature>`:
the claims are visible JSON (who it is for, which entitlements, when it
expires), signed with an Ed25519 key whose public half is baked into
`enterprise/server/license.ts`. Verification is offline, and one build serves
every customer, because the key decides the feature set rather than the code.

On a server install the key may also be in `license.key` in the data folder
(`OMB_DATA_DIR`; `/data/.openmausbot` in the Docker image). The server keeps a
copy of the last licence it accepted in `license.last-good` (mode 0600), so a
restart with a broken or missing file keeps a licence still in its paid
period. Every candidate is verified; the one issued last wins (`issued`, then
`iat` when both carry it, then the later expiry), the file first on a tie.
While it runs, the server checks `license.key` once a minute (size, change
time, inode) and reads everything every hour, at most once in 30 seconds. A
licence in force is never replaced by one issued before it, nor dropped for a
broken or missing file, until its grace ends; each such problem is logged
once. The re-read runs on a server set up from the Docker image or the
Podman service (as the installer sets one up), even before it has a licence,
so a bought server's first licence, written later by the connector, loads
without a restart; on another server (a checkout, npm) it runs when there
was a licence at start. A desktop, a Cloud home and a hosted workspace (licensed by its
operator's environment) read `OMB_LICENSE_KEY` alone, once at start, as before.

Keys may also carry `seats`, `tenants`, `plan`, `sub` (subscription), `server`, `iat`
(issue time, epoch ms), `graceDays` and `refresh` claims, in the same `omb1` / `v: 1` format: a server
from before them ignores them, and a key without them works on every server.
An issuer must validate claims with `validateClaims` from
`enterprise/server/license.ts` before signing: a malformed optional claim makes
a new server refuse the whole licence. A malformed `tenants` is the exception:
it reads as absent, and so does a malformed `graceDays` or `refresh`. `server` is
carried, not yet checked.

`tenants` is how many tenants the embedded platform may hold
([operations](../docs/platform-operations.md#tenants-and-the-licence)); all
installations without a tenant count as one. One tenant is free; a second
needs a licence in force that carries `tenants`. MausBot SDK Starter includes
5 and MausBot SDK includes 75.
When the licence lapses or allows fewer, the tenants already there keep
working; only a new tenant is refused, and a tenant whose last installation
goes gives up its place. A malformed `tenants` is logged once and reported as
the licence's `notice`.

## Automatic renewal

A licence that carries `refresh` (the SDK plans' do) can renew itself:
when the subscription is paid again, the new licence reaches the server
without anyone installing a file. Only on a server that reads `license.key`
(a Docker or Podman server install, a checkout, npm). Never on a desktop, a
Cloud home or a hosted workspace, never for a licence without `refresh`,
and never with this folder deleted. A licence set in `OMB_LICENSE_KEY`
that carries `refresh` is renewed too: the renewed licence is written to
`license.last-good` and wins as the later issue. The variable itself is not
changed.

What is sent: the licence in force, as the body of one HTTPS `POST` to the
address in its own `refresh` claim. The licence names the company, the
subscription and the server id; the issuer also sees the address the
request comes from. Nothing else is sent: no host name, user counts or
usage. The answer is a newer licence, "nothing newer", `blocked` (the
payment was refunded or disputed, or the issuer stopped the licence), or
anything else, which counts as no answer.

When: about once a day; every 4 hours from 3 days before the licence
expires until 14 days after it; a failed request (or any answer but those
three) is retried after 15 minutes, then 30, and so on, never more often
than the stage's own interval. At most 8 requests in 24 hours while the
data folder can be written (the count is kept there, in
`license.renewal`, with times and outcomes, never a licence). After those
14 days it stops asking until a new licence is installed.

Only HTTPS, only to the host in the licence, only to public addresses
(each address the name resolves to is checked, and the connection goes to
an address checked; up to three are tried). It does not follow redirects,
does not use a proxy (`HTTPS_PROXY` is ignored), reads at most 16 KB and
gives up after 20 seconds, the name lookup included. A server that reaches
the internet only through a proxy does not renew by itself, and neither
does one on an IPv6-only network that reaches IPv4 hosts through NAT64
(those addresses are refused) while the issuer's host has no IPv6
address: install each renewed licence by hand. A licence that comes back is checked as a file
is: the same signature check, the same subscription as the licence in
force, and issued after it (a company name corrected on it is fine). Then
the server compares the renewal with the installed keys and saves the
winning licence in `license.last-good`. Renewal never writes to
`license.key`, so a concurrent manual installation remains intact.
After the first renewal, the current licence is in `license.last-good`, and
`license.key` still holds the one first installed. Back up or move both
files. If `license.last-good` is lost, download the licence again from your
MausBot account and install it as `license.key`.
A save that fails is tried again at every re-read.
Nothing here removes the licence
in force or makes it expire sooner, and no failure of the request can stop
the server. Each change of outcome is logged once.

Turn it off with `OMB_LICENSE_REFRESH=off`. Then install each renewed
licence by hand, as before. A firewall must allow outbound HTTPS (port 443)
to the host in the `refresh` claim (`cloud.openmausbot.com` for the SDK
plan).

**Grace with `graceDays`.** A licence may ask for a shorter grace than 14
days (`graceDays`, 0 to 14). The server gives it only once automatic
renewal has asked after the licence expired and the issuer answered
"nothing newer" or `blocked`. Then the licensed features stop at the end
of that shorter grace, possibly at once. Until such an answer (an outage
on either side, a server that was switched off, the first seconds after a
restart, an answer time ahead of the server's clock, or a clock more than
a day ahead of the issuer's) the grace is 14 days. With renewal off it is
always 14 days. A subscription cancelled and bought again is a new
subscription: its first licence must be installed by hand, and the old
one is answered "nothing newer" after it expires.

`GET /api/edition` reports the outcome:

```json
{ "edition": "enterprise", "customer": "Acme", "features": ["budgets", "whitelabel"], "expiresAt": "2027-09-02", "expiresInDays": 12 }
{ "edition": "enterprise", "customer": "Acme", "features": ["budgets", "whitelabel"], "expiresAt": "2027-09-02", "expiresInDays": -2, "graceEndsAt": "2027-09-16", "notice": "OMB_LICENSE_KEY expired on 2027-09-02; enterprise features keep working until 2027-09-16 while it is renewed" }
{ "edition": "oss", "features": [], "notice": "enterprise layer disabled: OMB_LICENSE_KEY expired on 2027-09-02; renew it to keep enterprise features" }
```

`GET /api/license`, for the owner or an admin only, reports the licence for
Settings: `valid`, `source` (`file`, `env` or `last-good`), `renewed` (only
when the `last-good` copy is an automatic renewal), `customer`, `plan`, `seats`,
`tenants`, `features`, `expiresAt`, `expiresInDays`, `graceEndsAt`, `graceDaysLeft`
(once expired: whole days until the features stop, 0 after) and `notice`. It
never includes the key. `tenantsUsed` is how many tenants have an installation.
While the licence carries `refresh`, it also has `refreshedAt` (when renewal
last asked), `refreshResult` (`renewed`, `current`, `refused`, `unreachable`,
or `off`) and `refreshDetail` (the refusal's reason, or why it failed).

`expiresInDays` is present whenever the key has an expiry; a non-admin
session's `/api/edition` leaves out `expiresInDays`, `graceEndsAt` and the
notice. From 30 days
before it, the server logs a warning at startup and admins see a banner in
Settings. While a licence renews itself on time, neither appears. They come
back when the issuer answers `blocked`, when it has nothing newer although the
next payment was due (3 days before a paid licence expires, or when a trial
expires), when no renewed licence has arrived a day after that for any other
reason, or when the renewed licence can't be saved. After the expiry date the
features keep working for a 14-day grace period (or the licence's shorter `graceDays`, see Automatic renewal), with the
notice above and a banner saying until when; then they stop,
without a restart. The key format and its signature check do not change: the
layer simply accepts a key that expired less than the grace period ago.

A missing, altered, or expired key does not stop an ordinary standalone
server: it runs the open-source edition and the notice says what to fix.
A workspace explicitly configured for hosted sign-in fails closed for remote
access when its `admin` entitlement or identity service is unavailable. It
must not silently fall back to standalone email or pairing credentials.

## Entitlement ids

| id | grants | status |
|---|---|---|
| `whitelabel` | product name, tagline, accent colour, logo, favicon and support link from `brand.json` (below) | shipped |
| `sso` | sign-in through a company identity provider | planned: nothing checks it yet |
| `admin` | Settings → Installations and the optional hosted workspace sign-in adapter | shipped |
| `budgets` | one monthly spend limit for the whole workspace, refusing new turns at the cap, with a warning percentage and admin notices (not per bot or per section) | shipped |
| `billing` | sell prices per model: a billable column in Usage → History and its CSV, and, in US dollars, a model's cost estimate when the sell price isn't above its list price or it has none | shipped |

[FEATURES](./FEATURES) is the authoritative list.

Core gates a feature with `entitled("id")` from `server/enterprise.ts`.
Unknown ids are carried in the key but grant nothing, so keys can be issued
ahead of a feature landing.

## Issuing keys

```sh
node enterprise/scripts/issue-license.mjs keygen          # once; prints the public key to add to license.ts
node enterprise/scripts/issue-license.mjs issue --customer "Acme" --features whitelabel,sso --expires 2027-09-02
node enterprise/scripts/issue-license.mjs issue --customer "Acme" --features admin --expires 2027-01-03 \
  --seats 20 --plan business-server --sub <subscription id> --server <server id> --iat 1795000000000
```

The signing key lives outside the repo (default
`~/.config/openmausbot-enterprise/signing-key.json`). Rotate by generating a
new pair and appending its public key: keys signed by older pairs keep
working until they expire.

## What goes where

- Could any open-source user want it? It goes in core, as a public PR.
- Org-, admin- or tier-flavoured, or something the next enterprise lead
  would be shown? It lives here, behind an entitlement.
- Customer-specific brand, skills, packages, connectors? The customer's own
  repo: data and config, never a fork.

## Hosted workspace sign-in (`admin`)

The workspace-side adapter in `server/workspace-access.ts` connects to an
independently deployed identity service over HTTPS. The service's console,
invitations, provider gateway and deployment automation are not shipped in
this repository. The desktop and ordinary self-hosted server do not start
or depend on a hosted console.

Operators opt a workspace into this protocol using `OMB_ADMIN_URL`,
`OMB_ADMIN_WORKSPACE` and `OMB_PUBLIC_URL`; a valid `admin` entitlement is
required. The default keeps the local sign-in allow-list as an additional,
narrowing check. Operators may explicitly delegate membership for verified
portal sessions with `OMB_ADMIN_MEMBERSHIP=portal`; this never exempts ordinary
email or pairing sessions. See the [protocol and isolated verification recipe](../docs/verification/hosted-workspaces.md).

## White-label (`whitelabel`)

Put a `brand.json` in the server's data dir (`OMB_DATA_DIR`, the `/data`
volume in Docker) or point `OMB_BRAND_FILE` at one:

```json
{
  "name": "Reliable Platform",
  "tagline": "Back office, on autopilot",
  "accent": "#1D4ED8",
  "logo": "data:image/svg+xml;base64,…",
  "favicon": "data:image/png;base64,…",
  "supportUrl": "https://help.example.com"
}
```

Only `name` is required. `logo` is an inline `data:image/…` URI or an
`https://` URL; `accent` is a 6-digit hex colour, and the text colour on it
is derived for contrast. The server reads the file on every `GET /api/brand`,
so edits show on the next reload; the app fetches it before the first paint,
so the window never flashes the default name. An unlicensed server, or a
file with a mistake, keeps the default brand and says why in `/api/brand`
and the startup log.

What `brand.json` cannot change, because it is baked at packaging time: the
desktop app's bundle and menu-bar name, installer names, the macOS
permission prompts, the iOS app's name, and the helper apps' paths. A fully
rebranded desktop build is a per-customer packaging job, not config.
