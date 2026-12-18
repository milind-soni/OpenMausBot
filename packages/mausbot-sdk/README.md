# @mausbot/sdk

Typed ESM client using standard Fetch. [Setup and sample](https://github.com/milind-soni/OpenMausBot/blob/main/docs/platform.md) · [Type definitions](https://github.com/milind-soni/OpenMausBot/blob/main/packages/mausbot-sdk/src/index.ts)

Create a backend with `createPlatformClient({ endpoint, token: key })`. Use `createSessionClient({ endpoint, token })` with a scoped token. Both accept an optional `fetch` implementation. Pass `{ signal }` in the last options argument to abort a request. Aborting does not cancel the run.

## HTTP v1

Paths below are relative to the returned endpoint. Use `Authorization: Bearer <token>` and JSON bodies. A star means the last options argument must include `idempotencyKey` (HTTP `Idempotency-Key`). Times are Unix milliseconds unless indicated.

| SDK method | HTTP | Access and input |
| --- | --- | --- |
| `createSession(body)` | POST /sessions | Backend supplies `subject`, `resource`, `permissions` and optional `ttlSeconds` (300 by default, max 900). Include `read` and optionally `chat`, `decide`, `cancel`. Returns an ID, token, scope and expiry. |
| `revokeSession(id)` | POST /sessions/:id/revoke | Backend, empty object |
| `send(body, opts)` * | POST /runs | `chat`, message up to 20,000 characters and optional `parentId`. Backend must add subject and resource. Returns the run immediately. |
| `get(id)` | GET /runs/:id | Read a run including any available text reply |
| `list()` | GET /runs | Latest 25 runs without replies |
| `events(after, { wait })` | GET /events?after=0&wait=0 | Up to 100 changes after a cursor. Wait up to 20 seconds. `watch(after, { signal })` iterates changes until stopped. |
| `cancel(id)` | POST /runs/:id/cancel | `cancel`, empty object. Allowed before execution or during an active chat turn. |
| `propose(body, opts)` * | POST /proposals | Backend supplies subject, resource, `action: { name, version, input }`, `expiresAt` within 30 days and optional `wait: { event }` or `wait: { until }`. Input is a flat map of scalar values. |
| `publish(body, opts)` * | POST /events | Backend supplies `runId` and matching `event` |
| `decide(id, decision, version)` | POST /runs/:id/decision | Reviewer session with `decide`, `decision` of `approve` or `reject` and the displayed `version` |
| `claim(id, version, opts)` * | POST /runs/:id/claim | Backend supplies current `version`. Only the first claim returns `acquired: true` alongside `run`. |
| `finish(id, outcome, receipt, opts)` * | POST /runs/:id/finish | Backend uses the claim key with `outcome` of `completed` or `failed` and a `receipt` ID |

## Delivery and limits

- Persist each submission key with its original body. The same subject, resource and key return the existing run. A different body conflicts. Event and claim keys apply per run. The SDK never retries a mutation automatically.
- Resume from the last processed `cursor`. A change contains `runId`, `status` and `at`. Fetch the current run before acting. A message can require an OMB operator (`operator_required`). An action goes from optional `waiting` to `review`, `approved`, `executing` and `completed` or `failed`. It can also end as `rejected`, `expired` or `cancelled`.
- IDs and request keys use `[A-Za-z0-9_][A-Za-z0-9_.:@/-]{0,127}`. Requests are limited to 96 KiB and actions to 16 KiB. Chat shares the bot's 10 starts per minute. Each installation holds 250 open runs and 20,000 total. New submissions prune terminal runs older than 30 days, including their replay keys and changes.
- HTTP errors carry `{ error }`. Catch `MausBotError` for `status` and `code`. Check input on 400, renew credentials on 401, check access on 403, treat 404 as unavailable in this scope, reread state on 409 and back off on 429 or 503.
