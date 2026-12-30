# Operate an embedded installation

Start with the [SDK guide](platform.md). Use one persistent writer per workspace and separate workspaces for customers needing separate administrators, storage or backups. The journal backup covers **every platform installation in one workspace**.

## Monitor each tenant

Store the one-time `monitorKey` separately from the backend and worker secrets. Rotate an older installation once to obtain it. A monitor can only read `GET /health` at its tenant endpoint. Check once a minute and alert on failed requests or a degraded response.

```ts
import { createMonitorClient } from "@mausbot/sdk"

const monitor = createMonitorClient({ endpoint, tenant, token: monitorKey })
const health = await monitor.health()
if (health.status === "degraded") console.warn(health.alerts)
```

| Alert | What to check |
| --- | --- |
| `worker_offline` | Work is pending and no worker polled in two minutes or since restart. Check worker credentials, logs and connectivity. |
| `approval_backlog` | A step has awaited execution for over five minutes. Check the handler allowlist and permissions. |
| `reconciliation_due` | Execution has exceeded five minutes. Query the destination by step key before deciding any outcome. |
| `capacity` | At least 200 open runs, or 16,000 in the last 24 hours. Limits are 250 and [20,000](#what-a-bot-keeps). Review stuck work. |
| `recent_failures` | At least one failed run in the past hour. Inspect the affected tenant's events. A tenant that writes on after it reached its limit causes this too. |
| `backup_due` | No recorded verified snapshot or the latest is older than 24 hours. Check the scheduled job and off-host copy. |

Health reflects recorded state. Worker activity means a queue poll, not proof a tool succeeded. Monitor the worker’s `report` callback, destination receipts and off-site replication separately. The endpoint returns aggregate values without prompts, arguments, receipts or record IDs. Rate-limit unauthenticated traffic at the gateway and redact authorization headers.

## When a bot is busy

A bot works on a number of conversations at once: **Parallel threads** under **Settings → You and your bots → Limits** in the app's Advanced mode, or a bot's own number in its settings. Without a number it is one per 2 GB of the server's memory, at least 3 and at most 16. Your own chats with the bot and its automations count too.

A customer's message that finds every place taken waits, as `starting`, and starts by itself when one is free.

- It waits two minutes at most, then ends as `failed` with `busy`. Nothing of it reached the AI.
- A bot lets as many messages wait as it can start within those two minutes, judged by its last 20 answers: at least four for each place, 50 at most. One more is refused at once with 429 `busy`. For someone who has none waiting yet, only the number of people ahead counts, so a few who write a lot don't keep others out.
- Each customer's user (`subject`) can have 5 messages waiting. Give every person their own `subject`: people who share one also share these 5, and the ten new messages a minute.
- Messages go in the order they came. When one of a user's messages starts, their others go behind everyone waiting at that moment.
- The bot's automations wait for the same places. On servers after 0.1.219, customers' messages go before them. Once a run of an automation has waited five minutes, it gets the next free place. From then on, such runs and customers' messages take turns.
- A backup, or a change of the bot's AI account, approvals or computer, holds the line up. It moves on by itself.
- Pausing the tenant, replacing its keys, revoking the session a message came from, or `cancel` ends the wait as `cancelled`. So does anything your team writes in the same conversation meanwhile. A session that only runs out doesn't.
- The text of a waiting message is held in memory only. It isn't in the journal, a backup or the app until it starts. Restarting the server ends every wait as `failed` with `busy`.
- The bot goes on with an answer that a restart cut off, and the run stays `running` until it's done. It doesn't go on where it had already done something outside, such as sending an email, so that nothing happens twice, or where a second restart cuts the same answer off. The run then ends as `failed`.
- Where the whole server has a limit on turns ([`OMB_TURNS_MAX_RUNNING`](self-hosting.md)), a message with a place at its bot may still wait for the server. It is `running` then, and the two minutes don't count.

`recent_failures` counts messages that waited too long as well. If that happens often, raise the number.

Each user (`subject`) can send a bot ten new messages a minute, and a bot takes 120 from all its users. More are refused with 429 `rate_limited`. A busy bot can therefore run up costs quickly. On servers after 0.1.219, [give its tenant a limit](platform-admin.md#limit-what-a-customer-uses): once it is reached, the messages to all the tenant's bots end as `failed` with `usage_limit`. A [usage cap](usage-caps.md) for one bot works on every server, and its messages then end as `failed` with `spend_cap`.

## How many chat pages can be open

An open chat page keeps one request waiting for news (`watch`, or `events` with `wait`). Up to 1,024 of them can wait at one bot, and 4,096 on one server. The server's last 512 places are only for bots with fewer than 64 pages, so a few busy bots never shut out the others. Your backend's and workers' requests have as many places of their own, so open pages never hold up approved work.

- One more is refused with 429 `watch_limit`, and `Retry-After` says 5 seconds. The page misses nothing: without a place, `events` still answers at once when there is something new. A page that asks again every few seconds shows the answer a little later.
- A backend that passes the news on to its pages itself needs one `watch` for each bot, not one for each page. Every change wakes all of a key's requests, and a key may make 6,000 a minute.
- On a server with 2 CPUs and 4 GB of memory that answered 60 messages a minute, 1,000 open pages took 80 MB of memory and no measurable CPU time. 4,000 took 170 MB and 9% of one CPU. Answers came as fast as without them.
- A proxy in front needs memory and two connections for each page. With the repository's Caddyfile settings, Caddy took 130 MB for 1,000 pages and 460 MB for 4,000. nginx allows each worker process 512 connections, or 768 on Debian and Ubuntu, and turns further pages away: raise `worker_connections`. A machine made from `deploy/fly/fly.toml` takes 250 connections in all, your team's own among them.
- Every open page counts as an open file of the server, so the hard limit for those (`ulimit -Hn`) must be above the number of pages.
- A page needs a session, and a session stays until it ends or you revoke it, also when the page is gone. A bot holds 4,096 of them and a server 16,384, the last 2,048 only for bots with fewer than 256. One more is refused with 429 `session_limit`. So open one for each page, not one for each call, and only when the visitor opens the chat, not when the web page loads. With sessions of 5 minutes a bot takes about 800 new visitors a minute, with 15 minutes about 270.

Older servers let 64 requests wait at one bot and 512 in all, your backend's and workers' among them. With 64 pages open there, a worker's `run` ends with 429 `watch_limit` and approved work stays undone. They hold 1,024 sessions of a bot.

## What a bot keeps

A bot keeps 20,000 runs. Each new one clears a few finished ones: those that last changed 30 days ago, and past 20,000 the oldest. None goes within a day of its last change, while it isn't finished, or while an unfinished run goes on from it. With 20,000 runs in one day, one more is refused with 429 `capacity`, and `Retry-After` says when there is room.

- A cleared run takes its request key, receipts and changes with it. The conversation stays in the app, and what it cost stays under **Settings → Spending**.
- **To keep everything**, let your backend follow `watch()` and save each run when it ends, with the reply or receipts that `get(id)` gives. A [backup](#back-up) at least every 24 hours holds each finished run too.
- **Settings → Customers** counts the runs that are still stored. For a bot with more than 20,000 in seven days it shows too few.
- The day is measured with the server's clock. If the clock jumps ahead by a day or more, new messages at a bot with 20,000 runs can clear some of the last real day, so keep it synchronised.
- Servers up to 0.1.219 clear only what is older than 30 days, and refuse every new run at 20,000. So does a server that goes back to one of them.

## Back up

Use Node 24 and the packaged `dist-server/platform-backup.js` from `pnpm build:server`. Run as the workspace owner. Provide a private key path and a new archive path **outside** the data directory. Protect the key separately from the archives. Provision and escrow the key once.

```sh
node dist-server/platform-backup.js keygen "$KEY"
```

Schedule these commands with a unique archive name at your required recovery interval. Check the exit status and copy verified files to protected off-host storage.

```sh
node dist-server/platform-backup.js backup "$OMB_DATA_DIR" "$KEY" "$ARCHIVE"
node dist-server/platform-backup.js verify "$KEY" "$ARCHIVE"
```

The tool takes a consistent SQLite snapshot, encrypts it with AES-256-GCM, verifies the encrypted copy and refuses overwrites. Allow space for two temporary copies on the workspace disk. Use encrypted storage for staging and temporary files. The archive holds the workflow journal only. Keep a corresponding private workspace backup including `bot-api.json`, bot records and conversations. Portable workspace exports omit the journal. Verify after transfer and rehearse restoration on a separate host.

## Restore without replaying writes

1. Stop both writers and workers, block ingress and preserve the existing data. Restore the matching workspace backup into an isolated directory. Keep the original home untouched. The target must contain matching `bot-api.json` settings and no `platform-v1/runs.db` or SQLite sidecars.
2. Run the command below. Authentication, database integrity and installation checks must succeed. The command prints counts and a snapshot timestamp. It leaves every installation on hold.
3. Compare downstream receipts and upstream deliveries since that timestamp. Reconcile any work missing from the snapshot **before** allowing new submissions. Decide how to handle any partial actions. Do not replay an input stream blindly.
4. Start the restored server and keep its main origin unreachable from outside until recovery is done. On the server's machine or its admin origin (`OMB_PLATFORM_ADMIN_ORIGIN`), send `POST /api/bots/<botId>/bot-api/platform` with `{"action":"recover","tenant":"north"}` per installation. Omit `tenant` for legacy installations. Save all newly issued credentials, discard old sessions and restart consumers with reset cursors. Normal rotation cannot clear a restore hold.
5. Start supervised workers. Executing steps require read-only receipt lookup. Unconfirmed writes stay unresolved. Unstarted approvals and subsequent steps after reconciliation require fresh review. Interrupted chat turns become failed. Verify known receipts and health, take a new backup and reopen ingress only after confirming the old writer remains stopped.

```sh
node dist-server/platform-backup.js restore "$RECOVERED_DATA_DIR" "$KEY" "$ARCHIVE"
```

After recovery or credential rotation, review both ends of each delegation and reapply approved sender lists. Reconcile browser and Boat actions with the destination before releasing workers. Neither a closed browser context nor a lost remote response proves the action was rolled back.

A missing journal, mismatched key generation or pending recovery returns 503. Investigate the workspace and key files before taking action. Never disable and reinstall as a recovery shortcut. Disabling deletes platform history.

## Recover without a journal

A workspace moved or restored without `platform-v1/runs.db` keeps its installations in `bot-api.json`, and every platform request answers 503 `missing_journal`. If an archive exists, restore it first with the steps above: `restore` refuses a workspace that already has a journal. A tenant request that reached the moved server may already have created an empty `platform-v1/runs.db`: stop the server and move that `platform-v1` folder out of the data directory before restoring. Without one, send `{"action":"recover","tenant":"north"}` (or call `admin.bots.recover(botId, "north")`) per installation. It keeps the installation ID and tenant binding, issues new credentials and starts an empty journal. The earlier runs, receipts and sender lists are gone: reconcile with your own records and reapply sender lists before resuming.

## Installations on hold

When the teammate who provisioned an installation, or who made the bot's Bot API key, leaves, OMB revokes the installation's credentials and puts it on the same hold a restore leaves. On an installation without a tenant, **New key** and **Acts as me** on the bot's Bot API card do the same. The history, including executing steps, is kept. Only `recover` lifts the hold; `rotate` and `disable` are refused until then. A [pause](#pause-a-tenant) is kept with the bot's settings in `bot-api.json`, not in the history. If those settings were lost, for example because only part of a backup was restored, `recover` also forgets that the customer was stopped, so pause it again afterwards.

## Pause a tenant

From 0.1.218, `{"action":"pause","tenant":"north"}` on the installation route switches a tenant off with nothing lost, for example while a bill is unpaid. Its backend and worker keys answer 403 `paused`, its open sessions end and it can start no new work. Pause every bot the tenant has: each installation is paused separately. Routines and messages you or your team send in the app still run, and a chat waiting for your approval continues if you allow it. A step a worker had already claimed can still report its result, a chat reply being written still finishes, and the monitor key still reads `/health`, where `worker_offline`, and after five minutes `approval_backlog`, are expected while paused. Runs, receipts and the tenant's place in the licence stay. `{"action":"resume","tenant":"north"}` switches it on again with the same keys; issue new sessions. Approvals that expired meanwhile stay expired. `rotate` leaves a paused tenant paused. An installation on hold can be paused too, but not resumed until it is recovered. While every installation a tenant has is paused or on hold, and at least one is paused, one you add or `recover` starts paused as well (`"paused": true` in the answer), so new keys don't give access back. An installation without a tenant can't be paused: it answers 409 `tenant_required`.

A backup from before the pause doesn't contain it, so pause again after restoring one.

**Going back to an earlier version ends every pause.** A paused customer has access again at once, and usually still has it after you update again: the earlier version drops the pause the first time it saves a change to any bot's Bot API. Before going back, run `rotate` for each paused bot and keep the new keys to yourself. After updating, pause them again.

## Tenants and the licence

One tenant is free. A second tenant needs a licence that allows more: of [the two SDK plans](https://mausbot.com/enterprise#price), MausBot SDK Starter includes 5 and MausBot SDK includes 75. A tenant counts while it has an installation on the server, on hold or not. All installations without a tenant together count as one tenant, so without a licence a server has either those or one named tenant. From server version 0.1.215, an `enable` at the limit that would start a new tenant answers 409 with `tenant_licence_required` (one tenant without a licence) or `tenant_limit` (the licence's tenants are in use), with `limit` and `used`; the SDK throws `TenantLimitError`. Tenants already on the server keep working at or over the limit, also after the licence lapses or is renewed with fewer tenants, and after a restore, and they can have more installations. That keeps your customers from being cut off at once; it is not permission to keep serving them. Once the licence ends, the partner agreement allows one tenant. Disabling a tenant's last installation, or deleting its bot, gives up the tenant's place: at or over the limit it cannot come back until there is room, so add a replacement installation before removing the old one. An installation on hold must be recovered before it can be disabled; removing the customer in **Settings → Customers** doesn't need that. `GET /api/license` reports `tenants` and `tenantsUsed`. Once the server has had a licence, an admin sees both under **Settings → Overview → Licence**, with the plan and when the licence renews.

## Licence renewal

An SDK licence with a `refresh` claim can renew itself. When the subscription is paid, the server fetches the new licence and uses it without a restart. It sends only the licence (which names your company, subscription and server id) over HTTPS to the address inside it, directly, not through a proxy: about once a day, every 4 hours from 3 days before expiry, and at most 8 times in 24 hours while it can save its state file in the data folder. Your firewall must allow outbound HTTPS to `cloud.openmausbot.com`. A server that reaches the internet only through a proxy does not renew by itself, nor does one on an IPv6-only network that reaches IPv4 hosts through NAT64 while our host has no IPv6 address: install each renewed licence file by hand there. To turn this off, set `OMB_LICENSE_REFRESH=off` and install each renewed licence file yourself. `GET /api/license` shows `refreshedAt` and `refreshResult`. If the server cannot reach us, the licence keeps working for 14 days after it expires. If we answer after it expires that there is no newer licence, or that it is blocked, it stops when the licence's own grace ends. Details: [enterprise/README.md](../enterprise/README.md#automatic-renewal).
