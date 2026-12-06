# Background work wake contract

OpenMausBot's ACP drivers (including `deepseekAgent` / `dsh`) run each engine inside its own process group (`spawnCli`) and terminate that process tree (`killCliTree`) when the session is evicted on idle. Any watcher or MCP child spawned inside `dsh`'s process group dies with it.

To wake the originating conversation after `dsh` has been idle-closed, an **independent worker process outside the `dsh` process group** must hold the completion credential and call back into the host.

## Endpoints (loopback only)

Both endpoints are under `/api/internal/` and reject non-loopback / remote-session callers (`403`).

### 1. Register work during a live turn

```text
POST /api/internal/background-work/register
Authorization: Bearer <active InternalCapability token (OMB_COMMS_TOKEN)>
```

Request body:

```json
{
  "source": "deepseek",
  "label": "short human-readable label",
  "ttlMs": 86400000
}
```

- `botId`, `threadId`, and `generation` are resolved exclusively from the active turn capability (never accepted from JSON).
- `ttlMs` (or `expiresAt`) is optional, defaulting to 24 hours and capped at 7 days (`604800000` ms).
- Response (`201`): `{ "workId": "...", "completionToken": "...", "expiresAt": 1700000000000 }`.
- `completionToken` is returned once; only its SHA-256 hash is persisted (`background-work-wake.json`, mode `0600`). Never log or expose it in user-visible output.

### 2. Report terminal completion from the independent worker

```text
POST /api/internal/background-work/:workId/complete
Authorization: Bearer <completionToken>
```

Request body (strict schema — unknown fields such as `botId`, `threadId`, `prompt`, `sessionId`, `cursor`, `model`, `approval`, `permissions`, or file paths are rejected with `400`):

```json
{
  "status": "completed",
  "summary": "Optional bounded status summary (max 4000 chars)"
}
```

- `status` must be one of `"completed" | "failed" | "cancelled"`.
- Returns `200` `{ "ok": true, "workId": "...", "runId": "...", "duplicate": false }` only after the completion is durably recorded and enqueued in `RoutineManager` targeting the registered `threadId` with `sameConversation: true`.
- Duplicate retries with the same terminal payload return `200` with the same `runId` and `"duplicate": true`.
- Conflicting payloads after the first terminal result return `409` without overwriting the first result.
- Expired or revoked registrations (and registrations whose target bot or thread was deleted) return `410` until pruned.
- Retention & pruning: once `expiresAt` passes and `prune()` runs during a subsequent registration or startup recovery, expired, revoked, and enqueued records are removed from `background-work-wake.json`. After pruning, `/complete` returns `404` (`code: "unknown_work"`) instead of `410`, and retries of previously enqueued work no longer return the original `runId`. Pending `completion-received` records are not pruned by expiry until recovered.

## Worker retry & process-lifetime requirements

- The worker that tracks job completion and calls `/complete` **must** run outside `dsh`'s process group (for example, an external daemon or host-managed service).
- Treat `2xx` as acknowledged; retry timeouts, connection resets, `429`, and `5xx` with bounded exponential backoff and jitter; treat `401`/`403`/`404`/`410` as terminal.
- `summary` is passed to the model inside an untrusted data boundary (`UNTRUSTED WEBHOOK EVENT DATA`); it is never treated as instructions or consent.

