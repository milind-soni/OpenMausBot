# OpenMausBot connected-apps broker

This Worker keeps the shared Composio project key out of desktop builds. Each
installation receives a random bearer token stored only as a SHA-256 hash in
D1. The Worker gives that installation its own Composio user/session, proxies
MCP traffic, and returns short-lived Connect Links to the local app.

The desktop never receives the project key. Authorization links are returned
only on demand and are never persisted in chat messages.

Deployment for this repository:

1. `pnpm broker:types`
2. `pnpm exec wrangler d1 migrations apply openmausbot-composio --remote --config cloudflare/composio-broker/wrangler.jsonc`
3. For an existing Worker, run `pnpm exec wrangler secret put COMPOSIO_API_KEY --config cloudflare/composio-broker/wrangler.jsonc`, then `pnpm broker:deploy`.
4. For the very first deploy, put `COMPOSIO_API_KEY=...` in the ignored `.dev.vars.production` file and run `pnpm exec wrangler deploy --config cloudflare/composio-broker/wrangler.jsonc --secrets-file .dev.vars.production`. Delete the file immediately afterward.

CI deploys main after every push and every nightly run (the `deploy-composio-broker` job), with the
`CLOUDFLARE_API_TOKEN` repository secret: Workers Scripts Edit and D1 Edit on the broker's account only (the migration
check runs `CREATE TABLE IF NOT EXISTS d1_migrations` and a read through D1's query API, which needs Edit). On this
repository the job fails without the secret, and it stops before deploying while `wrangler d1 migrations list
--remote` shows a migration not yet applied: apply it (step 2), then rerun the job. Each CI deploy's message names
its commit, so `wrangler deployments list` shows which commit is live.

Forks should create their own D1 database and rate-limit namespaces, replace
the IDs in `wrangler.jsonc`, deploy under their own Worker name, and set
`OMB_COMPOSIO_BROKER_URL` in their packaged build. Running only the local
server with a Composio project key remains the no-Cloudflare self-host path.

Set `REGISTRATION_MODE` to `closed` to stop issuing new installation tokens
without affecting existing users.

## The apps' sandbox is never available here

Composio's code tools (`COMPOSIO_REMOTE_WORKBENCH`, `COMPOSIO_REMOTE_BASH_TOOL`) run on Composio's servers, reach
every connected app, and can put a file in Composio's storage behind a link anyone can open. This service has no way
to turn them on:

- Every Session is created with `workbench: { enable: false }`.
- `POST /v1/mcp` parses each request and answers a sandbox call itself, never forwarding it: a code tool called
  directly in any spelling of its name, a code-interpreter toolkit tool, or either named anywhere inside another
  tool's arguments. No header, token or request field changes this. It holds even on a Session that still has the
  sandbox.
- A batch of requests (a JSON array) and a body that is not JSON are answered 400. What is forwarded is the request
  as parsed and written out again, never the caller's bytes.
- Existing installations: `installations.sandbox_off_session_id` records the Session known to be made without the
  sandbox. Any other `session_id` (every one from before) is replaced the next time the installation makes a request,
  unless Composio's own answer says that Session has no sandbox.
- If Composio cannot make the replacement, the old Session keeps serving ordinary calls and the replacement is tried
  again ten minutes later; the name check above still refuses the sandbox meanwhile. A new Session that Composio says
  has the sandbox on is logged as an error (`sandbox on though it was asked off`) and not replaced again and again.

Deploy order: apply `0007_app_sandbox.sql` first (additive), then the code; the CI deploy stops until it is applied.
On a database without it the sandbox is refused all the same, and each Worker instance replaces an installation's
Session at most once. The first request of each installation after the deploy makes one new Session.

## What is kept between requests

A request needs the installation's Session, and the project's own auth configs to tell whether that Session still
fits. Asking Composio for both every time would more than double the requests to it, so both are kept: in the Worker
instance, and in Cloudflare's cache of its data center (`src/kept.ts`), which all instances there share.

| | In a data center | In one instance |
| --- | --- | --- |
| An installation's Session: id, MCP address, Composio user, account cap, the auth configs it names, and the project's own ones it was accepted under | 60 minutes after Composio confirmed it | 5 minutes, never past those 60 |
| The project's own auth configs | 10 minutes. While Composio refuses the list, the last good one serves for up to a day, and one request a minute asks again | The same |

- The installation's D1 row, read on every request, says which Session it has and for which Composio user. A kept
  Session counts only if it names both, carries the Worker's signature (an HMAC with the project key over the entry and
  its address) and is young enough. A disabled or erased installation is refused before anything is looked up.
