# @mausbot/sdk

Put MausBot bots inside your own product. **[Set up the MausBot SDK](https://docs.openmausbot.com/docs/self-hosting/sdk-setup)** goes from an empty server to a bot that answers your backend. One customer works free, without a licence; you need a licence for the second customer and for your own brand. [Two plans](https://mausbot.com/enterprise#price) include one: MausBot SDK Starter for up to 5 customers, and MausBot SDK for up to 75. At the limit, servers from 0.1.215 refuse a new customer, and the ones you have keep working.

```sh
npm install @mausbot/sdk
```

Typed ESM client using standard Fetch. Requires Node 22 or newer. The package is ESM only: `require("@mausbot/sdk")` fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`, so CommonJS code loads it with `await import("@mausbot/sdk")`. Its type declarations use `fetch` and `AbortSignal` types, so TypeScript needs the `DOM` lib or `@types/node`. Prereleases are published under the npm dist-tag `next` (`npm install @mausbot/sdk@next`). [Running the platform](https://github.com/milind-soni/OpenMausBot/blob/main/docs/platform.md) · [Type definitions](https://github.com/milind-soni/OpenMausBot/blob/main/packages/mausbot-sdk/src/index.ts)

Create a backend with `createPlatformClient({ endpoint, tenant, token: key })`. Use `createSessionClient({ endpoint, tenant, token })` with a scoped token. Both accept an optional `fetch` implementation. Pass `{ signal }` in the last options argument to abort a request. Aborting does not cancel the run.

## Private operator client

Use `createAdminClient({ endpoint, token })` only in a trusted operator service with a workspace admin token. Supply the server's HTTPS origin. Installation calls (`install`, `provision`, `rotate`, `recover`, `disable`) answer only on the server's own machine or on the origin named by the server's `OMB_PLATFORM_ADMIN_ORIGIN`, and 403 `admin_origin_required` elsewhere. The other calls use the ordinary app API, reachable wherever the main server is and guarded only by the admin token. Keep the token out of tenant traffic. From 0.2.0-rc.5, when the server has no room for a new tenant, installation calls throw `TenantLimitError` with `code`, `limit` and `used`; `provision` then removes the bot it made, or names it in `leftBehind`. See [provisioning, connections, headless tasks and fleet examples](https://github.com/milind-soni/OpenMausBot/blob/main/docs/platform-operators.md) and [self-hosting](https://github.com/milind-soni/OpenMausBot/blob/main/docs/platform-onboarding.md).

| Namespace | Operations |
| --- | --- |
| `bots` | `create`, `list`, `update`, `install`, `provision`, `rotate`, `recover`, `disable`, `remove`. Disabling deletes platform history. |
| `connections` | `apps`, `authorize`, `disconnect`, `mcp`, `addMcp`, `setMcpEnabled`, `startMcpLogin`, `checkMcpLogin`, `finishMcpLogin`, `signOutMcp`, `setAccess` |
| `tasks` and `teams` | `start`, `job`, `wait`, `messages`, `interrupt` and native `createRoom`, `send` |
| `usage` | `tenants({ from, to })`: each tenant's turns, tokens, what the AI cost you and the same work at your sell prices, between two UTC days. From 0.2.0-rc.5; a server before 0.1.218 answers 400. `setLimits(tenant, limits)` and `limits()`: [what a tenant may use](https://github.com/milind-soni/OpenMausBot/blob/main/docs/platform-operators.md#limit-what-a-tenant-uses) in a UTC day and month, for all its bots together, and what it has used. From 0.2.0-rc.5; a server before 0.1.220 answers 404. |
| `computers` and `routines` | `attach`, `status`, `provisionBoat`, `sleep`, `boatAction` and `schedule`, `setEnabled`, `remove` |
| `workspaces` | Enterprise fleet `list`, `create`, `membership`, `suspend`, `resume`, `retire` |

Use `browserAction` with a worker-owned Playwright browser for an approved web step. Each execution creates and closes a new context. The worker supplies authorisation, network isolation and destination reconciliation. Native computer and connector permissions do not extend to platform chat.

## Monitoring

Use `createMonitorClient({ endpoint, tenant, token: monitorKey }).health()` for aggregate metrics. Treat a non-200 response as a failed check. On 200, inspect `status` and `alerts`. See the [operations guide](https://github.com/milind-soni/OpenMausBot/blob/main/docs/platform-operations.md) for thresholds, backup and recovery.

## Workers and tenant routing

Resolve authenticated tenant IDs with `createTenantRouter(async tenant => directory.get(tenant))`. Each private entry holds `{ installation, endpoint, token }`. The returned function verifies both tenant and installation before returning a backend client.

Use `createWorkflowWorker({ tenant, installation, client, handlers })` in a separate process with a platform client using `workerKey`. Map each allowed name to `{ authorize, execute, lookup? }` or `mcpAction({ client, tool, authorize, arguments, receipt, lookup? })`. Supply a connected MCP client scoped to the tenant. Pass the step key through to the tool. The SDK never chooses a server or tool from model input. See the [working example](https://github.com/milind-soni/OpenMausBot/blob/main/examples/embedded-platform.mjs).

`tick()` attempts one step per open workflow. `run(signal, report)` waits for changes between passes. From 0.2.0-rc.5 it goes on after a refused wait (429 `watch_limit`) and through an outage of up to two minutes, such as a server update. It stops on abort and on any other error, and an older server answers 401 while it stops, so supervise it with backoff. Step timeout defaults to 30 seconds. `execute` and read-only `lookup` return `{ outcome, receipt }`. Return `undefined` from lookup when uncertain. The step stays executing until reconciled.

## HTTP v1

Paths below are relative to the returned endpoint. Use `Authorization: Bearer <token>` and JSON bodies. Supply the exact bound tenant in `X-OMB-Tenant`. Legacy installations without a tenant omit the header and use their backend key for manual execution. A star means the last options argument must include `idempotencyKey` (HTTP `Idempotency-Key`). Times are Unix milliseconds unless indicated.

| SDK method | HTTP | Access and input |
| --- | --- | --- |
| `health()` | GET /health | Monitor or backend key. Aggregate state counts, queue ages, worker activity and backup age. |
| `installation()` | GET /installation | Backend. Returns `id` and `tenant`. |
| `senders()` / `setSenders(ids)` | GET /senders or POST /senders | Receiver backend. Replace the list with up to 32 sender installation IDs in the same tenant, workspace and audience. Empty revokes all. |
| `delegate(body, opts)` * | POST /delegations | Sender backend supplies `target` installation ID, completed message `sourceRunId` and `instruction` (up to 2,000 characters). Sends the reply in a new thread with the same subject and resource. No chaining. |
| `createSession(body)` | POST /sessions | Backend supplies `subject`, `resource`, `permissions` and optional `ttlSeconds` (300 by default, max 900). Include `read` and optionally `chat`, `decide`, `cancel`. Returns an ID, token, scope and expiry. |
| `revokeSession(id)` | POST /sessions/:id/revoke | Backend, empty object |
| `send(body, opts)` * | POST /runs | `chat`, message up to 20,000 characters and optional `parentId`. Backend must add subject and resource. Returns the run immediately. |
| `get(id)` | GET /runs/:id | Read a run including any available text reply |
| `list()` | GET /runs | Latest 25 runs without replies |
| `events(after, { wait })` | GET /events?after=0&wait=0 | Up to 100 changes after a cursor. Wait up to 20 seconds. `watch(after, { signal })` iterates changes until stopped, and goes on like a worker's `run`. Sessions don't outlive a server restart, so with one it ends with 401 then: open a new session and call `watch` with the last `cursor`. |
| `cancel(id)` | POST /runs/:id/cancel | `cancel`, empty object. Allowed before execution or during an active chat turn. |
| `propose(body, opts)` * | POST /proposals | Backend supplies subject, resource, `action: { name, version, input }`, `expiresAt` within 30 days and optional `wait: { event }` or `wait: { until }`. Input is a flat map of scalar values. Optional `nextSteps` adds up to seven ordered actions under the same approval. |
| `publish(body, opts)` * | POST /events | Backend supplies `runId` and matching `event` |
| `decide(id, decision, version)` | POST /runs/:id/decision | Reviewer session with `decide`, `decision` of `approve` or `reject` and the displayed `version` |
| `work({ after, wait })` | GET /work | Worker. All approved or executing actions and a cursor. Optional wait up to 20 seconds. |
| `claim(id, version, opts)` * | POST /runs/:id/claim | Worker supplies zero-based `step` (default 0) and current `version`. Only the first claim returns `acquired: true` alongside `run`. |
| `finish(id, outcome, receipt, opts)` * | POST /runs/:id/finish | Worker uses the same step and claim key with `outcome` of `completed` or `failed` and a `receipt` ID |

Each successful finish appends a receipt to `receipts` and advances to the next step or completes the run. The SDK worker uses `<runId>:<step>` as its claim and downstream key. Approval and cancellation never undo prior writes.

## Delivery and limits

- Per minute, a monitor can make 60 requests and a session can make 120. Backend and worker budgets are each 6,000 per installation. On 429 respect `Retry-After`.
- Persist each submission key with its original body. The same subject, resource and key return the existing run. A different body conflicts. Event and claim keys apply per run. The SDK never retries a mutation automatically.
- Resume from the last processed `cursor`. A change contains `runId`, `status` and `at`. Fetch the current run before acting. A message can require an OMB operator (`operator_required`). An action goes from optional `waiting` to `review`, `approved`, `executing` and `completed` or `failed`. It can also end as `rejected`, `expired` or `cancelled`.
- `parentId` goes on in a conversation from its last message, once that is `completed`, `failed` or `cancelled`. One that ended as `busy`, was cancelled while it waited, or began its conversation and ended as `usage_limit` or `spend_cap` never reached the bot: go on from the message before it, or without `parentId` where there is none. Everything else is refused with 409 `not_latest`. An answer that broke off, because the AI provider or a second server restart cut it short or someone stopped it in the app, is `failed` and has no `reply`. Older servers call it `completed`, with the words so far as its `reply`, and go on only from a `completed` message.
- A chat run that is `failed` says why in `failure`, sent by servers from 0.1.217 and typed from 0.2.0-rc.5, to the backend key only: a session sees just the status, or `busy` or `usage_limit` with it. The code is `engine_auth` (the provider refused the AI key or sign-in, or there is none), `engine_missing` (the bot's AI engine is not installed on the server), `model_unknown` (there is no such model, or the account cannot use it), `provider_limit` (a rate or usage limit was reached, or credit ran out), `timeout` (the AI took too long), `busy` (the bot had no free place in time, see below), `usage_limit` (the tenant has used up the limit you set for it, on servers from 0.1.220), `spend_cap` (a usage cap or spend limit on the server is reached) or `internal` (anything else). Treat a code you do not know as `internal`; an admin can open the bot's conversation in the app for the details. Without a `failure`, the server is older, or the run failed before its update or was ended by a restore.
- A bot works on a number of conversations at once: one per 2 GB of the server's memory, at least 3 and at most 16, or what an admin sets. A chat message that finds them all taken waits as `starting` and starts by itself. After two minutes, or when the server restarts, it ends as `failed` with `busy`: the bot never got it, so a retry needs a new key. A bot lets as many messages wait as it can start in that time, judged by its last 20 answers: at least four for each place, 50 at most, and 5 of one subject. For a subject with none waiting, only the number of subjects ahead counts. One more is refused at once with 429 `busy` and makes no run, so a retry can use the same key. People who share a subject share its 5, and its ten new messages a minute. `cancel` works while a message waits, and `revokeSession` cancels what that session has waiting. Older servers fail a message at once when no place is free.
- Up to 1,024 requests with a session can wait for news (`watch`, or `events` with `wait`) at one bot at once, and 4,096 on one server. Requests with a key, a worker's among them, have as many places of their own; a backend needs one `watch` for each bot, not one for each of its pages. One more is refused with 429 `watch_limit`. Without a place `events` still answers at once when there is something new, so ask again after a few seconds: `watch` and a worker's `run` do, and end with the error up to 0.2.0-rc.3. Older servers have 64 places per bot and 512 in all, for sessions and keys together. A bot holds 4,096 sessions at once, older servers 1,024; one more is refused with 429 `session_limit`. [What open chat pages cost a server](https://github.com/milind-soni/OpenMausBot/blob/main/docs/platform-operations.md#how-many-chat-pages-can-be-open).
- IDs and request keys use `[A-Za-z0-9_][A-Za-z0-9_.:@/-]{0,127}`. Requests are limited to 96 KiB and the whole action plan to 16 KiB. Each subject can send a bot 10 new chat messages per minute, and the bot takes 120 from all of them. One more is refused with 429 `rate_limited`; `Retry-After` says when the next one may come. A delegated message counts for the subject of its source run, at the bot that receives it. Older servers take 10 per bot from everyone together. Each installation holds 250 open runs and 20,000 in all. New submissions clear finished runs away, with their replay keys, receipts and changes: those older than 30 days, and past 20,000 the oldest, but none within a day of its last change, nor one that an unfinished run goes on from. So a key is safe to send again for 24 hours; later it may start a new run. A `parentId` or `sourceRunId` that was cleared gets 404 `not_found`. With 20,000 runs in a day one more is refused with 429 `capacity`, and `Retry-After` says when there is room. Servers up to 0.1.219 clear only what is older than 30 days, and refuse every new run at 20,000.
- HTTP errors carry `{ error }`. Catch `MausBotError` for `status` and `code`. From 0.2.0-rc.5 it also has `retryAfter`, the seconds the server asks you to wait, and its `message` says what to do about `unauthorized`, `paused`, `tenant_mismatch` and `unavailable`; decide by `code`, never by the words. Check input on 400, renew credentials on 401, check access on 403, treat 404 as unavailable in this scope, reread state on 409 and back off on 429 or 503.