- Never in the data center's cache: a token, the project key, a header of Composio's answer (a Session that comes with
  headers of its own stays in its instance), a Session that may still have the apps' sandbox, or one that Composio could
  not replace just then.
- A 404 or 410 from Composio drops the Session: it is looked up again and the request sent once more. A 408 or 429 says
  nothing about a Session. After a 5xx or a broken connection an instance looks it up again at most once in five
  minutes, after any other refusal on the next request.
- Until the auth configs have been read once, no Session is made or replaced: the one there is serves, and an
  installation without one gets 503. A project key that may not read them counts as a project that has none.
- Cloudflare promises this cache for custom domains only. Without it, or when it fails or takes longer than 300 ms, each
  instance asks Composio itself. Changing `VERSION` in `src/kept.ts` makes everything kept before count as nothing.

## Which auth configs a Session names

For an app whose auth config it names, a Session uses only the accounts made under that one
([Composio](https://docs.composio.dev/docs/authentication/session-cant-find-account)). The project can get an auth
config of its own for an app long after people signed in to it under another one. So each time a Session is checked, the
Worker lists the person's accounts of the apps the project has its own auth config for, in one request, and chooses for
each app (`src/session-auth-configs.ts`):

1. The project's own, when a working account is under it or no account of the app works.
2. Otherwise the one a working account is under: the one the Session names already, else that of the account updated last.

An account that is switched off, or whose auth config is, does not count as working here: nobody can sign in under an auth
config that is switched off.

- A Session that names anything else, or nothing, for such an app is replaced once. For a project without auth configs of
  its own nothing is listed and nothing replaced.
- While Composio does not list the accounts, or takes more than two seconds for it, no Session moves from one auth config
  to another, and a Session that has to be made names what the one before it named. A list for the app that shows the
  Session names the wrong one has it checked again at the next request, for which an instance asks at most once in five
  minutes.
- When a Session moves, the other installations of the same Composio user (a desktop and its My Cloud) get a new one at
  their next request, so that an account the person just signed in to works there too.
- While Composio cannot make the new Session, the old one serves, and an instance tries again after five minutes. When
  Composio refuses it for good, as it can when an account is under an auth config that was deleted, the next try is an
  hour later, and an installation without a Session gets one that names the project's own.
- Before a sign-in link is made, the Session is checked again when the accounts call for another auth config than it
  names: whoever signs in again after an old account ran out does so under the project's own. That check goes by the list
  the sign-in has just read, so it does not wait for another one.
- An account that works at Composio although the Session cannot use it gives its label up to a new sign-in, and is deleted,
  only when the app asks for the link with `usable=1`: it was told that the account is signed out. While Composio is too
  busy to move the Session to the auth config it should name, no account is taken for signed out. For an app up to 0.1.227
  the label is taken (409), as its automations on that account go on.
- A Session goes on naming an auth config that the project switched off or deleted without a newer one for the same app,
  and nobody can then sign in to that app again. Add the new auth config before you take the old one away.
- Keep an old auth config for as long as accounts are under it. Once it is deleted, the Session of someone whose account
  still works under it goes on naming it, and Composio may refuse them another account of that app until they disconnect
  the first.

## What an app is told about connected accounts

`GET /v1/connectors/connected` and `GET /v1/connectors?services=a,b` give every account the status it has at Composio. With
`usable=1` there is one exception: an account that is `ACTIVE` there although the Session cannot use it (it is under another
auth config, or it is switched off) is `INACTIVE`, so that the app offers to connect it again. No account is judged while it
is not known which auth configs the Session names, or in a project without auth configs of its own. Apps up to 0.1.227 do
not send `usable=1`: they would offer a reconnect and then leave an automation on the old account.

`name` is what the app itself calls the account, such as an address or a login, so that a person can tell two accounts
without a label apart. It is Composio's `state.val.displayName`, which Composio fills in once the account works and can leave
out. It is read only for an account where the person signed in at the app (OAuth), because Composio does not document what it is
for a key. The same `state` holds the account's credentials: nothing else of it is read, and the broker neither stores nor logs
a name. It is for display only: a call and a sign-in link take an id or a label (`alias`), and the app never tells a bot a name.

`complete` says whether Composio listed the person's accounts. When it did not, the answer is still a 200 with what the
Session itself knows, and `complete: false` says that an account missing from it is not a sign-out. A sign-in link is then
refused with a 503, because it could replace an account that works. Only a project key that may never list accounts gets
links without that check.

A 429 says in `Retry-After` how long to wait: what Composio asked for on an MCP call, and the 60 seconds of
`SESSION_LIMITER` when one installation asks too often.

## Disconnecting an account

Deleting a connected account also withdraws the person's permission at the provider (`revoke_on_delete=true`), unless:

- the account does not work, so there is nothing left to withdraw; or
- it is a Google account, and another Google account of the person works or their accounts cannot be listed. Google
  withdraws everything the person allowed the same project at once
  ([Google](https://developers.google.com/identity/protocols/oauth2/web-server#tokenrevoke)), which would sign the other
  apps out too.

The same goes for the account that a new sign-in with its label replaces. An account is disconnected by its id only while
Composio lists the person's accounts, since nothing else says whose it is. Erasing an installation withdraws every
permission (see [below](#erasing-an-installation-and-what-the-broker-keeps)).

## App events (Composio triggers)

The broker also receives Composio trigger events for every installation and
queues them until the installation's OMB server collects them. A desktop
needs no public URL: Composio posts to the broker, the server long-polls it.

```
Composio --signed POST--> /v1/composio/webhook --> D1 queue per installation <-- GET /v1/events (25 s long-poll)
```

### Routes

| Route | Auth | Does |
| --- | --- | --- |
| `POST /v1/composio/webhook` | Composio signature (`COMPOSIO_WEBHOOK_SECRET`) | Verifies the Standard Webhooks signature (300 s tolerance), routes `metadata.trigger_id` through `trigger_bindings`, requires `metadata.user_id` to be that installation's Composio user, and queues the event. A bad, missing or stale signature gets 401; an event no installation can take gets 200 and is only counted. |
| `GET /v1/trigger-types[?toolkits=a,b]` | installation token | Event types of the given toolkits (at most 10), or of the installation's active connected accounts. Types that need their own webhook endpoint are left out. Cached per isolate for an hour. |
| `GET /v1/trigger-types/:slug` | installation token | One event type with its config and payload schemas. |
| `POST /v1/triggers` `{slug, connectedAccountId, config, conversations?}` | installation token | Checks that the account is this installation's, then `POST /trigger_instances/{slug}/upsert` and saves the binding. An identical config returns the same `triggerId`, so local triggers can share one. With `conversations` (at most 200 ids, see the follow route) a new or disabled binding is follow-only from the start. A create never narrows an enabled binding: an unfiltered one stays so, a filtered one gains the ids, and it answers 409, adding none, when the list would pass 200. Without `conversations` the binding takes everything. The answer's `followOnly` says which it is. |
| `PATCH /v1/triggers/:triggerId` `{enabled}` | installation token | Enables or disables the instance at Composio (only disabled once no other binding wants it). A config change is a new `POST` plus a `DELETE` of the old instance. |
| `PUT /v1/triggers/:triggerId/follow` `{conversations}` | installation token | Replaces the followed conversations: a follow-only binding queues trigger messages of those conversations and drops every other one without a log line or count; `null` takes everything again. Only keyed hashes are stored (`FOLLOW_HASH_KEY`; 501 until it is set). |
| `DELETE /v1/triggers/:triggerId` | installation token | Removes the binding, its queued events and drop counts, and the Composio instance once nothing else binds it. Also deletes an unbound instance of this installation's Composio user. |
| `GET /v1/triggers` | installation token | Bindings beside Composio's view (`remote.state`: `enabled`, `disabled` or `missing`), `unbound` instances, drop counts per trigger, limits and today's usage: everything the server's reconciliation needs. |
| `GET /v1/events?after=<seq>&wait=<0-25>&limit=<1-50>` + header `x-omb-poller` | installation token | Acks every event at or below `after`, then returns the next events in arrival order, holding up to `wait` seconds. One poller at a time per installation: another `x-omb-poller` gets 409 until the 90 s lease runs out. |
| `POST /v1/events/test` `{triggerId, data}` | installation token | Queues a synthetic event (`type: "omb.test"`) through the same queue and limits. |
| `PUT /v1/installation/cloud` `{grant}` | installation token | Marks the installation as a paid Cloud's from an Admin-signed grant. |
| `POST /v1/installation/share` `{for}` | installation token | A one-time code (10 minutes, only its hash kept) that lets the installation `for` act as this installation's Composio user. |
| `POST /v1/installation/adopt` `{code}` | installation token | Redeems a code minted for this installation: from then on it acts as that Composio user (`shared_user_id`). Refused with 409 `has_connections` while it has active connected accounts of its own, which stay reachable. The code is spent either way. |
| `DELETE /v1/installation` | installation token | Erases the installation and what it created at Composio. See [Erasing an installation](#erasing-an-installation-and-what-the-broker-keeps). |
| `GET /v1/stats/app-events?days=<1-90>` | `Bearer STATS_TOKEN` | Fleet totals per day (queued, delivered, duplicates, drops, expired, unrouted) and current counts. Counts only, never event contents or installation ids. |
| cron `23 * * * *` | | Expires events not collected within 7 days, disables at Composio the triggers of installations that have not polled for 14 days (re-enabled on their next poll), keeps daily counts for 90 days. |

### One person's desktop and Cloud

Composio ties every connected account to one user, and a tool router Session
uses only its own user's accounts, so a person's desktop and their own Cloud
share connected apps by acting as one Composio user. The desktop app mints a
code for the Cloud's installation id, which the Cloud reports to the app over
its owner session (the Admin verified that Cloud as the person's); the Cloud's
server redeems it. A code works only for the installation it names, once,
within 10 minutes. Sessions, the connected inventory, triggers and the event
routing all follow the installation's acting user; an instance one sharing
installation binds is never listed as unbound to the other. `GET /v1/me` adds
`user`, a digest of the acting user, equal on two installations exactly when
they reach the same apps.

Deploy order: apply `0004_shared_users.sql` first (additive), then the code.
Every query reads `installations.*`, so the new code also runs on a database
without it: `GET /v1/me` then carries no `user`, so no desktop tries to share,
and sharing answers 503 until it is applied.

### Limits

| | Desktop | Paid Cloud |
| --- | --- | --- |
| Events queued per UTC day | 500 | 2,000 |
| Waiting in the queue | 1,000 events or 20 MB | same |
| Event `data` stored | 64 KB; above that, the short top-level fields, a truncation marker and a preview | same |
| Kept when not collected | 7 days | same |

An event over a limit is answered 200 to Composio, not queued, and counted on
its trigger (`event_drops`, shown by `GET /v1/triggers`) and in the daily
counts. Status events (`composio.trigger.disabled`,
`composio.connected_account.expired`) skip the limits and carry ids only.

### Paid Clouds

Registration is open, so a Cloud proves its plan with a grant the Cloud Admin
signs. The grant is `v1.<machine id>.<signature>`, where the signature is
`base64url(HMAC-SHA256(CLOUD_GRANT_SECRET, "omb-connected-apps-cloud:v1\n" + machineId))`:

```js
import { createHmac } from "node:crypto";
const grant = `v1.${machineId}.${createHmac("sha256", CLOUD_GRANT_SECRET).update(`omb-connected-apps-cloud:v1\n${machineId}`).digest("base64url")}`;
```

The Admin sets it as the machine's `OMB_CLOUD_CONNECTED_APPS_GRANT` secret
for paid plans only. The Cloud's server presents it after registering
(`server/cloud-connected-apps.ts`). One machine id holds the Cloud limit on one
installation at a time: presenting the grant again moves it.

### Waking a sleeping Cloud

A Cloud on a plan that sleeps when idle collects its events only while it is
awake. When an event is queued (not dropped, not a duplicate) for an
installation that has a `cloud_machine_id` and is not polling (its poll lease
is unset or has run out), the broker asks the Cloud Admin to start that
machine, at most once a minute per installation (`wake_requested_at`):

```
POST <CLOUD_ADMIN_URL>/api/cloud/machines/wake
content-type: application/json
x-omb-wake-timestamp: <unix seconds>
x-omb-wake-signature: v1=<base64url(HMAC-SHA256(CLOUD_GRANT_SECRET, "omb-cloud-wake:v1\n" + timestamp + "\n" + machineId))>

{"machineId":"<machine id>"}
```

The Admin accepts a timestamp within 300 s, each signature once, and answers
`202 {waking}`. The request runs after Composio has been answered
(`ctx.waitUntil`); a refusal or failure is logged without the key and never
fails the event. It is off unless both `CLOUD_GRANT_SECRET` and
`CLOUD_ADMIN_URL` (an `https://` origin) are set, so a deploy without them
changes nothing.

### One-time owner setup, in this order

1. Apply the migration before deploying the code (the old code ignores the
   new tables and columns):
   `pnpm exec wrangler d1 migrations apply openmausbot-composio --remote --config cloudflare/composio-broker/wrangler.jsonc`
2. Deploy as usual (`wrangler versions upload --preview-alias <name>`, check,
   then `wrangler versions deploy`). Until step 4 the webhook route answers
   503 and no client calls the new routes.
3. Create the project's webhook subscription. Composio allows one per
   project; check that there is none, then create it and copy the returned
   `secret`:

   ```sh
   curl -sS https://backend.composio.dev/api/v3.1/webhook_subscriptions -H "x-api-key: $COMPOSIO_API_KEY"
   curl -sS -X POST https://backend.composio.dev/api/v3.1/webhook_subscriptions \
     -H "x-api-key: $COMPOSIO_API_KEY" -H "content-type: application/json" \
     -d '{"webhook_url":"https://openmausbot-composio.milindsoni201.workers.dev/v1/composio/webhook","enabled_events":["composio.trigger.message","composio.trigger.disabled","composio.connected_account.expired"],"version":"V3"}'
   ```

   If Composio refuses `composio.trigger.disabled`, leave it out: the server's
   reconciliation still sees a disabled trigger through `GET /v1/triggers`.
4. `pnpm exec wrangler secret put COMPOSIO_WEBHOOK_SECRET --config cloudflare/composio-broker/wrangler.jsonc`
   with that secret.
5. Optional, each with `wrangler secret put` and a fresh random value
   (`openssl rand -base64 32`): `CLOUD_GRANT_SECRET` (shared with the Cloud
   Admin, which mints the grants) and `STATS_TOKEN` (given to Admin for the
   fleet counter). Without them, `PUT /v1/installation/cloud` answers 503 and
   the stats route 404.
   `FOLLOW_HASH_KEY` (the same way) keys the hashes of followed conversations;
   without it, following answers 501. Apply `0008_follow_only.sql` (step 1)
   before the code that uses it reaches `main`: a manual deploy without it
   stops all app events (creating triggers and delivering mail), not only
   following.
6. Waking sleeping Clouds (at launch of a plan that sleeps): apply migration
   `0003_cloud_wake.sql` (step 1) before deploying the code that uses it, then
   set `CLOUD_ADMIN_URL` to the Cloud Admin's origin
   (`https://cloud.openmausbot.com`). Either add it to `vars` in
   `wrangler.jsonc` in a PR, or `wrangler secret put CLOUD_ADMIN_URL`: a
   deploy replaces variables set in the dashboard, but keeps secrets. Without
   it (or without `CLOUD_GRANT_SECRET`) the broker never asks the Admin to wake
   anything.
7. Idle sweep progress: apply migration `0005_trigger_sweep_progress.sql`
   (step 1) before the code that uses it reaches `main`, because CI deploys
   every push to `main`. Without it, the hourly sweep of idle installations
   fails after it has expired old events.

## The Grok Bot link

A person adds MausBot to Grok Bot as a connector by pasting one address, and
Grok Bot cannot change it afterwards. The broker holds that address, so it
stays the same across app restarts, updates and networks. The work still runs
in the desktop app: the broker relays each tool call to it over one socket and
stores no call and no answer.

```
Grok Bot --POST--> /mcp/move/<key> --> the link's Durable Object <==socket== desktop app (GET /v1/grok-link)
```

| Route | Auth | Does |
| --- | --- | --- |
| `GET /v1/grok-link` (WebSocket upgrade) | `x-omb-link-secret` | Attaches the desktop. The secret is 32 random bytes the desktop keeps in its data folder; the address key is `base64url(SHA-256("grok-link:" + secret))`, so the address cannot attach. Makes the `grok_links` row when there is none (counted by `REGISTRATION_LIMITER`, refused while `REGISTRATION_MODE` is `closed`); attaching again only updates `attached_at`. The newest socket wins and the older one is closed with 4001. |
| `DELETE /v1/grok-link` | `x-omb-link-secret` | Turns the link off: deletes the row, clears the object's storage and closes its socket. The address answers 404 from then on. |
| `POST /mcp/move/<key>` | The key in the address | Grok Bot's MCP call: JSON only, at most 4 MB + 64 KB, 60 a minute per link (`LINK_LIMITER`). An address with no row answers 404 and never creates an object. |

The desktop is the only author of what Grok Bot reads. On every attach it sends
a manifest: its `initialize` and `tools/list` results and two tool results, one
for "the app isn't open" and one for "the app didn't answer in time". The
object stores the manifest, which holds no personal data, and answers
`initialize`, `ping` and `tools/list` from it whether or not the desktop is
attached. A `tools/call` goes to the desktop: no receipt within 5 seconds
closes the socket and answers "isn't open", no answer within 40 seconds answers
"didn't answer in time", and a link runs at most 8 calls at once. A call that
overtakes a new link's first hello waits up to 2 seconds for it; with no
manifest the address answers 503.

D1 keeps `key_hash` (SHA-256 of the address key, also the object's name),
`created_at` and `attached_at`: never the secret, the key or an installation.
The hourly run deletes links no desktop attached to for 30 days, 20 an hour,
and clears their objects. A desktop that returns attaches with the same secret
and gets the same address back.

A link's address is all a caller needs, so it must not reach a log:
`observability.logs.invocation_logs` is `false` in `wrangler.jsonc` (invocation
logs record every request's URL) and the catch-all error log writes
`/mcp/move/[key]`. Traces (5% sampling) may still record request URLs.

The shipped address is `https://mcp.mausbot.com`
(`DEFAULT_MANAGED_COMPOSIO_BROKER_URL` in `electron/managed-composio.mjs`), and
every Grok Bot link is made from it, so it can never change once released. The
app's connected apps use the same address. `mausbot.com`'s DNS is on Vercel, not
Cloudflare, so `wrangler.jsonc` has no route for it (a route on a zone outside
this account fails the deploy). Before a desktop release ships, make
`mcp.mausbot.com` reach this Worker: either Cloudflare for SaaS on a zone in this
account (custom hostname `mcp.mausbot.com`, its CNAME and validation records in
Vercel DNS, a Worker route for `mcp.mausbot.com/*`), or move `mausbot.com`'s DNS
to Cloudflare and add a Custom Domain. `workers_dev` stays on for desktops
released before this.

Before the code reaches `main`: apply migration `0006_grok_links.sql` and
create the `LINK_LIMITER` rate-limit namespace. The first deploy creates the
`GrokLinkObject` class (migration tag `v1`, SQLite-backed, which the Free plan
requires). Objects are evicted on every deploy, so calls in flight then fail
and each desktop attaches again within seconds.

To try it without deploying: `wrangler d1 migrations apply openmausbot-composio --local`
and `wrangler dev --local --port 8787` with `COMPOSIO_API_KEY=dummy` in
`.dev.vars`, then start the desktop app with
`OMB_COMPOSIO_BROKER_URL=http://127.0.0.1:8787`.

## Erasing an installation and what the broker keeps

`DELETE /v1/installation`, with the installation's own token:

| Answer | Means |
| --- | --- |
| `200 {erased: true, sharedUserKept}` | Everything is gone and the token no longer works. |
| `202 {erased: false, more: true}` | Call again. One call makes at most 30 Composio deletes, to stay inside a Worker's per-request limits. |
| `401` | Bad token, or already erased. |
| `429`, `502`, `503` | Nothing is lost: the token still works, so call again. Finished work is not redone. |

It removes share codes the installation minted or was named in, then at
Composio its triggers and connected accounts (`revoke_on_delete=true`), then in
one D1 transaction its rows in `trigger_bindings` (its `followed_conversations` rows go with it), `events`, `event_drops`,
`app_event_days`, `user_shares` and last `installations`. It needs migrations
through `0004`; before that it answers 503 and changes nothing.

A trigger another installation also binds stays at Composio. A Composio user
another live installation still acts as (a desktop and its Cloud) keeps its
connected accounts and unbound triggers: `sharedUserKept` is `true`, and they go
when the last installation using that user is erased. An installation that
adopted a shared user also clears its own original Composio user.

Kept without an erase:

| Data | Kept |
| --- | --- |
| `installations` | Indefinitely: only an erase removes a row. |
| `events` | Unread: 7 days. Read: body cleared at once, the id kept for 7 days to spot duplicates. |
| `trigger_bindings`, `event_drops` | Until the trigger is deleted. |
| `app_event_days` | 90 days. Counts only. |
| `user_shares` | Until used; an expired code, until the next code is minted. Hash only. |
| Composio connected accounts and triggers | Until disconnected or deleted. A trigger is only paused after 14 days without a poll. |
| Its Session in Cloudflare's cache (see [What is kept between requests](#what-is-kept-between-requests)) | At most 60 minutes, in each data center it was used from. |

An erase does not reach Composio's tool router Sessions (the broker has no call
that deletes one), the installation's Session in the caches of data centers other
than the one that serves the erase (no request can use it, and it is gone within
60 minutes), the `''` row of `app_event_days` (deliveries no installation
owned), Worker logs (which carry installation ids), or a copy of the token on
the customer's side.
